/** Settings ▸ 通知 (`notifications`): when to notify, how, and quiet hours. */
import clsx from "clsx";
import { Bell, ExternalLink, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { errMsg } from "../../../lib/dialogs";
import { claimEscape } from "../../../lib/escapeClaim";
import { isComposing } from "../../../lib/hooks";
import {
	notifyAuthorizationStatus,
	notifyOpenSystemSettings,
	notifyPreviewSound,
	notifyTest,
	type NotifyAuthStatus,
} from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { tNow, useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { saveAppSettings, useAppSettings } from "../useAppSettings";
import { Notice } from "../../../components/Notice";
import {
	Button,
	INPUT_CLASS,
	SectionHeader,
	SettingRow,
	SettingsCard,
	ToggleRow,
	useSaveStatus,
} from "../ui";

type TestResult =
	| { ok: true; silent: boolean }
	| { ok: false; error: string; denied?: boolean }
	| null;

export function NotificationsSection() {
	const { t } = useT();
	const { settings, save } = useAppSettings();
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<TestResult>(null);
	const [authStatus, setAuthStatus] = useState<NotifyAuthStatus | null>(null);
	const [openingSettings, setOpeningSettings] = useState(false);
	const isMac = authStatus !== null && authStatus !== "unsupported";
	const muted = settings?.notifySound === false || (isMac && settings?.notifyAppSound === true && settings.notifySoundVolume === 0);

	useEffect(() => {
		let active = true;
		let seq = 0;
		const refreshAuthStatus = () => {
			const id = ++seq;
			void notifyAuthorizationStatus()
				.then((status) => {
					if (!active || id !== seq) return;
					setAuthStatus(status);
					if (status === "authorized") {
						setTestResult((prev) => (prev && !prev.ok && prev.denied ? null : prev));
					}
				})
				.catch(() => undefined);
		};
		refreshAuthStatus();
		window.addEventListener("focus", refreshAuthStatus);
		return () => {
			active = false;
			window.removeEventListener("focus", refreshAuthStatus);
		};
	}, []);

	const handleNotifyTest = async () => {
		setTesting(true);
		setTestResult(null);
		try {
			await notifyTest(useUi.getState().selectedSessionId);
			setAuthStatus((status) => (status === "notDetermined" || status === "denied" ? "authorized" : status));
			setTestResult({ ok: true, silent: muted });
		} catch (err) {
			let error = errMsg(err);
			let denied = false;
			if (typeof err === "object" && err !== null && "kind" in err) {
				if (err.kind === "denied") {
					error = t("notifications.testDenied");
					denied = true;
					setAuthStatus("denied");
				} else if (err.kind === "unbundled") {
					error = t("notifications.testUnbundled");
				} else if (err.kind === "system" && "detail" in err && typeof err.detail === "string") {
					error = err.detail;
				}
			}
			setTestResult({ ok: false, error, denied });
		} finally {
			setTesting(false);
		}
	};

	const handleOpenSystemSettings = async () => {
		setOpeningSettings(true);
		try {
			await notifyOpenSystemSettings();
		} catch (err) {
			toast.error(errMsg(err));
		} finally {
			setOpeningSettings(false);
		}
	};

	const settingsAction = authStatus === "authorized" || authStatus === "denied" ? (
		<Button size="sm" icon={ExternalLink} loading={openingSettings} onClick={handleOpenSystemSettings}>
			{t("notifications.openSystemSettings")}
		</Button>
	) : undefined;

	return (
		<div className="space-y-6">
			<SectionHeader title={t("notifications.title")} description={t("notifications.desc")} />

			<SettingsCard title={t("notifications.whenTitle")}>
				<ToggleRow
					fieldId="notifyTurnEnd"
					label={t("notifications.notifyTurnEnd")}
					infoTip={t("notifications.notifyTurnEndDesc")}
					checked={settings?.notifyTurnEnd ?? true}
					onChange={(v) => save({ notifyTurnEnd: v })}
				/>
				<ToggleRow
					fieldId="notifyApproval"
					label={t("notifications.notifyApproval")}
					infoTip={t("notifications.notifyApprovalDesc")}
					checked={settings?.notifyApproval ?? true}
					onChange={(v) => save({ notifyApproval: v })}
				/>
				<ToggleRow
					fieldId="notifyExit"
					label={t("notifications.notifyExit")}
					infoTip={t("notifications.notifyExitDesc")}
					checked={settings?.notifyExit ?? true}
					onChange={(v) => save({ notifyExit: v })}
				/>
			</SettingsCard>

			<SettingsCard title={t("notifications.howTitle")}>
				<ToggleRow
					fieldId="notifySound"
					label={t("notifications.notifySound")}
					infoTip={t("notifications.notifySoundDesc")}
					checked={settings?.notifySound ?? true}
					onChange={(v) => save({ notifySound: v })}
				/>
				{isMac && (
					<>
						<ToggleRow
							fieldId="notifyAppSound"
							label={t("notifications.notifyAppSound")}
							infoTip={t("notifications.notifyAppSoundDesc")}
							checked={settings?.notifyAppSound ?? false}
							onChange={(v) => save({ notifyAppSound: v })}
						/>
						<AppSoundVolumeRow />
					</>
				)}
				<ToggleRow
					fieldId="dockBadgeEnabled"
					label={t("notifications.dockBadgeEnabled")}
					infoTip={t("notifications.dockBadgeEnabledDesc")}
					checked={settings?.dockBadgeEnabled ?? true}
					onChange={(v) => save({ dockBadgeEnabled: v })}
				/>
				<SettingRow
					fieldId="notifyTest"
					label={t("notifications.notifyTest")}
					infoTip={t("notifications.notifyTestDesc")}
					control={
						<Button icon={Bell} loading={testing} onClick={handleNotifyTest}>
							{testing ? t("notifications.testSending") : t("notifications.testSend")}
						</Button>
					}
				>
					{testResult?.ok && (
						<Notice
							tone="success"
							title={testResult.silent ? t("notifications.testSentSilent") : t("notifications.testSentTitle")}
							action={settingsAction}
						/>
					)}
					{testResult && !testResult.ok && (
						<Notice
							tone="danger"
							title={t("notifications.testFailedTitle", { error: testResult.error })}
							action={testResult.denied ? settingsAction : undefined}
						/>
					)}
					{!testResult && authStatus === "denied" && (
						<Notice
							tone="warning"
							title={t("notifications.permissionDeniedBanner")}
							action={settingsAction}
						/>
					)}
				</SettingRow>
			</SettingsCard>

			<SettingsCard title={t("notifications.quietTitle")}>
				<QuietHoursRow />
			</SettingsCard>
		</div>
	);
}

function AppSoundVolumeRow() {
	const { t } = useT();
	const { settings, save } = useAppSettings();
	const status = useSaveStatus();
	const [draft, setDraft] = useState<number | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const saved = settings?.notifySoundVolume ?? 65;
	const volume = draft ?? saved;
	const commit = () => {
		if (draft === null) return;
		setDraft(null);
		if (draft !== saved) void status.run(() => save({ notifySoundVolume: draft }));
	};
	const preview = async () => {
		setPreviewing(true);
		try {
			await notifyPreviewSound(volume);
		} catch {
			toast.error(t("notifications.previewFailed"));
		} finally {
			setPreviewing(false);
		}
	};

	return (
		<SettingRow
			fieldId="notifySoundVolume"
			label={t("notifications.notifySoundVolume")}
			infoTip={t("notifications.notifySoundVolumeDesc")}
			status={status.status}
			statusError={status.error}
			control={
				<>
					<input
						type="range"
						aria-label={t("notifications.notifySoundVolume")}
						aria-valuetext={`${volume}%`}
						min={0}
						max={100}
						value={volume}
						onChange={(e) => setDraft(e.target.valueAsNumber)}
						onPointerUp={commit}
						onPointerCancel={() => setDraft(null)}
						onKeyUp={commit}
						onBlur={commit}
						style={{
							background: `linear-gradient(to right, var(--accent) ${volume}%, color-mix(in srgb, var(--text) 14%, var(--bg-hover)) ${volume}%)`,
						}}
						className="settings-range h-1.5 w-32 cursor-pointer appearance-none rounded-full accent-[var(--accent)]"
					/>
					<span className="w-9 text-right text-xs tabular-nums text-[var(--text-muted)]">{volume}%</span>
					<Button size="sm" icon={Volume2} loading={previewing} onClick={preview}>
						{t("notifications.previewSound")}
					</Button>
				</>
			}
		/>
	);
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const QUIET_PRESETS = [
	{ from: "22:00", to: "08:00" },
	{ from: "23:00", to: "07:00" },
	{ from: "00:00", to: "08:00" },
] as const;

/** Format 4-digit ("2200" -> "22:00"), 3-digit ("800" -> "08:00"), or single-hour ("8:00" -> "08:00") shorthand when valid. */
function formatTimeShorthand(raw: string): string {
	const s = raw.trim();
	if (!s) return "";
	if (/^\d{4}$/.test(s)) {
		const candidate = `${s.slice(0, 2)}:${s.slice(2)}`;
		return HHMM.test(candidate) ? candidate : s;
	}
	if (/^\d{3}$/.test(s)) {
		const candidate = `0${s[0]}:${s.slice(1)}`;
		return HHMM.test(candidate) ? candidate : s;
	}
	const singleHour = s.match(/^(\d):([0-5]\d)$/);
	if (singleHour) {
		const candidate = `0${singleHour[1]}:${singleHour[2]}`;
		return HHMM.test(candidate) ? candidate : s;
	}
	return s;
}

/** Validation message for a quiet-hours pair, or null when it can be saved. */
function quietHoursError(from: string, to: string, tr: (key: string) => string = tNow): string | null {
	if (!from && !to) return null;
	if (!from || !to) return tr("notifications.quietBothRequired");
	if (!HHMM.test(from) || !HHMM.test(to)) return tr("notifications.quietInvalidFormat");
	if (from === to) return tr("notifications.quietSameTime");
	return null;
}

/** Human summary of a saved quiet-hours window. */
function quietHoursSummary(from: string, to: string, tr: (key: string, params?: Record<string, string | number>) => string = tNow): string {
	if (!from || !to) return tr("notifications.quietDisabled");
	return from < to
		? tr("notifications.quietDaily", { from, to })
		: tr("notifications.quietOvernight", { from, to });
}

/** Patch to persist, or null when invalid or unchanged. */
function quietHoursPatch(f: string, t: string, savedFrom: string, savedTo: string) {
	if (quietHoursError(f, t)) return null;
	if (f === savedFrom && t === savedTo) return null;
	return { notifyQuietFrom: f || null, notifyQuietTo: t || null };
}

/** Quiet hours: both ends must be set together; commits on blur and on unmount. */
function QuietHoursRow() {
	const { t } = useT();
	const { settings, save } = useAppSettings();
	const status = useSaveStatus();
	const savedFrom = settings?.notifyQuietFrom ?? "";
	const savedTo = settings?.notifyQuietTo ?? "";
	const [from, setFrom] = useState(savedFrom);
	const [to, setTo] = useState(savedTo);
	const [touched, setTouched] = useState(false);

	useEffect(() => {
		setFrom(savedFrom);
		setTo(savedTo);
		setTouched(false);
	}, [savedFrom, savedTo]);

	const latest = useRef({ from, to, savedFrom, savedTo });
	latest.current = { from, to, savedFrom, savedTo };
	const escapingRef = useRef(false);
	useEffect(
		() => () => {
			const l = latest.current;
			const patch = quietHoursPatch(
				formatTimeShorthand(l.from),
				formatTimeShorthand(l.to),
				l.savedFrom,
				l.savedTo,
			);
			if (patch) void saveAppSettings(patch).catch(() => {});
		},
		[],
	);

	const commit = (f: string, tStr: string) => {
		const nf = formatTimeShorthand(f);
		const nt = formatTimeShorthand(tStr);
		if (nf !== f) setFrom(nf);
		if (nt !== tStr) setTo(nt);
		setTouched(true);
		const patch = quietHoursPatch(nf, nt, savedFrom, savedTo);
		if (patch) void status.run(() => save(patch));
	};

	const revert = (target: HTMLInputElement) => {
		escapingRef.current = true;
		setFrom(savedFrom);
		setTo(savedTo);
		setTouched(false);
		target.blur();
	};

	const handleBlur = () => {
		if (escapingRef.current) {
			escapingRef.current = false;
			return;
		}
		commit(from, to);
	};

	const error = touched ? quietHoursError(from, to, t) : null;
	const enabled = Boolean(savedFrom && savedTo);
	const timeClass = `${INPUT_CLASS} w-28 px-2.5 font-mono tabular-nums`;

	return (
		<SettingRow
			fieldId="notifyQuiet"
			stacked
			label={t("notifications.quietHours")}
			infoTip={t("notifications.quietHoursDesc")}
			status={status.status}
			statusError={status.error}
			control={
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-2">
						<input
							type="text"
							inputMode="numeric"
							maxLength={5}
							placeholder="22:00"
							aria-label={t("notifications.quietFromAria")}
							value={from}
							onChange={(e) => setFrom(e.target.value)}
							onBlur={handleBlur}
							onKeyDown={(e) => {
								if (isComposing(e)) return;
								if (e.key === "Enter") {
									e.preventDefault();
									commit(from, to);
								} else if (e.key === "Escape") {
									e.preventDefault();
									e.stopPropagation();
									claimEscape(e);
									revert(e.currentTarget);
								}
							}}
							className={timeClass}
						/>
						<span className="text-xs text-[var(--text-dim)]">{t("notifications.quietTo")}</span>
						<input
							type="text"
							inputMode="numeric"
							maxLength={5}
							placeholder="08:00"
							aria-label={t("notifications.quietToAria")}
							value={to}
							onChange={(e) => setTo(e.target.value)}
							onBlur={handleBlur}
							onKeyDown={(e) => {
								if (isComposing(e)) return;
								if (e.key === "Enter") {
									e.preventDefault();
									commit(from, to);
								} else if (e.key === "Escape") {
									e.preventDefault();
									e.stopPropagation();
									claimEscape(e);
									revert(e.currentTarget);
								}
							}}
							className={timeClass}
						/>
						{(enabled || from || to) && (
							<Button
								size="sm"
								variant="secondary"
								onClick={() => {
									setFrom("");
									setTo("");
									commit("", "");
								}}
							>
								{t("notifications.quietTurnOff")}
							</Button>
						)}
					</div>
					<div role="group" aria-label={t("notifications.quietPresetsAria")} className="flex flex-wrap items-center gap-1.5">
						{QUIET_PRESETS.map((preset) => {
							const active = from === preset.from && to === preset.to && savedFrom === preset.from && savedTo === preset.to;
							return (
								<button
									key={`${preset.from}-${preset.to}`}
									type="button"
									aria-pressed={active}
									onClick={() => {
										setFrom(preset.from);
										setTo(preset.to);
										commit(preset.from, preset.to);
									}}
									className={clsx(
										"rounded-full hairline px-2.5 py-0.5 font-mono text-[11px] whitespace-nowrap cursor-pointer transition-colors",
										active
											? "bg-[color-mix(in_srgb,var(--accent)_18%,transparent)] text-[var(--accent)] ring-1 ring-[color-mix(in_srgb,var(--accent)_45%,transparent)]"
											: "bg-[var(--well-bg)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
									)}
								>
									{preset.from}–{preset.to}
								</button>
							);
						})}
					</div>
					{error ? (
						<div className="text-[11px] text-[var(--status-error)]">{error}</div>
					) : (
						<div className={`text-[11px] ${enabled ? "text-[var(--accent)]" : "text-[var(--text-dim)]"}`}>
							{quietHoursSummary(savedFrom, savedTo, t)}
						</div>
					)}
				</div>
			}
		/>
	);
}
