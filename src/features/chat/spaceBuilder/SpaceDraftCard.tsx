/**
 * Editable/reviewable Space Draft Card shown in the right-hand SpaceDraftsPanel.
 * Lets users inspect or adjust the AI-proposed space identity, layout, model/approval
 * summary, and 3-part English system prompt, then create or update the space in one click.
 */
import clsx from "clsx";
import {
	ArrowRight,
	Check,
	ChevronDown,
	ChevronRight,
	Cpu,
	Folder,
	Loader2,
	MessageSquare,
	Shield,
	Sparkles,
	Wrench,
	X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { SpaceConfig } from "../../../lib/contracts";
import { errMsg } from "../../../lib/dialogs";
import { patchSettings, spaceTemplateParts } from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { useComposer } from "../../../stores/composer";
import { useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import {
	SPACE_ICON_OPTIONS,
	getConfiguredSpaces,
	resolveSpaceIcon,
} from "../../sessions/modes";
import { useSidebarStore } from "../../sessions/sidebarStore";
import { useSettings } from "../../settings/store";
import {
	type SpaceDraftStatus,
	dismissSpaceDraftAction,
	markSpaceDraftSavedAction,
	slugifySpaceId,
} from "./spaceBuilderStatus";
import { useSpaceBuilder } from "./spaceBuilderStore";

const APPROVAL_LABELS: Record<string, { zh: string; en: string }> = {
	"always-ask": { zh: "每次询问", en: "Always Ask" },
	write: { zh: "自动写入", en: "Auto-write" },
	yolo: { zh: "全自动", en: "Full Auto" },
};

function PromptSectionPreview({
	label,
	value,
	onChange,
	placeholder,
	badge,
	defaultOpen = false,
}: {
	label: string;
	value: string;
	onChange: (next: string) => void;
	placeholder: string;
	badge?: string;
	defaultOpen?: boolean;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const charCount = value.trim().length;

	return (
		<div className="rounded-lg border border-[var(--border-divider)] bg-[var(--well-bg,var(--bg))]">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text)]"
			>
				<span className="flex min-w-0 items-center gap-1.5">
					{open ? (
						<ChevronDown size={12} className="shrink-0" />
					) : (
						<ChevronRight size={12} className="shrink-0" />
					)}
					<span className="truncate">{label}</span>
					{badge && (
						<span className="shrink-0 whitespace-nowrap rounded-full bg-violet-500/15 px-1.5 py-0.2 text-[9.5px] font-medium text-violet-300">
							{badge}
						</span>
					)}
				</span>
				<span className="shrink-0 whitespace-nowrap font-mono text-[10px] text-[var(--text-dim)]">
					{charCount > 0 ? `${charCount} chars` : "—"}
				</span>
			</button>
			{open && (
				<div className="border-t border-[var(--border-divider)] p-2">
					<textarea
						value={value}
						onChange={(e) => onChange(e.target.value)}
						placeholder={placeholder}
						rows={Math.min(8, Math.max(3, value.split("\n").length + 1))}
						className="w-full resize-y rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 font-mono text-[11px] leading-5 text-[var(--text)] outline-none focus:border-[var(--accent)]"
					/>
				</div>
			)}
		</div>
	);
}

export function SpaceDraftCard({
	sessionId,
	status,
	embedded = false,
	highlighted = false,
}: {
	sessionId: string;
	status: SpaceDraftStatus;
	embedded?: boolean;
	highlighted?: boolean;
}) {
	const { locale } = useT();
	const zh = locale === "zh-CN";
	const settings = useSettings((s) => s.settings);
	const configuredSpaces = useMemo(
		() => getConfiguredSpaces(settings?.spaces),
		[settings?.spaces],
	);

	const { draft } = status;
	const existingTarget = useMemo(
		() =>
			draft.id
				? configuredSpaces.find((s) => s.id === draft.id && !s.builtin) ?? null
				: null,
		[configuredSpaces, draft.id],
	);
	const isUpdate = Boolean(existingTarget);

	const [name, setName] = useState(draft.name);
	const [icon, setIcon] = useState(draft.icon);
	const [iconPickerOpen, setIconPickerOpen] = useState(false);
	const [hasProjects, setHasProjects] = useState(draft.hasProjects);
	const [engineeringFooter, setEngineeringFooter] = useState(draft.engineeringFooter);
	const [promptHeader, setPromptHeader] = useState(draft.promptHeader);
	const [promptFooter, setPromptFooter] = useState(draft.promptFooter);
	const [promptMiddle, setPromptMiddle] = useState(draft.promptMiddle ?? "");
	const [promptEngineeringFooter, setPromptEngineeringFooter] = useState(
		draft.promptEngineeringFooter ?? "",
	);
	const [promptSubagentHandoff, setPromptSubagentHandoff] = useState(
		draft.promptSubagentHandoff ?? "",
	);
	const [saving, setSaving] = useState(false);

	// Sync local editable state when a new draft version replaces this card.
	useEffect(() => {
		setName(draft.name);
		setIcon(draft.icon);
		setHasProjects(draft.hasProjects);
		setEngineeringFooter(draft.engineeringFooter);
		setPromptHeader(draft.promptHeader);
		setPromptFooter(draft.promptFooter);
		setPromptMiddle(draft.promptMiddle ?? "");
		setPromptEngineeringFooter(draft.promptEngineeringFooter ?? "");
		setPromptSubagentHandoff(draft.promptSubagentHandoff ?? "");
	}, [status.draftId, draft]);

	if (status.status === "dismissed") return null;

	const IconComp = resolveSpaceIcon(icon);
	const savedTargetId = status.savedSpaceId ?? existingTarget?.id ?? null;

	const handleSwitchToSpace = () => {
		if (!savedTargetId) return;
		useSidebarStore.getState().setActiveMode(savedTargetId);
		useUi.getState().setCenter("home");
		toast.success(
			zh ? `已切换到空间「${name.trim() || draft.name}」` : `Switched to space "${name.trim() || draft.name}"`,
		);
	};

	const handleDismiss = () => {
		useSpaceBuilder
			.getState()
			.markDraftStatus(sessionId, status.draftId, "dismissed");
		void dismissSpaceDraftAction(sessionId, status.draftId);
	};

	if (status.status === "saved") {
		return (
			<div
				data-space-draft-card="saved"
				className={clsx(
					"flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs transition-shadow",
					!embedded && "mx-3 mb-2",
					highlighted && "ring-2 ring-violet-400/60",
				)}
			>
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<Check size={13} className="shrink-0 text-emerald-400" />
					<span className="break-words font-medium text-emerald-300 select-text">
						{isUpdate
							? zh
								? `已更新空间 · ${name.trim() || draft.name}`
								: `Space updated · ${name.trim() || draft.name}`
							: zh
								? `已创建空间 · ${name.trim() || draft.name}`
								: `Space created · ${name.trim() || draft.name}`}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5 select-none">
					{savedTargetId && (
						<button
							type="button"
							onClick={handleSwitchToSpace}
							className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-emerald-500/35 bg-[var(--bg)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--bg-hover)]"
						>
							<span>{zh ? "切到此空间" : "Switch to Space"}</span>
							<ArrowRight size={11} className="shrink-0" />
						</button>
					)}
					<button
						type="button"
						onClick={handleDismiss}
						aria-label={zh ? "关闭卡片" : "Dismiss card"}
						className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
					>
						<X size={11} />
					</button>
				</div>
			</div>
		);
	}

	const handleAskAiAdjust = () => {
		const store = useComposer.getState();
		const displayName = name.trim() || draft.name;
		const current = store.drafts[sessionId] ?? "";
		if (!current.trim()) {
			store.setDraft(
				sessionId,
				zh
					? `我对「${displayName}」空间草案还想调整：`
					: `I'd like to adjust the "${displayName}" space draft: `,
			);
		}
		store.focusComposer(sessionId);
	};

	const handleSave = async () => {
		const trimmedName = name.trim();
		if (!trimmedName) {
			toast.error(zh ? "请输入空间名称" : "Please enter a space name");
			return;
		}
		if (saving) return;
		setSaving(true);
		try {
			const currentSettings = useSettings.getState().settings;
			const currentSpaces = [...getConfiguredSpaces(currentSettings?.spaces)];
			const existing = draft.id
				? currentSpaces.find((s) => s.id === draft.id && !s.builtin)
				: undefined;

			let resolvedFooter = promptFooter.trim();
			if (!resolvedFooter && !engineeringFooter) {
				try {
					const parts = await spaceTemplateParts();
					resolvedFooter = parts.generalFooter;
				} catch {
					// Optional fallback if backend template parts are unavailable.
				}
			}

			const targetId = existing
				? existing.id
				: slugifySpaceId(
						trimmedName,
						currentSpaces.map((s) => s.id),
					);

			const nextSpace: SpaceConfig = {
				id: targetId,
				name: trimmedName,
				icon,
				builtin: false,
				hasProjects,
				useDefaultPrompt: false,
				promptHeader: promptHeader.trim(),
				promptMiddle: promptMiddle.trim() ? promptMiddle.trim() : null,
				engineeringFooter,
				promptEngineeringFooter: promptEngineeringFooter.trim()
					? promptEngineeringFooter.trim()
					: null,
				promptFooter: resolvedFooter,
				promptSubagentHandoff: promptSubagentHandoff.trim()
					? promptSubagentHandoff.trim()
					: null,
				defaultModel: draft.defaultModel ?? existing?.defaultModel ?? null,
				defaultThinking: draft.defaultThinking ?? existing?.defaultThinking ?? null,
				defaultApprovalMode:
					draft.defaultApprovalMode ?? existing?.defaultApprovalMode ?? null,
			};

			const nextSpaces = existing
				? currentSpaces.map((s) => (s.id === existing.id ? nextSpace : s))
				: [...currentSpaces, nextSpace];

			if (currentSettings) {
				await useSettings.getState().update({ spaces: nextSpaces });
			} else {
				const saved = await patchSettings({ spaces: nextSpaces });
				useSettings.setState({ settings: saved, error: null });
			}

			useSpaceBuilder
				.getState()
				.markDraftStatus(sessionId, status.draftId, "saved", targetId);
			void markSpaceDraftSavedAction(sessionId, status.draftId);
			toast.success(
				existing
					? zh
						? `已更新空间「${trimmedName}」`
						: `Updated space "${trimmedName}"`
					: zh
						? `已创建空间「${trimmedName}」`
						: `Created space "${trimmedName}"`,
			);
		} catch (e) {
			toast.error(errMsg(e));
		} finally {
			setSaving(false);
		}
	};

	const modelShort = draft.defaultModel
		? draft.defaultModel.split("/").pop() ?? draft.defaultModel
		: null;
	const modelBadge = modelShort
		? draft.defaultThinking
			? `${modelShort} · ${draft.defaultThinking}`
			: modelShort
		: draft.defaultThinking
			? `${zh ? "默认模型" : "Default model"} · ${draft.defaultThinking}`
			: null;
	const approvalLabel = draft.defaultApprovalMode
		? (APPROVAL_LABELS[draft.defaultApprovalMode]?.[zh ? "zh" : "en"] ??
			draft.defaultApprovalMode)
		: null;

	const hasCustomAdvanced =
		Boolean(promptMiddle.trim()) ||
		Boolean(promptEngineeringFooter.trim()) ||
		Boolean(promptSubagentHandoff.trim());

	return (
		<div
			data-space-draft-card="pending"
			data-annotation-label={`${zh ? "空间草案" : "Space Draft"}：${name.trim() || draft.name}`}
			className={clsx(
				"rounded-2xl border border-[var(--border)] bg-[var(--bg-panel)] p-3.5 text-xs transition-shadow",
				!embedded && "mx-3 mb-2",
				highlighted && "ring-2 ring-violet-400/70",
			)}
		>
			{/* Header: icon picker + editable name + mode badge */}
			<div className="flex items-start justify-between gap-2">
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<button
						type="button"
						onClick={() => setIconPickerOpen((v) => !v)}
						aria-label={zh ? "选择空间图标" : "Choose space icon"}
						title={zh ? "点击切换图标" : "Click to change icon"}
						className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--bg)] text-violet-400 transition-colors hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]"
					>
						<IconComp size={15} />
					</button>
					<input
						type="text"
						value={name}
						onChange={(e) => setName(e.target.value)}
						aria-label={zh ? "空间名称" : "Space Name"}
						placeholder={zh ? "空间名称" : "Space Name"}
						className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-[13.5px] font-semibold text-[var(--text)] outline-none transition-colors hover:border-[var(--border)] focus:border-[var(--accent)] focus:bg-[var(--bg)]"
					/>
				</div>
				<span
					className={clsx(
						"inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium",
						isUpdate
							? "bg-sky-500/15 text-sky-400"
							: "bg-violet-500/15 text-violet-300",
					)}
				>
					<Sparkles size={10} className="shrink-0" />
					<span>{isUpdate ? (zh ? "更新空间" : "Update") : zh ? "新建空间" : "New Space"}</span>
				</span>
			</div>

			{/* Collapsible icon selector */}
			{iconPickerOpen && (
				<div className="mt-2.5 flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-divider)] bg-[var(--bg)] p-2">
					{SPACE_ICON_OPTIONS.map((opt) => {
						const OptIcon = opt.icon;
						const active = icon === opt.id;
						return (
							<button
								key={opt.id}
								type="button"
								aria-label={opt.id}
								title={opt.id}
								onClick={() => {
									setIcon(opt.id);
									setIconPickerOpen(false);
								}}
								className={clsx(
									"flex h-7 w-7 items-center justify-center rounded-md border transition-colors",
									active
										? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]"
										: "border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
								)}
							>
								<OptIcon size={14} />
							</button>
						);
					})}
				</div>
			)}

			{/* Rationale */}
			{draft.rationale && (
				<p className="mt-2.5 break-words rounded-lg border border-[var(--border-divider)] bg-[var(--bg)]/70 px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--text-muted)] select-text">
					{draft.rationale}
				</p>
			)}

			{/* Config toggles & summary chips */}
			<div className="mt-2.5 flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					onClick={() => setHasProjects((v) => !v)}
					className={clsx(
						"inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors",
						hasProjects
							? "border-[var(--border)] bg-[var(--bg)] text-[var(--text)] hover:bg-[var(--bg-hover)]"
							: "border-[var(--border-divider)] bg-[var(--bg-hover)]/50 text-[var(--text-muted)] hover:text-[var(--text)]",
					)}
				>
					<Folder size={10.5} className="shrink-0" />
					<span>
						{hasProjects
							? zh
								? "包含项目目录"
								: "With Projects"
							: zh
								? "无项目"
								: "No Projects"}
					</span>
				</button>

				<button
					type="button"
					onClick={() => setEngineeringFooter((v) => !v)}
					className={clsx(
						"inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors",
						engineeringFooter
							? "border-emerald-500/35 bg-emerald-500/10 text-emerald-400"
							: "border-[var(--border-divider)] bg-[var(--bg)] text-[var(--text-muted)] hover:text-[var(--text)]",
					)}
				>
					<Wrench size={10.5} className="shrink-0" />
					<span>
						{engineeringFooter
							? zh
								? "工程验证尾部：开"
								: "Engineering Footer: On"
							: zh
								? "通用尾部"
								: "General Footer"}
					</span>
				</button>

				{modelBadge && (
					<span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--border-divider)] bg-[var(--bg)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
						<Cpu size={10.5} className="shrink-0" />
						<span>{modelBadge}</span>
					</span>
				)}

				{approvalLabel && (
					<span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--border-divider)] bg-[var(--bg)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
						<Shield size={10.5} className="shrink-0" />
						<span>{approvalLabel}</span>
					</span>
				)}
			</div>

			{/* Expandable 3-part English system prompt preview & editor */}
			<div className="mt-3 space-y-1.5">
				<PromptSectionPreview
					label={zh ? "头部提示词 · 角色与工作原则 (Header)" : "Header Prompt (Role & Principles)"}
					value={promptHeader}
					onChange={setPromptHeader}
					placeholder={zh ? "英文系统提示词头部" : "English system prompt header"}
					defaultOpen
				/>
				{!engineeringFooter && (
					<PromptSectionPreview
						label={zh ? "尾部提示词 · 通用交付底线 (Footer)" : "Footer Prompt (General Delivery)"}
						value={promptFooter}
						onChange={setPromptFooter}
						placeholder={zh ? "留空则使用默认通用尾部" : "Leave blank for default general footer"}
					/>
				)}
				{(hasCustomAdvanced || engineeringFooter) && (
					<>
						{promptMiddle.trim() && (
							<PromptSectionPreview
								label={zh ? "中部模板 · 工具与技能骨架 (Middle)" : "Middle Template (Tools & Skills)"}
								value={promptMiddle}
								onChange={setPromptMiddle}
								placeholder="Jinja middle skeleton"
								badge={zh ? "自定义" : "Custom"}
							/>
						)}
						{engineeringFooter && promptEngineeringFooter.trim() && (
							<PromptSectionPreview
								label={zh ? "工程验证尾部模板 (Engineering Footer)" : "Engineering Footer Template"}
								value={promptEngineeringFooter}
								onChange={setPromptEngineeringFooter}
								placeholder="Jinja engineering footer"
								badge={zh ? "自定义" : "Custom"}
							/>
						)}
						{promptSubagentHandoff.trim() && (
							<PromptSectionPreview
								label={zh ? "子代理交接分支 (Subagent Hand-off)" : "Subagent Hand-off Branch"}
								value={promptSubagentHandoff}
								onChange={setPromptSubagentHandoff}
								placeholder="Jinja subagent handoff"
								badge={zh ? "自定义" : "Custom"}
							/>
						)}
					</>
				)}
			</div>

			{/* Action bar */}
			<div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-divider)] pt-2.5 select-none">
				<div className="flex flex-wrap items-center gap-1.5">
					<button
						type="button"
						disabled={saving}
						onClick={() => void handleSave()}
						className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[11.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
					>
						{saving ? (
							<Loader2 size={12} className="shrink-0 animate-spin" />
						) : (
							<Check size={12} className="shrink-0" />
						)}
						<span>
							{isUpdate
								? zh
									? "更新空间"
									: "Update Space"
								: zh
									? "创建空间"
									: "Create Space"}
						</span>
					</button>

					<button
						type="button"
						disabled={saving}
						onClick={handleAskAiAdjust}
						className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
					>
						<MessageSquare size={11.5} className="shrink-0 text-[var(--text-muted)]" />
						<span>{zh ? "继续调整" : "Refine"}</span>
					</button>
				</div>

				<button
					type="button"
					disabled={saving}
					onClick={handleDismiss}
					className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-50"
				>
					<X size={11.5} className="shrink-0" />
					<span>{zh ? "忽略" : "Dismiss"}</span>
				</button>
			</div>
		</div>
	);
}
