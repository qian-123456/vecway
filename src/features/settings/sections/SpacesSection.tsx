/**
 * Settings ▸ 空间 (`spaces`): two-level full-width layout.
 * - Overview list: all built-in and custom spaces with concise prompt & preference
 *   summaries, global conflict banner with one-click migration, and "+ New Space".
 * - Detail view: full-width unified 3-part system prompt editor on top (header,
 *   middle skeleton with optional custom edit, and general/engineering footer
 *   with optional custom edit for built-in templates), followed by compact
 *   per-space model / thinking / approval overrides.
 */

import clsx from "clsx";
import {
	AlertTriangle,
	ArrowLeft,
	ArrowRight,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	Info,
	Lock,
	Maximize2,
	Pencil,
	Plus,
	RotateCcw,
	Sparkles,
	Trash2,
	X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ModelSelect } from "../../../components/ModelSelect";
import { parseSelection } from "../../../components/modelSelectLogic";
import { Segmented } from "../../../components/Segmented";
import type {
	SpaceConfig,
	SpacePromptConflictReport,
	SpaceTemplateParts,
} from "../../../lib/contracts";
import { createSession } from "../../../lib/createSession";
import { errMsg } from "../../../lib/dialogs";
import { claimEscape } from "../../../lib/escapeClaim";
import * as ipc from "../../../lib/ipc";
import { Z_LAYER } from "../../../components/FloatingLayer";
import { toast } from "../../../lib/toast";
import { useComposer } from "../../../stores/composer";
import { useT } from "../../../stores/language";
import { useSessions } from "../../../stores/sessions";
import { useUi } from "../../../stores/ui";
import { useSidebarStore } from "../../sessions/sidebarStore";
import {
	GLOBAL_WORKSPACE_ID,
	SPACE_ICON_OPTIONS,
	getConfiguredSpaces,
	resolveSpaceIcon,
} from "../../sessions/modes";
import {
	TEMPLATE_FIELD_DOCS,
	type SpacePromptTarget,
	buildSpacePromptAssistDraft,
} from "./spacePromptAi";
import { launchSpaceBuilderSession } from "../../chat/spaceBuilder/launchSpaceBuilder";
import { useSettings } from "../store";
import {
	Button,
	MODEL_PICKER_BUTTON_CLASS,
	SectionHeader,
	SettingRow,
	SettingsCard,
	Switch,
	useSaveStatus,
} from "../ui";
import { useAppSettings, useCatalogModels } from "../useAppSettings";

type ApprovalChoice = "inherit" | "always-ask" | "write" | "yolo";

/** Auto-growing plain-text textarea bounded between minHeight and maxHeight. */
function AutoGrowTextarea({
	value,
	onChange,
	placeholder,
	minHeight,
	maxHeight,
	className,
}: {
	value: string;
	onChange: (value: string) => void;
	placeholder?: string;
	minHeight: number;
	maxHeight: number;
	className?: string;
}) {
	const ref = useRef<HTMLTextAreaElement>(null);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		el.style.height = "auto";
		const natural = el.scrollHeight;
		const clamped = Math.max(minHeight, Math.min(natural, maxHeight));
		el.style.height = `${clamped}px`;
		el.style.overflowY = natural > maxHeight ? "auto" : "hidden";
	}, [value, minHeight, maxHeight]);

	return (
		<textarea
			ref={ref}
			value={value}
			onChange={(e) => onChange(e.target.value)}
			placeholder={placeholder}
			style={{ minHeight, maxHeight }}
			className={clsx(
				"w-full resize-none rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3.5 py-2.5 text-[13px] leading-6 text-[var(--text)] outline-none focus:border-[var(--accent)]",
				className,
			)}
		/>
	);
}

function slugifySpaceId(name: string): string {
	const base = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 24);
	const suffix = Math.random().toString(36).slice(2, 7);
	return base ? `custom-${base}-${suffix}` : `custom-${suffix}`;
}

function summarizeSpace(space: SpaceConfig, zh: boolean): string {
	const parts: string[] = [];
	if (space.useDefaultPrompt) {
		parts.push(zh ? "OMP 原生默认提示词" : "Native OMP prompt");
	} else {
		parts.push(
			space.engineeringFooter
				? zh
					? "自定义提示词 · 工程验证"
					: "Custom prompt · Engineering"
				: zh
					? "自定义提示词"
					: "Custom prompt",
		);
	}
	if (space.defaultModel) {
		const shortModel = space.defaultModel.split("/").pop() ?? space.defaultModel;
		parts.push(
			space.defaultThinking ? `${shortModel} · ${space.defaultThinking}` : shortModel,
		);
	}
	if (space.defaultApprovalMode) {
		const map: Record<string, string> = zh
			? { "always-ask": "每次询问", write: "写入询问", yolo: "全自动" }
			: { "always-ask": "Ask", write: "Write", yolo: "Auto" };
		parts.push(map[space.defaultApprovalMode] ?? space.defaultApprovalMode);
	}
	if (!space.hasProjects) {
		parts.push(zh ? "无项目" : "No projects");
	}
	return parts.join(" · ");
}

