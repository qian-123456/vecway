/** Settings ▸ 版本与更新 (`about`): app version, omp version, `omp update` and stale-session switching. */
import { openUrl } from "@tauri-apps/plugin-opener";
import {
	AlertCircle,
	AlertTriangle,
	ArrowUpCircle,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Copy,
	Download,
	ExternalLink,
	Loader2,
	RefreshCw,
	RotateCw,
	ShieldAlert,
	ShieldCheck,
	XCircle,
} from "lucide-react";
import type { OmpSelfTestCheck, OmpUpdateStageEvent } from "../../../lib/contracts";
import { useEffect, useMemo, useState } from "react";
import { Markdown } from "../../../components/Markdown";
import { useT } from "../../../stores/language";
import { confirmDialog, copyText } from "../../../lib/dialogs";
import { timeAgo } from "../../../lib/format";
import { sessionDisplayName } from "../../../lib/sessionName";
import { toast } from "../../../lib/toast";
import { confirmOmpUpdate, ompVersionLabel, useOmpUpdate } from "../../../stores/ompUpdate";
import { formatChangelogEntries, selectChangelogRange } from "../../../lib/changelog";
import { BUNDLED_CHANGELOG_ENTRIES, useAppUpdate } from "../../../stores/appUpdate";
import { useOmpInstall } from "../../../stores/ompInstall";
import { switchPendingNow, syncStaleness, useOmpUpdateSessions } from "../../../stores/ompUpdateSessions";
import { useSessions } from "../../../stores/sessions";
import { useAppSettings } from "../useAppSettings";
import { OmpSections } from "../OmpSettingsList";
import {
	Button,
	Chip,
	CommitInput,
	IconButton,
	SectionHeader,
	SettingRow,
	SettingsCard,
	Switch,
	normalizeHours,
	useSaveStatus,
} from "../ui";

function nameOf(id: string): string {
	const meta = useSessions.getState().sessions[id];
	return meta ? sessionDisplayName(meta) : id;
}

const UPDATE_STAGE_ORDER = ["backing_up", "updating", "verifying"] as const;

function updateStageLabelKey(stage: OmpUpdateStageEvent["stage"]) {
	switch (stage) {
		case "backing_up":
			return "settingsSections.about.stageBackingUp" as const;
		case "updating":
			return "settingsSections.about.stageUpdating" as const;
		case "verifying":
			return "settingsSections.about.stageVerifying" as const;
		case "rolling_back":
			return "settingsSections.about.stageRollingBack" as const;
		case "done":
			return "settingsSections.about.stageDone" as const;
	}
}

function selfTestCheckOutcome(check: OmpSelfTestCheck) {
	if (check.passed) {
		return { tone: "success" as const, labelKey: "settingsSections.about.selfTestCheckPass" as const, icon: CheckCircle2 };
	}
	if (check.severity === "critical") {
		return { tone: "danger" as const, labelKey: "settingsSections.about.selfTestCheckFail" as const, icon: XCircle };
	}
	return { tone: "warning" as const, labelKey: "settingsSections.about.selfTestCheckWarn" as const, icon: AlertTriangle };
}

import { SectionJumpBar } from "../SectionJumpBar";

