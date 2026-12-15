/** omp version / `omp update` state shared by Settings ▸ 版本与更新 and the BottomBar chip. */
import { getVersion } from "@tauri-apps/api/app";
import { create } from "zustand";
import type {
	OmpInfo,
	OmpPreflightReport,
	OmpSelfTestReport,
	OmpUpdateStageEvent,
	OmpUpdateStatus,
} from "../lib/contracts";
import { confirmDialog, errMsg } from "../lib/dialogs";
import { onOmpUpdateStage } from "../lib/events";
import { ompEngineSelftest, ompInfo, ompUpdateCheck, ompUpdatePreflight, ompUpdateRun } from "../lib/ipc";
import { toast } from "../lib/toast";
import { tNow } from "./language";
import { useSettings } from "../features/settings/store";
import { useModelCatalog } from "./modelCatalog";
import { setExternalUpdateHandler, syncStaleness } from "./ompUpdateSessions";
import { isCheckDue } from "./ompUpdateSchedule";
import { compareSemver, type ChangelogEntry } from "../lib/changelog";
import { fetchOmpChangelogEntries, fetchOmpChangelogRange } from "../lib/ompChangelog";

const LAST_CHECK_KEY = "ompws:omp-update-last-check";
const STALENESS_POLL_MS = 60 * 1000;
const UPDATE_CHECK_TICK_MS = 60 * 1000;
const DEFAULT_CHECK_INTERVAL_HOURS = 24;
const RUNNING_VERSION_KEY = "ompws:omp-update-running-version";
const LAST_CHANGE_KEY = "ompws:omp-update-last-change";

export interface OmpLastUpdate {
	fromVersion: string;
	toVersion: string;
	updatedAt: number;
	notes?: string;
}

function storedLastUpdate(): OmpLastUpdate | null {
	try {
		const value = JSON.parse(localStorage.getItem(LAST_CHANGE_KEY) ?? "null");
		if (value && typeof value.fromVersion === "string" && typeof value.toVersion === "string" &&
			typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) &&
			(value.notes === undefined || typeof value.notes === "string")) return value;
	} catch { /* Ignore malformed persisted records. */ }
	return null;
}

function persistLastUpdate(value: OmpLastUpdate): void {
	localStorage.setItem(LAST_CHANGE_KEY, JSON.stringify(value));
}

interface OmpUpdateState {
	appVersion: string | null;
	info: OmpInfo | null;
	status: OmpUpdateStatus | null;
	checking: boolean;
	updating: boolean;
	/** epoch ms of the last completed check (success or failure). */
	lastCheckedAt: number | null;
	error: string | null;
	/** Output of the last check or update run. */
	lastOutput: string | null;
	updateNotes: string | null;
	lastUpdate: OmpLastUpdate | null;
	changelogEntries: readonly ChangelogEntry[];
	changelogLoading: boolean;
	changelogError: string | null;
	preflight: OmpPreflightReport | null;
	preflightLoading: boolean;
	updateStage: OmpUpdateStageEvent | null;
	selfTest: OmpSelfTestReport | null;
	selfTestRunning: boolean;
	rolledBack: boolean;
	loadChangelog: (force?: boolean) => Promise<void>;
	loadInfo: () => Promise<void>;
	/** Manual check; toasts on failure when `silent` is false. */
	check: (silent?: boolean) => Promise<void>;
	/** App startup hook: loads versions and auto-checks when the configured interval has elapsed. */
	checkOnStartup: () => Promise<void>;
	runPreflight: (currentVersion?: string, targetVersion?: string) => Promise<void>;
	runSelfTest: () => Promise<void>;
	runUpdate: (force?: boolean) => Promise<void>;
}

function storedLastCheck(): number | null {
	const n = Number(localStorage.getItem(LAST_CHECK_KEY));
	return Number.isFinite(n) && n > 0 ? n : null;
}

/** Bare version from `omp --version` output like "omp/18.4.4" or "18.4.4". */
export function ompVersionLabel(info: OmpInfo | null, status: OmpUpdateStatus | null): string | null {
	return (status?.current ?? info?.version)?.trim().replace(/^omp[/\s]+/i, "").replace(/^v/i, "") || null;
}

/** Share the manual confirmation and normal (non-forced) update path. */
export async function confirmOmpUpdate() {
	const { status, updating } = useOmpUpdate.getState();
	if (updating || !status?.updateAvailable) return;
	const target = status.latest ? tNow("settingsSections.about.updateTargetVersion", { version: status.latest }) : tNow("settingsSections.about.updateTargetLatest");
	const ok = await confirmDialog(tNow("settingsSections.about.updateConfirm", { target }), {
		okLabel: tNow("settingsSections.about.updateButton", { target }),
	});
	const current = useOmpUpdate.getState();
	if (ok && current.status?.updateAvailable && current.status.latest === status.latest && !current.updating) await current.runUpdate();
}

let startupDone = false;
let checkGeneration = 0;
let preflightGeneration = 0;

