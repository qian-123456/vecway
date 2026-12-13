import { ChevronDown, ChevronUp, Play, RefreshCw, ShieldCheck, Smartphone, Square } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { InfoTip } from "../../../components/InfoTip";
import { Notice } from "../../../components/Notice";
import { Segmented } from "../../../components/Segmented";
import { confirmDialog, errMsg } from "../../../lib/dialogs";
import { lidControl, type LidConfig, type LidRequest, type LidSnapshot } from "../../../lib/ipc";
import { useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { Switch } from "../Switch";
import { Button, INPUT_CLASS, SectionHeader, SettingRow, SettingsCard } from "../ui";
import { LidAppAdvisor } from "./LidAppAdvisor";

const INPUT = `${INPUT_CLASS} w-full max-w-[20rem] disabled:opacity-60`;
const WRAP_MESSAGE = "whitespace-pre-wrap [overflow-wrap:anywhere]";
const POWER_OPTIONS = ["lock", "mute", "lowPower"] as const;
const NETWORK_OPTIONS = ["failover", "autoReturn", "notify", "bluetooth"] as const;
type Action = LidRequest["action"];
const REHEARSAL_SECONDS = 300;
type AppAction = "default" | "pause" | "keep";

function setAppAction(config: LidConfig, id: string, action: AppAction): LidConfig {
	const key = id.toLowerCase();
	const pause = config.pause.filter((entry) => entry.toLowerCase() !== key);
	const keep = config.keep.filter((entry) => entry.toLowerCase() !== key);
	if (action === "pause") pause.push(id);
	if (action === "keep") keep.push(id);
	return { ...config, pause, keep };
}

type LidApp = LidSnapshot["apps"][number];

// Match the native bundle-ID comparison; prefer automatic protection over a manual rule.
function protectionRank(app: LidApp) {
	if (!app.protected) return 0;
	switch (app.reason) {
		case "Kept by your allowlist": return 1;
		case "Agent, terminal, or network service": return 3;
		default: return 2;
	}
}

function detectedApps(entries: LidSnapshot["apps"]) {
	const unique = new Map<string, LidApp>();
	for (const app of entries) {
		const key = app.id.toLowerCase();
		const previous = unique.get(key);
		if (!previous || protectionRank(app) > protectionRank(previous)) unique.set(key, app);
	}
	return [...unique.values()];
}

export function LidModeSection() {
	const { t, locale } = useT();
	const [snapshot, setSnapshot] = useState<LidSnapshot | null>(null);
	const [draft, setDraft] = useState<LidConfig | null>(null);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState<Action | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<{ action: Action; message: string } | null>(null);
	const [statusError, setStatusError] = useState<string | null>(null);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const detailsId = useId();
	const [refreshUntil, setRefreshUntil] = useState(0);
	const actionVersion = useRef(0);
	const running = Boolean(snapshot?.active || snapshot?.drill);
	const hasSnapshot = snapshot !== null;

	useEffect(() => {
		if (busy) return;
		let mounted = true;
		let reading = false;
		const refresh = async () => {
			if (reading) return;
			const version = actionVersion.current;
			reading = true;
			try {
				const next = await lidControl({ action: "status" });
				if (mounted && version === actionVersion.current) {
					setSnapshot(next);
					setStatusError(null);
				}
			} catch (e) {
				if (mounted && version === actionVersion.current) setStatusError(errMsg(e));
			} finally {
				reading = false;
			}
		};
		// Mutations already return a snapshot; read again only for live or asynchronous changes.
		const timer = running || refreshUntil > Date.now() ? window.setInterval(() => {
			if (running || refreshUntil > Date.now()) {
				if (!document.hidden) void refresh();
			} else window.clearInterval(timer);
		}, 2000) : undefined;
		if (!hasSnapshot) void refresh();
		window.addEventListener("focus", refresh);
		return () => {
			mounted = false;
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
		};
	}, [busy, hasSnapshot, refreshUntil, running]);

	const run = async (request: LidRequest, onSuccess?: (next: LidSnapshot) => void) => {
		actionVersion.current++;
		setBusy(request.action);
		setError(null);
		try {
			const next = await lidControl(request);
			setSnapshot(next);
			setStatusError(null);
			if (["check", "hotspot", "restore", "location", "stop"].includes(request.action)) {
				// Network changes and the macOS location prompt can complete after the reply.
				setRefreshUntil(Date.now() + 12_000);
			}
			onSuccess?.(next);
		} catch (e) {
			setError({ action: request.action, message: errMsg(e) });
		} finally {
			setBusy(null);
		}
	};
	const invoke = (action: Exclude<Action, "save">) => void run({ action });
	const header = <SectionHeader title={t("settings.nav.lidMode")} description={t("lidMode.description")} />;
	if (!snapshot) return (
		<div className="space-y-4">
			{header}
			{statusError || error ? (
				<Notice tone="danger" title={t("lidMode.readError")} action={<Button loading={busy === "status"} onClick={() => invoke("status")}>{t("lidMode.retryStatus")}</Button>}>
					<p className={WRAP_MESSAGE}>{error?.message ?? statusError}</p>
				</Notice>
			) : <p role="status" className="text-xs text-[var(--text-muted)]">{t("lidMode.loading")}</p>}
		</div>
	);
	const config = draft ?? snapshot.config;
	const locked = busy !== null || running;
	const dirty = password !== "" || (draft !== null && JSON.stringify(draft) !== JSON.stringify(snapshot.config));
	const patch = (change: Partial<LidConfig>) => setDraft({ ...config, ...change });
	const thermalRisk = snapshot.thermal === "serious" || snapshot.thermal === "critical";
	const apps = detectedApps(snapshot.apps);
	const rules = new Map<string, { id: string; action: "keep" | "pause" }>();
	for (const id of config.pause) rules.set(id.toLowerCase(), { id, action: "pause" });
	for (const id of config.keep) rules.set(id.toLowerCase(), { id, action: "keep" });
	const followMode = t(config.aggressive ? "lidMode.followModePause" : "lidMode.followModeKeep");
	const appRow = (id: string, name: string, app?: LidApp) => {
		const key = id.toLowerCase();
		const action = rules.get(key)?.action ?? "default";
		const automatic = !!app && protectionRank(app) >= 2;
		const reason = automatic
			? t(app.reason === "System or background application" ? "lidMode.protectedSystem"
				: app.reason === "Agent, terminal, or network service" ? "lidMode.protectedService" : "lidMode.protectedFallback")
			: action === "keep" ? t("lidMode.protectedManual") : undefined;
		return (
			<SettingRow key={key} label={<span className="[overflow-wrap:anywhere]">{name}</span>}
				infoTip={name !== id ? t("lidMode.appBundleId", { name, id }) : undefined}
				description={(!app || reason) && (
					<>
						{!app && <div>{t("lidMode.appNotRunning")}</div>}
						{reason && <div>{reason}</div>}
						{automatic && action === "pause" && <div>{t("lidMode.protectedPauseIgnored")}</div>}
					</>
				)}
				control={automatic && action === "default" ? (
					<span className="text-xs text-[var(--text-muted)]">{t("lidMode.autoProtected")}</span>
				) : (
					<select aria-label={name} className={`${INPUT_CLASS} max-w-full disabled:opacity-60`} disabled={locked}
						value={action} onChange={(e) => setDraft(setAppAction(config, id, e.currentTarget.value as AppAction))}>
						<option value="default">{automatic ? t("lidMode.clearAppRule") : followMode}</option>
						{(!automatic || action === "keep") && <option value="keep">{t("lidMode.keepApp")}</option>}
						{(!automatic || action === "pause") && <option value="pause" disabled={automatic}>{t("lidMode.pauseApp")}</option>}
					</select>
				)} />
		);
	};
	const serviceRows = [];
	const systemRows = [];
	const editableRows = [];
	const runningIds = new Set<string>();
	for (const app of apps) {
		runningIds.add(app.id.toLowerCase());
		const row = appRow(app.id, app.name, app);
		if (app.protected && app.reason === "System or background application") systemRows.push(row);
		else if (protectionRank(app) >= 2) serviceRows.push(row);
		else editableRows.push(row);
	}
	for (const [key, { id }] of rules) {
		if (!runningIds.has(key)) editableRows.push(appRow(id, id));
	}
	const rehearse = async () => {
		setConfirming(true);
		try {
			const agreed = await confirmDialog(t("lidMode.rehearseConfirm"), { title: t("lidMode.rehearse"), okLabel: t("lidMode.beginRehearsal") });
			if (agreed) await run({ action: "rehearse" });
		} finally {
			setConfirming(false);
		}
	};
	const savedHotspot = snapshot.hotspotSaved && config.hotspot.trim() === snapshot.config.hotspot;
	const phoneReached = snapshot.drill && snapshot.until > 0 &&
		Math.max(snapshot.lastLan, snapshot.lastBle) >= snapshot.until - REHEARSAL_SECONDS;
	const actionButton = (action: Exclude<Action, "save">, label: string, disabled = false) => (
		<Button disabled={busy !== null || disabled} loading={busy === action} onClick={() => invoke(action)}>{t(label)}</Button>
	);
	const formatTime = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit", second: "2-digit" });
	const lastSeen = (seconds: number) => seconds ? t("lidMode.reachedAt", { time: formatTime(seconds) }) : t("lidMode.notTested");
	const toggle = (key: (typeof POWER_OPTIONS)[number] | (typeof NETWORK_OPTIONS)[number] | "aggressive") => (
		<SettingRow key={key} label={t(`lidMode.${key}`)} description={key === "aggressive" ? t("lidMode.aggressiveDesc") : undefined}
			control={<Switch checked={config[key]} disabled={locked} ariaLabel={t(`lidMode.${key}`)} onChange={(v) => patch({ [key]: v })} />} />
	);
	const networkState = snapshot.online === null ? "notTested" : snapshot.online ? "available" : "unavailable";
	const heat = ["nominal", "fair", "serious", "critical"].includes(snapshot.thermal) ? snapshot.thermal : "unknown";
	const modeHelp = `${snapshot.authorized ? "" : `${t("lidMode.permissionScope")}\n\n`}${t("lidMode.recovery")}\n\n${t("lidMode.safety")}`;

	return (
		<div className="space-y-5">
			{header}
			<SettingsCard>
				<SettingRow
					label={<span className="inline-flex flex-wrap items-center gap-x-1.5">
						<span role="status">{t(snapshot.drill ? "lidMode.drillActive" : snapshot.active ? "lidMode.running" : "lidMode.stopped")}</span>
						<InfoTip label={t("lidMode.modeHelp")} text={modeHelp} />
					</span>}
					description={running ? (
						<>
							<div aria-live="polite">{t(snapshot.closed ? "lidMode.closed" : "lidMode.open")}</div>
							<div>{snapshot.until > 0 ? t("lidMode.endsAt", { time: formatTime(snapshot.until) }) : t("lidMode.noDeadline")}</div>
						</>
					) : !snapshot.authorized ? t("lidMode.notAuthorized") : undefined}
					control={running ? (
						<Button icon={Square} disabled={busy !== null} loading={busy === "stop"} onClick={() => invoke("stop")}>{t(snapshot.drill ? "lidMode.endRehearsal" : "lidMode.stop")}</Button>
					) : snapshot.authorized ? (
						<Button icon={Play} variant="primary" disabled={busy !== null || dirty || thermalRisk} loading={busy === "start"} onClick={() => invoke("start")}>{t("lidMode.start")}</Button>
					) : (
						<Button icon={ShieldCheck} variant="primary" disabled={busy !== null} loading={busy === "authorize"} onClick={() => invoke("authorize")}>{t("lidMode.authorize")}</Button>
					)}
				/>
			</SettingsCard>
			{snapshot.note && <p role="status" className={`px-1 text-xs text-[var(--text-muted)] ${WRAP_MESSAGE}`}>{snapshot.note}</p>}
			{thermalRisk && <Notice tone={snapshot.thermal === "critical" ? "danger" : "warning"} title={t(`lidMode.thermal.${heat}`)}>{t("lidMode.thermalWarning")}</Notice>}
			{statusError && <Notice tone="warning" title={t("lidMode.readError")}><p className={WRAP_MESSAGE}>{statusError}</p></Notice>}
			{error && error.action !== "save" && (
				<Notice tone="danger" title={t(error.action === "stop" && snapshot.drill ? "lidMode.error.endTest" : `lidMode.error.${error.action}`)}>
					<p className={WRAP_MESSAGE}>{error.message}</p>
				</Notice>
			)}

			<SettingsCard title={t("lidMode.phoneTitle")}>
				<SettingRow label={t("lidMode.quickCheck")} description={t("lidMode.quickCheckDesc")} control={(
					<>
						<Button icon={RefreshCw} disabled={busy !== null} loading={busy === "check"} onClick={() => {
							setDetailsOpen(true);
							invoke("check");
						}}>{t("lidMode.check")}</Button>
						<Button variant="ghost" icon={detailsOpen ? ChevronUp : ChevronDown} aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen((open) => !open)}>
							{t(detailsOpen ? "lidMode.hideCheckDetails" : "lidMode.showCheckDetails")}
						</Button>
					</>
				)}>
					{snapshot.networkNote && <p role="status" className={`text-xs text-[var(--text-muted)] ${WRAP_MESSAGE}`}>{snapshot.networkNote}</p>}
				</SettingRow>
				<div id={detailsId} hidden={!detailsOpen} className="divide-y divide-[var(--border-divider)]">
					{detailsOpen && [
						["network", snapshot.ssid || t(snapshot.location ? "lidMode.noWifi" : "lidMode.noLocation")],
						["internet", t(`lidMode.${networkState}`)],
						["lan", lastSeen(snapshot.lastLan)],
						["ble", lastSeen(snapshot.lastBle)],
						["bleStatus", t(snapshot.bluetoothReady ? "lidMode.ready" : snapshot.config.bluetooth ? "lidMode.notReady" : "lidMode.disabled")],
						["battery", snapshot.battery < 0 ? t("lidMode.unknown") : `${snapshot.battery}%`],
						["temperature", t(`lidMode.thermal.${heat}`)],
					].map(([key, value]) => (
						<SettingRow key={key} label={<span role="term" id={`${detailsId}-${key}`}>{t(`lidMode.metric.${key}`)}</span>} control={(
							<span role="definition" aria-labelledby={`${detailsId}-${key}`} className="max-w-full text-right text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{value}</span>
						)} />
					))}
				</div>
				<SettingRow
					label={<span className="inline-flex flex-wrap items-center gap-x-1.5">
						{t("lidMode.rehearse")}
						{!snapshot.drill && <InfoTip label={t("lidMode.drillDetails")} text={t("lidMode.drillDescription")} />}
					</span>}
					description={t(snapshot.drill ? "lidMode.drillInstructions" : !snapshot.authorized ? "lidMode.needsAuthorization" : "lidMode.pairFirst")}
					control={!snapshot.drill && (
						<>
							<Button variant="secondary" icon={Smartphone} onClick={() => useUi.getState().openSettings("mobile")}>{t("lidMode.pairPhone")}</Button>
							<Button variant="primary" disabled={busy !== null || confirming || running || dirty || !snapshot.authorized || thermalRisk} loading={busy === "rehearse"} onClick={() => void rehearse()}>{t("lidMode.beginRehearsal")}</Button>
						</>
					)}
				>
					{snapshot.drill && (
						<div role="status" className="space-y-1 text-xs leading-[18px] text-[var(--text-muted)]">
							<p>{t("lidMode.heartbeats", { count: snapshot.ticks })}</p>
							<p className={phoneReached ? "text-[var(--status-success)]" : undefined}>{t(phoneReached ? "lidMode.phoneConfirmed" : "lidMode.phoneWaiting")}</p>
						</div>
					)}
				</SettingRow>
			</SettingsCard>

			<form className="space-y-4" onSubmit={(event) => {
				event.preventDefault();
				if (locked || !dirty) return;
				void run({
					action: "save",
					config: {
						...config,
						minutes: config.mode === "timed" ? config.minutes : snapshot.config.minutes,
						hotspot: config.hotspot.trim(),
						preferred: [...new Set(config.preferred.map((ssid) => ssid.trim()).filter(Boolean))],
					},
					...(password ? { password } : {}),
				}, () => { setDraft(null); setPassword(""); });
			}}>
				<SettingsCard title={t("lidMode.powerTitle")} description={running ? t("lidMode.editAfterStop") : undefined}>
					<SettingRow label={t("lidMode.mode")} description={t(`lidMode.modeDesc.${config.mode}`)} control={(
						<Segmented<LidConfig["mode"]> aria-label={t("lidMode.mode")} value={config.mode} disabled={locked} onChange={(mode) => patch({ mode })} options={[
							{ value: "timed", label: t("lidMode.timed") }, { value: "smart", label: t("lidMode.smart") }, { value: "manual", label: t("lidMode.manual") },
						]} />
					)} />
					{config.mode === "timed" && <SettingRow label={t("lidMode.minutes")} control={(
						<input type="number" min={1} max={1440} required disabled={locked} className={`${INPUT_CLASS} w-24 disabled:opacity-60`}
							aria-label={t("lidMode.minutes")} value={Number.isNaN(config.minutes) ? "" : config.minutes} onChange={(e) => patch({ minutes: e.currentTarget.valueAsNumber })} />
					)} />}
					<SettingRow label={t("lidMode.batteryFloor")} description={t("lidMode.batteryFloorDesc")} control={(
						<input type="number" min={1} max={100} required disabled={locked} className={`${INPUT_CLASS} w-24 disabled:opacity-60`}
							aria-label={t("lidMode.batteryFloor")} value={Number.isNaN(config.batteryFloor) ? "" : config.batteryFloor} onChange={(e) => patch({ batteryFloor: e.currentTarget.valueAsNumber })} />
					)} />
					{POWER_OPTIONS.map(toggle)}
				</SettingsCard>

				<SettingsCard title={t("lidMode.appsTitle")} description={t("lidMode.appsDesc")}>
					{toggle("aggressive")}
					<LidAppAdvisor apps={apps} config={config} />
					{serviceRows}
					{editableRows}
					{systemRows.length > 0 && (
						<details>
							<summary className="cursor-pointer px-4 py-3 text-[13px] font-medium text-[var(--text)]">
								{t("lidMode.systemApps", { count: systemRows.length })}
							</summary>
							<div className="divide-y divide-[var(--border-divider)] border-t border-[var(--border-divider)]">
								{systemRows}
							</div>
						</details>
					)}
					{apps.length === 0 && rules.size === 0 && <SettingRow label={t("lidMode.noApps")} />}
				</SettingsCard>

				<SettingsCard title={t("lidMode.networkTitle")} description={t("lidMode.networkDesc")}>
					{NETWORK_OPTIONS.map(toggle)}
					<SettingRow stacked label={t("lidMode.hotspotName")} control={(
						<input className={INPUT} aria-label={t("lidMode.hotspotName")} value={config.hotspot} disabled={locked} onChange={(e) => patch({ hotspot: e.currentTarget.value })} />
					)} />
					<SettingRow stacked label={t("lidMode.hotspotPassword")} description={t(savedHotspot ? "lidMode.passwordSaved" : "lidMode.passwordDesc")} control={(
						<input type="password" autoComplete="new-password" className={INPUT} aria-label={t("lidMode.hotspotPassword")} value={password} disabled={locked} onChange={(e) => setPassword(e.currentTarget.value)} />
					)} />
					<SettingRow stacked label={t("lidMode.preferred")} description={t("lidMode.preferredDesc")} control={(
						<textarea className={INPUT} rows={3} aria-label={t("lidMode.preferred")} value={config.preferred.join("\n")} disabled={locked}
							onChange={(e) => patch({ preferred: e.currentTarget.value.split("\n") })} />
					)} />
					<SettingRow label={t("lidMode.location")} description={t("lidMode.locationDesc")} control={snapshot.location
						? <span className="text-xs text-[var(--text-muted)]">{t("lidMode.authorized")}</span>
						: actionButton("location", "lidMode.grantLocation")} />
					<SettingRow label={t("lidMode.networkActions")} description={t("lidMode.networkActionsDesc")} control={(
						<>
							{actionButton("hotspot", "lidMode.tryHotspot", !snapshot.config.hotspot)}
							{actionButton("restore", "lidMode.restore")}
						</>
					)} />
				</SettingsCard>

				{(dirty || error?.action === "save") && (
					<div className="sticky -bottom-1 z-10 rounded-xl hairline bg-[var(--bg-panel)] p-3 shadow-apple-card">
						{error?.action === "save" && <div className="mb-2"><Notice tone="danger" title={t("lidMode.error.save")}><p className={WRAP_MESSAGE}>{error.message}</p></Notice></div>}
						{dirty && <div className="flex flex-wrap items-center justify-between gap-2">
							<span className="text-xs text-[var(--text-muted)]">{t(running ? "lidMode.editAfterStop" : "lidMode.unsaved")}</span>
							<div className="flex flex-wrap gap-2">
								<Button variant="secondary" disabled={busy !== null} onClick={() => { setDraft(null); setPassword(""); setError(null); }}>{t("lidMode.discard")}</Button>
								<Button type="submit" variant="primary" disabled={locked} loading={busy === "save"}>{t("common.save")}</Button>
							</div>
						</div>}
					</div>
				)}
			</form>
			{snapshot.authorized && <SettingsCard>
				<SettingRow label={t("lidMode.permissionTitle")} control={(
					<Button variant="secondary" disabled={locked} loading={busy === "revoke"} onClick={() => invoke("revoke")}>{t("lidMode.revoke")}</Button>
				)} />
			</SettingsCard>}
		</div>
	);
}
