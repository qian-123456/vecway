/** App (Vecway) update state powered by @tauri-apps/plugin-updater and GitHub Releases. */
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { create } from "zustand";
import bundledChangelogRaw from "../../CHANGELOG.md?raw";
import {
	type ChangelogEntry,
	compareSemver,
	extractReleaseNotesBody,
	formatChangelogEntries,
	parseChangelog,
	selectChangelogRange,
} from "../lib/changelog";
import { confirmDialog, errMsg } from "../lib/dialogs";
import { appRelaunch, appUpdatePrepare, appUpdateRelease } from "../lib/ipc";
import { toast } from "../lib/toast";
import { tNow } from "./language";

const APP_UPDATE_LAST_CHECK_KEY = "ompws:app-update-last-check";
const APP_UPDATE_AUTO_CHECK_KEY = "ompws:app-update-auto-check";
const APP_UPDATE_INTERVAL_KEY = "ompws:app-update-check-interval-hours";
const APP_UPDATE_SEEN_KEY = "ompws:app-update-seen-version";
const APP_UPDATE_RUNNING_VERSION_KEY = "ompws:app-update-running-version";
const APP_UPDATE_PENDING_KEY = "ompws:app-update-pending";
const APP_UPDATE_LAST_CHANGE_KEY = "ompws:app-update-last-change";
const REMOTE_CHANGELOG_BASE_URL = "https://raw.githubusercontent.com/qian-123456/vecway";
const REMOTE_CHANGELOG_TIMEOUT_MS = 3500;

export const BUNDLED_CHANGELOG_ENTRIES: readonly ChangelogEntry[] = parseChangelog(bundledChangelogRaw);
const DEFAULT_APP_CHECK_INTERVAL_HOURS = 24;
const UPDATE_CHECK_TICK_MS = 60 * 1000;
export interface AppUpdateInfo {
	version: string;
	currentVersion: string;
	date?: string;
	notes?: string;
}

export interface AppLastUpdate {
	fromVersion: string;
	toVersion: string;
	updatedAt: number;
	notes?: string;
}

interface PendingUpdateRecord {
	fromVersion: string;
	toVersion: string;
	notes?: string;
}

export interface AppDownloadProgress {
	downloaded: number;
	total: number;
	percent: number;
}

interface AppUpdateState {
	appVersion: string | null;
	updateInfo: AppUpdateInfo | null;
	checking: boolean;
	downloading: boolean;
	downloadProgress: AppDownloadProgress | null;
	readyToRestart: boolean;
	restarting: boolean;
	cancelWait: (() => void) | null;
	lastCheckedAt: number | null;
	error: string | null;
	updateHandle: Update | null;
	lastSeenVersion: string | null;
	markUpdateSeen: () => void;
	lastUpdate: AppLastUpdate | null;

	autoCheck: boolean;
	checkIntervalHours: number;
	setAutoCheck: (enabled: boolean) => void;
	setCheckIntervalHours: (hours: number) => void;
	checkOnStartup: () => Promise<void>;
	loadVersion: () => Promise<void>;
	check: (silent?: boolean) => Promise<void>;
	downloadAndInstall: () => Promise<void>;
	relaunchApp: (source?: "permissions") => Promise<void>;
	dismissUpdate: () => Promise<void>;
}

function storedLastCheck(): number | null {
	if (typeof localStorage === "undefined") return null;
	const n = Number(localStorage.getItem(APP_UPDATE_LAST_CHECK_KEY));
	return Number.isFinite(n) && n > 0 ? n : null;
}
function storedAutoCheck(): boolean {
	if (typeof localStorage === "undefined") return true;
	const val = localStorage.getItem(APP_UPDATE_AUTO_CHECK_KEY);
	return val === null ? true : val === "true";
}

