import {
	AppWindow,
	ArrowLeft,
	ArrowRight,
	ExternalLink,
	FolderOpen,
	RotateCw,
} from "lucide-react";
import type { MacosPermissionId, MacosPermissionState } from "../../lib/ipc";
import { useT } from "../../stores/language";
import { Button } from "./ui";

export type GuideVariant =
	| "toggleWithAdd"
	| "toggleSimple"
	| "nestedApps"
	| "nestedFolders"
	| "localNetwork";
export const DETECTABLE_PERMISSIONS: Partial<Record<MacosPermissionId, true>> = {
	accessibility: true,
	screenRecording: true,
	fullDiskAccess: true,
	reminders: true,
	calendars: true,
	contacts: true,
	microphone: true,
};

export const RESTART_REQUIRED_PERMISSIONS: Partial<Record<MacosPermissionId, true>> = {
	screenRecording: true,
	fullDiskAccess: true,
};

export function guideVariantFor(id: MacosPermissionId): GuideVariant {
	switch (id) {
		case "accessibility":
		case "screenRecording":
		case "fullDiskAccess":
		case "developerTools":
			return "toggleWithAdd";
		case "automation":
			return "nestedApps";
		case "filesAndFolders":
			return "nestedFolders";
		case "localNetwork":
			return "localNetwork";
		case "reminders":
		case "calendars":
		case "contacts":
		case "microphone":
			return "toggleSimple";
	}
}

export interface MacosPermissionGuideCardProps {
	id: MacosPermissionId;
	title: string;
	state: MacosPermissionState;
	appName: string;
	opening: boolean;
	revealing: boolean;
	restarting: boolean;
	onReopenSettings: () => void;
	onRevealApp: () => void;
	onRelaunch: () => void;
	onMarkEnabledNext?: () => void;
	wizard?: {
		current: number;
		total: number;
		onPrev: () => void;
		onNext: () => void;
	};
}

function StepBadge({ n }: { n: number }) {
	return (
		<span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[10px] font-semibold text-[var(--accent)]">
			{n}
		</span>
	);
}

