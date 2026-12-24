import {
	AlertCircle,
	CheckCircle2,
	ChevronUp,
	CircleDashed,
	Compass,
	ExternalLink,
	FolderOpen,
	Info,
	RefreshCw,
	RotateCw,
	ShieldCheck,
	SlidersHorizontal,
	Sparkles,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { errMsg } from "../../lib/dialogs";
import {
	macosOpenPermissionPane,
	macosPermissionsStatus,
	macosRevealCurrentApp,
	type MacosPermissionEntry,
	type MacosPermissionId,
	type MacosPermissionState,
	type MacosPermissionsStatus,
} from "../../lib/ipc";
import { useAppUpdate } from "../../stores/appUpdate";
import { useT } from "../../stores/language";
import {
	DETECTABLE_PERMISSIONS,
	MacosPermissionGuideCard,
} from "./MacosPermissionGuideCard";
import { Button, Chip } from "./ui";

const CORE_PERMISSION_IDS: readonly MacosPermissionId[] = [
	"accessibility",
	"screenRecording",
	"fullDiskAccess",
];

const PERMISSION_GROUPS: readonly {
	id: "core" | "additional";
	items: readonly MacosPermissionId[];
}[] = [
	{
		id: "core",
		items: CORE_PERMISSION_IDS,
	},
	{
		id: "additional",
		items: [
			"reminders",
			"calendars",
			"contacts",
			"microphone",
			"automation",
			"filesAndFolders",
			"localNetwork",
			"developerTools",
		],
	},
];

const FALLBACK_ENTRIES: readonly MacosPermissionEntry[] = [
	{ id: "accessibility", state: "unknown", canPrompt: false },
	{ id: "screenRecording", state: "unknown", canPrompt: false },
	{ id: "fullDiskAccess", state: "unknown", canPrompt: false },
	{ id: "localNetwork", state: "unknown", canPrompt: false },
	{ id: "developerTools", state: "unknown", canPrompt: false },
	{ id: "reminders", state: "notDetermined", canPrompt: false },
	{ id: "calendars", state: "notDetermined", canPrompt: false },
	{ id: "automation", state: "unknown", canPrompt: false },
	{ id: "contacts", state: "notDetermined", canPrompt: false },
	{ id: "microphone", state: "notDetermined", canPrompt: false },
	{ id: "filesAndFolders", state: "unknown", canPrompt: false },
];

const LIVE_POLL_INTERVAL_MS = 1200;

export interface MacosPermissionsDialogProps {
	onClose: () => void;
	initialStatus?: MacosPermissionsStatus | null;
	onStatusChange?: (status: MacosPermissionsStatus) => void;
}

function statusBadgeProps(
	state: MacosPermissionState,
	waitingRestart: boolean,
	t: (key: string) => string,
): { tone: "success" | "warning" | "neutral"; icon: typeof CheckCircle2; label: string } {
	if (state === "granted") {
		return {
			tone: "success",
			icon: CheckCircle2,
			label: t("settingsSections.general.permissionsDialog.statusGranted"),
		};
	}
	if (waitingRestart) {
		return {
			tone: "warning",
			icon: RotateCw,
			label: t("settingsSections.general.permissionsDialog.statusWaitingRestart"),
		};
	}
	switch (state) {
		case "denied":
			return {
				tone: "warning",
				icon: AlertCircle,
				label: t("settingsSections.general.permissionsDialog.statusNotEnabled"),
			};
		case "notDetermined":
			return {
				tone: "neutral",
				icon: CircleDashed,
				label: t("settingsSections.general.permissionsDialog.statusNotEnabled"),
			};
		case "unknown":
			return {
				tone: "neutral",
				icon: SlidersHorizontal,
				label: t("settingsSections.general.permissionsDialog.statusInSettings"),
			};
	}
}

export function MacosPermissionsDialog({
	onClose,
	initialStatus = null,
	onStatusChange,
}: MacosPermissionsDialogProps) {
	const { t } = useT();
	const [status, setStatus] = useState<MacosPermissionsStatus | null>(initialStatus);
	const [checking, setChecking] = useState(false);
	const [revealing, setRevealing] = useState(false);
	const restarting = useAppUpdate((s) => s.restarting || s.downloading);
	const cancelWait = useAppUpdate((s) => s.cancelWait);
	const [openingId, setOpeningId] = useState<MacosPermissionId | null>(null);
	const [activeGuideId, setActiveGuideId] = useState<MacosPermissionId | null>(null);
	const [guidedQueue, setGuidedQueue] = useState<MacosPermissionId[]>([]);
	const [pendingRestartIds, setPendingRestartIds] = useState<Set<MacosPermissionId>>(
		() => new Set(),
	);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ tone: "success" | "info"; text: string } | null>(null);

	const reqSeq = useRef(0);
	const mountedRef = useRef(true);
	const onStatusChangeRef = useRef(onStatusChange);
	onStatusChangeRef.current = onStatusChange;
	const rowRefs = useRef<Partial<Record<MacosPermissionId, HTMLDivElement | null>>>({});

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const refresh = useCallback(
		async (opts?: { silent?: boolean }) => {
			const seq = ++reqSeq.current;
			const silent = opts?.silent === true;
			if (!silent) setChecking(true);
			try {
				const next = await macosPermissionsStatus();
				if (!mountedRef.current || seq !== reqSeq.current) return null;
				setStatus(next);
				if (!silent) setError(null);
				onStatusChangeRef.current?.(next);
				return next;
			} catch (err) {
				if (!mountedRef.current || seq !== reqSeq.current) return null;
				if (!silent) {
					setError(
						t("settingsSections.general.permissionsDialog.loadFailed", { error: errMsg(err) }),
					);
				}
				return null;
			} finally {
				if (!silent && mountedRef.current && seq === reqSeq.current) setChecking(false);
			}
		},
		[t],
	);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	useEffect(() => {
		const onFocus = () => {
			void refresh();
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [refresh]);

	const entryMap = useMemo(
		() => new Map((status?.permissions ?? FALLBACK_ENTRIES).map((e) => [e.id, e])),
		[status],
	);

	const activeEntry = activeGuideId ? entryMap.get(activeGuideId) : undefined;
	const shouldPollLive =
		activeGuideId !== null &&
		Boolean(DETECTABLE_PERMISSIONS[activeGuideId]) &&
		activeEntry?.state !== "granted";

	// Poll every 1.2s while a detectable ungranted permission's guide card is open
	// so toggling the switch in System Settings flips green immediately.
	useEffect(() => {
		if (!shouldPollLive) return;
		const timer = window.setInterval(() => {
			void refresh({ silent: true });
		}, LIVE_POLL_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, [shouldPollLive, refresh]);

	const openSettingsFor = useCallback(
		async (id: MacosPermissionId) => {
			setOpeningId(id);
			setError(null);
			try {
				await macosOpenPermissionPane(id);
			} catch (err) {
				if (mountedRef.current) {
					setError(
						t("settingsSections.general.permissionsDialog.openFailed", { error: errMsg(err) }),
					);
				}
			} finally {
				if (mountedRef.current) setOpeningId(null);
			}
		},
		[t],
	);

	// Clear pending-restart badges once macOS reports them granted,
	// and auto-advance guided setup when the currently focused permission turns green.
	useEffect(() => {
		if (!status) return;
		const grantedIds = new Set(
			status.permissions.filter((p) => p.state === "granted").map((p) => p.id),
		);

		setPendingRestartIds((prev) => {
			if (prev.size === 0) return prev;
			let changed = false;
			const next = new Set(prev);
			for (const id of prev) {
				if (grantedIds.has(id)) {
					next.delete(id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});

		if (activeGuideId && grantedIds.has(activeGuideId)) {
			const title = t(`settingsSections.general.permissionsDialog.items.${activeGuideId}.title`);
			setNotice({
				tone: "success",
				text: t("settingsSections.general.permissionsDialog.feedbackGranted", { title }),
			});
			if (guidedQueue.length > 0) {
				const nextId = guidedQueue.find(
					(id) => id !== activeGuideId && !grantedIds.has(id) && !pendingRestartIds.has(id),
				);
				if (nextId) {
					setActiveGuideId(nextId);
					rowRefs.current[nextId]?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
					void openSettingsFor(nextId);
				} else {
					setActiveGuideId(null);
					setGuidedQueue([]);
				}
			} else {
				setActiveGuideId(null);
			}
		}
	}, [status, activeGuideId, guidedQueue, pendingRestartIds, openSettingsFor, t]);

	const handleDirectAllow = async (id: MacosPermissionId) => {
		setOpeningId(id);
		setError(null);
		setNotice(null);
		const title = t(`settingsSections.general.permissionsDialog.items.${id}.title`);
		try {
			const result = await macosOpenPermissionPane(id, true);
			if (!mountedRef.current) return;
			await refresh();
			if (!mountedRef.current) return;
			if (result.granted === true) {
				setActiveGuideId((prev) => (prev === id ? null : prev));
				setNotice({
					tone: "success",
					text: t("settingsSections.general.permissionsDialog.feedbackGranted", { title }),
				});
			} else if (result.granted === false) {
				setActiveGuideId(id);
				setNotice({
					tone: "info",
					text: t("settingsSections.general.permissionsDialog.feedbackDenied", { title }),
				});
			} else if (result.prompted) {
				setActiveGuideId(id);
				setNotice({
					tone: "info",
					text: t("settingsSections.general.permissionsDialog.feedbackPromptTimedOut", { title }),
				});
			}
		} catch (err) {
			if (mountedRef.current) {
				setError(
					t("settingsSections.general.permissionsDialog.openFailed", { error: errMsg(err) }),
				);
			}
		} finally {
			if (mountedRef.current) setOpeningId(null);
		}
	};

	const handleSetupClick = (id: MacosPermissionId) => {
		if (activeGuideId === id) {
			setActiveGuideId(null);
			if (guidedQueue.includes(id)) setGuidedQueue([]);
			return;
		}
		setNotice(null);
		setActiveGuideId(id);
		void openSettingsFor(id);
	};

	const handleStartGuide = () => {
		const missing = CORE_PERMISSION_IDS.filter(
			(id) => entryMap.get(id)?.state !== "granted",
		);
		if (missing.length === 0) return;
		setNotice(null);
		setGuidedQueue(missing);
		setActiveGuideId(missing[0]);
		rowRefs.current[missing[0]]?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
		void openSettingsFor(missing[0]);
	};

	const handleExitGuide = () => {
		setGuidedQueue([]);
		setActiveGuideId(null);
	};

	const handleGuideStepTo = (index: number) => {
		const target = guidedQueue[index];
		if (!target) return;
		setNotice(null);
		setActiveGuideId(target);
		rowRefs.current[target]?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
		void openSettingsFor(target);
	};

	const handleMarkEnabledAndNext = (id: MacosPermissionId) => {
		setPendingRestartIds((prev) => {
			const next = new Set(prev);
			next.add(id);
			return next;
		});
		const remainingCore = CORE_PERMISSION_IDS.filter(
			(cid) =>
				cid !== id &&
				entryMap.get(cid)?.state !== "granted" &&
				!pendingRestartIds.has(cid),
		);
		const nextId = remainingCore[0];
		if (nextId) {
			setActiveGuideId(nextId);
			rowRefs.current[nextId]?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
			void openSettingsFor(nextId);
		} else {
			setActiveGuideId(null);
			setGuidedQueue([]);
		}
	};

	const handleReveal = async () => {
		if (revealing) return;
		setRevealing(true);
		setError(null);
		try {
			await macosRevealCurrentApp();
		} catch (err) {
			if (mountedRef.current) {
				setError(
					t("settingsSections.general.permissionsDialog.revealFailed", { error: errMsg(err) }),
				);
			}
		} finally {
			if (mountedRef.current) setRevealing(false);
		}
	};

	const handleRelaunch = async () => {
		if (restarting) return;
		setError(null);
		try {
			await useAppUpdate.getState().relaunchApp("permissions");
			if (mountedRef.current) {
				const update = useAppUpdate.getState();
				if (update.error) throw new Error(update.error);
			}
		} catch (err) {
			if (mountedRef.current) {
				setError(
					t("settingsSections.general.permissionsDialog.relaunchFailed", {
						appName,
						error: errMsg(err),
					}),
				);
			}
		}
	};

	const appName = status?.appName || "Vecway";
	const showDevUnbundledNotice = status?.isBundled === false;
	const grantedCoreCount = CORE_PERMISSION_IDS.filter(
		(id) => entryMap.get(id)?.state === "granted",
	).length;
	const missingCoreIds = CORE_PERMISSION_IDS.filter(
		(id) => entryMap.get(id)?.state !== "granted",
	);
	const isGuiding = guidedQueue.length > 0 && activeGuideId !== null;
	const guidedIdx = isGuiding ? guidedQueue.indexOf(activeGuideId) : -1;

	return (
		<Modal
			size="lg"
			onClose={onClose}
			ariaLabel={t("settingsSections.general.permissionsDialog.title")}
			className="max-w-xl"
		>
			{/* Header */}
			<div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-divider)] px-5 py-4">
				<div className="flex min-w-0 items-start gap-3">
					<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]">
						<ShieldCheck className="h-5 w-5" />
					</div>
					<div className="min-w-0">
						<h2 className="text-sm font-semibold leading-5 tracking-[-0.015em] text-[var(--text)]">
							{t("settingsSections.general.permissionsDialog.title")}
						</h2>
						<p className="mt-0.5 text-xs leading-4 text-[var(--text-60)]">
							{t("settingsSections.general.permissionsDialog.subtitle", { appName })}
						</p>
					</div>
				</div>
				<button
					type="button"
					onClick={onClose}
					title={t("components.closeEsc")}
					aria-label={t("common.close")}
					className="shrink-0 rounded-md p-1 text-[var(--text-40)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
				>
					<X className="h-4 w-4" />
				</button>
			</div>

			{/* Scrollable body */}
			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
				{/* Core readiness summary + guided setup entry */}
				<div
					data-testid="permissions-summary-banner"
					className={
						missingCoreIds.length === 0
							? "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_srgb,var(--status-success)_30%,transparent)] bg-[color-mix(in_srgb,var(--status-success)_8%,transparent)] px-3.5 py-2.5"
							: "flex flex-wrap items-center justify-between gap-3 rounded-xl hairline bg-[var(--well-bg)] px-3.5 py-2.5"
					}
				>
					<div className="flex min-w-0 items-center gap-2.5">
						{missingCoreIds.length === 0 ? (
							<CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--status-success)]" />
						) : (
							<Compass className="h-4 w-4 shrink-0 text-[var(--accent)]" />
						)}
						<div className="min-w-0">
							<p className="text-xs font-semibold leading-4 text-[var(--text)]">
								{missingCoreIds.length === 0
									? t("settingsSections.general.permissionsDialog.summaryReady")
									: t("settingsSections.general.permissionsDialog.summaryProgress", {
											granted: String(grantedCoreCount),
											total: String(CORE_PERMISSION_IDS.length),
										})}
							</p>
							{missingCoreIds.length > 0 && (
								<p className="mt-0.5 text-[11px] leading-4 text-[var(--text-60)]">
									{isGuiding && guidedIdx >= 0
										? t("settingsSections.general.permissionsDialog.guideProgress", {
												current: String(guidedIdx + 1),
												total: String(guidedQueue.length),
											})
										: t("settingsSections.general.permissionsDialog.summaryMissing", {
												remaining: String(missingCoreIds.length),
											})}
								</p>
							)}
						</div>
					</div>
					{missingCoreIds.length > 0 &&
						(isGuiding ? (
							<Button size="sm" variant="ghost" onClick={handleExitGuide}>
								{t("settingsSections.general.permissionsDialog.exitGuide")}
							</Button>
						) : (
							<Button size="sm" variant="primary" icon={Sparkles} onClick={handleStartGuide}>
								{t("settingsSections.general.permissionsDialog.startGuide")}
							</Button>
						))}
				</div>

				{/* Pending restart bar after user marked restart-required permissions enabled */}
				{pendingRestartIds.size > 0 && (
					<div
						data-testid="pending-restart-banner"
						className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color-mix(in_srgb,var(--status-warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-warning)_10%,transparent)] px-3.5 py-2.5"
					>
						<p className="min-w-0 flex-1 text-xs leading-4 text-[var(--text)]">
							{t("settingsSections.general.permissionsDialog.pendingRestartBanner", {
								appName,
							})}
						</p>
						<Button
							size="sm"
							variant="primary"
							icon={RotateCw}
							loading={restarting && !cancelWait}
							onClick={cancelWait ?? (() => void handleRelaunch())}
						>
							{cancelWait ? t("settingsSections.about.appWaitCancel") : t("settingsSections.general.permissionsDialog.relaunchApp", { appName })}
						</Button>
					</div>
				)}

				{/* Dev-only note: strictly hidden in packaged .app release builds */}
				{showDevUnbundledNotice && (
					<div
						data-testid="dev-unbundled-notice"
						className="flex items-start gap-2 rounded-lg hairline bg-[var(--well-bg)] px-3 py-2 text-[11px] leading-4 text-[var(--text-60)]"
					>
						<Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-40)]" />
						<span>
							{t("settingsSections.general.permissionsDialog.devUnbundledNotice", {
								appName,
							})}
						</span>
					</div>
				)}

				{error && (
					<div
						role="alert"
						className="rounded-lg border border-[color-mix(in_srgb,var(--status-error)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-error)_10%,transparent)] px-3 py-2 text-xs text-[var(--status-error)]"
					>
						{error}
					</div>
				)}

				{notice && !error && (
					<div
						role="status"
						className={
							notice.tone === "success"
								? "rounded-lg border border-[color-mix(in_srgb,var(--status-success)_35%,transparent)] bg-[color-mix(in_srgb,var(--status-success)_10%,transparent)] px-3 py-2 text-xs text-[var(--status-success)]"
								: "rounded-lg hairline bg-[var(--well-bg)] px-3 py-2 text-xs text-[var(--text-80)]"
						}
					>
						{notice.text}
					</div>
				)}

				{/* Grouped permission rows (all directly visible, never collapsed) */}
				<div className="space-y-4">
					{PERMISSION_GROUPS.map((group) => (
						<section key={group.id} data-permission-group={group.id}>
							<h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-40)]">
								{t(`settingsSections.general.permissionsDialog.groups.${group.id}`)}
							</h3>
							<div className="divide-y divide-[var(--border-divider)]">
								{group.items.map((id) => {
									const entry =
										entryMap.get(id) ?? FALLBACK_ENTRIES.find((e) => e.id === id)!;
									const waitingRestart =
										entry.state !== "granted" && pendingRestartIds.has(entry.id);
									const badge = statusBadgeProps(entry.state, waitingRestart, t);
									const isBusy = openingId === entry.id;
									const isExpanded = activeGuideId === entry.id;
									const isDirectAllow =
										entry.canPrompt && entry.state === "notDetermined";
									const title = t(
										`settingsSections.general.permissionsDialog.items.${entry.id}.title`,
									);
									const desc = t(
										`settingsSections.general.permissionsDialog.items.${entry.id}.desc`,
									);
									const otherCoreRemaining = CORE_PERMISSION_IDS.some(
										(cid) =>
											cid !== entry.id &&
											entryMap.get(cid)?.state !== "granted" &&
											!pendingRestartIds.has(cid),
									);

									return (
										<div
											key={entry.id}
											ref={(el) => {
												rowRefs.current[entry.id] = el;
											}}
											data-permission-id={entry.id}
											className="py-3 first:pt-1 last:pb-1"
										>
											<div className="flex items-center justify-between gap-4">
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-2">
														<span className="text-[13px] font-medium leading-5 text-[var(--text)]">
															{title}
														</span>
														<Chip tone={badge.tone} icon={badge.icon}>
															{badge.label}
														</Chip>
													</div>
													<p className="mt-0.5 text-xs leading-[18px] text-[var(--text-60)]">
														{desc}
													</p>
												</div>
												<div className="flex shrink-0 items-center">
													{entry.state === "granted" ? (
														<Button
															size="sm"
															variant="ghost"
															loading={isBusy}
															className="text-[var(--text-40)] hover:text-[var(--text)]"
															aria-label={`${t("settingsSections.general.permissionsDialog.actionViewSettings")} - ${title}`}
															onClick={() => void openSettingsFor(entry.id)}
														>
															{t("settingsSections.general.permissionsDialog.actionViewSettings")}
														</Button>
													) : isDirectAllow ? (
														<Button
															size="sm"
															variant="secondary"
															loading={isBusy}
															aria-label={`${t("settingsSections.general.permissionsDialog.actionAllow")} - ${title}`}
															onClick={() => void handleDirectAllow(entry.id)}
														>
															{t("settingsSections.general.permissionsDialog.actionAllow")}
														</Button>
													) : (
														<Button
															size="sm"
															variant={
																isExpanded
																	? "ghost"
																	: group.id === "core"
																		? "primary"
																		: "secondary"
															}
															icon={isExpanded ? ChevronUp : ExternalLink}
															loading={isBusy}
															aria-expanded={isExpanded}
															aria-label={`${t(
																isExpanded
																	? "settingsSections.general.permissionsDialog.actionHideGuide"
																	: entry.state === "unknown"
																		? "settingsSections.general.permissionsDialog.actionOpenSettings"
																		: "settingsSections.general.permissionsDialog.actionSetup",
															)} - ${title}`}
															onClick={() => handleSetupClick(entry.id)}
														>
															{t(
																isExpanded
																	? "settingsSections.general.permissionsDialog.actionHideGuide"
																	: entry.state === "unknown"
																		? "settingsSections.general.permissionsDialog.actionOpenSettings"
																		: "settingsSections.general.permissionsDialog.actionSetup",
															)}
														</Button>
													)}
												</div>
											</div>

											{isExpanded && (
												<MacosPermissionGuideCard
													id={entry.id}
													title={title}
													state={entry.state}
													appName={appName}
													opening={isBusy}
													revealing={revealing}
													restarting={restarting}
													onReopenSettings={() => void openSettingsFor(entry.id)}
													onRevealApp={() => void handleReveal()}
													onRelaunch={() => void handleRelaunch()}
													onMarkEnabledNext={
														group.id === "core" && otherCoreRemaining
															? () => handleMarkEnabledAndNext(entry.id)
															: undefined
													}
													wizard={
														isGuiding && guidedIdx >= 0
															? {
																	current: guidedIdx + 1,
																	total: guidedQueue.length,
																	onPrev: () => handleGuideStepTo(guidedIdx - 1),
																	onNext: () => handleGuideStepTo(guidedIdx + 1),
																}
															: undefined
													}
												/>
											)}
										</div>
									);
								})}
							</div>
						</section>
					))}
				</div>

				<p className="text-[11px] leading-4 text-[var(--text-40)]">
					{t("settingsSections.general.permissionsDialog.otherCapabilitiesNote")}
				</p>
			</div>

			{/* Footer */}
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-divider)] px-5 py-3">
				<div className="flex items-center gap-2">
					<Button
						size="sm"
						variant="secondary"
						icon={RefreshCw}
						loading={checking}
						onClick={() => void refresh()}
					>
						{t("settingsSections.general.permissionsDialog.recheck")}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						icon={FolderOpen}
						loading={revealing}
						onClick={() => void handleReveal()}
					>
						{t("settingsSections.general.permissionsDialog.revealInFinder")}
					</Button>
				</div>
				<Button size="sm" variant="primary" onClick={onClose}>
					{t("settingsSections.general.permissionsDialog.done")}
				</Button>
			</div>
		</Modal>
	);
}
