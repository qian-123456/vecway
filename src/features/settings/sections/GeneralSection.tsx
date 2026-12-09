/**
 * Settings ▸ 通用 (`general`): new-session defaults, automation, UI switches,
 * Git delivery, plus the omp 系统 section (sleep prevention).
 */
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { AlertTriangle, CheckCircle2, ChevronRight, FolderOpen, RotateCcw, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isLocaleLoaded, loadLocale, SUPPORTED_LOCALES, type Locale } from "../../../lib/i18n";
import { useT } from "../../../stores/language";
import { Segmented } from "../../../components/Segmented";
import { errMsg } from "../../../lib/dialogs";
import { macosPermissionsStatus, ompConfigSet, type MacosPermissionsStatus } from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { useOmpUpdate } from "../../../stores/ompUpdate";
import { toModelKey } from "../../../lib/models";
import { formatShortModel } from "../../chat/turnGrouping";
import { asRecord, roleValue, splitRoleValue } from "../modelRoles";
import { useOmpConfigStore } from "../ompConfigStore";
import { useSettingsNav } from "../settingsNav";
import { openSettingsTarget } from "../settingsTargets";
import { useAppSettings, useCatalogModels } from "../useAppSettings";
import { OmpSections } from "../OmpSettingsList";
import {
	Button,
	Chip,
	CommitInput,
	SectionHeader,
	SettingRow,
	SettingsCard,
	ToggleRow,
	useSaveStatus,
} from "../ui";
import { SectionJumpBar } from "../SectionJumpBar";
import { MacosPermissionsDialog } from "../MacosPermissionsDialog";
import { IdeasDispatchPromptsControl } from "./IdeasDispatchPromptsControl";

type ApprovalMode = "always-ask" | "write" | "yolo";
const AUTOMATION_OVERLAP_POLICIES = ["skip", "coalesce", "queue", "parallel"] as const;