export const useOmpUpdate = create<OmpUpdateState>((set, get) => ({
	appVersion: null,
	info: null,
	status: null,
	checking: false,
	updating: false,
	lastCheckedAt: storedLastCheck(),
	error: null,
	lastOutput: null,
	updateNotes: null,
	lastUpdate: storedLastUpdate(),
	changelogEntries: [],
	changelogLoading: false,
	changelogError: null,
	preflight: null,
	preflightLoading: false,
	updateStage: null,
	selfTest: null,
	selfTestRunning: false,
	rolledBack: false,
	loadChangelog: async (force = false) => {
		if (get().changelogLoading) return;
		set({ changelogLoading: true, changelogError: null });
		try {
			set({ changelogEntries: await fetchOmpChangelogEntries({ force }) });
		} catch (e) {
			set({ changelogError: errMsg(e) });
		} finally {
			set({ changelogLoading: false });
		}
	},

	loadInfo: async () => {
		const [app, info] = await Promise.allSettled([getVersion(), ompInfo()]);
		set({
			appVersion: app.status === "fulfilled" ? app.value : get().appVersion,
			info: info.status === "fulfilled" ? info.value : get().info,
		});
		// Prefer the freshly observed binary over a possibly stale check result.
		const current = ompVersionLabel(info.status === "fulfilled" ? info.value : get().info, null);
		if (!current) return;
		const previous = localStorage.getItem(RUNNING_VERSION_KEY);
		localStorage.setItem(RUNNING_VERSION_KEY, current);
		if (previous && compareSemver(current, previous) > 0) {
			const recorded: OmpLastUpdate = { fromVersion: previous, toVersion: current, updatedAt: Date.now() };
			persistLastUpdate(recorded);
			set({ lastUpdate: recorded });
			void fetchOmpChangelogRange(previous, current).then((range) => {
				if (!range || get().lastUpdate !== recorded) return;
				const hydrated = { ...recorded, notes: range.markdown };
				persistLastUpdate(hydrated);
				set({ lastUpdate: hydrated });
			});
		} else if (!get().lastUpdate) set({ lastUpdate: storedLastUpdate() });
	},

	check: async (silent = false) => {
		if (get().checking) return;
		const generation = ++checkGeneration;
		set({ checking: true, error: null });
		try {
			const status = await ompUpdateCheck();
			if (generation !== checkGeneration) return;
			set({ status, lastOutput: status.output, updateNotes: null });
			if (status.updateAvailable && status.latest) {
				const current = status.current ?? ompVersionLabel(get().info, status);
				if (current) void get().runPreflight(current, status.latest);
				void fetchOmpChangelogRange(status.current, status.latest).then(async (range) => {
					if (generation !== checkGeneration || get().status?.latest !== status.latest || !get().status?.updateAvailable) return;
					if (!range) return;
					set({ updateNotes: range.markdown });
					try {
						const entries = await fetchOmpChangelogEntries();
						if (generation === checkGeneration && get().status?.latest === status.latest) set({ changelogEntries: entries });
					} catch { /* The range notes remain useful when the full history is unavailable. */ }
				});
			} else {
				++preflightGeneration;
				set({ preflight: null, preflightLoading: false });
			}
			if (status.updateAvailable && useSettings.getState().settings?.ompAutoUpdate === true && !get().updating) {
				void get().runUpdate();
			}
		} catch (e) {
			if (generation !== checkGeneration) return;
			const msg = errMsg(e);
			set({ error: msg, lastOutput: msg });
			if (!silent) toast.error(tNow("shell.checkOmpUpdateFailed", { error: msg }));
		} finally {
			if (generation === checkGeneration) {
				const now = Date.now();
				localStorage.setItem(LAST_CHECK_KEY, String(now));
				set({ checking: false, lastCheckedAt: now });
			}
		}
	},

	checkOnStartup: async () => {
		if (startupDone) return;
		startupDone = true;
		// Auto-update decision reads useSettings; make sure it is loaded first.
		if (!useSettings.getState().settings) await useSettings.getState().load();
		await get().loadInfo();
		const hours = useSettings.getState().settings?.ompCheckIntervalHours ?? DEFAULT_CHECK_INTERVAL_HOURS;
		if (isCheckDue(storedLastCheck(), hours, Date.now())) await get().check(true);
	},

	runPreflight: async (currentVersion, targetVersion) => {
		const current = currentVersion ?? ompVersionLabel(get().info, get().status);
		const target = targetVersion ?? get().status?.latest ?? null;
		if (!current || !target) return;
		const generation = ++preflightGeneration;
		set({ preflightLoading: true });
		try {
			const report = await ompUpdatePreflight(current, target);
			if (generation === preflightGeneration) set({ preflight: report });
		} catch {
			/* Pre-update GitHub diff is advisory; Gate 2 still verifies locally. */
		} finally {
			if (generation === preflightGeneration) set({ preflightLoading: false });
		}
	},

	runSelfTest: async () => {
		if (get().selfTestRunning) return;
		set({ selfTestRunning: true });
		try {
			const report = await ompEngineSelftest();
			set({ selfTest: report });
			if (report.passed) {
				toast.success(tNow("shell.ompSelfTestPassed"));
			} else if (report.criticalFailure) {
				toast.error(tNow("shell.ompSelfTestCriticalFailed"));
			} else {
				toast.info(tNow("shell.ompSelfTestPassedWithWarnings"));
			}
		} catch (e) {
			toast.error(tNow("shell.ompSelfTestError", { error: errMsg(e) }));
		} finally {
			set({ selfTestRunning: false });
		}
	},

	runUpdate: async (force = false) => {
		if (get().updating) return;
		const fromVersion = ompVersionLabel(get().info, get().status);
		const pendingNotes = get().updateNotes;
		set({ updating: true, error: null, updateStage: null, rolledBack: false });
		let unlisten: (() => void) | null = null;
		try {
			unlisten = await onOmpUpdateStage((stage) => {
				set({ updateStage: stage });
			});
		} catch {
			/* No event bus: the final result still carries selfTest and rolledBack. */
		}
		try {
			const res = await ompUpdateRun(force);
			set({
				lastOutput: res.output,
				selfTest: res.selfTest ?? null,
				rolledBack: res.rolledBack === true,
			});
			if (!res.success) {
				set({ error: res.output });
				toast.error(tNow(res.rolledBack ? "shell.ompUpdateRolledBack" : "shell.ompUpdateFailedInSettings"));
				return;
			}
			// An in-flight pre-update check no longer describes the installed binary.
			++checkGeneration;
			++preflightGeneration;
			set({
				checking: false,
				status: null,
				error: null,
				updateNotes: null,
				preflight: null,
				preflightLoading: false,
				rolledBack: false,
			});
			await get().loadInfo();
			await get().check(true);
			// Supersede any catalog read started by the previous binary without evicting entries.
			await useModelCatalog.getState().refresh([]);
			const ver = ompVersionLabel(get().info, get().status) ?? res.versionAfter ?? tNow("shell.latestVersion");
			if (fromVersion && compareSemver(ver, fromVersion) > 0 && ver !== tNow("shell.latestVersion")) {
				const recorded: OmpLastUpdate = { fromVersion, toVersion: ver, updatedAt: Date.now(), ...(pendingNotes ? { notes: pendingNotes } : {}) };
				localStorage.setItem(RUNNING_VERSION_KEY, ver);
				persistLastUpdate(recorded);
				set({ lastUpdate: recorded });
				if (!pendingNotes) void fetchOmpChangelogRange(fromVersion, ver, { force: true }).then((range) => {
					if (!range || get().lastUpdate !== recorded) return;
					const hydrated = { ...recorded, notes: range.markdown };
					persistLastUpdate(hydrated);
					set({ lastUpdate: hydrated });
				});
			}
			toast.success(tNow("shell.ompUpdatedSuccess", { version: ver }));
			void syncStaleness({ selfUpdate: true, version: ver }).catch(() => {});
		} catch (e) {
			const msg = errMsg(e);
			set({ error: msg, lastOutput: msg });
			toast.error(tNow("shell.ompUpdateFailed", { error: msg }));
		} finally {
			unlisten?.();
			set({ updating: false, updateStage: null });
		}
	},
}));

