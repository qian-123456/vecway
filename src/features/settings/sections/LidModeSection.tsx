import { ChevronDown, Laptop, Play, RefreshCw, ShieldCheck, Square } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Notice } from "../../../components/Notice";
import { Segmented } from "../../../components/Segmented";
import { confirmDialog, errMsg } from "../../../lib/dialogs";
import { lidControl, type LidConfig, type LidRequest, type LidSnapshot } from "../../../lib/ipc";
import { useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { Switch } from "../Switch";
import { Button, Chip, INPUT_CLASS, SectionHeader, SettingRow, SettingsCard } from "../ui";

const INPUT = `${INPUT_CLASS} w-full max-w-[20rem] disabled:opacity-60`;
const POWER_OPTIONS = ["lock", "mute", "lowPower"] as const;
const NETWORK_OPTIONS = ["failover", "autoReturn", "notify", "bluetooth"] as const;
type Action = LidRequest["action"];
const REHEARSAL_SECONDS = 300;
type AppAction = "default" | "pause" | "keep";

function setAppAction(config: LidConfig, ids: string[], action: AppAction): LidConfig {
	const selected = new Set(ids);
	const pause = config.pause.filter((id) => !selected.has(id));
	const keep = config.keep.filter((id) => !selected.has(id));
	if (action === "pause") pause.push(...ids);
	if (action === "keep") keep.push(...ids);
	return { ...config, pause, keep };
}

function Disclosure({ title, description, children }: { title: string; description: string; children: ReactNode }) {
	return (
		<details className="group rounded-xl hairline bg-[var(--bg-panel)]">
			<summary className="flex cursor-pointer list-none items-center gap-3 rounded-xl px-4 py-3 [&::-webkit-details-marker]:hidden">
				<span className="min-w-0 flex-1">
					<span className="block text-[13px] font-medium text-[var(--text)]">{title}</span>
					<span className="block text-xs leading-5 text-[var(--text-muted)]">{description}</span>
				</span>
				<ChevronDown className="size-4 shrink-0 text-[var(--text-muted)] group-open:rotate-180" aria-hidden />
			</summary>
			<div className="space-y-3 px-3 pb-3">{children}</div>
		</details>
	);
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
				<Notice tone="danger" title={t("lidMode.readError")} action={<Button loading={busy === "status"} onClick={() => invoke("status")}>{t("common.retry")}</Button>}>
					<span className="break-words">{error?.message ?? statusError}</span>
				</Notice>
			) : <p role="status" className="text-xs text-[var(--text-muted)]">{t("lidMode.loading")}</p>}
		</div>
	);
	const config = draft ?? snapshot.config;
	const locked = busy !== null || running;
	const dirty = password !== "" || (draft !== null && JSON.stringify(draft) !== JSON.stringify(snapshot.config));
	const patch = (change: Partial<LidConfig>) => setDraft({ ...config, ...change });
	const thermalRisk = snapshot.thermal === "serious" || snapshot.thermal === "critical";
	const { apps: detected } = snapshot;
	const protectedIds = detected.filter((app) => app.protected && (!config.keep.includes(app.id) || config.pause.includes(app.id))).map((app) => app.id);
	const detectedIds = new Set(detected.map((app) => app.id));
	const apps = [...detected];
	for (const id of new Set([...config.keep, ...config.pause])) {
		if (!detectedIds.has(id)) apps.push({ id, name: id, protected: false, reason: "" });
	}
	const keepDetectedApps = () => {
		void run({ action: "save", config: setAppAction(snapshot.config, protectedIds, "keep") }, () => {
			setDraft((current) => current && setAppAction(current, protectedIds, "keep"));
		});
	};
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

	return (
		<div className="space-y-5">
			{header}
			<section className="space-y-3 rounded-2xl hairline bg-[var(--bg-panel)] p-4 shadow-apple-card">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex min-w-0 flex-1 items-start gap-3" role="status">
						<span className="grid size-9 shrink-0 place-items-center rounded-lg bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]"><Laptop className="size-5" aria-hidden /></span>
						<div className="min-w-0 space-y-1">
							<div className="flex flex-wrap items-center gap-2">
								<h3 className="text-sm font-semibold text-[var(--text)]">{t(snapshot.drill ? "lidMode.drillActive" : snapshot.active ? "lidMode.running" : "lidMode.stopped")}</h3>
								<Chip tone={running ? "accent" : snapshot.authorized ? "success" : "neutral"}>{t(running ? snapshot.closed ? "lidMode.closed" : "lidMode.open" : snapshot.authorized ? "lidMode.authorized" : "lidMode.notAuthorized")}</Chip>
							</div>
							<p className="text-xs leading-5 text-[var(--text-muted)]">
								{running ? (snapshot.until > 0 ? t("lidMode.endsAt", { time: formatTime(snapshot.until) }) : t("lidMode.noDeadline")) : t("lidMode.idleDescription")}
							</p>
						</div>
					</div>
					<div className="flex flex-wrap gap-2">
						{running ? (
							<Button icon={Square} disabled={busy !== null} loading={busy === "stop"} onClick={() => invoke("stop")}>{t(snapshot.drill ? "lidMode.endRehearsal" : "lidMode.stop")}</Button>
						) : snapshot.authorized ? (
							<Button icon={Play} variant="primary" disabled={busy !== null || dirty || thermalRisk} loading={busy === "start"} onClick={() => invoke("start")}>{t("lidMode.start")}</Button>
						) : (
							<Button icon={ShieldCheck} variant="primary" disabled={busy !== null} loading={busy === "authorize"} onClick={() => invoke("authorize")}>{t("lidMode.authorize")}</Button>
						)}
					</div>
				</div>
				{!snapshot.authorized && <p className="text-xs leading-5 text-[var(--text-muted)]">{t("lidMode.permissionScope")}</p>}
				{!running && <p className="text-xs leading-5 text-[var(--text-muted)]">{t("lidMode.safety")}</p>}
				{snapshot.note && <p className="break-words text-xs leading-5 text-[var(--text-muted)]">{snapshot.note}</p>}
			</section>
			{thermalRisk && <Notice tone={snapshot.thermal === "critical" ? "danger" : "warning"} title={t(`lidMode.thermal.${heat}`)}>{t("lidMode.thermalWarning")}</Notice>}
			{statusError && <Notice tone="warning" title={t("lidMode.readError")}><span className="break-words">{statusError}</span></Notice>}
			{error && error.action !== "save" && <Notice tone="danger" title={t(`lidMode.error.${error.action}`)}><span className="whitespace-pre-wrap break-words">{error.message}</span></Notice>}

			<SettingsCard title={t("lidMode.phoneTitle")}>
				<SettingRow label={t("lidMode.quickCheck")} description={t("lidMode.quickCheckDesc")} control={(
					<Button icon={RefreshCw} disabled={busy !== null} loading={busy === "check"} onClick={() => invoke("check")}>{t("lidMode.check")}</Button>
				)}>
					<dl className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-x-4 gap-y-3 text-xs leading-5">
						{[
							["network", snapshot.ssid || t(snapshot.location ? "lidMode.noWifi" : "lidMode.noLocation")],
							["internet", t(`lidMode.${networkState}`)],
							["lan", lastSeen(snapshot.lastLan)],
							["ble", lastSeen(snapshot.lastBle)],
							["bleStatus", t(snapshot.bluetoothReady ? "lidMode.ready" : snapshot.config.bluetooth ? "lidMode.notReady" : "lidMode.disabled")],
							["battery", snapshot.battery < 0 ? t("lidMode.unknown") : `${snapshot.battery}%`],
							["temperature", t(`lidMode.thermal.${heat}`)],
						].map(([key, value]) => (
							<div key={key} className="min-w-0">
								<dt className="text-[var(--text-muted)]">{t(`lidMode.metric.${key}`)}</dt>
								<dd className="break-words font-medium text-[var(--text)]">{value}</dd>
							</div>
						))}
					</dl>
					{snapshot.networkNote && <p role="status" className="mt-2 whitespace-pre-wrap break-words text-xs text-[var(--text-muted)]">{snapshot.networkNote}</p>}
				</SettingRow>
				<SettingRow label={t("lidMode.rehearse")} description={t(snapshot.drill ? "lidMode.drillInstructions" : "lidMode.drillDescription")} control={
					!snapshot.drill && <Button disabled={busy !== null || confirming || running || dirty || !snapshot.authorized || thermalRisk} loading={busy === "rehearse"} onClick={() => void rehearse()}>{t("lidMode.beginRehearsal")}</Button>
				}>
					{snapshot.drill ? (
						<div className="mt-2 space-y-2">
							<p className="text-xs text-[var(--text-muted)]">{t("lidMode.heartbeats", { count: snapshot.ticks })}</p>
							<Notice tone={phoneReached ? "success" : "info"}>{t(phoneReached ? "lidMode.phoneConfirmed" : "lidMode.phoneWaiting")}</Notice>
						</div>
					) : (
						<div className="mt-1 flex flex-wrap items-center gap-2">
							<Button variant="ghost" size="sm" onClick={() => useUi.getState().openSettings("mobile")}>{t("lidMode.pairPhone")}</Button>
							{!snapshot.authorized && <span className="text-xs text-[var(--text-muted)]">{t("lidMode.needsAuthorization")}</span>}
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

				{protectedIds.length > 0 && (
					<Notice tone="info" title={t("lidMode.protectedFound", { count: protectedIds.length })}>
						<p>{t("lidMode.protectedDesc")}</p>
						<Button className="mt-2" size="sm" disabled={locked} loading={busy === "save"} onClick={keepDetectedApps}>{t("lidMode.keepAll")}</Button>
					</Notice>
				)}
				<Disclosure title={t("lidMode.appsTitle")} description={t(config.aggressive ? "lidMode.aggressiveDesc" : "lidMode.appsDesc")}>
					<SettingsCard>
						{toggle("aggressive")}
						{apps.length > 0 ? <div className="max-h-64 overflow-auto divide-y divide-[var(--border-divider)]">
							{apps.map((app) => (
								<SettingRow key={app.id} label={<span className="break-all">{app.name}</span>}
									description={app.protected ? app.reason || t("lidMode.autoProtected") : undefined}
									control={<select aria-label={app.name} className={`${INPUT_CLASS} max-w-full disabled:opacity-60`} disabled={locked}
										value={config.keep.includes(app.id) ? "keep" : !app.protected && config.pause.includes(app.id) ? "pause" : "default"}
										onChange={(e) => setDraft(setAppAction(config, [app.id], e.currentTarget.value as AppAction))}>
										<option value="default">{t(app.protected ? "lidMode.autoProtected" : config.aggressive ? "lidMode.followGlobal" : "lidMode.unchanged")}</option>
										<option value="keep">{t("lidMode.keepApp")}</option>
										{!app.protected && <option value="pause">{t("lidMode.pauseApp")}</option>}
									</select>} />
							))}
						</div> : <SettingRow label={t("lidMode.noApps")} />}
					</SettingsCard>
				</Disclosure>

				<Disclosure title={t("lidMode.networkTitle")} description={t("lidMode.networkDesc")}>
					<SettingsCard>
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
							? <Chip tone="success">{t("lidMode.authorized")}</Chip>
							: actionButton("location", "lidMode.grantLocation")} />
						<SettingRow label={t("lidMode.networkActions")} description={t("lidMode.networkActionsDesc")} control={(
							<div className="flex flex-wrap gap-2">
								{actionButton("hotspot", "lidMode.tryHotspot", !snapshot.config.hotspot)}
								{actionButton("restore", "lidMode.restore")}
							</div>
						)} />
					</SettingsCard>
				</Disclosure>

				{(dirty || error?.action === "save") && (
					<div className="sticky -bottom-1 z-10 rounded-xl hairline bg-[var(--bg-panel)] p-3 shadow-apple-card">
						{error?.action === "save" && <div className="mb-2"><Notice tone="danger" title={t("lidMode.error.save")}><span className="break-words">{error.message}</span></Notice></div>}
						{dirty && <div className="flex flex-wrap items-center justify-between gap-2">
							<span className="text-xs text-[var(--text-muted)]">{t(running ? "lidMode.editAfterStop" : "lidMode.unsaved")}</span>
							<div className="flex gap-2">
								<Button variant="ghost" disabled={busy !== null} onClick={() => { setDraft(null); setPassword(""); setError(null); }}>{t("lidMode.discard")}</Button>
								<Button type="submit" variant="primary" disabled={locked} loading={busy === "save"}>{t("common.save")}</Button>
							</div>
						</div>}
					</div>
				)}
			</form>
			{snapshot.authorized && <SettingsCard>
				<SettingRow label={t("lidMode.permissionTitle")} description={t("lidMode.permissionScope")} control={(
					<Button variant="ghost" disabled={locked} loading={busy === "revoke"} onClick={() => invoke("revoke")}>{t("lidMode.revoke")}</Button>
				)} />
			</SettingsCard>}
		</div>
	);
}