export function SpacesSection() {
	const { locale } = useT();
	const zh = locale === "zh-CN";
	const { settings, save } = useAppSettings();
	const { models } = useCatalogModels();
	const activeSidebarMode = useSidebarStore((s) => s.activeMode);
	const setActiveSidebarMode = useSidebarStore((s) => s.setActiveMode);

	const spaces = useMemo(
		() => getConfiguredSpaces(settings?.spaces),
		[settings?.spaces],
	);

	// null = overview list; string = detail view for that space id
	const [detailId, setDetailId] = useState<string | null>(null);

	useEffect(() => {
		if (detailId && !spaces.some((s) => s.id === detailId)) {
			setDetailId(null);
		}
	}, [spaces, detailId]);

	const selectedSpace = useMemo(
		() => (detailId ? spaces.find((s) => s.id === detailId) ?? null : null),
		[spaces, detailId],
	);

	const [parts, setParts] = useState<SpaceTemplateParts | null>(null);
	const [partsError, setPartsError] = useState<string | null>(null);
	const [conflicts, setConflicts] = useState<SpacePromptConflictReport | null>(null);
	const [skeletonView, setSkeletonView] = useState<"closed" | "summary" | "raw">("closed");
	const [engFooterRawOpen, setEngFooterRawOpen] = useState(false);
	const [generalFooterRawOpen, setGeneralFooterRawOpen] = useState(false);
	const [fieldHelpOpen, setFieldHelpOpen] = useState(false);
	const [headerCollapsed, setHeaderCollapsed] = useState(false);
	const [footerCollapsed, setFooterCollapsed] = useState(false);
	const [editingMiddle, setEditingMiddle] = useState(false);
	const [editingEngFooter, setEditingEngFooter] = useState(false);
	const [editingSubagentHandoff, setEditingSubagentHandoff] = useState(false);
	const [askingAi, setAskingAi] = useState<SpacePromptTarget | null>(null);
	const [launchingBuilder, setLaunchingBuilder] = useState(false);
	const [expandedEditor, setExpandedEditor] = useState<SpacePromptTarget | null>(null);
	const [migrateTargetId, setMigrateTargetId] = useState<string>("code");
	const [migrating, setMigrating] = useState(false);

	// Create-space inline panel (in overview)
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [newIcon, setNewIcon] = useState("sparkles");
	const [newHasProjects, setNewHasProjects] = useState(true);
	const [newCopyFromId, setNewCopyFromId] = useState<string>("work");

	// Confirm delete state (in detail)
	const [confirmDelete, setConfirmDelete] = useState(false);

	// Drafts in detail view
	const [nameDraft, setNameDraft] = useState("");
	const [headerDraft, setHeaderDraft] = useState("");
	const [middleDraft, setMiddleDraft] = useState("");
	const [engFooterDraft, setEngFooterDraft] = useState("");
	const [footerDraft, setFooterDraft] = useState("");
	const [subagentHandoffDraft, setSubagentHandoffDraft] = useState("");
	const saveStatus = useSaveStatus();

	useEffect(() => {
		let alive = true;
		ipc
			.spaceTemplateParts()
			.then((res) => {
				if (alive) {
					setParts(res);
					setPartsError(null);
				}
			})
			.catch((e) => {
				if (alive) setPartsError(errMsg(e));
			});
		return () => {
			alive = false;
		};
	}, []);

	const refreshConflicts = useCallback(async (spaceId: string) => {
		try {
			const rep = await ipc.inspectSpacePromptConflicts(spaceId);
			setConflicts(rep);
		} catch {
			setConflicts(null);
		}
	}, []);

	// Inspect global conflicts on overview (using "code") and project conflicts on detail.
	useEffect(() => {
		const target = detailId ?? "code";
		void refreshConflicts(target);
	}, [detailId, refreshConflicts]);

	const prevSyncedRef = useRef<{ space: SpaceConfig | null; parts: SpaceTemplateParts | null }>({
		space: null,
		parts: null,
	});

	useEffect(() => {
		if (!selectedSpace) {
			prevSyncedRef.current = { space: null, parts };
			return;
		}
		const prev = prevSyncedRef.current;
		const switchedSpace = prev.space?.id !== selectedSpace.id;
		prevSyncedRef.current = { space: selectedSpace, parts };

		if (switchedSpace) {
			setNameDraft(selectedSpace.name);
			setHeaderDraft(selectedSpace.promptHeader);
			setMiddleDraft(selectedSpace.promptMiddle ?? parts?.middleSkeleton ?? "");
			setEngFooterDraft(
				selectedSpace.promptEngineeringFooter ?? parts?.engineeringFooter ?? "",
			);
			setFooterDraft(selectedSpace.promptFooter);
			setSubagentHandoffDraft(
				selectedSpace.promptSubagentHandoff ?? parts?.generalSubagentHandoff ?? "",
			);
			setHeaderCollapsed(false);
			setFooterCollapsed(false);
			setEditingMiddle(false);
			setEditingEngFooter(false);
			setEditingSubagentHandoff(false);
			setConfirmDelete(false);
			setSkeletonView("closed");
			setEngFooterRawOpen(false);
			setGeneralFooterRawOpen(false);
			setExpandedEditor(null);
			setMigrateTargetId(selectedSpace.id);
			return;
		}

		if (selectedSpace.name !== prev.space?.name) setNameDraft(selectedSpace.name);
		if (selectedSpace.promptHeader !== prev.space?.promptHeader) {
			setHeaderDraft(selectedSpace.promptHeader);
		}
		if (
			selectedSpace.promptMiddle !== prev.space?.promptMiddle ||
			(parts !== prev.parts && selectedSpace.promptMiddle == null)
		) {
			setMiddleDraft(selectedSpace.promptMiddle ?? parts?.middleSkeleton ?? "");
		}
		if (
			selectedSpace.promptEngineeringFooter !== prev.space?.promptEngineeringFooter ||
			(parts !== prev.parts && selectedSpace.promptEngineeringFooter == null)
		) {
			setEngFooterDraft(
				selectedSpace.promptEngineeringFooter ?? parts?.engineeringFooter ?? "",
			);
		}
		if (selectedSpace.promptFooter !== prev.space?.promptFooter) {
			setFooterDraft(selectedSpace.promptFooter);
		}
		if (
			selectedSpace.promptSubagentHandoff !== prev.space?.promptSubagentHandoff ||
			(parts !== prev.parts && selectedSpace.promptSubagentHandoff == null)
		) {
			setSubagentHandoffDraft(
				selectedSpace.promptSubagentHandoff ?? parts?.generalSubagentHandoff ?? "",
			);
		}
	}, [selectedSpace, parts]);

	// Escape closes the expanded prompt editor without dismissing Settings underneath.
	useEffect(() => {
		if (!expandedEditor) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			claimEscape(e);
			e.preventDefault();
			setExpandedEditor(null);
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [expandedEditor]);

	const persistSpaces = useCallback(
		async (nextSpaces: SpaceConfig[], successMsg?: string) => {
			await saveStatus.run(async () => {
				await save({ spaces: nextSpaces });
				if (successMsg) toast.success(successMsg);
			});
		},
		[save, saveStatus],
	);

	const updateSelectedSpace = useCallback(
		async (patch: Partial<SpaceConfig>, successMsg?: string) => {
			if (!selectedSpace) return;
			const nextSpaces = spaces.map((s) =>
				s.id === selectedSpace.id ? { ...s, ...patch } : s,
			);
			await persistSpaces(nextSpaces, successMsg);
		},
		[selectedSpace, spaces, persistSpaces],
	);

	const handleCreateSpace = async () => {
		const trimmed = newName.trim();
		if (!trimmed) {
			toast.error(zh ? "请输入空间名称" : "Please enter a space name");
			return;
		}
		const source = spaces.find((s) => s.id === newCopyFromId);
		const created: SpaceConfig = {
			id: slugifySpaceId(trimmed),
			name: trimmed,
			icon: newIcon,
			builtin: false,
			hasProjects: newHasProjects,
			useDefaultPrompt: false,
			promptHeader: source?.promptHeader ?? "",
			promptMiddle: source?.promptMiddle ?? null,
			engineeringFooter: source?.engineeringFooter ?? false,
			promptEngineeringFooter: source?.promptEngineeringFooter ?? null,
			promptFooter: source?.promptFooter || parts?.generalFooter || "",
			promptSubagentHandoff: source?.promptSubagentHandoff ?? null,
			defaultModel: null,
			defaultThinking: null,
			defaultApprovalMode: null,
		};
		await persistSpaces(
			[...spaces, created],
			zh ? `已创建空间「${trimmed}」` : `Created space "${trimmed}"`,
		);
		setCreating(false);
		setNewName("");
		setDetailId(created.id);
	};

	const handleDeleteSpace = async (spaceId: string) => {
		try {
			const updated = await ipc.deleteCustomSpace(spaceId);
			useSettings.setState({ settings: updated });
			if (activeSidebarMode === spaceId) {
				setActiveSidebarMode("chat");
			}
			setConfirmDelete(false);
			setDetailId(null);
			toast.success(
				zh
					? "已删除空间，原有会话已安全移至 Universal"
					: "Space deleted; its sessions were moved to Universal",
			);
		} catch (e) {
			toast.error(errMsg(e));
		}
	};

	const handleMigrateGlobal = async () => {
		if (!migrateTargetId) return;
		setMigrating(true);
		try {
			const updated = await ipc.migrateGlobalPromptToSpace(migrateTargetId);
			useSettings.setState({ settings: updated });
			setDetailId(migrateTargetId);
			await refreshConflicts(migrateTargetId);
			toast.success(
				zh
					? "已将全局系统提示词迁移至所选空间，并备份原文件"
					: "Migrated global system prompt into the selected space and backed up the original file",
			);
		} catch (e) {
			toast.error(errMsg(e));
		} finally {
			setMigrating(false);
		}
	};

	const handleAskAi = async (target: SpacePromptTarget) => {
		if (!selectedSpace || askingAi) return;
		const workspaces = useSessions.getState().workspaces;
		const globalWs =
			workspaces.find((w) => w.kind === "global" || w.id === GLOBAL_WORKSPACE_ID) ??
			workspaces[0];
		if (!globalWs) {
			toast.error(zh ? "未找到可用工作区，无法创建草稿会话" : "No workspace available for draft session");
			return;
		}
		setAskingAi(target);
		try {
			const draftSpace: SpaceConfig = {
				...selectedSpace,
				promptHeader: headerDraft,
				promptMiddle: editingMiddle
					? middleDraft
					: (selectedSpace.promptMiddle ?? parts?.middleSkeleton ?? null),
				promptEngineeringFooter: editingEngFooter
					? engFooterDraft
					: (selectedSpace.promptEngineeringFooter ?? parts?.engineeringFooter ?? null),
				promptFooter: footerDraft,
				promptSubagentHandoff: editingSubagentHandoff
					? subagentHandoffDraft
					: (selectedSpace.promptSubagentHandoff ?? parts?.generalSubagentHandoff ?? null),
			};
			const { sessionId, stub } = await createSession({
				cwd: globalWs.path,
				workspaceId: globalWs.id,
				mode: globalWs.kind === "global" ? "chat" : globalWs.mode,
			});
			useSessions.getState().upsert([stub]);
			useComposer
				.getState()
				.setDraft(sessionId, buildSpacePromptAssistDraft(draftSpace, target, zh));
			useUi.getState().closeSettings();
			useUi.getState().selectSession(sessionId);
			toast.success(
				zh
					? "已在 Universal 打开草稿，补充你的想法后即可发送"
					: "Opened a draft in Universal — add your notes and send",
			);
		} catch (e) {
			toast.error(errMsg(e));
		} finally {
			setAskingAi(null);
		}
	};

	const handleLaunchSpaceBuilder = async (existingSpace?: SpaceConfig | null) => {
		if (launchingBuilder) return;
		setLaunchingBuilder(true);
		try {
			await launchSpaceBuilderSession({ existingSpace: existingSpace ?? null, zh });
		} finally {
			setLaunchingBuilder(false);
		}
	};

	const globalConflictBanner = conflicts?.globalConflict ? (
		<div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-[var(--text)]">
			<div className="flex items-start gap-2.5">
				<AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-500" />
				<div className="min-w-0 flex-1 space-y-2">
					<div className="font-medium text-[var(--text)]">
						{zh
							? "检测到全局自定义系统提示词冲突"
							: "Global custom system prompt conflict detected"}
					</div>
					<p className="leading-5 text-[var(--text-muted)]">
						{zh
							? `全局文件 ${conflicts.globalConflict.path} 会覆盖所有空间的提示词。你可以将它一键迁移到某个空间，并自动备份原文件。`
							: `Global file ${conflicts.globalConflict.path} overrides all space templates. Migrate it into a specific space to let space templates take effect.`}
					</p>
					<div className="flex flex-wrap items-center gap-2 pt-0.5">
						<select
							value={migrateTargetId}
							onChange={(e) => setMigrateTargetId(e.target.value)}
							className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-xs text-[var(--text)]"
						>
							{spaces.map((s) => (
								<option key={s.id} value={s.id}>
									{s.name}
								</option>
							))}
						</select>
						<Button
							size="sm"
							variant="secondary"
							disabled={migrating}
							onClick={() => void handleMigrateGlobal()}
						>
							<ArrowRight size={13} />
							<span className="whitespace-nowrap">
								{zh ? "迁移到所选空间" : "Migrate to Selected Space"}
							</span>
						</Button>
					</div>
				</div>
			</div>
		</div>
	) : null;

	const templateFieldNote = (
		<div className="space-y-1.5 rounded-md border border-[var(--border)]/60 bg-[var(--bg-hover)]/30 px-2.5 py-2 text-[11px] leading-4 text-[var(--text-muted)]">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span>
					{zh
						? "动态模板：其中的 {{...}} 与 {% if ... %} 是程序模板字段，启动会话时会按当前工具、技能与主/子代理身份自动展开，不会原样发给模型。"
						: "Dynamic template: {{...}} and {% if ... %} are template fields expanded automatically at session launch based on active tools, skills, and subagent state."}
				</span>
				<button
					type="button"
					onClick={() => setFieldHelpOpen((v) => !v)}
					className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium text-[var(--accent)] hover:underline"
				>
					<span>
						{fieldHelpOpen
							? zh
								? "收起字段说明"
								: "Hide Field Guide"
							: zh
								? "查看常见字段"
								: "Field Guide"}
					</span>
					{fieldHelpOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
				</button>
			</div>
			{fieldHelpOpen && (
				<dl className="grid grid-cols-1 gap-1 border-t border-[var(--border)]/50 pt-1.5 sm:grid-cols-[auto_1fr] sm:gap-x-3">
					{TEMPLATE_FIELD_DOCS.map((item) => (
						<div key={item.token} className="contents">
							<dt className="whitespace-nowrap font-mono text-[10.5px] text-[var(--text)]">
								{item.token}
							</dt>
							<dd className="text-[11px] text-[var(--text-muted)]">
								{zh ? item.zh : item.en}
							</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);

	// ── Level 1: Full-width overview list ────────────────────────────────
	if (!selectedSpace) {
		return (
			<div className="space-y-5">
				<SectionHeader
					title={zh ? "空间" : "Spaces"}
					description={
						zh
							? "每个空间拥有独立的项目、会话、系统提示词与可选默认偏好。点击任意空间查看或编辑。"
							: "Each space has its own projects, sessions, system prompt, and optional defaults. Click any space to configure."
					}
					actions={
						<div className="flex flex-wrap items-center gap-2">
							<Button
								size="sm"
								variant="primary"
								disabled={launchingBuilder}
								onClick={() => void handleLaunchSpaceBuilder(null)}
							>
								<Sparkles size={13} />
								<span className="whitespace-nowrap">
									{zh ? "AI 构造空间" : "AI Space Builder"}
								</span>
							</Button>
							<Button
								size="sm"
								variant="secondary"
								onClick={() => setCreating((v) => !v)}
							>
								<Plus size={14} />
								<span className="whitespace-nowrap">{zh ? "新建空间" : "New Space"}</span>
							</Button>
						</div>
					}
				/>

				{globalConflictBanner}

				{creating && (
					<SettingsCard title={zh ? "新建自定义空间" : "Create Custom Space"}>
						<div className="space-y-4 px-4 py-3.5">
							<div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-violet-500/30 bg-violet-500/10 px-3.5 py-2.5">
								<div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text)]">
									<Sparkles size={14} className="shrink-0 text-violet-400" />
									<span className="leading-5">
										{zh
											? "不知道怎么配？让 AI 帮我构造空间"
											: "Not sure how to configure? Let AI build this space"}
									</span>
								</div>
								<Button
									size="sm"
									variant="secondary"
									disabled={launchingBuilder}
									onClick={() => void handleLaunchSpaceBuilder(null)}
								>
									<Sparkles size={12} />
									<span className="whitespace-nowrap">
										{zh ? "让 AI 帮我构造" : "Build with AI"}
									</span>
								</Button>
							</div>
							<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
								<label className="space-y-1.5">
									<span className="text-xs font-medium text-[var(--text-muted)]">
										{zh ? "空间名称" : "Space Name"}
									</span>
									<input
										type="text"
										value={newName}
										onChange={(e) => setNewName(e.target.value)}
										placeholder={zh ? "例如：写作、数据分析、产品设计" : "e.g. Writing, Data Analysis"}
										className="w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
									/>
								</label>

								<label className="space-y-1.5">
									<span className="text-xs font-medium text-[var(--text-muted)]">
										{zh ? "初始提示词来源" : "Copy Prompt From"}
									</span>
									<select
										value={newCopyFromId}
										onChange={(e) => setNewCopyFromId(e.target.value)}
										className="w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
									>
										<option value="">{zh ? "从空白开始" : "Start blank"}</option>
										{spaces.map((s) => (
											<option key={s.id} value={s.id}>
												{s.name}
											</option>
										))}
									</select>
								</label>
							</div>

							<div className="space-y-1.5">
								<span className="text-xs font-medium text-[var(--text-muted)]">
									{zh ? "图标" : "Icon"}
								</span>
								<div className="flex flex-wrap gap-1.5">
									{SPACE_ICON_OPTIONS.map((opt) => {
										const IconComp = opt.icon;
										const active = newIcon === opt.id;
										return (
											<button
												key={opt.id}
												type="button"
												aria-label={opt.id}
												title={opt.id}
												onClick={() => setNewIcon(opt.id)}
												className={clsx(
													"flex h-8 w-8 items-center justify-center rounded-md border transition-colors",
													active
														? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]"
														: "border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
												)}
											>
												<IconComp size={15} />
											</button>
										);
									})}
								</div>
							</div>

							<div className="flex flex-wrap items-center justify-between gap-3">
								<div className="flex items-center gap-2">
									<span className="whitespace-nowrap text-xs text-[var(--text-muted)]">
										{zh ? "空间形态" : "Layout"}
									</span>
									<Segmented
										value={newHasProjects ? "projects" : "loose"}
										onChange={(v) => setNewHasProjects(v === "projects")}
										options={[
											{ value: "projects", label: zh ? "包含项目目录" : "With Projects" },
											{ value: "loose", label: zh ? "无项目" : "No Projects" },
										]}
									/>
								</div>
								<div className="flex items-center gap-2">
									<Button size="sm" variant="ghost" onClick={() => setCreating(false)}>
										{zh ? "取消" : "Cancel"}
									</Button>
									<Button size="sm" variant="primary" onClick={() => void handleCreateSpace()}>
										{zh ? "创建空间" : "Create Space"}
									</Button>
								</div>
							</div>
						</div>
					</SettingsCard>
				)}

				<SettingsCard>
					{spaces.map((space) => {
						const IconComp = resolveSpaceIcon(space.icon);
						return (
							<button
								key={space.id}
								type="button"
								onClick={() => setDetailId(space.id)}
								className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/50"
							>
								<div className="flex min-w-0 items-center gap-3">
									<div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-hover)]/80 text-[var(--text-muted)]">
										<IconComp size={15} />
									</div>
									<div className="min-w-0">
										<div className="flex items-center gap-2">
											<span className="truncate text-[13.5px] font-medium text-[var(--text)]">
												{space.name}
											</span>
											{!space.builtin && (
												<span className="shrink-0 whitespace-nowrap rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
													{zh ? "自定义" : "Custom"}
												</span>
											)}
										</div>
										<div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
											{summarizeSpace(space, zh)}
										</div>
									</div>
								</div>
								<ChevronRight size={15} className="shrink-0 text-[var(--text-dim)]" />
							</button>
						);
					})}
				</SettingsCard>
			</div>
		);
	}

	// ── Level 2: Full-width space detail view ────────────────────────────
	const SelectedIcon = resolveSpaceIcon(selectedSpace.icon);
	const defaultForSelected =
		parts?.defaultSpaces.find((s) => s.id === selectedSpace.id) ?? null;
	const headerDirty = headerDraft !== selectedSpace.promptHeader;
	const middleIsCustom = selectedSpace.promptMiddle != null;
	const middleDirty =
		editingMiddle &&
		middleDraft !== (selectedSpace.promptMiddle ?? parts?.middleSkeleton ?? "");
	const engFooterIsCustom = selectedSpace.promptEngineeringFooter != null;
	const engFooterDirty =
		editingEngFooter &&
		engFooterDraft !==
			(selectedSpace.promptEngineeringFooter ?? parts?.engineeringFooter ?? "");
	const footerDirty = footerDraft !== selectedSpace.promptFooter;
	const handoffIsCustom = selectedSpace.promptSubagentHandoff != null;
	const handoffDirty =
		editingSubagentHandoff &&
		subagentHandoffDraft !==
			(selectedSpace.promptSubagentHandoff ?? parts?.generalSubagentHandoff ?? "");
	const nameDirty = !selectedSpace.builtin && nameDraft.trim() !== selectedSpace.name;

	const renderPromptActions = (opts: {
		target: SpacePromptTarget;
		dirty: boolean;
		resetVisible: boolean;
		resetLabel?: string;
		onReset: () => void;
		onSave: () => void;
		onCollapse?: () => void;
	}) => (
		<div className="flex flex-wrap items-center gap-1.5">
			{opts.onCollapse && (
				<Button
					size="sm"
					variant="ghost"
					onClick={opts.onCollapse}
					title={zh ? "收起编辑区" : "Collapse editor"}
				>
					<ChevronUp size={12} />
					<span className="whitespace-nowrap">{zh ? "收起" : "Collapse"}</span>
				</Button>
			)}
			<Button
				size="sm"
				variant="ghost"
				onClick={() => setExpandedEditor(opts.target)}
				title={zh ? "放大编辑" : "Expand editor"}
			>
				<Maximize2 size={12} />
				<span className="whitespace-nowrap">{zh ? "放大" : "Expand"}</span>
			</Button>
			<Button
				size="sm"
				variant="ghost"
				disabled={askingAi !== null}
				onClick={() => void handleAskAi(opts.target)}
			>
				<Sparkles size={12} />
				<span className="whitespace-nowrap">{zh ? "让 AI 帮我改" : "Ask AI"}</span>
			</Button>
			{opts.resetVisible && (
				<Button size="sm" variant="ghost" onClick={opts.onReset}>
					<RotateCcw size={12} />
					<span className="whitespace-nowrap">
						{opts.resetLabel ?? (zh ? "恢复默认" : "Reset")}
					</span>
				</Button>
			)}
			{opts.dirty && (
				<Button size="sm" variant="primary" onClick={opts.onSave}>
					{zh ? "保存" : "Save"}
				</Button>
			)}
		</div>
	);
	const pickerValue = selectedSpace.defaultModel
		? selectedSpace.defaultThinking
			? `${selectedSpace.defaultModel}:${selectedSpace.defaultThinking}`
			: selectedSpace.defaultModel
		: "";
	const approvalChoice: ApprovalChoice =
		selectedSpace.defaultApprovalMode === "always-ask" ||
		selectedSpace.defaultApprovalMode === "write" ||
		selectedSpace.defaultApprovalMode === "yolo"
			? selectedSpace.defaultApprovalMode
			: "inherit";

	return (
		<div className="space-y-5">
			{/* Back bar + space identity */}
			<div className="space-y-3">
				<button
					type="button"
					onClick={() => setDetailId(null)}
					className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text)]"
				>
					<ArrowLeft size={13} />
					<span>{zh ? "返回所有空间" : "All Spaces"}</span>
				</button>

				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex min-w-0 items-center gap-2.5">
						<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-hover)] text-[var(--accent)]">
							<SelectedIcon size={17} />
						</div>
						{selectedSpace.builtin ? (
							<div>
								<h2 className="text-[18px] font-semibold leading-6 tracking-[-0.02em] text-[var(--text)]">
									{selectedSpace.name}
								</h2>
								<p className="text-xs text-[var(--text-muted)]">
									{selectedSpace.hasProjects
										? zh
											? "内置项目空间"
											: "Built-in project space"
										: zh
											? "内置无项目空间"
											: "Built-in project-less space"}
								</p>
							</div>
						) : (
							<div className="flex flex-wrap items-center gap-2">
								<input
									type="text"
									value={nameDraft}
									onChange={(e) => setNameDraft(e.target.value)}
									className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1 text-base font-semibold text-[var(--text)] outline-none focus:border-[var(--accent)]"
								/>
								{nameDirty && (
									<Button
										size="sm"
										variant="primary"
										onClick={() =>
											void updateSelectedSpace(
												{ name: nameDraft.trim() },
												zh ? "已更新空间名称" : "Space renamed",
											)
										}
									>
										{zh ? "保存名称" : "Save Name"}
									</Button>
								)}
							</div>
						)}
					</div>

					{!selectedSpace.builtin && (
						<div className="flex items-center gap-1.5">
							{confirmDelete ? (
								<>
									<Button
										size="sm"
										variant="danger"
										onClick={() => void handleDeleteSpace(selectedSpace.id)}
									>
										{zh ? "确认删除（会话移至 Universal）" : "Confirm Delete"}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setConfirmDelete(false)}
									>
										{zh ? "取消" : "Cancel"}
									</Button>
								</>
							) : (
								<>
									<Button
										size="sm"
										variant="secondary"
										disabled={launchingBuilder}
										onClick={() => void handleLaunchSpaceBuilder(selectedSpace)}
									>
										<Sparkles size={13} />
										<span className="whitespace-nowrap">
											{zh ? "让 AI 重新构造整个空间" : "Rebuild Space with AI"}
										</span>
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setConfirmDelete(true)}
									>
										<Trash2 size={13} />
										<span className="whitespace-nowrap">{zh ? "删除空间" : "Delete Space"}</span>
									</Button>
								</>
							)}
						</div>
					)}
				</div>

				{!selectedSpace.builtin && (
					<div className="flex flex-wrap items-center gap-1.5">
						{SPACE_ICON_OPTIONS.map((opt) => {
							const IconComp = opt.icon;
							const active = selectedSpace.icon === opt.id;
							return (
								<button
									key={opt.id}
									type="button"
									aria-label={opt.id}
									title={opt.id}
									onClick={() => void updateSelectedSpace({ icon: opt.id })}
									className={clsx(
										"flex h-7 w-7 items-center justify-center rounded-md border transition-colors",
										active
											? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]"
											: "border-[var(--border)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
									)}
								>
									<IconComp size={14} />
								</button>
							);
						})}
					</div>
				)}
			</div>

			{globalConflictBanner}

			{conflicts && conflicts.projectConflicts.length > 0 && (
				<div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5 text-xs text-[var(--text)]">
					<div className="flex items-start gap-2.5">
						<Info size={15} className="mt-0.5 shrink-0 text-sky-500" />
						<div className="min-w-0 flex-1 space-y-1">
							<div className="font-medium text-[var(--text)]">
								{zh
									? "以下项目配有项目级系统提示词（优先级高于空间模板）"
									: "Projects with their own system prompt (takes precedence over this space)"}
							</div>
							<ul className="space-y-0.5 text-[var(--text-muted)]">
								{conflicts.projectConflicts.map((c) => (
									<li key={c.path} className="break-all">
										<span className="font-medium text-[var(--text)]">
											{c.workspaceName ?? c.workspaceId}
										</span>
										{" — "}
										<code className="text-[11px]">{c.path}</code>
									</li>
								))}
							</ul>
						</div>
					</div>
				</div>
			)}

			{/* Primary hero: Unified 3-part System Prompt */}
			<section className="space-y-2">
				<div className="flex flex-wrap items-center justify-between gap-3 px-1">
					<h3 className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--text)]">
						{zh ? "系统提示词" : "System Prompt"}
					</h3>
					<label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-muted)]">
						<span className="whitespace-nowrap">
							{zh ? "使用 OMP 原生默认" : "Use Native OMP Default"}
						</span>
						<Switch
							checked={selectedSpace.useDefaultPrompt}
							onChange={(checked) =>
								void updateSelectedSpace({ useDefaultPrompt: checked })
							}
						/>
					</label>
				</div>
				<SettingsCard>
				{selectedSpace.useDefaultPrompt ? (
					<div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs leading-5 text-[var(--text-muted)]">
						<span>
							{zh
								? "当前直接使用 OMP 官方默认系统提示词（推荐用于 Code 空间）。关闭右上角开关即可自定义三段式提示词。"
								: "Using OMP's built-in default system prompt (recommended for Code). Turn off the switch above to customize the 3-part prompt."}
						</span>
						<Button
							size="sm"
							variant="secondary"
							onClick={() => void updateSelectedSpace({ useDefaultPrompt: false })}
						>
							<Pencil size={12} />
							<span className="whitespace-nowrap">
								{zh ? "切换到三段式并编辑" : "Customize 3-Part Prompt"}
							</span>
						</Button>
					</div>
				) : (
					<div>
						{/* Part 1: Editable Header */}
						<div className="space-y-2 px-4 py-3.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-xs font-medium text-[var(--text)]">
									{zh ? "1 · 头部（角色与工作原则）" : "1 · Header (Role & Principles)"}
								</span>
								{headerCollapsed ? (
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setHeaderCollapsed(false)}
									>
										<ChevronDown size={12} />
										<span className="whitespace-nowrap">{zh ? "展开" : "Expand"}</span>
									</Button>
								) : (
									renderPromptActions({
										target: "header",
										dirty: headerDirty,
										resetVisible: Boolean(defaultForSelected),
										onCollapse: () => setHeaderCollapsed(true),
										onReset: () => {
											if (!defaultForSelected) return;
											setHeaderDraft(defaultForSelected.promptHeader);
											void updateSelectedSpace(
												{ promptHeader: defaultForSelected.promptHeader },
												zh ? "已恢复默认头部" : "Restored default header",
											);
										},
										onSave: () =>
											void updateSelectedSpace(
												{ promptHeader: headerDraft },
												zh ? "已保存头部提示词" : "Saved header prompt",
											),
									})
								)}
							</div>
							{!headerCollapsed && (
								<AutoGrowTextarea
									value={headerDraft}
									onChange={setHeaderDraft}
									minHeight={130}
									maxHeight={380}
									placeholder={
										zh
											? "描述该空间下助手的角色、核心目标与工作方式"
											: "Describe the assistant's role, priorities, and working principles"
									}
								/>
							)}
						</div>

						{/* Part 2: Middle Skeleton (built-in by default, optionally editable) */}
						<div className="space-y-2.5 border-y border-[var(--border)]/70 bg-[var(--bg-hover)]/35 px-4 py-3">
							<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
								<span className="flex min-w-0 items-center gap-2">
									{!editingMiddle && (
										<Lock size={12} className="shrink-0 text-[var(--text-dim)]" />
									)}
									<span className="truncate font-medium text-[var(--text)]">
										{zh
											? "2 · 中部（工具、技能与子代理骨架）"
											: "2 · Middle (Tools, Skills & Subagents Skeleton)"}
									</span>
									<span className="shrink-0 whitespace-nowrap rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
										{middleIsCustom
											? zh
												? "已自定义"
												: "Customized"
											: editingMiddle
												? zh
													? "编辑中"
													: "Editing"
												: zh
													? "内置默认"
													: "Built-in"}
									</span>
								</span>
								{editingMiddle ? (
									renderPromptActions({
										target: "middle",
										dirty: middleDirty,
										resetVisible: middleIsCustom,
										onCollapse: () => setEditingMiddle(false),
										onReset: () => {
											setMiddleDraft(parts?.middleSkeleton ?? "");
											setEditingMiddle(false);
											if (middleIsCustom) {
												void updateSelectedSpace(
													{ promptMiddle: null },
													zh
														? "已恢复默认中部骨架"
														: "Restored built-in middle skeleton",
												);
											}
										},
										onSave: () =>
											void updateSelectedSpace(
												{ promptMiddle: middleDraft },
												zh ? "已保存中部模板" : "Saved middle template",
											),
									})
								) : (
									<div className="flex shrink-0 flex-wrap items-center gap-3 text-[11px]">
										<button
											type="button"
											onClick={() =>
												setSkeletonView((v) =>
													v === "summary" ? "closed" : "summary",
												)
											}
											className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-[var(--text-dim)] transition-colors hover:text-[var(--text)]"
										>
											<span>
												{skeletonView === "summary"
													? zh
														? "收起说明"
														: "Hide Summary"
													: zh
														? "查看说明"
														: "Summary"}
											</span>
											{skeletonView === "summary" ? (
												<ChevronDown size={12} />
											) : (
												<ChevronRight size={12} />
											)}
										</button>
										<button
											type="button"
											onClick={() =>
												setSkeletonView((v) =>
													v === "raw" ? "closed" : "raw",
												)
											}
											className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-[var(--text-dim)] transition-colors hover:text-[var(--text)]"
										>
											<span>
												{skeletonView === "raw"
													? zh
														? "收起原始模板"
														: "Hide Raw Template"
													: zh
														? "查看原始模板"
														: "Raw Template"}
											</span>
											{skeletonView === "raw" ? (
												<ChevronDown size={12} />
											) : (
												<ChevronRight size={12} />
											)}
										</button>
										{middleIsCustom && (
											<Button
												size="sm"
												variant="ghost"
												onClick={() => {
													setMiddleDraft(parts?.middleSkeleton ?? "");
													void updateSelectedSpace(
														{ promptMiddle: null },
														zh ? "已恢复默认中部骨架" : "Restored built-in middle skeleton",
													);
												}}
											>
												<RotateCcw size={12} />
												<span className="whitespace-nowrap">{zh ? "恢复默认" : "Reset"}</span>
											</Button>
										)}
										<Button
											size="sm"
											variant="ghost"
											disabled={!parts}
											onClick={() => {
												if (!middleDraft) {
													setMiddleDraft(selectedSpace.promptMiddle ?? parts?.middleSkeleton ?? "");
												}
												setSkeletonView("closed");
												setEditingMiddle(true);
											}}
										>
											<Pencil size={12} />
											<span className="whitespace-nowrap">
												{middleIsCustom ? (zh ? "编辑模板" : "Edit") : (zh ? "自定义编辑" : "Edit Template")}
											</span>
										</Button>
									</div>
								)}
							</div>
							{editingMiddle ? (
								<div className="space-y-2">
									{templateFieldNote}
									<AutoGrowTextarea
										value={middleDraft}
										onChange={setMiddleDraft}
										minHeight={160}
										maxHeight={360}
										className="font-mono text-[12px] leading-5"
										placeholder={
											zh
												? "留空保存将省略中部骨架（谨慎修改 {{...}} / {% if ... %} 模板变量）"
												: "Leave blank to omit middle skeleton (preserve Jinja template tags as needed)"
										}
									/>
								</div>
							) : (
								<>
									{skeletonView === "summary" && (
										<ul className="list-disc space-y-1 rounded-lg border border-[var(--border)]/70 bg-[var(--bg)] p-3 pl-7 text-xs leading-5 text-[var(--text-muted)]">
											<li>
												{zh
													? "动态挂载当前可用的工具清单、挂载命令、已安装技能与常驻规则"
													: "Dynamically injects available tools, mounted commands, installed skills, and active rules"}
											</li>
											<li>
												{zh
													? "内嵌图表与媒体渲染格式规范（表格、Mermaid、SVG、图片/网页嵌入）"
													: "Inline visual formatting rules (tables, Mermaid, SVG, image and page embeds)"}
											</li>
											<li>
												{zh
													? "批量并行调用工具、文件读写与探索效率规范"
													: "Batched tool calls, file I/O, and focused exploration guidelines"}
											</li>
											<li>
												{zh
													? "多代理委派策略与任务切分规则"
													: "Subagent delegation policy and task-slicing guidelines"}
											</li>
										</ul>
									)}
									{skeletonView === "raw" && (
										<div className="space-y-2">
											{templateFieldNote}
											<pre className="max-h-64 overflow-auto rounded-lg border border-[var(--border)]/70 bg-[var(--bg)] p-3 font-mono text-[11px] leading-5 text-[var(--text-muted)] whitespace-pre-wrap break-words">
												{selectedSpace.promptMiddle ??
													(parts
														? parts.middleSkeleton
														: partsError
															? `${zh ? "加载原始模板失败：" : "Failed to load template: "}${partsError}`
															: zh
																? "正在加载原始模板…"
																: "Loading raw template...")}
											</pre>
										</div>
									)}
								</>
							)}
						</div>

						{/* Part 3: Footer */}
						<div className="space-y-2.5 px-4 py-3.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-xs font-medium text-[var(--text)]">
									{zh ? "3 · 尾部（验证与交付纪律）" : "3 · Footer (Verification & Delivery)"}
								</span>
								<div className="flex flex-wrap items-center gap-2">
									<Segmented
									value={selectedSpace.engineeringFooter ? "engineering" : "general"}
									onChange={(v) =>
										void updateSelectedSpace({
											engineeringFooter: v === "engineering",
										})
									}
									options={[
										{ value: "general", label: zh ? "通用交付" : "General" },
										{ value: "engineering", label: zh ? "软件工程验证" : "Engineering" },
									]}
								/>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setFooterCollapsed((v) => !v)}
									>
										{footerCollapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
										<span className="whitespace-nowrap">
											{footerCollapsed ? (zh ? "展开" : "Expand") : (zh ? "收起" : "Collapse")}
										</span>
									</Button>
								</div>
							</div>

							{!footerCollapsed && (selectedSpace.engineeringFooter ? (
								editingEngFooter ? (
									<div className="space-y-2">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
												<span>
													{engFooterIsCustom
														? zh
															? "已自定义工程验证模板"
															: "Customized engineering footer"
														: zh
															? "正在基于内置工程验证模板编辑"
															: "Editing built-in engineering footer"}
												</span>
											</span>
											{renderPromptActions({
												target: "engineeringFooter",
												dirty: engFooterDirty,
												resetVisible: engFooterIsCustom,
												onCollapse: () => setEditingEngFooter(false),
												onReset: () => {
													setEngFooterDraft(parts?.engineeringFooter ?? "");
													setEditingEngFooter(false);
													if (engFooterIsCustom) {
														void updateSelectedSpace(
															{ promptEngineeringFooter: null },
															zh
																? "已恢复默认工程验证尾部"
																: "Restored built-in engineering footer",
														);
													}
												},
												onSave: () =>
													void updateSelectedSpace(
														{ promptEngineeringFooter: engFooterDraft },
														zh
															? "已保存工程验证尾部"
															: "Saved engineering footer",
													),
											})}
										</div>
										{templateFieldNote}
										<AutoGrowTextarea
											value={engFooterDraft}
											onChange={setEngFooterDraft}
											minHeight={140}
											maxHeight={340}
											className="font-mono text-[12px] leading-5"
										/>
									</div>
								) : (
									<div className="space-y-2.5 rounded-lg border border-[var(--border)]/70 bg-[var(--bg)]/60 p-3 text-xs text-[var(--text-muted)]">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="flex items-center gap-2 font-medium text-[var(--text)]">
												<span>
													{engFooterIsCustom
														? zh
															? "工程验证尾部模板"
															: "Engineering Verification Footer"
														: zh
															? "OMP 标准软件工程验证与清理"
															: "OMP Standard Engineering Verification"}
												</span>
												<span className="shrink-0 whitespace-nowrap rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
													{engFooterIsCustom ? (zh ? "已自定义" : "Customized") : (zh ? "内置默认" : "Built-in")}
												</span>
											</span>
											<div className="flex flex-wrap items-center gap-3">
												<button
													type="button"
													onClick={() => setEngFooterRawOpen((v) => !v)}
													className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-[var(--text-dim)] transition-colors hover:text-[var(--text)]"
												>
													<span>
														{engFooterRawOpen
															? zh
																? "收起原始模板"
																: "Hide Raw Template"
															: zh
																? "查看原始模板"
																: "Raw Template"}
													</span>
													{engFooterRawOpen ? (
														<ChevronDown size={12} />
													) : (
														<ChevronRight size={12} />
													)}
												</button>
												{engFooterIsCustom && (
													<Button
														size="sm"
														variant="ghost"
														onClick={() => {
															setEngFooterDraft(parts?.engineeringFooter ?? "");
															void updateSelectedSpace(
																{ promptEngineeringFooter: null },
																zh ? "已恢复默认工程验证尾部" : "Restored built-in engineering footer",
															);
														}}
													>
														<RotateCcw size={12} />
														<span className="whitespace-nowrap">{zh ? "恢复默认" : "Reset"}</span>
													</Button>
												)}
												<Button
													size="sm"
													variant="ghost"
													disabled={!parts}
													onClick={() => {
														if (!engFooterDraft) {
															setEngFooterDraft(
																selectedSpace.promptEngineeringFooter ?? parts?.engineeringFooter ?? "",
															);
														}
														setEngFooterRawOpen(false);
														setEditingEngFooter(true);
													}}
												>
													<Pencil size={12} />
													<span className="whitespace-nowrap">
														{engFooterIsCustom ? (zh ? "编辑模板" : "Edit") : (zh ? "自定义编辑" : "Edit Template")}
													</span>
												</Button>
											</div>
										</div>
										{!engFooterIsCustom && (
											<ul className="list-disc space-y-1 pl-4 leading-5">
											<li>
												{zh
													? "修改代码前先核对既有模式与调用引用，避免引入第二套约定"
													: "Checks existing patterns and symbol references before editing code"}
											</li>
											<li>
												{zh
													? "主代理改动后运行最轻量的针对性静态检查、单测或界面实测；子代理不抢跑构建，仅交接检查项"
													: "Main agent runs targeted checks/tests or UI verification after edits; subagents hand off checks instead of running builds"}
											</li>
											<li>
												{zh
													? "收尾清理一次性临时脚本，端到端交付不留占位或未核实结论"
													: "Cleans up throwaway scripts and delivers complete, verified changes without stubs or fabricated output"}
											</li>
										</ul>
										)}
										{engFooterRawOpen && (
											<div className="space-y-2">
												{templateFieldNote}
												<pre className="max-h-56 overflow-auto rounded-md border border-[var(--border)]/70 bg-[var(--bg-hover)]/25 p-2.5 font-mono text-[11px] leading-5 text-[var(--text-muted)] whitespace-pre-wrap break-words">
													{selectedSpace.promptEngineeringFooter ??
														(parts
															? parts.engineeringFooter
															: partsError
																? `${zh ? "加载原始模板失败：" : "Failed to load template: "}${partsError}`
																: zh
																	? "正在加载原始模板…"
																	: "Loading raw template...")}
												</pre>
											</div>
										)}
									</div>
								)
							) : (
								<div className="space-y-3">
									<div className="space-y-2">
										<div className="flex flex-wrap items-center justify-end gap-2">
											{renderPromptActions({
												target: "footer",
												dirty: footerDirty,
												resetVisible: Boolean(parts),
												onReset: () => {
													if (!parts) return;
													setFooterDraft(parts.generalFooter);
													void updateSelectedSpace(
														{ promptFooter: parts.generalFooter },
														zh
															? "已恢复默认尾部"
															: "Restored default footer",
													);
												},
												onSave: () =>
													void updateSelectedSpace(
														{ promptFooter: footerDraft },
														zh
															? "已保存尾部提示词"
															: "Saved footer prompt",
													),
											})}
										</div>
										<AutoGrowTextarea
											value={footerDraft}
											onChange={setFooterDraft}
											minHeight={105}
											maxHeight={250}
										/>
									</div>

									<div className="space-y-2 rounded-lg border border-[var(--border)]/60 bg-[var(--bg)]/50 px-3 py-2.5">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
												{!editingSubagentHandoff && (
													<Lock
														size={11}
														className="shrink-0 text-[var(--text-dim)]"
													/>
												)}
												<span>
													{zh
														? "子代理交接分支"
														: "Subagent Hand-off Branch"}
												</span>
												<span className="shrink-0 whitespace-nowrap rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
													{handoffIsCustom
														? zh
															? "已自定义"
															: "Customized"
														: editingSubagentHandoff
															? zh
																? "编辑中"
																: "Editing"
															: zh
																? "内置默认"
																: "Built-in"}
												</span>
											</span>
											{editingSubagentHandoff ? (
												renderPromptActions({
													target: "subagentHandoff",
													dirty: handoffDirty,
													resetVisible: handoffIsCustom,
													onCollapse: () => setEditingSubagentHandoff(false),
													onReset: () => {
														setSubagentHandoffDraft(
															parts?.generalSubagentHandoff ?? "",
														);
														setEditingSubagentHandoff(false);
														if (handoffIsCustom) {
															void updateSelectedSpace(
																{ promptSubagentHandoff: null },
																zh
																	? "已恢复默认子代理交接分支"
																	: "Restored built-in subagent hand-off",
															);
														}
													},
													onSave: () =>
														void updateSelectedSpace(
															{
																promptSubagentHandoff:
																	subagentHandoffDraft,
															},
															zh
																? "已保存子代理交接分支"
																: "Saved subagent hand-off",
														),
												})
											) : (
												<div className="flex flex-wrap items-center gap-3">
													<button
														type="button"
														onClick={() =>
															setGeneralFooterRawOpen((v) => !v)
														}
														className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-[var(--text-dim)] transition-colors hover:text-[var(--text)]"
													>
														<span>
															{generalFooterRawOpen
																? zh
																	? "收起原始模板"
																	: "Hide Raw Template"
																: zh
																	? "查看原始模板"
																	: "Raw Template"}
														</span>
														{generalFooterRawOpen ? (
															<ChevronDown size={12} />
														) : (
															<ChevronRight size={12} />
														)}
													</button>
													{handoffIsCustom && (
														<Button
															size="sm"
															variant="ghost"
															onClick={() => {
																setSubagentHandoffDraft(parts?.generalSubagentHandoff ?? "");
																void updateSelectedSpace(
																	{ promptSubagentHandoff: null },
																	zh ? "已恢复默认子代理交接分支" : "Restored built-in subagent hand-off",
																);
															}}
														>
															<RotateCcw size={12} />
															<span className="whitespace-nowrap">{zh ? "恢复默认" : "Reset"}</span>
														</Button>
													)}
													<Button
														size="sm"
														variant="ghost"
														disabled={!parts}
														onClick={() => {
															if (!subagentHandoffDraft) {
																setSubagentHandoffDraft(
																	selectedSpace.promptSubagentHandoff ?? parts?.generalSubagentHandoff ?? "",
																);
															}
															setGeneralFooterRawOpen(false);
															setEditingSubagentHandoff(true);
														}}
													>
														<Pencil size={12} />
														<span className="whitespace-nowrap">
															{handoffIsCustom ? (zh ? "编辑模板" : "Edit") : (zh ? "自定义编辑" : "Edit Template")}
														</span>
													</Button>
												</div>
											)}
										</div>
										{editingSubagentHandoff ? (
											<div className="space-y-2">
												{templateFieldNote}
												<AutoGrowTextarea
													value={subagentHandoffDraft}
													onChange={setSubagentHandoffDraft}
													minHeight={95}
													maxHeight={220}
													className="font-mono text-[12px] leading-5"
												/>
											</div>
										) : (
											generalFooterRawOpen && (
												<div className="space-y-2 pt-1">
													{templateFieldNote}
													<pre className="max-h-48 overflow-auto rounded-md border border-[var(--border)]/70 bg-[var(--bg-hover)]/25 p-2.5 font-mono text-[11px] leading-5 text-[var(--text-muted)] whitespace-pre-wrap break-words">
														{selectedSpace.promptSubagentHandoff ??
															parts?.generalSubagentHandoff ??
															"{% if subagent %}\n# Subagent Hand-off\n- Focus strictly on your assigned slice and return concise, verified findings or artifacts to the main agent; leave final user-facing wrap-up to the main agent.\n{% endif %}"}
													</pre>
												</div>
											)
										)}
									</div>
								</div>
							))}
						</div>
					</div>
				)}
				</SettingsCard>
			</section>

			{/* Secondary: Compact Default Preferences */}
			<SettingsCard title={zh ? "默认偏好" : "Default Preferences"}>
				<SettingRow
					label={zh ? "模型与思考深度" : "Model & Thinking"}
					description={zh ? "新建会话时优先使用" : "Used for new sessions"}
					control={
						<div className="flex max-w-full flex-wrap items-center gap-2">
							<ModelSelect
								catalogManaged
								direction="up"
								widthClass="w-[360px] max-w-[calc(100vw-2rem)]"
								label={
									selectedSpace.defaultModel
										? selectedSpace.defaultThinking
											? `${selectedSpace.defaultModel.split("/").pop() ?? selectedSpace.defaultModel} · ${selectedSpace.defaultThinking}`
											: (selectedSpace.defaultModel.split("/").pop() ?? selectedSpace.defaultModel)
										: zh
											? "跟随全局"
											: "Follow Global"
								}
								buttonClass={MODEL_PICKER_BUTTON_CLASS}
								models={models}
								currentValue={pickerValue}
								thinking
								allowCustom
								onSelect={(next) => {
									const parsed = parseSelection(next);
									void updateSelectedSpace({
										defaultModel: parsed.selector.trim() || null,
										defaultThinking: parsed.level?.trim() || null,
									});
								}}
							/>
							{(selectedSpace.defaultModel || selectedSpace.defaultThinking) && (
								<Button
									size="sm"
									variant="ghost"
									onClick={() =>
										void updateSelectedSpace({
											defaultModel: null,
											defaultThinking: null,
										})
									}
								>
									{zh ? "跟随全局" : "Follow Global"}
								</Button>
							)}
						</div>
					}
				/>
				<SettingRow
					label={zh ? "审批方式" : "Approval Mode"}
					description={zh ? "命令与写入确认策略" : "Confirmation for tools and edits"}
					control={
						<Segmented
							value={approvalChoice}
							onChange={(v) =>
								void updateSelectedSpace({
									defaultApprovalMode: v === "inherit" ? null : v,
								})
							}
							options={[
								{ value: "inherit", label: zh ? "跟随全局" : "Global" },
								{ value: "always-ask", label: zh ? "每次询问" : "Ask" },
								{ value: "write", label: zh ? "写入询问" : "Write" },
								{ value: "yolo", label: zh ? "全自动" : "Auto" },
							]}
						/>
					}
				/>
			</SettingsCard>

			{/* Focused expanded editor modal */}
			{expandedEditor &&
				typeof document !== "undefined" &&
				(() => {
					const expandedMeta: Record<
						SpacePromptTarget,
						{
							title: string;
							value: string;
							dirty: boolean;
							isTemplate: boolean;
							onChange: (val: string) => void;
							onSave: () => void;
						}
					> = {
						header: {
							title: zh
								? "1 · 头部（角色与工作原则）"
								: "1 · Header (Role & Principles)",
							value: headerDraft,
							dirty: headerDirty,
							isTemplate: false,
							onChange: setHeaderDraft,
							onSave: () =>
								void updateSelectedSpace(
									{ promptHeader: headerDraft },
									zh ? "已保存头部提示词" : "Saved header prompt",
								),
						},
						middle: {
							title: zh
								? "2 · 中部（工具、技能与子代理骨架）"
								: "2 · Middle (Tools, Skills & Subagents Skeleton)",
							value: middleDraft,
							dirty: middleDirty,
							isTemplate: true,
							onChange: setMiddleDraft,
							onSave: () =>
								void updateSelectedSpace(
									{ promptMiddle: middleDraft },
									zh ? "已保存中部模板" : "Saved middle template",
								),
						},
						engineeringFooter: {
							title: zh
								? "3 · 尾部（软件工程验证模板）"
								: "3 · Footer (Engineering Verification Template)",
							value: engFooterDraft,
							dirty: engFooterDirty,
							isTemplate: true,
							onChange: setEngFooterDraft,
							onSave: () =>
								void updateSelectedSpace(
									{ promptEngineeringFooter: engFooterDraft },
									zh ? "已保存工程验证尾部" : "Saved engineering footer",
								),
						},
						footer: {
							title: zh
								? "3 · 尾部（通用交付纪律）"
								: "3 · Footer (General Delivery)",
							value: footerDraft,
							dirty: footerDirty,
							isTemplate: false,
							onChange: setFooterDraft,
							onSave: () =>
								void updateSelectedSpace(
									{ promptFooter: footerDraft },
									zh ? "已保存尾部提示词" : "Saved footer prompt",
								),
						},
						subagentHandoff: {
							title: zh
								? "3 · 尾部（子代理交接分支）"
								: "3 · Footer (Subagent Hand-off Branch)",
							value: subagentHandoffDraft,
							dirty: handoffDirty,
							isTemplate: true,
							onChange: setSubagentHandoffDraft,
							onSave: () =>
								void updateSelectedSpace(
									{ promptSubagentHandoff: subagentHandoffDraft },
									zh ? "已保存子代理交接分支" : "Saved subagent hand-off",
								),
						},
					};
					const cur = expandedMeta[expandedEditor];
					return createPortal(
						<div
							role="dialog"
							aria-modal="true"
							data-layer="modal"
							style={{ zIndex: Z_LAYER.modal }}
							className="fixed inset-0 flex items-center justify-center bg-black/45 p-6 backdrop-blur-[2px]"
							onClick={(e) => {
								if (e.target === e.currentTarget) setExpandedEditor(null);
							}}
						>
							<div className="flex h-[min(80vh,720px)] w-[min(90vw,860px)] flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--bg-panel)] shadow-2xl">
								<div className="flex items-center justify-between gap-3 border-b border-[var(--border-divider)] px-5 py-3.5">
									<div className="min-w-0">
										<div className="truncate text-sm font-semibold text-[var(--text)]">
											{selectedSpace.name} · {cur.title}
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-2">
										<Button
											size="sm"
											variant="ghost"
											disabled={askingAi !== null}
											onClick={() => {
												const target = expandedEditor;
												setExpandedEditor(null);
												void handleAskAi(target);
											}}
										>
											<Sparkles size={12} />
											<span className="whitespace-nowrap">
												{zh ? "让 AI 帮我改" : "Ask AI"}
											</span>
										</Button>
										<button
											type="button"
											aria-label={zh ? "关闭" : "Close"}
											onClick={() => setExpandedEditor(null)}
											className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
										>
											<X size={15} />
										</button>
									</div>
								</div>
								<div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
									{cur.isTemplate && templateFieldNote}
									<textarea
										value={cur.value}
										onChange={(e) => cur.onChange(e.target.value)}
										autoFocus
										className={clsx(
											"min-h-0 flex-1 w-full resize-none rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4 leading-6 text-[var(--text)] outline-none focus:border-[var(--accent)]",
											cur.isTemplate
												? "font-mono text-[12.5px]"
												: "text-[13.5px]",
										)}
									/>
								</div>
								<div className="flex items-center justify-end gap-2 border-t border-[var(--border-divider)] px-5 py-3">
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setExpandedEditor(null)}
									>
										{zh ? "完成" : "Done"}
									</Button>
									{cur.dirty && (
										<Button
											size="sm"
											variant="primary"
											onClick={() => {
												cur.onSave();
												setExpandedEditor(null);
											}}
										>
											{zh ? "保存并关闭" : "Save & Close"}
										</Button>
									)}
								</div>
							</div>
						</div>,
						document.body,
					);
				})()}
		</div>
	);
}