function storedIntervalHours(): number {
	if (typeof localStorage === "undefined") return DEFAULT_APP_CHECK_INTERVAL_HOURS;
	const n = Number(localStorage.getItem(APP_UPDATE_INTERVAL_KEY));
	return Number.isFinite(n) && n >= 1 && n <= 720 ? n : DEFAULT_APP_CHECK_INTERVAL_HOURS;
}
function storedSeenVersion(): string | null {
	if (typeof localStorage === "undefined") return null;
	return localStorage.getItem(APP_UPDATE_SEEN_KEY);
}

function storedLastUpdate(): AppLastUpdate | null {
	if (typeof localStorage === "undefined") return null;
	try {
		const raw = localStorage.getItem(APP_UPDATE_LAST_CHANGE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<AppLastUpdate>;
		if (typeof parsed.fromVersion === "string" && typeof parsed.toVersion === "string" && typeof parsed.updatedAt === "number") {
			return {
				fromVersion: parsed.fromVersion,
				toVersion: parsed.toVersion,
				updatedAt: parsed.updatedAt,
				...(typeof parsed.notes === "string" && parsed.notes ? { notes: parsed.notes } : {}),
			};
		}
	} catch {
		// ignore malformed storage
	}
	return null;
}

function readPendingUpdate(): PendingUpdateRecord | null {
	if (typeof localStorage === "undefined") return null;
	try {
		const raw = localStorage.getItem(APP_UPDATE_PENDING_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<PendingUpdateRecord>;
		if (typeof parsed.fromVersion === "string" && typeof parsed.toVersion === "string") {
			return {
				fromVersion: parsed.fromVersion,
				toVersion: parsed.toVersion,
				...(typeof parsed.notes === "string" && parsed.notes ? { notes: parsed.notes } : {}),
			};
		}
	} catch {
		// ignore malformed storage
	}
	return null;
}

function reconcileVersionTransition(currentVersion: string): AppLastUpdate | undefined {
	if (typeof localStorage === "undefined") return undefined;
	const pending = readPendingUpdate();
	const prevRunning = localStorage.getItem(APP_UPDATE_RUNNING_VERSION_KEY);
	let recorded: AppLastUpdate | undefined;

	if (pending && compareSemver(currentVersion, pending.fromVersion) > 0) {
		recorded = {
			fromVersion: pending.fromVersion,
			toVersion: currentVersion,
			updatedAt: Date.now(),
			...(pending.notes ? { notes: pending.notes } : {}),
		};
	} else if (prevRunning && compareSemver(currentVersion, prevRunning) > 0) {
		recorded = {
			fromVersion: prevRunning,
			toVersion: currentVersion,
			updatedAt: Date.now(),
		};
	}

	if (recorded) {
		localStorage.setItem(APP_UPDATE_LAST_CHANGE_KEY, JSON.stringify(recorded));
		localStorage.removeItem(APP_UPDATE_PENDING_KEY);
	} else if (pending && compareSemver(currentVersion, pending.toVersion) >= 0) {
		localStorage.removeItem(APP_UPDATE_PENDING_KEY);
	}

	localStorage.setItem(APP_UPDATE_RUNNING_VERSION_KEY, currentVersion);
	return recorded;
}

async function fetchRemoteChangelogRange(fromVersion: string, toVersion: string): Promise<string | null> {
	if (typeof fetch !== "function") return null;
	const tag = `v${toVersion.trim().replace(/^v/i, "")}`;
	const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
	const timer = controller ? setTimeout(() => controller.abort(), REMOTE_CHANGELOG_TIMEOUT_MS) : undefined;
	try {
		const res = await fetch(`${REMOTE_CHANGELOG_BASE_URL}/${encodeURIComponent(tag)}/CHANGELOG.md`, {
			signal: controller?.signal,
		});
		if (!res.ok) return null;
		const text = await res.text();
		const range = selectChangelogRange(parseChangelog(text), fromVersion, toVersion);
		return range.length > 0 ? formatChangelogEntries(range) : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
/** The backend holds the task gate only on success. Never hold it while asking or waiting. */
async function prepareUpdate(relaunch: boolean): Promise<boolean> {
	let status = await appUpdatePrepare(relaunch);
	if (status.blocked) {
		const action = tNow(relaunch ? "settingsSections.about.appWaitRestart" : "settingsSections.about.appWaitInstall");
		if (!await confirmDialog(tNow("settingsSections.about.appTasksBlocked"), {
			title: tNow(relaunch ? "settingsSections.about.appRestartNow" : "settingsSections.about.appDownloadAndInstall"),
			okLabel: action,
		})) return false;
		let cancelled = false;
		let wake: (() => void) | undefined;
		useAppUpdate.setState({ cancelWait: () => { cancelled = true; wake?.(); } });
		try {
			while (!cancelled) {
				status = await appUpdatePrepare(relaunch);
				if (!status.blocked) {
					if (cancelled) await appUpdateRelease();
					break;
				}
				if (cancelled) break;
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 5000);
					wake = () => { clearTimeout(timer); resolve(); };
				});
			}
		} finally {
			useAppUpdate.setState({ cancelWait: null });
		}
		if (cancelled) return false;
	}
	if (status.sessionIds.length) toast.info(tNow("settingsSections.about.appTaskWarning"));
	return true;
}

export const useAppUpdate = create<AppUpdateState>((set, get) => ({
	appVersion: null,
	updateInfo: null,
	checking: false,
	downloading: false,
	downloadProgress: null,
	readyToRestart: false,
	restarting: false,
	cancelWait: null,
	lastCheckedAt: storedLastCheck(),
	error: null,
	updateHandle: null,
	autoCheck: storedAutoCheck(),
	checkIntervalHours: storedIntervalHours(),
	lastSeenVersion: storedSeenVersion(),
	lastUpdate: storedLastUpdate(),
	markUpdateSeen: () => {
		const version = get().updateInfo?.version;
		if (!version) return;
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(APP_UPDATE_SEEN_KEY, version);
		}
		set({ lastSeenVersion: version });
	},
	setAutoCheck: (enabled: boolean) => {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(APP_UPDATE_AUTO_CHECK_KEY, String(enabled));
		}
		set({ autoCheck: enabled });
	},
	setCheckIntervalHours: (hours: number) => {
		const rounded = Math.round(hours);
		const clamped = Number.isFinite(rounded) && rounded > 0 ? Math.min(720, Math.max(1, rounded)) : DEFAULT_APP_CHECK_INTERVAL_HOURS;
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(APP_UPDATE_INTERVAL_KEY, String(clamped));
		}
		set({ checkIntervalHours: clamped });
	},
	checkOnStartup: async () => {
		await get().loadVersion();
		const { autoCheck, checkIntervalHours, check } = get();
		if (!autoCheck) return;
		const last = storedLastCheck();
		const now = Date.now();
		const due = last === null || now < last || now - last >= checkIntervalHours * 3600 * 1000;
		if (due) await check(true);
	},

	loadVersion: async () => {
		try {
			const version = await getVersion();
			const recorded = reconcileVersionTransition(version);
			set((prev) => ({
				appVersion: version,
				lastUpdate: recorded ?? prev.lastUpdate ?? storedLastUpdate(),
			}));
		} catch {
			// In web or tests without Tauri runtime
		}
	},

	check: async (silent = false) => {
		if (get().checking || get().downloading || get().readyToRestart || get().restarting) return;
		set({ checking: true, error: null });
		try {
			await get().loadVersion();
			const update = await check();
			if (update) {
				const fallbackNotes = update.body ? extractReleaseNotesBody(update.body) : undefined;
				const info: AppUpdateInfo = {
					version: update.version,
					currentVersion: update.currentVersion,
					date: update.date,
					notes: fallbackNotes,
				};
				set({
					updateInfo: info,
					updateHandle: update,
					readyToRestart: false,
				});
				void fetchRemoteChangelogRange(update.currentVersion, update.version).then((combined) => {
					if (!combined) return;
					set((prev) =>
						prev.updateInfo?.version === update.version
							? { updateInfo: { ...prev.updateInfo, notes: combined } }
							: prev,
					);
				});
				if (!silent) {
					toast.info(tNow("settingsSections.about.appUpdateAvailable", { version: update.version }));
				}
			} else {
				set({ updateInfo: null, updateHandle: null });
				if (!silent) {
					toast.success(tNow("settingsSections.about.appAlreadyLatest"));
				}
			}
		} catch (e) {
			const msg = errMsg(e);
			set({ error: msg });
			if (!silent) {
				toast.error(tNow("settingsSections.about.appCheckFailed") + `: ${msg}`);
			}
		} finally {
			const now = Date.now();
			if (typeof localStorage !== "undefined") {
				localStorage.setItem(APP_UPDATE_LAST_CHECK_KEY, String(now));
			}
			set({ checking: false, lastCheckedAt: now });
		}
	},

	downloadAndInstall: async () => {
		const update = get().updateHandle;
		if (!update || get().checking || get().downloading || get().readyToRestart || get().restarting) return;

		set({ downloading: true, downloadProgress: null, error: null, readyToRestart: false });
		let total = 0;
		let downloaded = 0;

		try {
			if (!await prepareUpdate(false)) {
				set({ downloading: false });
				return;
			}
			const onProgress: Parameters<Update["downloadAndInstall"]>[0] = (event) => {
				if (event.event === "Started") {
					total = event.data.contentLength ?? 0;
					set({
						downloadProgress: {
							downloaded: 0,
							total,
							percent: 0,
						},
					});
				} else if (event.event === "Progress") {
					downloaded += event.data.chunkLength;
					const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
					set({
						downloadProgress: {
							downloaded,
							total,
							percent,
						},
					});
				} else if (event.event === "Finished") {
					// Finished covers the download only; verification and installation still follow.
					set({
						downloadProgress: {
							downloaded: total,
							total,
							percent: 100,
						},
					});
				}
			};
			try {
				await update.downloadAndInstall(onProgress);
				set({ readyToRestart: true });
			} finally {
				await appUpdateRelease();
			}
			const info = get().updateInfo;
			const fromVersion = info?.currentVersion ?? get().appVersion;
			if (typeof localStorage !== "undefined" && fromVersion && info?.version) {
				const pending: PendingUpdateRecord = {
					fromVersion,
					toVersion: info.version,
					...(info.notes ? { notes: info.notes } : {}),
				};
				localStorage.setItem(APP_UPDATE_PENDING_KEY, JSON.stringify(pending));
			}
			set({ downloading: false });
			toast.success(tNow("settingsSections.about.appReadyToRestart"));
		} catch (e) {
			const msg = errMsg(e);
			set({ downloading: false, error: msg });
			toast.error(msg);
		}
	},

	relaunchApp: async (source) => {
		if ((!get().readyToRestart && source !== "permissions") || get().downloading || get().restarting) return;
		set({ restarting: true, error: null });
		try {
			if (!await prepareUpdate(true)) {
				set({ restarting: false });
				return;
			}
			try {
				await appRelaunch();
			} catch (error) {
				await appUpdateRelease();
				throw error;
			}
		} catch (e) {
			const msg = errMsg(e);
			set({ restarting: false, error: msg });
			toast.error(msg);
		}
	},

	dismissUpdate: async () => {
		if (get().downloading || get().readyToRestart || get().restarting) return;
		const handle = get().updateHandle;
		if (handle) {
			try {
				await handle.close();
			} catch {
				// ignore
			}
		}
		set({ updateInfo: null, updateHandle: null, downloadProgress: null, readyToRestart: false });
	},
}));

/** App-lifetime watcher: every minute, runs a silent app check once the configured interval has elapsed. Returns a disposer. */
export function watchAppUpdateChecks(): () => void {
	const timer = setInterval(() => {
		const s = useAppUpdate.getState();
		if (!s.autoCheck || s.checking || s.downloading) return;
		const last = s.lastCheckedAt;
		const now = Date.now();
		const due = last === null || now < last || now - last >= s.checkIntervalHours * 3600 * 1000;
		if (due) void s.check(true);
	}, UPDATE_CHECK_TICK_MS);
	return () => clearInterval(timer);
}