// omp replaced outside the app (e.g. `omp update` in a terminal): refresh versions, then let the switch proceed.
setExternalUpdateHandler(async (staleCount) => {
	const s = useOmpUpdate.getState();
	if (s.updating) return null; // in-app update in flight; runUpdate syncs with selfUpdate.
	await s.loadInfo();
	await s.check(true);
	void useModelCatalog.getState().refresh([]);
	const st = useOmpUpdate.getState();
	const ver = ompVersionLabel(st.info, st.status);
	if (staleCount > 0) toast.info(tNow("shell.ompExternalUpdateNotice", { version: ver ?? tNow("shell.newVersion") }));
	return ver;
});

/**
 * App-lifetime watcher: syncs omp session staleness now, on window focus and
 * every minute, so sessions follow omp binary replacements. Returns a disposer.
 */
export function watchOmpStaleness(): () => void {
	const sync = () => void syncStaleness().catch(() => {});
	sync();
	window.addEventListener("focus", sync);
	const timer = setInterval(sync, STALENESS_POLL_MS);
	return () => {
		window.removeEventListener("focus", sync);
		clearInterval(timer);
	};
}

/** App-lifetime watcher: every minute, runs a silent check once the configured interval has elapsed. Returns a disposer. */
export function watchOmpUpdateChecks(): () => void {
	const timer = setInterval(() => {
		const s = useOmpUpdate.getState();
		if (s.checking) return;
		const hours = useSettings.getState().settings?.ompCheckIntervalHours ?? DEFAULT_CHECK_INTERVAL_HOURS;
		if (isCheckDue(s.lastCheckedAt, hours, Date.now())) void s.check(true);
	}, UPDATE_CHECK_TICK_MS);
	return () => clearInterval(timer);
}