export function MacosPermissionGuideCard({
	id,
	title,
	state,
	appName,
	opening,
	revealing,
	restarting,
	onReopenSettings,
	onRevealApp,
	onRelaunch,
	onMarkEnabledNext,
	wizard,
}: MacosPermissionGuideCardProps) {
	const { t } = useT();
	const variant = guideVariantFor(id);
	const showTogglePreview =
		variant === "toggleWithAdd" || variant === "toggleSimple" || variant === "localNetwork";
	const showFinderLocate = variant === "toggleWithAdd";
	const showRestartHelp = Boolean(RESTART_REQUIRED_PERMISSIONS[id]) && state !== "granted";
	const showLiveWatcher = Boolean(DETECTABLE_PERMISSIONS[id]) && state !== "granted";

	return (
		<div
			data-permission-guide={id}
			className="mt-2.5 space-y-3 rounded-xl hairline bg-[var(--well-bg)] p-3.5"
		>
			{/* System Settings destination & reopen button */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-[11px] font-medium leading-4 text-[var(--text-60)]">
					{t("settingsSections.general.permissionsDialog.guide.paneHint", { title })}
				</span>
				<Button
					size="sm"
					variant="ghost"
					icon={ExternalLink}
					loading={opening}
					onClick={onReopenSettings}
				>
					{t("settingsSections.general.permissionsDialog.guide.reopenSettings")}
				</Button>
			</div>

			{/* Visual cue of what the user is looking for in System Settings */}
			{showTogglePreview && (
				<div
					aria-hidden="true"
					className="flex items-center justify-between gap-3 rounded-lg hairline bg-[var(--bg-panel)] px-3 py-2"
				>
					<div className="flex min-w-0 items-center gap-2">
						<span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]">
							<AppWindow className="h-3.5 w-3.5" />
						</span>
						<span className="truncate text-xs font-medium text-[var(--text)]">{appName}</span>
					</div>
					<div className="flex shrink-0 items-center gap-2">
						<span className="whitespace-nowrap text-[11px] text-[var(--text-40)]">
							{t("settingsSections.general.permissionsDialog.guide.previewToggleOn")}
						</span>
						<span className="relative inline-flex h-5 w-9 items-center rounded-full bg-[var(--accent)] p-0.5">
							<span className="ml-auto h-4 w-4 rounded-full bg-white shadow-xs" />
						</span>
					</div>
				</div>
			)}

			{/* Tailored numbered instructions */}
			<ol className="space-y-2 text-xs leading-[18px] text-[var(--text-80)]">
				{variant === "toggleWithAdd" && (
					<>
						<li className="flex items-start gap-2">
							<StepBadge n={1} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepFindAndToggle", {
									appName,
								})}
							</span>
						</li>
						<li className="flex items-start gap-2">
							<StepBadge n={2} />
							<div className="min-w-0 flex-1 space-y-2">
								<p>
									{t("settingsSections.general.permissionsDialog.guide.stepMissingDrag", {
										appName,
									})}
								</p>
								{showFinderLocate && (
									<Button
										size="sm"
										variant="secondary"
										icon={FolderOpen}
										loading={revealing}
										onClick={onRevealApp}
									>
										{t("settingsSections.general.permissionsDialog.revealInFinder")}
									</Button>
								)}
							</div>
						</li>
					</>
				)}

				{variant === "toggleSimple" && (
					<li className="flex items-start gap-2">
						<StepBadge n={1} />
						<span>
							{t("settingsSections.general.permissionsDialog.guide.stepFindAndToggle", {
								appName,
							})}
						</span>
					</li>
				)}

				{variant === "nestedApps" && (
					<>
						<li className="flex items-start gap-2">
							<StepBadge n={1} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepNestedApps1", {
									appName,
								})}
							</span>
						</li>
						<li className="flex items-start gap-2">
							<StepBadge n={2} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepNestedApps2")}
							</span>
						</li>
					</>
				)}

				{variant === "nestedFolders" && (
					<>
						<li className="flex items-start gap-2">
							<StepBadge n={1} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepNestedFolders1", {
									appName,
								})}
							</span>
						</li>
						<li className="flex items-start gap-2">
							<StepBadge n={2} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepNestedFolders2")}
							</span>
						</li>
					</>
				)}

				{variant === "localNetwork" && (
					<>
						<li className="flex items-start gap-2">
							<StepBadge n={1} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepLocalNetwork1", {
									appName,
								})}
							</span>
						</li>
						<li className="flex items-start gap-2">
							<StepBadge n={2} />
							<span>
								{t("settingsSections.general.permissionsDialog.guide.stepLocalNetwork2")}
							</span>
						</li>
					</>
				)}
			</ol>

			{/* Live status watcher */}
			{showLiveWatcher && (
				<div className="flex items-center gap-2 text-[11px] leading-4 text-[var(--text-60)]">
					<span className="relative flex h-2 w-2 shrink-0">
						<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--accent)] opacity-60" />
						<span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--accent)]" />
					</span>
					<span>{t("settingsSections.general.permissionsDialog.guide.watchingLive")}</span>
				</div>
			)}

			{/* Restart closed-loop callout for Screen Recording & Full Disk Access */}
			{showRestartHelp && (
				<div className="space-y-2 rounded-lg border border-[color-mix(in_srgb,var(--status-warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--status-warning)_8%,transparent)] p-3">
					<p className="text-xs font-medium leading-4 text-[var(--text)]">
						{t("settingsSections.general.permissionsDialog.guide.restartTitle")}
					</p>
					<p className="text-[11px] leading-4 text-[var(--text-60)]">
						{t("settingsSections.general.permissionsDialog.guide.restartDesc", {
							appName,
							title,
						})}
					</p>
					<div className="flex flex-wrap items-center gap-2 pt-0.5">
						<Button
							size="sm"
							variant="primary"
							icon={RotateCw}
							loading={restarting}
							onClick={onRelaunch}
						>
							{t("settingsSections.general.permissionsDialog.relaunchApp", { appName })}
						</Button>
						{onMarkEnabledNext && (
							<Button
								size="sm"
								variant="secondary"
								icon={ArrowRight}
								onClick={onMarkEnabledNext}
							>
								{t("settingsSections.general.permissionsDialog.guide.markEnabledNext")}
							</Button>
						)}
					</div>
				</div>
			)}

			{/* Multi-step wizard navigation */}
			{wizard && wizard.total > 1 && (
				<div className="flex items-center justify-between gap-2 border-t border-[var(--border-divider)] pt-2.5">
					<span className="text-[11px] text-[var(--text-40)]">
						{t("settingsSections.general.permissionsDialog.guideProgress", {
							current: String(wizard.current),
							total: String(wizard.total),
						})}
					</span>
					<div className="flex items-center gap-1.5">
						<Button
							size="sm"
							variant="ghost"
							icon={ArrowLeft}
							disabled={wizard.current <= 1}
							onClick={wizard.onPrev}
						>
							{t("settingsSections.general.permissionsDialog.guide.prevStep")}
						</Button>
						<Button
							size="sm"
							variant="secondary"
							icon={ArrowRight}
							disabled={wizard.current >= wizard.total}
							onClick={wizard.onNext}
						>
							{t("settingsSections.general.permissionsDialog.guide.nextStep")}
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}