export function AboutSection() {
	const { t, locale } = useT();
	const ompUpdate = useOmpUpdate();
	const {
		appVersion,
		info,
		status,
		checking,
		updating,
		lastCheckedAt,
		error,
		lastOutput,
		preflight,
		preflightLoading,
		updateStage,
		selfTest,
		selfTestRunning,
		rolledBack,
		loadInfo,
		check,
		runPreflight,
		runSelfTest,
		runUpdate,
	} = ompUpdate;
	const { updateNotes: ompUpdateNotes, lastUpdate: ompLastUpdate, changelogEntries: ompChangelogEntries,
		changelogLoading: ompChangelogLoading, changelogError: ompChangelogError, loadChangelog: loadOmpChangelog } = ompUpdate;
	const {
		appVersion: desktopAppVersion,
		updateInfo: appUpdateInfo,
		lastUpdate: appLastUpdate,
		checking: appChecking,
		downloading: appDownloading,
		downloadProgress: appProgress,
		readyToRestart,
		restarting: appRestarting,
		cancelWait,
		lastCheckedAt: appLastCheckedAt,
		error: appError,
		autoCheck: appAutoCheck,
		checkIntervalHours: appIntervalHours,
		setAutoCheck: setAppAutoCheck,
		setCheckIntervalHours: setAppIntervalHours,
		loadVersion: loadAppVersion,
		check: checkAppUpdate,
		downloadAndInstall: downloadAppUpdate,
		relaunchApp,
		markUpdateSeen,
	} = useAppUpdate();
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [lastChangelogOpen, setLastChangelogOpen] = useState(true);
	const [allChangelogOpen, setAllChangelogOpen] = useState(false);
	const [switching, setSwitching] = useState(false);
	const [ompChangelogExpanded, setOmpChangelogExpanded] = useState<boolean | null>(null);
	const [ompShowAll, setOmpShowAll] = useState(false);
	const [preflightFilesOpen, setPreflightFilesOpen] = useState(false);
	const [forceConfirmOpen, setForceConfirmOpen] = useState(false);
	useEffect(() => {
		if (!rolledBack || updating) setForceConfirmOpen(false);
	}, [rolledBack, updating]);
	useEffect(() => {
		setPreflightFilesOpen(false);
	}, [preflight?.currentVersion, preflight?.targetVersion]);
	const ompChangelogOpen = ompChangelogExpanded ?? !!ompLastUpdate;
	const ompRangeEntries = useMemo(() => ompLastUpdate
		? selectChangelogRange(ompChangelogEntries, ompLastUpdate.fromVersion, ompLastUpdate.toVersion)
		: [], [ompChangelogEntries, ompLastUpdate]);
	const ompActiveMarkdown = useMemo(() => !ompLastUpdate || ompShowAll
		? formatChangelogEntries(ompChangelogEntries.slice(0, 30))
		: ompRangeEntries.length ? formatChangelogEntries(ompRangeEntries) : ompLastUpdate.notes ?? "",
	[ompLastUpdate, ompShowAll, ompChangelogEntries, ompRangeEntries]);
	useEffect(() => {
		if (ompChangelogOpen && ompChangelogEntries.length === 0 && !ompChangelogLoading && !ompChangelogError) void loadOmpChangelog();
	}, [ompChangelogOpen, ompChangelogEntries.length, ompChangelogLoading, ompChangelogError, loadOmpChangelog]);
	const { settings, save } = useAppSettings();
	const pendingIds = useOmpUpdateSessions((s) => s.pendingSessionIds);
	const ompSave = useSaveStatus();
	const appSave = useSaveStatus();
	useSessions((s) => s.sessions);

	useEffect(() => {
		void loadInfo();
		void loadAppVersion();
		void syncStaleness().catch(() => {});
		markUpdateSeen();
	}, [loadInfo, markUpdateSeen]);

	const ompVersion = ompVersionLabel(info, status);

	const handleSwitchNow = async () => {
		const ok = await confirmDialog(
			t("settingsSections.about.switchPendingConfirm", { list: pendingIds.map((id) => `• ${nameOf(id)}`).join("\n") }),
			{ okLabel: t("settingsSections.about.switchPendingOk"), danger: true },
		);
		if (!ok) return;
		setSwitching(true);
		try {
			await switchPendingNow();
		} finally {
			setSwitching(false);
		}
	};

	const copyOutput = async () => {
		try {
			await copyText(lastOutput ?? error ?? "", { label: t("settingsSections.about.copied") });
		} catch {
			toast.error(t("settingsSections.about.copyFailed"));
		}
	};

	let latestHint: React.ReactNode;
	let latestControl: React.ReactNode = null;
	if (updating) {
		const stageText = updateStage ? t(updateStageLabelKey(updateStage.stage)) : t("settingsSections.about.updating");
		latestHint = (
			<Chip tone={updateStage?.stage === "rolling_back" ? "danger" : "accent"} icon={Loader2}>
				{stageText}
			</Chip>
		);
		latestControl = (
			<Button variant="primary" loading disabled>
				{stageText}
			</Button>
		);
	} else if (checking) {
		latestHint = <Chip tone="neutral" icon={Loader2}>{t("settingsSections.about.checking")}</Chip>;
	} else if (error) {
		latestHint = <Chip tone="danger">{status?.updateAvailable ? t("settingsSections.about.updateFailed") : t("settingsSections.about.checkFailed")}</Chip>;
		latestControl = (
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					variant="ghost"
					icon={detailsOpen ? ChevronDown : ChevronRight}
					onClick={() => setDetailsOpen((v) => !v)}
				>
					{t("settingsSections.about.viewDetails")}
				</Button>
				<Button
					icon={RotateCw}
					disabled={!info?.found && status?.updateAvailable}
					title={!info?.found && status?.updateAvailable ? t("settingsSections.about.ompNotFound") : undefined}
					onClick={() => void (status?.updateAvailable ? confirmOmpUpdate() : check())}
				>
					{t("settingsSections.about.retry")}
				</Button>
			</div>
		);
	} else if (status?.updateAvailable) {
		latestHint = <Chip tone="accent" icon={ArrowUpCircle}>{t("settingsSections.about.newVersionAvailable", { version: status.latest ?? "" })}</Chip>;
		latestControl = (
			<Button variant="primary" icon={ArrowUpCircle} disabled={!info?.found} title={!info?.found ? t("settingsSections.about.ompNotFound") : undefined} onClick={() => void confirmOmpUpdate()}>
				{t("settingsSections.about.updateToVersion", { version: status.latest ?? "" })}
			</Button>
		);
	} else if (status) {
		latestHint = (
			<span className="inline-flex items-center gap-2">
				<Chip tone="success" icon={CheckCircle2}>{t("settingsSections.about.alreadyLatest")}</Chip>
				{lastCheckedAt ? <span className="text-[11px] text-[var(--text-dim)]">{t("settingsSections.about.lastCheckedTime", { time: timeAgo(lastCheckedAt) })}</span> : null}
			</span>
		);
		latestControl = (
			<Button icon={RefreshCw} onClick={() => void check()}>
				{t("settingsSections.about.recheck")}
			</Button>
		);
	} else {
		latestHint = <Chip tone="neutral">{t("settingsSections.about.notChecked")}</Chip>;
		latestControl = (
			<Button variant="primary" icon={RefreshCw} onClick={() => void check()}>
				{t("settingsSections.about.checkUpdate")}
			</Button>
		);
	}
	let appUpdateHint: React.ReactNode;
	let appUpdateControl: React.ReactNode = null;
	if (cancelWait) {
		appUpdateHint = <span role="status" className="text-xs text-[var(--text-muted)]">
			{t(appRestarting ? "settingsSections.about.appWaitRestart" : "settingsSections.about.appWaitInstall")}
		</span>;
		appUpdateControl = <Button onClick={cancelWait}>{t("settingsSections.about.appWaitCancel")}</Button>;
	} else if (readyToRestart && !appDownloading) {
		appUpdateHint = <Chip tone="success" icon={CheckCircle2}>{t("settingsSections.about.appReadyToRestart")}</Chip>;
		appUpdateControl = (
			<Button variant="primary" icon={RotateCw} loading={appRestarting} disabled={appRestarting} onClick={() => void relaunchApp()}>
				{t("settingsSections.about.appRestartNow")}
			</Button>
		);
	} else if (appDownloading) {
		const pct = appProgress?.percent ?? 0;
		appUpdateHint = <Chip tone="accent" icon={Loader2}>{t("settingsSections.about.appDownloading", { percent: String(pct) })}</Chip>;
		appUpdateControl = (
			<Button variant="primary" loading disabled>
				{t("settingsSections.about.appDownloading", { percent: String(pct) })}
			</Button>
		);
	} else if (appChecking) {
		appUpdateHint = <Chip tone="neutral" icon={Loader2}>{t("settingsSections.about.appChecking")}</Chip>;
		appUpdateControl = (
			<Button variant="ghost" loading disabled>
				{t("settingsSections.about.appChecking")}
			</Button>
		);
	} else if (appUpdateInfo) {
		appUpdateHint = <Chip tone="accent" icon={ArrowUpCircle}>{t("settingsSections.about.appUpdateAvailable", { version: appUpdateInfo.version })}</Chip>;
		appUpdateControl = (
			<Button variant="primary" icon={ArrowUpCircle} onClick={() => void downloadAppUpdate()}>
				{t("settingsSections.about.appDownloadAndInstall")}
			</Button>
		);
	} else if (appError) {
		appUpdateHint = <Chip tone="danger">{t("settingsSections.about.appCheckFailed")}</Chip>;
		appUpdateControl = (
			<Button icon={RotateCw} onClick={() => void checkAppUpdate()}>
				{t("settingsSections.about.retry")}
			</Button>
		);
	} else if (appLastCheckedAt) {
		appUpdateHint = (
			<span className="inline-flex items-center gap-2">
				<Chip tone="success" icon={CheckCircle2}>{t("settingsSections.about.appAlreadyLatest")}</Chip>
				<span className="text-[11px] text-[var(--text-dim)]">{t("settingsSections.about.lastCheckedTime", { time: timeAgo(appLastCheckedAt) })}</span>
			</span>
		);
		appUpdateControl = (
			<Button icon={RefreshCw} onClick={() => void checkAppUpdate()}>
				{t("settingsSections.about.recheck")}
			</Button>
		);
	} else {
		appUpdateHint = <Chip tone="neutral">{t("settingsSections.about.notChecked")}</Chip>;
		appUpdateControl = (
			<Button variant="primary" icon={RefreshCw} onClick={() => void checkAppUpdate()}>
				{t("settingsSections.about.appCheckNow")}
			</Button>
		);
	}


	return (
		<div className="space-y-6">
			<SectionHeader title={t("settingsSections.about.title")} description={t("settingsSections.about.description")} />

			<SectionJumpBar />
			{/* 1. 本产品 (Vecway) */}
			<SettingsCard jump={t("settingsSections.about.titleApp")} title={t("settingsSections.about.titleApp")}>
				<SettingRow
					label={t("settingsSections.about.thisProduct")}
					infoTip={t("settingsSections.about.thisProductDesc")}
					description={
						<div className="text-[11px] font-mono text-[var(--text-dim)]">
							Vecway v{desktopAppVersion ?? appVersion ?? t("settingsSections.about.unknown")}
						</div>
					}
					control={
						<div className="flex flex-wrap items-center gap-3">
							{appUpdateHint}
							{appUpdateControl}
						</div>
					}
				>
					{(appUpdateInfo || readyToRestart) && !cancelWait && (
						<div className="mt-2 text-xs text-[var(--text-muted)]">{t("settingsSections.about.appTaskWarning")}</div>
					)}
					{appUpdateInfo?.notes ? (
						<div className="mt-2 max-h-80 overflow-y-auto rounded-md bg-[var(--well-bg)] p-3 text-xs text-[var(--text-muted)]">
							<div className="mb-1 font-semibold text-[var(--text-normal)]">
								{t("settingsSections.about.appReleaseNotes")} (
								{appUpdateInfo.currentVersion && appUpdateInfo.currentVersion !== appUpdateInfo.version
									? `v${appUpdateInfo.currentVersion} → v${appUpdateInfo.version}`
									: `v${appUpdateInfo.version}`}
								):
							</div>
							<Markdown text={appUpdateInfo.notes} remote />
						</div>
					) : null}
					{appError && !appChecking && !appDownloading ? (
						<div className="mt-2 text-xs text-[var(--color-danger)]">
							{appError}
						</div>
					) : null}
				</SettingRow>
				<SettingRow
					label={t("settingsSections.about.appAutoUpdateLabel")}
					infoTip={`${t("settingsSections.about.appAutoUpdateDesc")}\n${t("settingsSections.about.appCheckIntervalHint")}`}
					status={appSave.status}
					statusError={appSave.error}
					onActivate={() => void appSave.run(() => setAppAutoCheck(!appAutoCheck))}
					control={
						<div className="flex items-center gap-3">
							{appAutoCheck ? (
								<div className="flex items-center gap-1.5 pr-1 border-r border-[var(--border)]" onClick={(e) => e.stopPropagation()}>
									<span className="text-xs text-[var(--text-dim)]">{t("settingsSections.about.every")}</span>
									<CommitInput
										type="number"
										min={1}
										max={720}
										className="w-16"
										aria-label={t("settingsSections.about.appCheckIntervalAria")}
										value={String(appIntervalHours)}
										normalize={normalizeHours}
										onCommit={(v) => void appSave.run(() => setAppIntervalHours(Number(v)))}
									/>
									<span className="text-xs text-[var(--text-dim)]">{t("settingsSections.about.hours")}</span>
								</div>
							) : null}
							<Switch
								checked={appAutoCheck}
								onChange={(checked) => void appSave.run(() => setAppAutoCheck(checked))}
							/>
						</div>
					}
				/>
				{(() => {
					const rangeEntries = appLastUpdate
						? selectChangelogRange(BUNDLED_CHANGELOG_ENTRIES, appLastUpdate.fromVersion, appLastUpdate.toVersion)
						: [];
					const rangeMarkdown =
						rangeEntries.length > 0
							? formatChangelogEntries(rangeEntries)
							: (appLastUpdate?.notes ?? "");
					const allMarkdown = formatChangelogEntries(BUNDLED_CHANGELOG_ENTRIES);
					const showingAll = !appLastUpdate || allChangelogOpen;
					const open = appLastUpdate ? lastChangelogOpen : allChangelogOpen;
					const activeMarkdown = showingAll ? allMarkdown : rangeMarkdown;
					if (!appLastUpdate && BUNDLED_CHANGELOG_ENTRIES.length === 0) return null;
					return (
						<SettingRow
							label={appLastUpdate ? t("settingsSections.about.lastUpdateChanges") : t("settingsSections.about.allChangelog")}
							description={
								appLastUpdate ? (
									<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-dim)]">
										<span className="font-mono">
											{t("settingsSections.about.lastUpdateRange", {
												from: appLastUpdate.fromVersion,
												to: appLastUpdate.toVersion,
											})}
										</span>
										{rangeEntries.length > 1 ? (
											<span>{t("settingsSections.about.lastUpdateVersions", { count: String(rangeEntries.length) })}</span>
										) : null}
										<span>{timeAgo(appLastUpdate.updatedAt)}</span>
									</div>
								) : (
									t("settingsSections.about.allChangelogDesc")
								)
							}
							control={
								<div className="flex items-center gap-2">
									{appLastUpdate && BUNDLED_CHANGELOG_ENTRIES.length > 0 ? (
										<Button
											size="sm"
											variant="ghost"
											className="whitespace-nowrap"
											onClick={() => {
												if (!lastChangelogOpen) setLastChangelogOpen(true);
												setAllChangelogOpen((v) => !v);
											}}
										>
											{allChangelogOpen
												? t("settingsSections.about.viewLastUpdateOnly")
												: t("settingsSections.about.viewAllVersions")}
										</Button>
									) : null}
									<Button
										size="sm"
										variant="ghost"
										className="whitespace-nowrap"
										icon={open ? ChevronDown : ChevronRight}
										onClick={() => {
											if (appLastUpdate) setLastChangelogOpen((v) => !v);
											else setAllChangelogOpen((v) => !v);
										}}
									>
										{open
											? t("settingsSections.about.hideChangelog")
											: t("settingsSections.about.showChangelog")}
									</Button>
								</div>
							}
						>
							{open ? (
								<div className="mt-2 max-h-80 overflow-y-auto rounded-md bg-[var(--well-bg)] p-3 text-xs text-[var(--text-muted)]">
									{activeMarkdown ? (
										<Markdown text={activeMarkdown} remote />
									) : (
										<span>{t("settingsSections.about.changelogEmpty")}</span>
									)}
								</div>
							) : null}
						</SettingRow>
					);
				})()}
			</SettingsCard>

			{/* 2. omp 命令行 */}
			<SettingsCard jump={t("settingsSections.about.titleOmp")} title={t("settingsSections.about.titleOmp")}>
				<SettingRow
					label={t("settingsSections.about.ompUpdateRow")}
					description={
						<div className="space-y-1">
							{info?.found ? (
								<div className="font-mono text-[11px] text-[var(--text-dim)] break-all">{info.resolvedPath}</div>
							) : (
								<div className="text-xs text-[var(--text-muted)]">{t("settingsSections.about.ompNotFoundDesc")}</div>
							)}
							<div className="text-xs font-mono text-[var(--text-muted)]">
								{ompVersion ? `v${ompVersion}` : t("settingsSections.about.unknown")}
							</div>
						</div>
					}
					control={
						info?.found === false ? (
							<Button icon={Download} onClick={() => void useOmpInstall.getState().openAndInstall()}>
								{t("settingsSections.about.installOmp")}
							</Button>
						) : (
							<div className="flex flex-wrap items-center justify-end gap-2">
								{latestHint}
								{latestControl}
								<Button
									size="sm"
									variant="secondary"
									icon={ShieldCheck}
									loading={selfTestRunning}
									disabled={updating || selfTestRunning || !info?.found}
									title={!info?.found ? t("settingsSections.about.ompNotFound") : undefined}
									onClick={() => void runSelfTest()}
								>
									{selfTestRunning ? t("settingsSections.about.selfTestRunning") : t("settingsSections.about.runSelfTest")}
								</Button>
							</div>
						)
					}
				>
					<div className="space-y-2.5">
						{updating ? (
							<div className="rounded-lg hairline bg-[var(--well-bg)] p-3 text-xs space-y-2">
								<div className="flex flex-wrap items-center gap-2">
									<Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
									<span className="font-medium text-[var(--text)]">
										{updateStage ? t(updateStageLabelKey(updateStage.stage)) : t("settingsSections.about.updating")}
									</span>
								</div>
								{updateStage?.detail ? (
									<p className="whitespace-pre-wrap break-words text-[11px] text-[var(--text-muted)]">
										{updateStage.detail}
									</p>
								) : null}
								<div className="flex flex-wrap items-center gap-1.5">
									{UPDATE_STAGE_ORDER.map((step, idx) => {
										const activeIdx = updateStage ? UPDATE_STAGE_ORDER.indexOf(updateStage.stage as (typeof UPDATE_STAGE_ORDER)[number]) : -1;
										const isCurrent = updateStage?.stage === step;
										const isDone = activeIdx > idx || updateStage?.stage === "done";
										const labelKey =
											step === "backing_up"
												? "settingsSections.about.stageStepBackup"
												: step === "updating"
													? "settingsSections.about.stageStepUpdate"
													: "settingsSections.about.stageStepVerify";
										return (
											<Chip
												key={step}
												tone={isCurrent ? "accent" : isDone ? "success" : "neutral"}
												icon={isCurrent ? Loader2 : isDone ? CheckCircle2 : undefined}
											>
												{t(labelKey)}
											</Chip>
										);
									})}
									{updateStage?.stage === "rolling_back" ? (
										<Chip tone="danger" icon={RotateCw}>
											{t("settingsSections.about.stageStepRollback")}
										</Chip>
									) : null}
								</div>
							</div>
						) : null}

						{rolledBack && !updating ? (
							<div className="rounded-lg border border-[color-mix(in_srgb,var(--status-error)_40%,transparent)] bg-[color-mix(in_srgb,var(--status-error)_10%,var(--bg-panel))] p-3 text-xs space-y-2">
								<div className="flex items-start gap-2">
									<ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-error)]" />
									<div className="min-w-0 flex-1 space-y-1">
										<div className="font-medium text-[var(--status-error)]">
											{t("settingsSections.about.rolledBackTitle")}
										</div>
										<p className="whitespace-pre-wrap break-words text-[var(--text-muted)]">
											{t("settingsSections.about.rolledBackDesc")}
										</p>
									</div>
								</div>
								{forceConfirmOpen ? (
									<div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-[var(--well-bg)] px-2.5 py-2">
										<span className="text-[11px] text-[var(--text)]">
											{t("settingsSections.about.forceUpdateConfirmPrompt")}
										</span>
										<div className="flex shrink-0 items-center gap-2">
											<Button
												size="sm"
												variant="danger"
												onClick={() => {
													setForceConfirmOpen(false);
													void runUpdate(true);
												}}
											>
												{t("settingsSections.about.forceUpdateConfirmAction")}
											</Button>
											<Button
												size="sm"
												variant="ghost"
												onClick={() => setForceConfirmOpen(false)}
											>
												{t("settingsSections.about.forceUpdateCancel")}
											</Button>
										</div>
									</div>
								) : (
									<div className="flex flex-wrap items-center gap-2">
										<Button
											size="sm"
											variant="danger"
											onClick={() => setForceConfirmOpen(true)}
										>
											{t("settingsSections.about.forceUpdateTrigger")}
										</Button>
									</div>
								)}
							</div>
						) : null}

						{status?.updateAvailable && !updating ? (
							<div className="rounded-lg hairline bg-[var(--well-bg)] p-3 text-xs space-y-2">
								{preflightLoading ? (
									<div className="flex items-center gap-2 text-[var(--text-muted)]">
										<Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
										<span>
											{t("settingsSections.about.preflightChecking", {
												current: status.current ?? ompVersion ?? "",
												target: status.latest ?? "",
											})}
										</span>
									</div>
								) : preflight ? (
									preflight.status === "safe" ? (
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex flex-wrap items-center gap-2">
												<Chip tone="success" icon={ShieldCheck}>
													{t("settingsSections.about.preflightSafe")}
												</Chip>
												<span className="text-[var(--text-muted)]">
													{t("settingsSections.about.preflightChangedFiles", { count: String(preflight.totalChangedFiles) })}
												</span>
											</div>
											<div className="flex flex-wrap items-center gap-2">
												{preflight.compareUrl ? (
													<a
														href={preflight.compareUrl}
														target="_blank"
														rel="noreferrer"
														onClick={(e) => {
															e.preventDefault();
															void openUrl(preflight.compareUrl);
														}}
														className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-[var(--accent)] hover:underline"
													>
														<ExternalLink className="h-3 w-3 shrink-0" />
														{t("settingsSections.about.preflightViewGithub")}
													</a>
												) : null}
												<Button
													size="sm"
													variant="ghost"
													icon={RefreshCw}
													onClick={() => void runPreflight(status.current ?? ompVersion ?? undefined, status.latest ?? undefined)}
												>
													{t("settingsSections.about.recheck")}
												</Button>
											</div>
										</div>
									) : preflight.status === "review" ? (
										(() => {
											const totalTouchedFiles = preflight.touchedAreas.reduce((sum, area) => sum + area.files.length, 0);
											return (
												<div className="space-y-2">
													<div className="flex flex-wrap items-center justify-between gap-2">
														<div className="flex flex-wrap items-center gap-2">
															<Chip tone="warning" icon={AlertTriangle}>
																{t("settingsSections.about.preflightReview", { count: String(preflight.touchedAreas.length) })}
															</Chip>
															<span className="text-[var(--text-muted)]">
																{t("settingsSections.about.preflightChangedFiles", { count: String(preflight.totalChangedFiles) })}
															</span>
														</div>
														<div className="flex flex-wrap items-center gap-2">
															{preflight.compareUrl ? (
																<a
																	href={preflight.compareUrl}
																	target="_blank"
																	rel="noreferrer"
																	onClick={(e) => {
																		e.preventDefault();
																		void openUrl(preflight.compareUrl);
																	}}
																	className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-[var(--accent)] hover:underline"
																>
																	<ExternalLink className="h-3 w-3 shrink-0" />
																	{t("settingsSections.about.preflightViewGithub")}
																</a>
															) : null}
															<Button
																size="sm"
																variant="ghost"
																icon={RefreshCw}
																onClick={() => void runPreflight(status.current ?? ompVersion ?? undefined, status.latest ?? undefined)}
															>
																{t("settingsSections.about.recheck")}
															</Button>
														</div>
													</div>
													{preflight.touchedAreas.length > 0 ? (
														<div className="flex flex-wrap items-center gap-1.5">
															{preflight.touchedAreas.map((area) => (
																<Chip key={area.area} tone="neutral">
																	{area.label} ({area.files.length})
																</Chip>
															))}
														</div>
													) : null}
													{totalTouchedFiles > 0 ? (
														<div>
															<Button
																size="sm"
																variant="ghost"
																icon={preflightFilesOpen ? ChevronDown : ChevronRight}
																aria-expanded={preflightFilesOpen}
																onClick={() => setPreflightFilesOpen((v) => !v)}
															>
																{preflightFilesOpen
																	? t("settingsSections.about.preflightCollapseFiles")
																	: t("settingsSections.about.preflightExpandFiles", { count: String(totalTouchedFiles) })}
															</Button>
															{preflightFilesOpen ? (
																<div className="mt-1.5 space-y-2 rounded-md bg-[var(--bg-panel)] p-2.5 hairline">
																	{preflight.touchedAreas.map((area) => (
																		<div key={area.area} className="space-y-1">
																			<div className="text-[11px] font-medium text-[var(--text)]">
																				{area.label}
																			</div>
																			<ul className="space-y-0.5 pl-2">
																				{area.files.map((file) => (
																					<li key={file} className="font-mono text-[11px] break-all text-[var(--text-muted)]">
																						{file}
																					</li>
																				))}
																			</ul>
																		</div>
																	))}
																</div>
															) : null}
														</div>
													) : null}
													<p className="text-[11px] leading-4 text-[var(--text-muted)]">
														{t("settingsSections.about.preflightReviewNote")}
													</p>
													{preflight.note ? (
														<p className="whitespace-pre-wrap break-words text-[11px] leading-4 text-[var(--text-dim)]">
															{preflight.note}
														</p>
													) : null}
												</div>
											);
										})()
									) : (
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex min-w-0 flex-1 items-start gap-2 text-[var(--text-muted)]">
												<AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" />
												<span className="whitespace-pre-wrap break-words">
													{preflight.note || t("settingsSections.about.preflightUnreachableFallback")}
												</span>
											</div>
											<div className="flex shrink-0 flex-wrap items-center gap-2">
												{preflight.compareUrl ? (
													<a
														href={preflight.compareUrl}
														target="_blank"
														rel="noreferrer"
														onClick={(e) => {
															e.preventDefault();
															void openUrl(preflight.compareUrl);
														}}
														className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-[var(--accent)] hover:underline"
													>
														<ExternalLink className="h-3 w-3 shrink-0" />
														{t("settingsSections.about.preflightViewGithub")}
													</a>
												) : null}
												<Button
													size="sm"
													variant="ghost"
													icon={RefreshCw}
													onClick={() => void runPreflight(status.current ?? ompVersion ?? undefined, status.latest ?? undefined)}
												>
													{t("settingsSections.about.recheck")}
												</Button>
											</div>
										</div>
									)
								) : (
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="text-[var(--text-muted)]">
											{t("settingsSections.about.preflightReviewNote")}
										</span>
										<Button
											size="sm"
											variant="ghost"
											icon={RefreshCw}
											onClick={() => void runPreflight(status.current ?? ompVersion ?? undefined, status.latest ?? undefined)}
										>
											{t("settingsSections.about.preflightCheckAction")}
										</Button>
									</div>
								)}
							</div>
						) : null}

						{selfTest && !updating ? (
							<div className="rounded-lg hairline bg-[var(--well-bg)] p-3 text-xs space-y-2">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex flex-wrap items-center gap-2">
										<Chip
											tone={selfTest.passed ? "success" : selfTest.criticalFailure ? "danger" : "warning"}
											icon={selfTest.passed ? CheckCircle2 : selfTest.criticalFailure ? XCircle : AlertTriangle}
										>
											{selfTest.passed
												? t("settingsSections.about.selfTestPassed")
												: selfTest.criticalFailure
													? t("settingsSections.about.selfTestFailed")
													: t("settingsSections.about.selfTestWarnings")}
										</Chip>
										<span className="font-medium text-[var(--text)]">
											{t("settingsSections.about.selfTestTitle")}
										</span>
										{selfTest.version ? (
											<span className="font-mono text-[11px] text-[var(--text-muted)]">
												{selfTest.version}
											</span>
										) : null}
										<span className="font-mono text-[11px] text-[var(--text-dim)]">
											{t("settingsSections.about.selfTestDuration", { ms: String(selfTest.durationMs) })}
										</span>
									</div>
									<Button
										size="sm"
										variant="ghost"
										icon={RefreshCw}
										loading={selfTestRunning}
										disabled={selfTestRunning}
										onClick={() => void runSelfTest()}
									>
										{t("settingsSections.about.rerunSelfTest")}
									</Button>
								</div>
								<ul className="divide-y divide-[var(--border-divider)] rounded-md bg-[var(--bg-panel)] hairline">
									{selfTest.checks.map((item) => {
										const outcome = selfTestCheckOutcome(item);
										return (
											<li key={item.id} className="px-2.5 py-2 space-y-1">
												<div className="flex flex-wrap items-center gap-2">
													<Chip tone={outcome.tone} icon={outcome.icon}>
														{t(outcome.labelKey)}
													</Chip>
													<Chip tone={item.severity === "critical" ? "danger" : "warning"}>
														{item.severity === "critical"
															? t("settingsSections.about.selfTestSeverityCritical")
															: t("settingsSections.about.selfTestSeverityWarning")}
													</Chip>
													<span className="min-w-0 flex-1 break-words text-[var(--text)]">
														{["version", "rpc_handshake", "extension_probe", "transcript_contract"].includes(item.id)
															? t(`settingsSections.about.selfTestChecks.${item.id as "version" | "rpc_handshake" | "extension_probe" | "transcript_contract"}`)
															: item.label}
													</span>
												</div>
												{item.detail ? (
													<pre className="whitespace-pre-wrap break-all rounded bg-[var(--well-bg)] px-2 py-1.5 font-mono text-[11px] text-[var(--text-muted)]">
														{item.detail}
													</pre>
												) : null}
											</li>
										);
									})}
								</ul>
							</div>
						) : null}

						{status?.updateAvailable && ompUpdateNotes ? (
							<div className="max-h-80 overflow-y-auto rounded-md bg-[var(--well-bg)] p-3 text-xs text-[var(--text-muted)]">
								<div className="mb-1 font-semibold text-[var(--text-normal)]">
									{t("settingsSections.about.appReleaseNotes")}{status.current && status.latest ? ` (v${status.current} → v${status.latest})` : ""}
								</div>
								<Markdown text={ompUpdateNotes} remote />
							</div>
						) : null}

						{error && !checking && !updating && detailsOpen ? (
							<div className="relative">
								<pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--well-bg)] p-2 pr-16 font-mono text-[11px] text-[var(--text-muted)]">
									{lastOutput ?? error}
								</pre>
								<IconButton
									size="sm"
									icon={Copy}
									label={t("settingsSections.about.copyDetails")}
									className="absolute right-2 top-2"
									onClick={() => void copyOutput()}
								/>
							</div>
						) : null}
					</div>
				</SettingRow>
				{pendingIds.length > 0 ? (
					<SettingRow
						label={t("settingsSections.about.sessionSwitchRow")}
						description={t("settingsSections.about.sessionSwitchDesc", { count: pendingIds.length, list: pendingIds.map(nameOf).join(locale === "zh-CN" ? "、" : ", ") })}
						control={
							<Button icon={RotateCw} loading={switching} onClick={() => void handleSwitchNow()}>
								{t("settingsSections.about.switchNow")}
							</Button>
						}
					/>
				) : null}
				<SettingRow
					label={t("settingsSections.about.autoUpdateLabel")}
					infoTip={`${t("settingsSections.about.autoUpdateDesc")}\n${t("settingsSections.about.checkIntervalHint")}`}
					status={ompSave.status}
					statusError={ompSave.error}
					onActivate={() => void ompSave.run(() => save({ ompAutoUpdate: !settings?.ompAutoUpdate }))}
					control={
						<div className="flex items-center gap-3">
							{settings?.ompAutoUpdate === true ? (
								<div className="flex items-center gap-1.5 pr-1 border-r border-[var(--border)]" onClick={(e) => e.stopPropagation()}>
									<span className="text-xs text-[var(--text-dim)]">{t("settingsSections.about.every")}</span>
									<CommitInput
										type="number"
										min={1}
										max={720}
										className="w-16"
										aria-label={t("settingsSections.about.checkIntervalAria")}
										value={String(settings?.ompCheckIntervalHours ?? 24)}
										normalize={normalizeHours}
										onCommit={(v) => void ompSave.run(() => save({ ompCheckIntervalHours: Number(v) }))}
									/>
									<span className="text-xs text-[var(--text-dim)]">{t("settingsSections.about.hours")}</span>
								</div>
							) : null}
							<Switch
								checked={settings?.ompAutoUpdate === true}
								onChange={(checked) => void ompSave.run(() => save({ ompAutoUpdate: checked }))}
							/>
						</div>
					}
				/>
				<SettingRow
					label={t(ompLastUpdate ? "settingsSections.about.lastUpdateChanges" : "settingsSections.about.allChangelog")}
					description={ompLastUpdate ? (
						<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-dim)]">
							<span className="font-mono">{t("settingsSections.about.lastUpdateRange", { from: ompLastUpdate.fromVersion, to: ompLastUpdate.toVersion })}</span>
							{ompRangeEntries.length > 1 ? <span>{t("settingsSections.about.lastUpdateVersions", { count: String(ompRangeEntries.length) })}</span> : null}
							<span>{timeAgo(ompLastUpdate.updatedAt)}</span>
						</div>
					) : t("settingsSections.about.allChangelogDesc")}
					control={
						<div className="flex items-center gap-2">
							{ompLastUpdate ? <Button size="sm" variant="ghost" className="whitespace-nowrap" onClick={() => {
								setOmpChangelogExpanded(true);
								setOmpShowAll((v) => !v);
							}}>{t(ompShowAll ? "settingsSections.about.viewLastUpdateOnly" : "settingsSections.about.viewAllVersions")}</Button> : null}
							<Button size="sm" variant="ghost" className="whitespace-nowrap" icon={ompChangelogOpen ? ChevronDown : ChevronRight}
								aria-expanded={ompChangelogOpen} onClick={() => setOmpChangelogExpanded(!ompChangelogOpen)}>
								{t(ompChangelogOpen ? "settingsSections.about.hideChangelog" : "settingsSections.about.showChangelog")}
							</Button>
						</div>
					}
				>
					{ompChangelogOpen ? (
						<div className="mt-2 max-h-80 overflow-y-auto rounded-md bg-[var(--well-bg)] p-3 text-xs text-[var(--text-muted)]">
							{ompActiveMarkdown ? <Markdown text={ompActiveMarkdown} remote /> : ompChangelogLoading ? (
								<span className="inline-flex items-center gap-2"><Loader2 size={12} className="animate-spin" />{t("settingsSections.about.changelogLoading")}</span>
							) : ompChangelogError ? (
								<div className="flex flex-wrap items-center gap-2"><span>{t("settingsSections.about.changelogLoadFailed")}</span>
									<Button size="sm" variant="ghost" className="whitespace-nowrap" onClick={() => void loadOmpChangelog(true)}>{t("settingsSections.about.retry")}</Button>
								</div>
							) : <span>{t("settingsSections.about.changelogEmpty")}</span>}
						</div>
					) : null}
				</SettingRow>
			</SettingsCard>

			<OmpSections page="about" />
		</div>
	);
}