export function GeneralSection() {
	const { locale, setLocale, t } = useT();
	const pendingLocaleRef = useRef<Locale | null>(null);
	const { settings, save } = useAppSettings();
	const { models } = useCatalogModels();
	const { navigate } = useSettingsNav();
	const approvalSave = useSaveStatus();
	const overlapSave = useSaveStatus();
	const ideasDirSave = useSaveStatus();
	const ideasDispatchSave = useSaveStatus();
	const ompEntries = useOmpConfigStore((s) => s.entries);
	const ompLoaded = useOmpConfigStore((s) => s.loaded);
	const loadOmp = useOmpConfigStore((s) => s.load);

	const [permStatus, setPermStatus] = useState<MacosPermissionsStatus | null>(null);
	const [permissionsOpen, setPermissionsOpen] = useState(false);
	const ompSelfTest = useOmpUpdate((s) => s.selfTest);
	const ompSelfTestRunning = useOmpUpdate((s) => s.selfTestRunning);
	const ompUpdating = useOmpUpdate((s) => s.updating);
	const runOmpSelfTest = useOmpUpdate((s) => s.runSelfTest);

	useEffect(() => {
		let alive = true;
		const load = () => {
			macosPermissionsStatus()
				.then((s) => {
					if (alive) setPermStatus(s);
				})
				.catch(() => {
					// Ignore when Tauri IPC is unavailable (e.g. non-Tauri unit tests)
				});
		};
		load();
		window.addEventListener("focus", load);
		return () => {
			alive = false;
			window.removeEventListener("focus", load);
		};
	}, []);

	const deniedCount = permStatus?.permissions.filter((p) => p.state === "denied").length ?? 0;
	// Cache last known default role in localStorage so frame 1 renders accurately
	const [cachedRole, setCachedRole] = useState<string | null>(() => {
		try {
			return localStorage.getItem("ompws:cached-default-role");
		} catch {
			return null;
		}
	});

	useEffect(() => {
		void loadOmp();
	}, [loadOmp]);

	// ── Global default model (OMP modelRoles.default) ──
	const currentRoles = asRecord(ompEntries.find((e) => e.key === "modelRoles")?.value);
	const liveRole = roleValue(currentRoles, "default");
	const defaultRole = (ompLoaded ? liveRole : (cachedRole ?? liveRole)) ?? null;

	useEffect(() => {
		if (ompLoaded && liveRole) {
			try {
				localStorage.setItem("ompws:cached-default-role", liveRole);
				setCachedRole(liveRole);
			} catch {
				/* ignore */
			}
		}
	}, [ompLoaded, liveRole]);

	const defaultSelector = defaultRole ? splitRoleValue(defaultRole).selector : "";
	const matchedModel = models.find((m) => toModelKey(m.provider, m.id) === defaultSelector);
	const fallbackShortName = defaultSelector ? formatShortModel(defaultSelector) : "";
	// ModelSelect appends " · <level>" itself when currentValue carries a suffix.
	const modelLabel = defaultRole
		? (matchedModel?.id ?? (fallbackShortName || defaultRole))
		: (ompLoaded ? t("settingsSections.general.defaultModelOmpBuiltin") : t("settingsSections.general.loading"));

	const approvalOptions: { value: ApprovalMode; label: string; desc: string }[] = useMemo(
		() => [
			{
				value: "always-ask",
				label: t("settingsSections.general.approvalAlwaysAskLabel"),
				desc: t("settingsSections.general.approvalAlwaysAskDesc"),
			},
			{
				value: "write",
				label: t("settingsSections.general.approvalWriteLabel"),
				desc: t("settingsSections.general.approvalWriteDesc"),
			},
			{
				value: "yolo",
				label: t("settingsSections.general.approvalYoloLabel"),
				desc: t("settingsSections.general.approvalYoloDesc"),
			},
		],
		[t],
	);

	const approval = (settings?.defaultApprovalMode ?? "write") as ApprovalMode;
	const overlapPolicy = settings?.automationOverlapPolicy ?? "skip";
	return (
		<div className="space-y-6">
			<SectionHeader title={t("settingsSections.general.title")} description={t("settingsSections.general.description")} />
			<SectionJumpBar />

			<SettingsCard jump={t("settingsSections.general.jumpNewSession")} title={t("settingsSections.general.titleNewSession")}>
				<SettingRow
					fieldId="newSessionModel"
					label={t("settingsSections.general.defaultModelLabel")}
					infoTip={t("settingsSections.general.defaultModelDesc")}
					control={
						<div className="flex min-w-0 items-center gap-2">
							<span className="min-w-0 truncate text-xs text-[var(--text-muted)]" title={defaultRole ?? undefined}>
								{modelLabel}
							</span>
							<Button size="sm" variant="ghost" onClick={() => openSettingsTarget("models")}>
								{t("settingsSections.general.goToModelRoles")}
								<ChevronRight className="h-3 w-3" />
							</Button>
						</div>
					}
				/>

				<SettingRow
					fieldId="defaultApprovalMode"
					label={t("settingsSections.general.approvalModeLabel")}
					infoTip={approvalOptions.map((o) => `${o.label} — ${o.desc}`).join("\n")}
					status={approvalSave.status}
					statusError={approvalSave.error}
					control={
						<Segmented
							value={approval}
							onChange={(v) =>
								void approvalSave.run(async () => {
									await save({ defaultApprovalMode: v });
									try {
										await ompConfigSet("tools.approvalMode", v);
										await loadOmp(true);
									} catch {
										// Ignore if omp tool schema differs
									}
								})
							}
							options={approvalOptions.map((o) => ({
								value: o.value,
								title: o.desc,
								label:
									o.value === "yolo" ? (
										<span className="inline-flex items-center gap-1 text-[var(--status-warning)]">
											<AlertTriangle className="h-3 w-3" />
											{o.label}
										</span>
									) : (
										o.label
									),
							}))}
						/>
					}
				/>

				<SettingRow
					fieldId="agentsMdShortcut"
					label={t("settingsSections.general.agentsMdLabel")}
					infoTip={t("settingsSections.general.agentsMdDesc")}
					control={
						<Button size="sm" variant="ghost" onClick={() => navigate("agents-md")}>
							{t("settingsSections.general.goToRulesFiles")}
							<ChevronRight className="h-3 w-3" />
						</Button>
					}
				/>
			</SettingsCard>

			<SettingsCard jump={t("settingsSections.general.titleAutomation")} title={t("settingsSections.general.titleAutomation")}>
				<SettingRow
					fieldId="automationOverlapPolicy"
					label={t("settingsSections.general.overlapPolicyLabel")}
					infoTip={t("settingsSections.general.overlapPolicyHint")}
					stacked
					status={overlapSave.status}
					statusError={overlapSave.error}
					control={
						<Segmented
							aria-label={t("settingsSections.general.overlapPolicyLabel")}
							value={overlapPolicy}
							disabled={!settings || overlapSave.status === "saving"}
							onChange={(value) => void overlapSave.run(() => save({ automationOverlapPolicy: value }))}
							options={AUTOMATION_OVERLAP_POLICIES.map((value) => ({
								value,
								label: t(`settingsSections.general.overlap.${value}.label`),
								title: t(`settingsSections.general.overlap.${value}.description`),
							}))}
						/>
					}
				/>
				<SettingRow
					label={t("settingsSections.automations.moreShortcutLabel")}
					infoTip={t("settingsSections.automations.moreShortcutDesc")}
					control={
						<Button size="sm" variant="ghost" onClick={() => navigate("automations")}>
							{t("settingsSections.automations.openSectionBtn")}
							<ChevronRight className="h-3 w-3" />
						</Button>
					}
				/>
			</SettingsCard>

			<SettingsCard jump={t("settingsSections.general.jumpUi")} title={t("settingsSections.general.titleUi")}>
				<SettingRow
					fieldId="language"
					label={t("settings.language")}
					infoTip={t("settings.languageDesc")}
					control={
						<Segmented
							aria-label={t("settings.language")}
							value={locale}
							onChange={(val) => {
								const next = val as Locale;
								pendingLocaleRef.current = next;
								if (isLocaleLoaded(next)) {
									setLocale(next);
								} else {
									void loadLocale(next)
										.then(() => {
											if (pendingLocaleRef.current === next) setLocale(next);
										})
										.catch(() => {
											if (pendingLocaleRef.current === next) pendingLocaleRef.current = null;
										});
								}
							}}
							options={SUPPORTED_LOCALES.map((l) => ({ value: l.value, label: l.nativeLabel }))}
						/>
					}
				/>
				<ToggleRow
					fieldId="capsuleVisible"
					label={t("settingsSections.general.capsuleLabel")}
					infoTip={t("settingsSections.general.capsuleDesc")}
					checked={settings?.capsuleVisible ?? true}
					onChange={(v) => save({ capsuleVisible: v })}
				/>
				<ToggleRow
					fieldId="windowWorktreeTitle"
					label={t("settingsSections.general.windowWorktreeTitleLabel")}
					infoTip={t("settingsSections.general.windowWorktreeTitleDesc")}
					checked={settings?.windowWorktreeTitle ?? true}
					onChange={(v) => save({ windowWorktreeTitle: v })}
				/>
				<ToggleRow
					fieldId="smartContextRouting"
					label={t("settingsSections.general.smartContextRoutingLabel")}
					infoTip={t("settingsSections.general.smartContextRoutingDesc")}
					checked={settings?.smartContextRouting ?? true}
					onChange={(v) => save({ smartContextRouting: v })}
				/>
			</SettingsCard>

			<SettingsCard jump={t("settingsSections.general.jumpIdeas")} title={t("settingsSections.general.titleIdeas")}>
				<SettingRow
					fieldId="ideasExportDir"
					label={t("settingsSections.general.ideasExportDirLabel")}
					infoTip={t("settingsSections.general.ideasExportDirDesc")}
					stacked
					status={ideasDirSave.status}
					statusError={ideasDirSave.error}
					control={
						<div className="flex w-full flex-wrap items-start gap-2">
							<CommitInput
								aria-label={t("settingsSections.general.ideasExportDirLabel")}
								value={settings?.ideasExportDir ?? ""}
								placeholder={t("settingsSections.general.ideasExportDirPlaceholder")}
								mono
								className="min-w-[260px] flex-1"
								normalize={(raw) => raw.trim()}
								validate={(val) => {
									if (!val) return null;
									if (/[\0\r\n]/.test(val)) return t("settingsCore.validation.ideasExportDirNoNull");
									if (val.startsWith("/") || val === "~" || val.startsWith("~/")) return null;
									return t("settingsSections.general.ideasExportDirInvalid");
								}}
								onCommit={(val) => save({ ideasExportDir: val || null })}
							/>
							<div className="flex shrink-0 flex-wrap items-center gap-1.5">
								<Button
									size="sm"
									icon={FolderOpen}
									disabled={!settings || ideasDirSave.status === "saving"}
									onClick={async () => {
										try {
											const picked = await openDialog({
												directory: true,
												multiple: false,
												defaultPath: settings?.ideasExportDir || undefined,
												title: t("settingsSections.general.ideasExportDirPickTitle"),
											});
											if (typeof picked === "string" && picked.trim()) {
												await ideasDirSave.run(() => save({ ideasExportDir: picked.trim() }));
											}
										} catch (err) {
											toast.error(errMsg(err));
										}
									}}
								>
									{t("settingsSections.general.ideasExportDirPick")}
								</Button>
								{settings?.ideasExportDir && (
									<>
										<Button
											size="sm"
											variant="ghost"
											onClick={() => {
												if (!settings.ideasExportDir) return;
												void revealItemInDir(settings.ideasExportDir).catch((err) => {
													toast.error(errMsg(err));
												});
											}}
										>
											{t("settingsSections.general.ideasExportDirReveal")}
										</Button>
										<Button
											size="sm"
											variant="ghost"
											icon={RotateCcw}
											disabled={ideasDirSave.status === "saving"}
											onClick={() => void ideasDirSave.run(() => save({ ideasExportDir: null }))}
										>
											{t("settingsSections.general.ideasExportDirReset")}
										</Button>
									</>
								)}
							</div>
						</div>
					}
				/>
				<SettingRow
					fieldId="ideasDispatchPresets"
					label={t("settingsSections.general.ideasDispatchLabel")}
					stacked
					status={ideasDispatchSave.status}
					statusError={ideasDispatchSave.error}
					control={
						<IdeasDispatchPromptsControl
							settings={settings}
							save={save}
							onStatus={ideasDispatchSave.run}
						/>
					}
				/>
			</SettingsCard>

			<SettingsCard jump={t("settingsSections.general.jumpGit")} title={t("settingsSections.general.titleGit")}>
				<SettingRow
					fieldId="gitDeliveryMode"
					label={t("settingsSections.general.gitDeliveryModeLabel")}
					infoTip={`${t("settingsSections.general.gitDeliveryModeDesc")}\n${t("settingsSections.general.gitDeliveryModeHint")}`}
					control={
						<Segmented
							value={(settings?.gitDeliveryMode as "pr" | "direct") ?? "pr"}
							onChange={(v) => void save({ gitDeliveryMode: v })}
							options={[
								{
									value: "pr",
									label: t("settingsSections.general.gitDeliveryPrLabel"),
									title: t("settingsSections.general.gitDeliveryPrTitle"),
								},
								{
									value: "direct",
									label: t("settingsSections.general.gitDeliveryDirectLabel"),
									title: t("settingsSections.general.gitDeliveryDirectTitle"),
								},
							]}
						/>
					}
				/>
			</SettingsCard>
			{permStatus?.supported && (
				<SettingsCard
					jump={t("settingsSections.general.macosPermissionsJump")}
					title={t("settingsSections.general.macosPermissionsTitle")}
				>
					<SettingRow
						fieldId="macosPermissions"
						label={t("settingsSections.general.macosPermissionsLabel")}
					infoTip={t("settingsSections.general.macosPermissionsDesc")}
						control={
							<div className="flex items-center gap-2">
								<Chip tone={deniedCount > 0 ? "warning" : "success"}>
									{deniedCount > 0
										? t("settingsSections.general.macosPermissionsSummaryAttention", { count: deniedCount })
										: t("settingsSections.general.macosPermissionsSummaryReady")}
								</Chip>
								<Button size="sm" variant="secondary" onClick={() => setPermissionsOpen(true)}>
									{t("settingsSections.general.macosPermissionsManage")}
								</Button>
							</div>
						}
					/>
				</SettingsCard>
			)}


			<SettingsCard jump={t("settingsSections.general.troubleshootingTitle")} title={t("settingsSections.general.troubleshootingTitle")}>
				<ToggleRow
					fieldId="diagnosticsEnabled"
					label={t("settingsSections.general.diagnosticsLabel")}
					infoTip={t("settingsSections.general.diagnosticsDesc")}
					checked={settings?.diagnosticsEnabled ?? true}
					disabled={!settings}
					onChange={(v) => save({ diagnosticsEnabled: v })}
				/>
				<SettingRow
					fieldId="ompEngineSelfTest"
					label={t("settingsSections.general.ompSelfTestLabel")}
					description={t("settingsSections.general.ompSelfTestDesc")}
					control={
						<div className="flex flex-wrap items-center gap-2">
							{ompSelfTest ? (
								<Chip
									tone={ompSelfTest.passed ? "success" : ompSelfTest.criticalFailure ? "danger" : "warning"}
									icon={ompSelfTest.passed ? CheckCircle2 : ompSelfTest.criticalFailure ? XCircle : AlertTriangle}
								>
									{ompSelfTest.passed
										? t("settingsSections.about.selfTestPassed")
										: ompSelfTest.criticalFailure
											? t("settingsSections.about.selfTestFailed")
											: t("settingsSections.about.selfTestWarnings")}
								</Chip>
							) : null}
							<Button
								size="sm"
								variant="secondary"
								icon={ShieldCheck}
								loading={ompSelfTestRunning}
								disabled={ompSelfTestRunning || ompUpdating}
								onClick={() => void runOmpSelfTest()}
							>
								{ompSelfTestRunning ? t("settingsSections.about.selfTestRunning") : t("settingsSections.about.runSelfTest")}
							</Button>
						</div>
					}
				>
					{ompSelfTest ? (
						<div className="rounded-lg hairline bg-[var(--well-bg)] p-3 text-xs space-y-2">
							<div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
								{ompSelfTest.version ? <span className="font-mono">{ompSelfTest.version}</span> : null}
								<span className="font-mono text-[var(--text-dim)]">
									{t("settingsSections.about.selfTestDuration", { ms: String(ompSelfTest.durationMs) })}
								</span>
							</div>
							<ul className="divide-y divide-[var(--border-divider)] rounded-md bg-[var(--bg-panel)] hairline">
								{ompSelfTest.checks.map((item) => (
									<li key={item.id} className="px-2.5 py-2 space-y-1">
										<div className="flex flex-wrap items-center gap-2">
											<Chip
												tone={item.passed ? "success" : item.severity === "critical" ? "danger" : "warning"}
												icon={item.passed ? CheckCircle2 : item.severity === "critical" ? XCircle : AlertTriangle}
											>
												{item.passed
													? t("settingsSections.about.selfTestCheckPass")
													: item.severity === "critical"
														? t("settingsSections.about.selfTestCheckFail")
														: t("settingsSections.about.selfTestCheckWarn")}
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
								))}
							</ul>
						</div>
					) : null}
				</SettingRow>
			</SettingsCard>

			<OmpSections page="general" />
			{permissionsOpen && (
				<MacosPermissionsDialog
					initialStatus={permStatus}
					onStatusChange={setPermStatus}
					onClose={() => setPermissionsOpen(false)}
				/>
			)}
		</div>
	);
}
