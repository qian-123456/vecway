/**
 * Typed wrappers for every Tauri command in docs/ARCHITECTURE.md §7.
 * JS uses camelCase argument keys; Tauri maps them to snake_case.
 */

import { invokeWithDiagnostics as invoke } from "./diagnostics";
import type { CameraLink, CameraSnapshot } from "./mobileCameraTypes";
import type { ResetList, ResetOutcome } from "./quotaResets";

/** Transcribe recorded audio using the configured speech model. */
export const voiceTranscribe = (audio: ArrayBuffer) => invoke<string>("voice_transcribe", audio);
import type { ServiceConfigChanges, ServiceConfigSnapshot } from "./serviceConfigTypes";
import type {
	ActivityUsage,
	AppPaths,
	BacklogExportAsset,
	BacklogItem,
	BacklogKind,
	BacklogPatch,
	BacklogRef,
	BaseSyncResult,
	BranchInfo,
	DdnsStatus,
	DiffFileStat,
	DiscoveredModel,
	DirEntry,
	GitHistory,
	GitBadge,
	GitSummary,
	LiveSessionInfo,
	McpCatalog,
	McpConfigSnapshot,
	McpScope,
	McpServerPatch,
	MergePreview,
	MobileDevice,
	MobileDeviceWork,
	MobileStatus,
	ModelCatalogSnapshot,
	ModelContextWindowEdit,
	ModelKindEntry,
	ModelProbeKind,
	ModelProbeResult,
	ModelReplaceEdit,
	ModelReplaceRecord,
	ModelReplaceResult,
	ModelUsageScan,
	OauthLoginProvider,
	OauthLoginStatus,
	OmpConfigListResult,
	OmpInstallResult,
	OmpProjectConfigFile,
	OmpInfo,
	AgyInfo,
	OmpUpdateStatus,
	OmpPreflightReport,
	OmpSelfTestReport,
	OmpUpdateResult,
	OmpStaleness,
	PromptComposition,
	ModelRoleSnapshot,
	FallbackChainSnapshot,
	ModelSwitchRuleInput,
	ModelTemplateInput,
	OmpUsageReportData,
	PairingInfo,
	PairingTarget,
	PathCheck,
	ProviderProbeDraft,
	PerfBreakdown,
	PrivacyMarkScope,
	PrivacySnapshot,
	SecretClassification,
	SecretEntry,
	SecretEntryPatch,
	PendingUiRequest,
	PluginCatalog,
	ProcessMemoryInfo,
	ProviderApi,
	ProviderRow,
	BuiltinOverride,
	ProviderUpsert,
	ProviderTestResult,
	PrUrlInfo,
	ServiceInfo,
	SearchIndexStatus,
	SessionBootstrapPage,
	SessionCatalogSummary,
	SessionMeta,
	SessionPage,
	SessionPageQuery,
	SessionSearchHit,
	SessionMetaPatch,
	SessionGroup,
	Settings,
	Schedule,
	ScheduleAgentTrigger,
	ScheduleDraft,
	ScheduleRun,
	ProbeTestResult,
	AutomationAuthorResult,
	SkillsCatalog,
	SkillUsageReport,
	StartOpts,
	SpaceMode,
	SpacePromptConflictReport,
	SpaceTemplateParts,
	SubagentSummary,
	SubagentTranscript,
	SwitchResult,
	SwitchStatus,
	TemplatePreview,
	TemplateStoreSnapshot,
	TmRun,
	Todo,
	TodoCounts,
	TranscriptPage,
	TranscriptWindowAfterCursor,
	TranscriptWindowCursor,
	TranscriptWindowDelta,
	TranscriptWindowPage,
	TranscriptWindowSnapshot,
	ToolDetail,
	ThreadFindMatch,
	SessionHeatmapEntry,
	TurnCheckpoint,
	TurnUndoResult,
	SessionSnapshot,
	UsageSummary,
	WorktreeInfo,
	Workspace,
} from "./contracts";
import { setExitIntent, useLive } from "../stores/live";

// ---- LEAD ----

export const getSettings = () => invoke<Settings>("get_settings");

export const saveSettings = (settings: Settings) =>
	invoke<Settings>("save_settings", { settings });

export const patchSettings = (patch: Partial<Settings>) =>
	invoke<Settings>("patch_settings", { patch });

export const spaceTemplateParts = () =>
	invoke<SpaceTemplateParts>("space_template_parts");

export const inspectSpacePromptConflicts = (spaceId: string) =>
	invoke<SpacePromptConflictReport>("inspect_space_prompt_conflicts", { spaceId });

export const migrateGlobalPromptToSpace = (targetSpaceId: string) =>
	invoke<Settings>("migrate_global_prompt_to_space_cmd", { targetSpaceId });

export const deleteCustomSpace = (spaceId: string) =>
	invoke<Settings>("delete_custom_space_cmd", { spaceId });

export const appPaths = () => invoke<AppPaths>("app_paths");
export const appUpdatePrepare = (relaunch: boolean) =>
	invoke<{ blocked: boolean; sessionIds: string[] }>("app_update_prepare", { relaunch });
export const appUpdateRelease = () => invoke<void>("app_update_release");
export const appUpdateReconnect = () => invoke<string[]>("app_update_reconnect");
export const appRelaunch = () => invoke<void>("app_relaunch");
export const currentWorktreeIdentity = () =>
	invoke<string | null>("current_worktree_identity");


export const allowedToolsList = () => invoke<string[]>("allowed_tools_list");

// ---- A — catalog ----

export const listSessions = () => invoke<SessionMeta[]>("list_sessions");

export const listSessionsBootstrap = (
	perWorkspaceLimit?: number,
	windowHours?: number,
) =>
	invoke<SessionBootstrapPage>("list_sessions_bootstrap", {
		perWorkspaceLimit: perWorkspaceLimit ?? null,
		windowHours: windowHours ?? null,
	});

export const listSessionsPage = (query: SessionPageQuery) =>
	invoke<SessionPage>("list_sessions_page", { query });

export const getSessionSummary = (windowHours?: number) =>
	invoke<SessionCatalogSummary>("get_session_summary", {
		windowHours: windowHours ?? null,
	});

export const getSessionMeta = (sessionId: string) =>
	invoke<SessionMeta | null>("get_session_meta", { sessionId });

export const getTranscript = (
	sessionId: string,
	fromOffset?: number,
	tailId?: string | null,
	full?: boolean,
) =>
	invoke<TranscriptPage>("get_transcript", {
		sessionId,
		fromOffset: fromOffset ?? null,
		tailId: tailId ?? null,
		full: full ?? null,
	});

export interface TranscriptWindowOptions {
	after?: TranscriptWindowAfterCursor | null;
	maxRows?: number | null;
	fastTail?: boolean;
	reuseIfUnchanged?: boolean;
}

export const getTranscriptWindow = (
	sessionId: string,
	before: TranscriptWindowCursor | null = null,
	knownSnapshot: TranscriptWindowSnapshot | null = null,
	deltaFrom: TranscriptWindowDelta | null = null,
	options?: TranscriptWindowOptions,
) =>
	invoke<TranscriptWindowPage>("get_transcript_window", {
		sessionId,
		before,
		after: options?.after ?? null,
		knownSnapshot,
		deltaFrom,
		maxRows: options?.maxRows ?? null,
		fastTail: options?.fastTail ?? null,
		reuseIfUnchanged: options?.reuseIfUnchanged ?? null,
	});

/** Fetch full args, output text, diff details, and images for one expanded tool call. */
export const getToolDetail = (sessionId: string, toolCallId: string) =>
	invoke<ToolDetail>("get_tool_detail", { sessionId, toolCallId });

/** Case-insensitive in-thread prose search executed in Rust directly against the session file. */
export const sessionFind = (sessionId: string, query: string, sideChatAfterId?: string | null) =>
	invoke<ThreadFindMatch[]>("session_find", {
		sessionId,
		query,
		sideChatAfterId: sideChatAfterId ?? null,
	});

/** Lightweight per-item token/tool stats computed in Rust directly from the session file. */
export const sessionHeatmapIndex = (sessionId: string) =>
	invoke<SessionHeatmapEntry[]>("session_heatmap_index", { sessionId });

export const updateSessionMeta = (
	sessionId: string,
	patch: SessionMetaPatch,
) => invoke<SessionMeta>("update_session_meta", { sessionId, patch });

export const markSeen = (sessionId: string) =>
	invoke<void>("mark_seen", { sessionId });

export const markUnread = (sessionId: string) =>
	invoke<SessionMeta>("mark_unread", { sessionId });

/** Next settle of `sessionId` leaves no unread/review mark (hand-back summary turn). */
export const setQuietTurn = (sessionId: string, quiet: boolean) =>
	invoke<void>("set_quiet_turn", { sessionId, quiet });

export const searchSessions = (query: string, limit?: number) =>
	invoke<SessionSearchHit[]>("search_sessions", { query, limit: limit ?? null });

export const searchIndexStatus = () =>
	invoke<SearchIndexStatus>("search_index_status");

export const acceptSession = (sessionId: string, archive: boolean) =>
	invoke<void>("accept_session", { sessionId, archive });

export const listWorkspaces = () => invoke<Workspace[]>("list_workspaces");

export const addWorkspace = (path: string, mode?: SpaceMode) =>
	invoke<Workspace>("add_workspace", { path, mode: mode ?? null });

export const relocateWorkspace = (id: string, newPath: string) =>
	invoke<Workspace>("relocate_workspace", { id, newPath });

export const removeWorkspace = (id: string) =>
	invoke<void>("remove_workspace", { id });

export const reorderWorkspaces = (ids: string[]) =>
	invoke<void>("reorder_workspaces", { ids });

export const listSessionGroups = () =>
	invoke<SessionGroup[]>("list_session_groups");

export const createSessionGroup = (mode: SpaceMode, name: string) =>
	invoke<SessionGroup>("create_session_group", { mode, name });

export const renameSessionGroup = (id: string, name: string) =>
	invoke<SessionGroup>("rename_session_group", { id, name });

export const deleteSessionGroup = (id: string) =>
	invoke<void>("delete_session_group", { id });

export const reorderSessionGroups = (ids: string[]) =>
	invoke<void>("reorder_session_groups", { ids });

/** Assign a global-workspace session to a group (null ungroups). */
export const setSessionGroup = (sessionId: string, groupId: string | null) =>
	invoke<void>("set_session_group", { sessionId, groupId });

export const sessionUsage = (sessionId: string) =>
	invoke<UsageSummary>("session_usage", { sessionId });
export const activityUsage = () => invoke<ActivityUsage>("activity_usage");
export const sessionSnapshot = (sessionId: string) =>
	invoke<SessionSnapshot>("session_snapshot", { sessionId });

export const listModels = (online = false) => invoke<ModelCatalogSnapshot>("list_models", online ? { online } : undefined);
export const listWorkspaceFiles = (cwd: string) =>
	invoke<string[]>("list_workspace_files", { cwd });
export const rescanSessions = () => invoke<void>("rescan_sessions");

/** Permanently delete a session (refused while live). */
export const deleteSession = (sessionId: string) =>
	invoke<void>("delete_session", { sessionId });

export const sessionExportHtml = (sessionId: string) =>
	invoke<string>("session_export_html", { sessionId });

/** `omp share <file>`: uploads an E2E-encrypted snapshot, returns the share link. */
export const sessionShare = (sessionId: string) =>
	invoke<string>("session_share", { sessionId });

/** AI doctor diagnosis on a distilled session skeleton prompt; null model → settings.doctorModel. */
export const heatmapDiagnose = (prompt: string, model: string | null) =>
	invoke<string>("heatmap_diagnose", { prompt, model });

// ---- B — rpc ----

export const rpcStart = (opts: StartOpts) =>
	invoke<LiveSessionInfo>("rpc_start", { opts });

export const rpcEnsureLive = (sessionId: string, cwd?: string, model?: string) =>
	invoke<LiveSessionInfo>("rpc_ensure_live", { sessionId, cwd: cwd ?? null, model: model ?? null });

export const rpcSend = (sessionId: string, command: unknown, ideaIds?: readonly string[]) =>
	invoke<unknown>("rpc_send", { sessionId, command, ...(ideaIds?.length ? { ideaIds } : {}) });

export interface SessionJob {
	id: string;
	title: string;
	status: "running" | "done" | "failed" | "cancelled";
	startedAt?: number;
	endedAt?: number;
	command?: string;
	output?: string;
	owner?: string;
	observeOnly?: boolean;
}

/** null: unchanged revision; false: this OMP process has no jobs channel. */
export const rpcSessionJobs = (
	sessionId: string,
	revision?: string,
	stop?: { id: string; startedAt: number },
) => invoke<{ revision: string; jobs: readonly SessionJob[] } | null | false>("rpc_session_jobs", {
	sessionId, revision: revision ?? null, stop: stop ?? null,
});

export const rpcTouch = (sessionId: string) =>
	invoke<void>("rpc_touch", { sessionId });

export const rpcRetain = (sessionId: string) =>
	invoke<void>("rpc_retain", { sessionId });

export const rpcRelease = (sessionId: string) =>
	invoke<void>("rpc_release", { sessionId });

export const rpcUiRespond = (sessionId: string, response: unknown) =>
	invoke<void>("rpc_ui_respond", { sessionId, response });

export const rpcPendingUi = (sessionId: string) =>
	invoke<PendingUiRequest[]>("rpc_pending_ui", { sessionId });

export const rpcStop = (sessionId: string) =>
	invoke<void>("rpc_stop", { sessionId });

export const rpcRestart = async (sessionId: string) => {
	setExitIntent(sessionId, "restart");
	try {
		return await invoke<LiveSessionInfo>("rpc_restart", { sessionId });
	} catch (error) {
		if (useLive.getState().sessions[sessionId]?.exitIntent === "restart") setExitIntent(sessionId, undefined);
		throw error;
	}
};

export const rpcListLive = () => invoke<LiveSessionInfo[]>("rpc_list_live");

export const takeoverExternal = (sessionId: string) =>
	invoke<LiveSessionInfo>("takeover_external", { sessionId });

/** Fork the parent into a side chat. Never sends a prompt. */
export const createSideChat = (parentSessionId: string, model?: string) =>
	invoke<LiveSessionInfo>("create_side_chat", {
		parentSessionId,
		model: model ?? null,
	});

/** First message of a side chat: sends the rendered context+selection+question prompt. */
export const sideChatAsk = (
	sessionId: string,
	question: string,
	selection?: string,
	liveContext?: string,
	imagePaths?: string[],
) =>
	invoke<void>("side_chat_ask", {
		sessionId,
		question,
		selection: selection ?? null,
		liveContext: liveContext ?? null,
		imagePaths: imagePaths?.length ? imagePaths : null,
	});

/** Local image files -> omp `ImageContent` blocks (`{type,data,mimeType}`); rejects on unreadable/unsupported files. */
export const imageContentsFromPaths = (paths: string[]) =>
	invoke<Array<{ type: "image"; data: string; mimeType: string }>>("image_contents_from_paths", { paths });

/**
 * Full-session fork of the parent (cut at the last complete turn, or exactly
 * after `entryId`). Never sends a prompt; send the user's first message
 * with `sendPrompt` afterwards.
 */
export const forkSession = (parentId: string, entryId?: string, model?: string) =>
	invoke<LiveSessionInfo>("fork_session", {
		parentId,
		entryId: entryId ?? null,
		model: model ?? null,
	});

/**
 * Same-session tree navigation: move the leaf pointer to `entryId`
 * (upstream `navigate_tree`, no summarize). A user-message target rewinds
 * past itself and returns `{ cancelled, editorText? }`. Errors: `TREE_BUSY`
 * while streaming/busy, `TREE_ENTRY_NOT_FOUND` for an unknown entry.
 */
export const treeNavigate = (sessionId: string, entryId: string) =>
	invoke<{ cancelled: boolean; aborted?: boolean; editorText?: string }>("tree_navigate", {
		sessionId,
		entryId,
	});

/** Flat parent links and current leaf of a live session. */
export const treeGet = (sessionId: string) =>
	invoke<{ tree: unknown[]; leafId: string | null }>("tree_get", { sessionId });

/** Contract C5: subagent sessions spawned by a parent session file. */
export const subagentList = (parentFile: string) =>
	invoke<SubagentSummary[]>("subagent_list", { parentFile });

export interface SubagentTranscriptOptions {
	includeItems?: boolean;
	includeOutput?: boolean;
	includeSystemPrompt?: boolean;
}

/** Contract C5: normalized subagent transcript; `fromByte` for tailing. */
export const subagentTranscript = (
	parentFile: string,
	agentId: string,
	fromByte?: number,
	opts?: SubagentTranscriptOptions,
) =>
	invoke<SubagentTranscript>("subagent_transcript", {
		parentFile,
		agentId,
		fromByte: fromByte ?? null,
		includeItems: opts?.includeItems ?? null,
		includeOutput: opts?.includeOutput ?? null,
		includeSystemPrompt: opts?.includeSystemPrompt ?? null,
	});

/** Contract C5: on-demand un-filtered tool call/result detail from a subagent transcript. */
export const subagentToolDetail = (
	parentFile: string,
	agentId: string,
	toolCallId: string,
) =>
	invoke<ToolDetail>("subagent_tool_detail", {
		parentFile,
		agentId,
		toolCallId,
	});

// ---- C — git / time machine ----

export const gitSummary = (cwd: string) =>
	invoke<GitSummary>("git_summary", { cwd });

/** Sidebar badge (branch/dirty/worktree); null when `cwd` is not a repo. */
export const gitBadge = (cwd: string) =>
	invoke<GitBadge | null>("git_badge", { cwd });

/** Main repo root for `cwd` (resolves linked worktrees); null when not a repo. */
export const gitRepoRoot = (cwd: string) =>
	invoke<string | null>("git_repo_root", { cwd });

export const gitLog = (cwd: string, limit: number) =>
	invoke<GitHistory>("git_log", { cwd, limit });

export const gitDiff = (cwd: string, path?: string, sha?: string) =>
	invoke<string>("git_diff", {
		cwd,
		path: path ?? null,
		sha: sha ?? null,
	});

export const gitDiffStats = (cwd: string, sha: string, baseSha?: string) =>
	invoke<DiffFileStat[]>("git_diff_stats", {
		cwd,
		sha,
		baseSha: baseSha ?? null,
	});

export const gitCreateWorktree = (
	repo: string,
	name: string,
	opts?: { branch?: string; base?: string },
) =>
	invoke<WorktreeInfo>("git_create_worktree", {
		repo,
		name,
		branch: opts?.branch ?? null,
		base: opts?.base ?? null,
	});

export const createProjectDir = (parentDir: string, name: string, initGit = true) =>
	invoke<string>("create_project_dir", { parentDir, name, initGit });

export const gitCloneRepo = (url: string, parentDir: string, folderName?: string) =>
	invoke<string>("git_clone_repo", { url, parentDir, folderName: folderName ?? null });

export const gitListWorktrees = (repo: string) =>
	invoke<WorktreeInfo[]>("git_list_worktrees", { repo });

export const gitListWorktreeRefs = (repo: string) =>
	invoke<Pick<WorktreeInfo, "path" | "branch" | "head">[]>("git_list_worktrees", { repo, refsOnly: true });

export const gitRemoveWorktree = (
	repo: string,
	path: string,
	deleteBranch: boolean,
	force: boolean,
	orphanOnly = false,
) =>
	invoke<void>("git_remove_worktree", { repo, path, deleteBranch, force, orphanOnly });

export const gitScanOrphans = () =>
	invoke<WorktreeInfo[]>("git_scan_orphans");

export const gitResetTo = (repo: string, sha: string, mode: "soft" | "hard") =>
	invoke<void>("git_reset_to", { repo, sha, mode });

export const gitRestoreFile = (repo: string, path: string) =>
	invoke<void>("git_restore_file", { repo, path });

export const gitListBranches = (repo: string) =>
	invoke<string[]>("git_list_branches", { repo });

export const gitListBranchesDetailed = (repo: string) =>
	invoke<BranchInfo[]>("git_list_branches_detailed", { repo });

export const gitDeleteBranch = (
	repo: string,
	branch: string,
	isRemote = false,
	force = false,
) => invoke<void>("git_delete_branch", { repo, branch, isRemote, force });

export const gitSyncBranch = (
	repo: string,
	branch: string,
	action: "fetch" | "pull" | "push",
) => invoke<string>("git_sync_branch", { repo, branch, action });

export const gitMergePreview = (
	repo: string,
	targetBranch: string,
	sourceBranch: string,
) => invoke<MergePreview>("git_merge_preview", { repo, targetBranch, sourceBranch });

export const gitMergeBranch = (repo: string, sourceBranch: string) =>
	invoke<string>("git_merge_branch", { repo, sourceBranch });

/** Patch of commits on HEAD since its merge-base with the local base branch. */
export const gitDiffBase = (cwd: string) => invoke<string>("git_diff_base", { cwd });

/** Rebase onto the base branch; conflicts abort and reject with `CONFLICT:\n<files>`. */
export const gitRebaseOntoBase = (cwd: string) => invoke<string>("git_rebase_onto_base", { cwd });

/** Reset tracked files to HEAD and remove untracked (non-ignored) files. */
export const gitDiscardAll = (cwd: string) => invoke<void>("git_discard_all", { cwd });

/** Merge base into the worktree's branch, then fast-forward the local base (local only). */
export const gitSyncWithBase = (cwd: string) =>
	invoke<BaseSyncResult>("git_sync_with_base", { cwd });

export const gitGetPrUrl = (
	repo: string,
	sourceBranch: string,
	targetBranch?: string,
) => invoke<PrUrlInfo>("git_get_pr_url", { repo, sourceBranch, targetBranch });

export const gitCommitSuggest = (cwd: string) =>
	invoke<string>("git_commit_suggest", { cwd });

/** Commits every uncommitted change (new files included). */
export const gitCommit = (cwd: string, message: string) =>
	invoke<string>("git_commit", { cwd, message });

/** Turn checkpoints of one session, oldest first. */
export const gitSessionTurns = (sessionFile: string) =>
	invoke<TurnCheckpoint[]>("git_session_turns", { sessionFile });

/** Turn checkpoints of every session whose cwd is this worktree, oldest first. */
export const gitWorktreeTurns = (cwd: string) =>
	invoke<TurnCheckpoint[]>("git_worktree_turns", { cwd });

/** Undo a turn of a session: also rolls back every later non-undone turn
 * (cascade). force=false refuses when files changed since those turns. */
export const gitUndoTurn = (
	cwd: string,
	sessionFile: string,
	turnId: string,
	force: boolean,
) =>
	invoke<TurnUndoResult>("git_undo_turn", { cwd, sessionFile, turnId, force });

/** Auto-commit rule text the checkpoints extension injects (for display). */
export const checkpointsRule = () => invoke<string>("checkpoints_rule");

export const tmRun = (repo: string, sha: string, command?: string) =>
	invoke<TmRun>("tm_run", { repo, sha, command: command ?? null });

export const tmList = () => invoke<TmRun[]>("tm_list");

export const tmStop = (runId: string, removeWorktree: boolean) =>
	invoke<void>("tm_stop", { runId, removeWorktree });

// ---- C — services + file IO ----

export const servicesList = (all: boolean) =>
	invoke<ServiceInfo[]>("services_list", { all });

export const servicesStop = (pid: number) =>
	invoke<void>("services_stop", { pid });

export const readTextFile = (path: string) =>
	invoke<string>("read_text_file", { path });

export const writeTextFile = (path: string, content: string, expectedContent?: string) =>
	invoke<void>("write_text_file", { path, content, expectedContent });

/** Text plus the on-disk stamp used for conflict detection; null content = file missing. */
export interface StampedText {
	content: string | null;
	stamp: string | null;
}

export interface MemoryFileInfo {
	rel: string;
	editable: boolean;
}

export const ompMemoryProjects = () => invoke<string[]>("omp_memory_projects");
export const ompMemoryFiles = (slug: string) =>
	invoke<MemoryFileInfo[]>("omp_memory_files", { slug });
export const ompMemoryRead = (slug: string, rel: string) =>
	invoke<StampedText>("omp_memory_read", { slug, rel });
export const ompMemoryWrite = (slug: string, rel: string, content: string, expectedStamp: string | null) =>
	invoke<string | null>("omp_memory_write", { slug, rel, content, expectedStamp });
export const ompMemoryDeleteSkill = (slug: string, name: string) =>
	invoke<void>("omp_memory_delete_skill", { slug, name });
export const ompRuleRead = (path: string) => invoke<StampedText>("omp_rule_read", { path });
export const ompRuleWrite = (path: string, content: string, expectedStamp: string | null) =>
	invoke<string | null>("omp_rule_write", { path, content, expectedStamp });
export const ompAgentRead = (path: string) => invoke<StampedText>("omp_agent_read", { path });
export const ompAgentWrite = (path: string, content: string, expectedStamp: string | null) =>
	invoke<string | null>("omp_agent_write", { path, content, expectedStamp });

export type DefinitionChange = { action: "rename"; to: string } | { action: "delete" | "reset" };
export const ompAgentDirs = (cwd: string | null) =>
	invoke<{ global: string; project: string | null }>("omp_agent_dirs", { cwd });
export const ompAgentDefinitionChange = (
	cwd: string | null, scope: "global" | "project", name: string, expected: string, change: DefinitionChange,
) => invoke<void>("omp_agent_definition_change", { cwd, scope, name, expected, change });

export const fsReadDir = (path: string) =>
	invoke<DirEntry[]>("fs_read_dir", { path });

export const prepareVideoPreview = (path: string) =>
	invoke<string>("prepare_video_preview", { path });

export const openLinkFile = (path: string, kind: "video" | "document" | "editor") =>
	invoke<void>("open_link_file", { path, kind });

export const validatePath = (path: string) =>
	invoke<PathCheck>("validate_path", { path });

export const saveClipboardImage = (base64Png: string) =>
	invoke<string>("save_clipboard_image", { base64Png });

/** Copy an image file into the app clip cache (asset-protocol readable,
 * outlives temp sources); returns the copy's path. */
export const importImageFile = (path: string) =>
	invoke<string>("import_image_file", { path });


/** Return a cached downsampled thumbnail file path (max_dim px) for a local image; returns original if already small. */
export const getImageThumbnail = (path: string, maxDim = 320) =>
	invoke<string>("get_image_thumbnail", { path, maxDim });

export const resolveLocalImage = (path: string) =>
	invoke<string>("resolve_local_image", { path });

/** Real filesystem paths of files on the macOS pasteboard (Finder copy).
 * Empty when the clipboard holds no file URLs or reading is unsupported. */
export const clipboardFilePaths = () =>
	invoke<string[]>("clipboard_file_paths");

/** Put message text + image files on the pasteboard (macOS; text item + file-URL items). */
export const clipboardWriteMessage = (text: string, paths: string[]) =>
	invoke<void>("clipboard_write_message", { text, paths });

/** Message text that travels with files on the pasteboard (not a Finder filename). */
export const clipboardTextBesideFiles = () =>
	invoke<string>("clipboard_text_beside_files");

/** Persist pasted/dropped bytes under the app cache dir; returns the path
 * used as the file-attachment reference (WKWebView File objects carry none). */
export const saveClipboardFile = (base64Data: string, fileName?: string) =>
	invoke<string>("save_clipboard_file", { base64Data, fileName: fileName ?? null });

export const saveShareImage = (base64Png: string, path: string) =>
	invoke<void>("save_share_image", { base64Png, path });

export type { PerfBreakdown, ProcessMemoryInfo } from "./contracts";

export const getAppMemoryUsage = () =>
	invoke<ProcessMemoryInfo>("app_memory_usage");

/** System memory split (app / omp spawned / external / other / free) + instances. */
export const perfBreakdown = () =>
	invoke<PerfBreakdown>("perf_breakdown");

// ---- D — todos / summaries / diagnose ----

export const todosList = (includeClosed: boolean) =>
	invoke<Todo[]>("todos_list", { includeClosed });

export const todosAct = (id: string, action: "done" | "ignore" | "reopen") =>
	invoke<void>("todos_act", { id, action });

export const todosCounts = () => invoke<TodoCounts>("todos_counts");


export const summaryGet = (sessionId: string, ensure: boolean) =>
	invoke<string | null>("summary_get", { sessionId, ensure });

export const diagnoseBuildPrompt = (targetSessionId: string) =>
	invoke<string>("diagnose_build_prompt", { targetSessionId });

/** Persisted app-local thread rows of a session (opaque JSON array; §6 `local_rows`). */
export const localRowsGet = (sessionId: string) =>
	invoke<unknown>("local_rows_get", { sessionId });

export const localRowsSet = (sessionId: string, rows: unknown[]) =>
	invoke<void>("local_rows_set", { sessionId, rows });

/** Send through the backend so busy sessions receive follow-up prompts.
 * Echoes the prompt optimistically so the sender sees it immediately —
 * the transcript page only refreshes on mount or turn end. */
export const dispatchPrompt = async (sessionId: string, prompt: string) => {
	await invoke<void>("dispatch_prompt", { sessionId, prompt });
	useLive.getState().addUserEcho(sessionId, prompt);
};

// ---- D — backlog ----

export const backlogList = () => invoke<BacklogItem[]>("backlog_list");

export const backlogAdd = (
	text: string,
	kind: BacklogKind,
	refs: BacklogRef[],
	projectDir?: string | null,
) =>
	invoke<BacklogItem>("backlog_add", {
		text,
		kind,
		refs,
		projectDir: projectDir ?? null,
	});

export const backlogUpdate = (id: string, patch: BacklogPatch) =>
	invoke<BacklogItem>("backlog_update", { id, patch });

/** Soft delete: moves items to the trash (sets `deletedAt`). */
export const backlogDelete = (ids: string[]) =>
	invoke<void>("backlog_delete", { ids });

/** Takes items out of the trash; they return to their previous status. */
export const backlogRestore = (ids: string[]) =>
	invoke<void>("backlog_restore", { ids });

/** Permanently deletes items (trash "彻底删除" / "清空废纸篓"). */
export const backlogPurge = (ids: string[]) =>
	invoke<void>("backlog_purge", { ids });

export const backlogBuildPrompt = (ids: string[]) =>
	invoke<string>("backlog_build_prompt", { ids });

export const backlogExportMarkdown = (
	path: string,
	content: string,
	assets: BacklogExportAsset[],
) =>
	invoke<string>("backlog_export_markdown", {
		path,
		content,
		assets,
	});

// ---- D — notify ----

export type NotifyAuthStatus = "authorized" | "denied" | "notDetermined" | "unbundled" | "unsupported";

export const notifyTest = (sessionId: string | null) => invoke<void>("notify_test", { sessionId });
export const notifyPreviewSound = (volume: number) => invoke<void>("notify_preview_sound", { volume });
export const notifyTakeSessionTarget = () => invoke<string | null>("notify_take_session_target");
export const notifyAuthorizationStatus = () => invoke<NotifyAuthStatus>("notify_authorization_status");
export const notifyOpenSystemSettings = () => invoke<void>("notify_open_system_settings");
export const notifySetViewedSession = (sessionId: string | null) =>
	invoke<void>("notify_set_viewed_session", { sessionId });

// ---- D — settings (OMP config bridge) ----

export const ompConfigList = () => invoke<OmpConfigListResult>("omp_config_list");

export const ompConfigSet = (key: string, value: string) =>
	invoke<void>("omp_config_set", { key, value });

export const ompConfigReset = (key: string) =>
	invoke<void>("omp_config_reset", { key });

/** Global service parameters; stored credentials are represented only by presence flags. */
export const serviceConfigRead = (target: string) =>
	invoke<ServiceConfigSnapshot>("service_config_read", { target });

/** Omitted fields stay unchanged; explicit null restores the upstream default. */
export const serviceConfigWrite = (target: string, changes: ServiceConfigChanges, expectedStamp: string | null) =>
	invoke<ServiceConfigSnapshot>("service_config_write", { target, changes, expectedStamp });

/** Read `<cwd>/.omp/config.yml` verbatim (exists=false when missing). */
export const ompProjectConfigRead = (cwd: string) =>
	invoke<OmpProjectConfigFile>("omp_project_config_read", { cwd });

/** Model-role snapshot for `cwd`: global and project layers plus every discovered agent resolved. */
export const ompModelRolesRead = (cwd: string | null, sessionModel: string | null) =>
	invoke<ModelRoleSnapshot>("omp_model_roles_read", { cwd, sessionModel });

/** Set (`value`) or delete (`null`) one `modelRoles` / `task.agentModelOverrides` entry in one scope. */
export const ompModelRolesSet = (
	cwd: string | null,
	scope: "global" | "project",
	table: "modelRoles" | "agentModelOverrides",
	name: string,
	value: string | null,
	sessionModel: string | null,
) => invoke<ModelRoleSnapshot>("omp_model_roles_set", { cwd, scope, table, name, value, sessionModel });

export type ModelRoleDefinitionChange =
	| { action: "rename"; to: string }
	| { action: "delete"; replacement?: string }
	| { action: "reset" };

export interface ModelRoleDefinitionPreview {
	files: { path: string; changes: string[] }[];
	blockers: string[];
	canReplace: boolean;
	token: string;
}

export const ompModelRoleDefinitionPreview = (
	cwd: string | null, scope: "global" | "project", name: string, expected: string, change: ModelRoleDefinitionChange,
) => invoke<ModelRoleDefinitionPreview>("omp_model_role_definition_preview", { cwd, scope, name, expected, change });

export const ompModelRoleDefinitionChange = (
	cwd: string | null, scope: "global" | "project", name: string, expected: string, change: ModelRoleDefinitionChange,
	sessionModel: string | null, token?: string,
) => invoke<ModelRoleSnapshot>("omp_model_role_definition_change", { cwd, scope, name, expected, change, sessionModel, token });

export const ompFallbackChainsRead = (cwd: string | null) =>
	invoke<FallbackChainSnapshot>("omp_fallback_chains_read", { cwd });

/** `cwd` null selects global; a null chain removes that key, [] disables it. */
export const ompFallbackChainsSet = (cwd: string | null, changes: Record<string, string[] | null>) =>
	invoke<void>("omp_fallback_chains_set", { cwd, changes });

// ---- D — settings (bulk model replace, §7 model_replace.rs) ----

/** Every stored model reference across global/project config, app settings and schedules. */
export const modelUsageScan = () => invoke<ModelUsageScan>("model_usage_scan");

/** Apply planned edits; `recordId` appends to that record (retry of failed items). */
export const modelReplaceApply = (
	fromModel: string,
	toModel: string,
	edits: ModelReplaceEdit[],
	recordId: string | null = null,
) => invoke<ModelReplaceResult>("model_replace_apply", { fromModel, toModel, edits, recordId });

/** Applied replacements, newest first. */
export const modelReplaceHistory = () => invoke<ModelReplaceRecord[]>("model_replace_history");

/** Restore one record's previous values (items whose value changed again are skipped). */
export const modelReplaceUndo = (recordId: string) =>
	invoke<ModelReplaceResult>("model_replace_undo", { recordId });

/** One-shot real probe of a selector, exercised the way its kind is used; never called automatically. */
export const modelProbe = (model: string, kind: ModelProbeKind) =>
	invoke<ModelProbeResult>("model_probe", { model, kind });

/** Every catalog model of every kind (`omp models --kind all --json`); slow (~8s). */
export const modelKindCatalog = () => invoke<ModelKindEntry[]>("model_kind_catalog");

/** Spawns a throwaway no-session omp in `cwd` and returns what an empty new session would carry in context (no model call). */
export const promptCompositionProbe = (cwd: string) =>
	invoke<PromptComposition>("prompt_composition_probe", { cwd });

/** Category counts for the chat meter and draft estimate. Settings requests the full probe separately. */
export const sessionPromptComposition = (sessionId: string, cwd: string) =>
	invoke<PromptComposition>("session_prompt_composition", { sessionId, cwd, summaryOnly: true });

// ---- providers ----

export const providerRows = () => invoke<ProviderRow[]>("provider_rows");

export const providerSetEnabled = (id: string, enabled: boolean) =>
	invoke<void>("provider_set_enabled", { id, enabled });

/** Upsert a custom provider; `apiKey` null keeps the current key. */
export const providerUpsert = (
	input: ProviderUpsert,
	apiKey: string | null,
	envSecret?: string | null,
) => invoke<ProviderRow>("provider_upsert", { input, apiKey, envSecret: envSecret ?? null });

/** Create/update the override block of a built-in provider; `apiKey` null keeps the current key. */
export const providerSaveBuiltin = (
	input: BuiltinOverride,
	apiKey: string | null,
	envSecret?: string | null,
) => invoke<ProviderRow>("provider_save_builtin", { input, apiKey, envSecret: envSecret ?? null });

export const providerSetKey = (id: string, apiKey: string, envSecret?: string | null) =>
	invoke<ProviderRow>("provider_set_key", { id, apiKey, envSecret: envSecret ?? null });

export const providerDelete = (id: string) =>
	invoke<void>("provider_delete", { id });

/** Real HTTP probe with the key resolved in memory only. */
export const providerTest = (id: string) =>
	invoke<ProviderTestResult>("provider_test", { id });

/** Real HTTP probe for a specific model under a provider (supports unsaved draft values). */
export const providerTestModel = (
	id: string,
	modelId: string,
	draft?: ProviderProbeDraft | null,
) => invoke<ProviderTestResult>("provider_test_model", { id, modelId, draft: draft ?? null });

export const ompProviderTestImageInput = (providerId: string, modelId: string) =>
	invoke<"supported" | "inconclusive">("omp_provider_test_image_input", { providerId, modelId });

/** Fetches model list directly from the provider's API endpoint (without CORS restrictions). */
export const providerFetchModels = (
	baseUrl: string,
	api: ProviderApi,
	apiKey?: string | null,
	id?: string | null,
	envVar?: string | null,
) =>
	invoke<DiscoveredModel[]>("provider_fetch_models", {
		baseUrl,
		api,
		apiKey: apiKey ?? null,
		id: id ?? null,
		envVar: envVar ?? null,
	});

/** Plaintext .env text (clipboard only — never persisted by the app). */
export const providerExportEnvText = (ids?: string[] | null) =>
	invoke<string>("provider_export_env_text", { ids: ids ?? null });

/** Read a .env file (supports leading `~`); content is never logged. */
export const providerReadEnvFile = (path: string) =>
	invoke<string>("provider_read_env_file", { path });

/** Targeted edit of `~/.omp/agent/models.yml` modelOverrides contextWindow (null deletes). */
export const ompModelsSetContextWindows = (entries: ModelContextWindowEdit[], onlyIfAbsent = false) =>
	invoke<void>("omp_models_set_context_windows", { entries, onlyIfAbsent });
/** Existing models.yml modelOverrides contextWindow values (only provider/model/window). */
export const ompModelsContextWindowOverrides = () =>
	invoke<ModelContextWindowEdit[]>("omp_models_context_window_overrides");

export interface ModelImageInputOverride {
	providerId: string;
	modelId: string;
	imageInput: boolean;
}

export type ModelImageInputEdit = Omit<ModelImageInputOverride, "imageInput"> & {
	imageInput: boolean | null;
};

export const ompModelImageInputOverrides = () =>
	invoke<ModelImageInputOverride[]>("omp_model_image_input_overrides");

/** Apply to undeclared models, or undo against exactly the revision returned by apply. */
export const ompSetModelImageInputs = (entries: ModelImageInputEdit[], undoRevision: string | null) =>
	invoke<string>("omp_set_model_image_inputs", { entries, undoRevision });

export const oauthLoginProviders = () =>
	invoke<OauthLoginProvider[]>("oauth_login_providers");

export const oauthLoginStart = (providerId: string) =>
	invoke<void>("oauth_login_start", { providerId });

export const oauthLoginRespond = (payload: Record<string, unknown>) =>
	invoke<void>("oauth_login_respond", { payload });

export const oauthLoginCancel = () =>
	invoke<void>("oauth_login_cancel");

export const oauthLoginOpenUrl = (url: string) =>
	invoke<void>("oauth_login_open_url", { url });

export const oauthLoginStatus = () =>
	invoke<OauthLoginStatus | null>("oauth_login_status");

/**
 * Sign one account out of a provider: soft-disables its OAuth credential rows in OMP's
 * `agent.db` (same `deleted by user` marker omp uses). `email` / `accountId` come from
 * the usage report account metadata; omit both only for single-account providers.
 * Resolves to the number of credential rows disabled.
 */
export const oauthLogout = (
	providerId: string,
	email?: string | null,
	accountId?: string | null,
	logoutAll = false,
) => invoke<number>("oauth_logout", { providerId, email: email ?? null, accountId: accountId ?? null, logoutAll });

export const ompUsageReport = (refresh?: boolean) =>
	invoke<OmpUsageReportData>("omp_usage_report", { refresh: refresh ?? false });

export const ompResetList = (provider: string) =>
	invoke<ResetList>("omp_reset_list", { provider });

export const ompResetRedeem = async (confirmation: { token: string; confirmed: true }): Promise<ResetOutcome> => {
	const command = "omp_reset_redeem";
	if (!("__TAURI_INTERNALS__" in window)) return { status: "notSubmitted" };
	try {
		return await invoke<ResetOutcome>(command, { confirmation });
	} catch (error) {
		// Tauri rejects these before dispatch; failures after dispatch are ambiguous.
		if (error === `Command ${command} not found` || error === `Command ${command} not allowed by ACL`) {
			return { status: "notSubmitted" };
		}
		throw error;
	}
};

// ---- D — model templates + quota switching (角色模板与额度自动切换) ----

/** Templates, rules, switch log, settings, per-scope current templates and rule conflicts. */
export const modelTemplatesSnapshot = () =>
	invoke<TemplateStoreSnapshot>("model_templates_snapshot");

/**
 * New-template draft seeded from the `modelRoles` written in one scope's own config layer
 * (`scope`: `"global"` or a project directory; nothing is stored). A project scope reads only
 * the project file, never values inherited from the global config.
 */
export const modelTemplateCapture = (name: string, scope: string) =>
	invoke<ModelTemplateInput>("model_template_capture", { name, scope });

/** Create (`input.id === null`) or update one template; returns the fresh snapshot. */
export const modelTemplateSave = (input: ModelTemplateInput) =>
	invoke<TemplateStoreSnapshot>("model_template_save", { input });

/** Delete one template (and its rules); returns the fresh snapshot. */
export const modelTemplateDelete = (id: string) =>
	invoke<TemplateStoreSnapshot>("model_template_delete", { id });

/** Read-only diff against the template's own scope, with the quota preflight verdict. */
export const modelTemplatePreview = (templateId: string) =>
	invoke<TemplatePreview>("model_template_preview", { templateId });

/** Apply one template to its scope's config and push it to that scope's live sessions. */
export const modelTemplateApply = (templateId: string, force = false) =>
	invoke<SwitchResult>("model_template_apply", { templateId, force });

/** Validate then create/update one rule; returns the fresh snapshot. */
export const modelSwitchRuleSave = (input: ModelSwitchRuleInput) =>
	invoke<TemplateStoreSnapshot>("model_switch_rule_save", { input });

export const modelSwitchRuleDelete = (id: string) =>
	invoke<TemplateStoreSnapshot>("model_switch_rule_delete", { id });

/** Rewrite the order of one scope's rules (only that scope's ids); returns the fresh snapshot. */
export const modelSwitchRulesReorder = (scope: string, ids: string[]) =>
	invoke<TemplateStoreSnapshot>("model_switch_rules_reorder", { scope, ids });

/** Store the poll interval (60..=86400 s); returns the fresh snapshot. */
export const modelSwitchSettingsSet = (pollIntervalSecs: number) =>
	invoke<TemplateStoreSnapshot>("model_switch_settings_set", { pollIntervalSecs });

/** Live poller status: last check, last error, providers, blocked notice. */
export const modelSwitchStatus = (refresh?: boolean) =>
	invoke<SwitchStatus>("model_switch_status", { refresh: refresh ?? false });

/** Run one evaluation now; `null` = no rule hit and nothing was applied. */
export const modelSwitchRunNow = () =>
	invoke<SwitchResult | null>("model_switch_run_now");

/** Revert one switch log row. */
export const modelSwitchUndo = (logId: string) =>
	invoke<SwitchResult>("model_switch_undo", { logId });

// ---- E — mobile / tunnel ----

export const mobileCameraStart = (language?: string, resumeCaptureId?: string) =>
	invoke<CameraLink>("mobile_camera_start", { language: language ?? null, resumeCaptureId: resumeCaptureId ?? null });
export const mobileCameraPoll = (captureId: string) =>
	invoke<CameraSnapshot>("mobile_camera_poll", { captureId });
export const mobileCameraAck = (captureId: string, photoId: string, error?: string | null) =>
	invoke<void>("mobile_camera_ack", { captureId, photoId, error: error ?? null });
export const mobileCameraStop = (captureId: string) =>
	invoke<void>("mobile_camera_stop", { captureId });

export const mobileStart = () => invoke<MobileStatus>("mobile_start");

export const mobileStop = () => invoke<void>("mobile_stop");

export const mobileStatus = () => invoke<MobileStatus>("mobile_status");

/** Generate a pairing link using the requested target network (LAN, Cloudflare tunnel, or IPv6 direct). */
export const mobileCreatePairing = (target: PairingTarget = "lan") =>
	invoke<PairingInfo>("mobile_create_pairing", { target });

export const mobileRevokeAll = () => invoke<void>("mobile_revoke_all");

export const mobileListDevices = () => invoke<MobileDevice[]>("mobile_list_devices");

export const mobileRenameDevice = (deviceId: string, name: string) =>
	invoke<void>("mobile_rename_device", { deviceId, name });

export const mobileDeviceWork = (deviceId: string) =>
	invoke<MobileDeviceWork[]>("mobile_device_work", { deviceId });

export const mobileRevokeDevice = (deviceId: string, stopWorkIds: string[]) =>
	invoke<void>("mobile_revoke_device", { deviceId, stopWorkIds });

export const mobileIpv6Start = () => invoke<MobileStatus>("mobile_ipv6_start");

export const mobileIpv6Stop = () => invoke<void>("mobile_ipv6_stop");

export const mobileDdnsSetToken = (token: string) =>
	invoke<DdnsStatus>("mobile_ddns_set_token", { token });

export const mobileDdnsClearToken = () => invoke<DdnsStatus>("mobile_ddns_clear_token");

export const mobileDdnsSync = () => invoke<DdnsStatus>("mobile_ddns_sync");

export const tunnelStart = () => invoke<MobileStatus>("tunnel_start");

export const tunnelStop = () => invoke<void>("tunnel_stop");

export const tunnelCloudflaredLogin = () => invoke<boolean>("tunnel_cloudflared_login");

// ---- E — terminal ----

export const termOpen = (
	cwd: string,
	command: string[],
	cols: number,
	rows: number,
	sessionId: string | null = null,
) => invoke<string>("term_open", { cwd, command, cols, rows, sessionId });

export const termWrite = (termId: string, data: string) =>
	invoke<void>("term_write", { termId, data });

export const termResize = (termId: string, cols: number, rows: number) =>
	invoke<void>("term_resize", { termId, cols, rows });

export const termClose = (termId: string) =>
	invoke<void>("term_close", { termId });

export const termOpenSession = (
	sessionId: string,
	agent: string = "omp",
	cols: number = 80,
	rows: number = 24,
) => invoke<string>("term_open_session", { sessionId, agent, cols, rows });

/** Shell command that resumes the session in an external terminal with the app's
 * prompt-shaping flags (keeps the provider prompt cache warm). No API keys. */
export const sessionResumeCommand = (sessionId: string) =>
	invoke<string>("session_resume_command", { sessionId });

/** Records/clears the transcript the drawer's bare `omp` should resume. */
export const terminalSetCurrentSession = (path: string | null) =>
	invoke<void>("terminal_set_current_session", { path });

export const installStatusExtensionGlobally = () =>
	invoke<string>("install_status_extension_globally");

// ---- E — schedules (自动化) ----

export const listSchedules = () => invoke<Schedule[]>("schedules_list");

export const saveSchedule = (schedule: ScheduleDraft) =>
	invoke<Schedule>("schedules_save", { schedule });

export const deleteSchedule = (id: string) =>
	invoke<void>("schedules_delete", { id });

export const setScheduleEnabled = (id: string, enabled: boolean) =>
	invoke<Schedule>("schedules_set_enabled", { id, enabled });

export const runScheduleNow = (id: string) =>
	invoke<ScheduleRun>("schedules_run_now", { id });

export const listScheduleRuns = (scheduleId: string, limit?: number) =>
	invoke<ScheduleRun[]>("schedule_runs", {
		scheduleId,
		limit: limit ?? null,
	});

export const listReleasableScheduleRuns = (scheduleId: string) =>
	invoke<ScheduleRun[]>("schedules_list_awaiting", { scheduleId });

export const releaseAwaitingScheduleRun = (scheduleId: string, runId: string) =>
	invoke<void>("schedules_release_awaiting", { scheduleId, runId });

export const resumeAwaitingScheduleRun = (scheduleId: string, runId: string) =>
	invoke<void>("schedules_resume_awaiting", { scheduleId, runId });

export const testScheduleProbe = (params: {
	cwd: string;
	probeCommand: string;
	agentTrigger: ScheduleAgentTrigger;
	scheduleId?: string | null;
}) =>
	invoke<ProbeTestResult>("schedules_test_probe", {
		cwd: params.cwd,
		probeCommand: params.probeCommand,
		agentTrigger: params.agentTrigger,
		scheduleId: params.scheduleId ?? null,
	});

export const generateScheduleDraft = (params: {
	request: string;
	cwd: string;
	current?: ScheduleDraft | null;
}) =>
	invoke<AutomationAuthorResult>("schedules_generate_draft", {
		request: params.request,
		cwd: params.cwd,
		current: params.current ?? null,
	});

// ---- F — skills & extensions (Skills 管理) ----

export const skillsList = (cwd?: string | null) =>
	invoke<SkillsCatalog>("skills_list", { cwd: cwd ?? null });

export const skillsRead = (path: string) =>
	invoke<string>("skills_read", { path });

/** Moves a whole skill directory to the OS Trash (restorable). */
export const skillsTrash = (dir: string) =>
	invoke<void>("skills_trash", { dir });

/** Per-skill trigger counts scanned from session transcripts over `days` days. */
export const skillsUsage = (days = 45) =>
	invoke<SkillUsageReport>("skills_usage", { days });

// ---- D — MCP servers + plugin enablement (omp-managed config files) ----

/** Per-cwd effective server list (secrets masked); used by `/mcp` argument completion. */
export const mcpConfigList = (cwd?: string | null) =>
	invoke<McpConfigSnapshot>("mcp_config_list", { cwd: cwd ?? null });

/**
 * Every MCP server (unique by name) across the user config and `projects`
 * (main project checkouts), with where each one loads. Secrets masked.
 */
export const mcpCatalog = (projects: string[]) =>
	invoke<McpCatalog>("mcp_catalog", { projects });

/**
 * Create (`originalName` null) or edit a server. `patch` merges into every
 * definition of the server (`null` deletes; env/headers merge per key); a
 * different `name` renames it everywhere. `scope` (required when creating)
 * is applied afterwards, as `mcpServerSetScope` would.
 */
export const mcpServerSave = (
	projects: string[],
	originalName: string | null,
	name: string,
	patch: McpServerPatch,
	scope: McpScope | null,
) => invoke<void>("mcp_server_save", { projects, originalName, name, patch, scope });

/** Choose where a server loads: all projects (minus unchecked ones) or only the given projects. */
export const mcpServerSetScope = (projects: string[], name: string, scope: McpScope) =>
	invoke<void>("mcp_server_set_scope", { projects, name, scope });

/** Pause / resume a server without forgetting where it is used. */
export const mcpServerSetEnabled = (projects: string[], name: string, enabled: boolean) =>
	invoke<void>("mcp_server_set_enabled", { projects, name, enabled });

/** Delete a server from the user config and every known project (incl. worktree mirrors). */
export const mcpServerDelete = (projects: string[], name: string) =>
	invoke<void>("mcp_server_delete", { projects, name });

/** Installed npm/link/marketplace plugins across user + project roots. */
export const pluginsList = (cwd?: string | null) =>
	invoke<PluginCatalog>("plugins_list", { cwd: cwd ?? null });

/** Toggle `plugins.<name>.enabled` in that scope's omp-plugins.lock.json. */
export const pluginSetEnabled = (
	name: string,
	enabled: boolean,
	cwd?: string | null,
) => invoke<void>("plugin_set_enabled", { cwd: cwd ?? null, name, enabled });

/** Permanently delete one discovered extension module (file or index dir). */
export const extensionDelete = (path: string, cwd?: string | null) =>
	invoke<void>("extension_delete", { cwd: cwd ?? null, path });

/** Re-enable a `.disabled`-suffixed extension by renaming it back (same dir). */
export const extensionEnableFile = (path: string, cwd?: string | null) =>
	invoke<void>("extension_enable_file", { cwd: cwd ?? null, path });

/** Resolve the configured omp binary, probe `omp --version`, and report agent-dir paths. */
export const ompInfo = () => invoke<OmpInfo>("omp_info");
/** Probe `PI_AGY_PATH`, local `agy`, and OMP's managed `agy` copy. */
export const agyInfo = () => invoke<AgyInfo>("agy_info");
/** Run `omp update --check` (30s timeout) and parse current/latest versions. */
export const ompUpdateCheck = () =>
	invoke<OmpUpdateStatus>("omp_update_check");
/** Gate 1 pre-update GitHub source diff check between current and target OMP versions. */
export const ompUpdatePreflight = (currentVersion: string, targetVersion: string) =>
	invoke<OmpPreflightReport>("omp_update_preflight", {
		currentVersion,
		targetVersion,
	});
/** Gate 2 reusable offline zero-token OMP engine compatibility self-test. */
export const ompEngineSelftest = () =>
	invoke<OmpSelfTestReport>("omp_engine_selftest");
/** Run `omp update` with backup + post-update self-test + auto-rollback unless `force` is true. */
export const ompUpdateRun = (force = false) =>
	invoke<OmpUpdateResult>("omp_update_run", { force });
/** Run the official installer; runId correlates cancellation even before backend registration. */
export const ompInstallRun = (runId: string) =>
	invoke<OmpInstallResult>("omp_install_run", { runId });
/** Cancel only this installation attempt, including before backend registration. */
export const ompInstallCancel = (runId: string) => invoke<void>("omp_install_cancel", { runId });
/** Stat-only check: current omp binary fingerprint and live sessions spawned from an older one. */
export const rpcOmpStaleness = () => invoke<OmpStaleness>("rpc_omp_staleness");

// --- [P] privacy placeholders ---
export const privacyList = () => invoke<PrivacySnapshot>("privacy_list");
export const privacyClassify = (sessionId: string | null, value: string) =>
	invoke<SecretClassification>("privacy_classify", { sessionId, value });
export const privacyMark = (
	sessionId: string | null,
	value: string,
	label: string | null,
	track: boolean,
	scope: PrivacyMarkScope = "all",
) => invoke<SecretEntry>("privacy_mark", { sessionId, value, label, track, scope });
export const privacyUpdate = (id: string, patch: SecretEntryPatch) =>
	invoke<SecretEntry>("privacy_update", { id, patch });
export const privacyDelete = (id: string) =>
	invoke<void>("privacy_delete", { id });
export const privacySessionEntryIds = (sessionId: string) =>
	invoke<string[]>("privacy_session_entry_ids", { sessionId });

// --- storage (设置 ▸ 存储空间) ---
export const storageOverview = () =>
	invoke<import("./contracts").StorageOverview>("storage_overview");
/** `drafts`: unsent composer draft texts (they live in localStorage, so the UI passes them in). */
export const storageImagesPreview = (drafts: string[]) =>
	invoke<import("./contracts").StorageGcSummary>("storage_images_preview", { drafts });
export const storageImagesClean = (drafts: string[]) =>
	invoke<import("./contracts").StorageGcSummary>("storage_images_clean", { drafts });
/** Startup GC; resolves null when the 24h throttle skipped the run. */
export const storageImageGcAuto = (drafts: string[]) =>
	invoke<import("./contracts").StorageGcSummary | null>("storage_image_gc_auto", { drafts });
export const storageClearWebCache = () => invoke<number>("storage_clear_web_cache");
export const storageClearOmpCache = () => invoke<number>("storage_clear_omp_cache");
export const storageCleanStatusRecords = () =>
	invoke<import("./contracts").StorageGcSummary>("storage_clean_status_records");
export const storageCompactDb = () =>
	invoke<import("./contracts").StorageCompactResult>("storage_compact_db");
export const storageSessionsOverview = () =>
	invoke<import("./contracts").StorageSessionsOverview>("storage_sessions_overview");
export const storageStaleSessionsPreview = (days: number) =>
	invoke<import("./contracts").StorageStalePreview>("storage_stale_sessions_preview", { days });
/** Move sessions (transcript + lock + artifacts dir) to the macOS Trash. */
export const storageTrashSessions = (ids: string[]) =>
	invoke<import("./contracts").StorageTrashReport>("storage_trash_sessions", { ids });

// --- macOS permissions guide ---
export type MacosPermissionId =
	| "accessibility"
	| "screenRecording"
	| "fullDiskAccess"
	| "localNetwork"
	| "developerTools"
	| "reminders"
	| "calendars"
	| "automation"
	| "contacts"
	| "microphone"
	| "filesAndFolders";

export type MacosPermissionState = "granted" | "denied" | "notDetermined" | "unknown";

export interface MacosPermissionEntry {
	id: MacosPermissionId;
	state: MacosPermissionState;
	canPrompt: boolean;
}

export interface MacosPermissionsStatus {
	supported: boolean;
	appPath: string | null;
	appName: string;
	isBundled?: boolean;
	permissions: MacosPermissionEntry[];
}

export interface MacosPermissionActionResult {
	prompted: boolean;
	granted: boolean | null;
	openedSettings: boolean;
}

export const macosPermissionsStatus = () =>
	invoke<MacosPermissionsStatus>("macos_permissions_status");

export const macosOpenPermissionPane = (permissionId: MacosPermissionId, prompt?: boolean) =>
	invoke<MacosPermissionActionResult>("macos_open_permission_pane", {
		permissionId,
		prompt: prompt ?? null,
	});

export const macosRevealCurrentApp = () => invoke<void>("macos_reveal_current_app");

// ---- macOS lid mode ----

export interface LidConfig {
	mode: "timed" | "smart" | "manual";
	minutes: number;
	batteryFloor: number;
	lock: boolean;
	mute: boolean;
	lowPower: boolean;
	pause: string[];
	keep: string[];
	aggressive: boolean;
	hotspot: string;
	failover: boolean;
	preferred: string[];
	autoReturn: boolean;
	notify: boolean;
	bluetooth: boolean;
}

export interface LidSnapshot {
	config: LidConfig;
	active: boolean;
	authorized: boolean;
	closed: boolean;
	battery: number;
	until: number;
	thermal: string;
	apps: { id: string; name: string; protected: boolean; reason: string }[];
	ssid: string;
	hotspotSaved: boolean;
	location: boolean;
	networkNote: string;
	bluetoothReady: boolean;
	lastBle: number;
	lastLan: number;
	note: string;
	drill: boolean;
	ticks: number;
	online: boolean | null;
}

export type LidRequest =
	| { action: "save"; config: LidConfig; password?: string }
	| { action: "status" | "check" | "authorize" | "revoke" | "start" | "stop" | "rehearse" | "hotspot" | "restore" | "location" };

export const lidControl = (request: LidRequest) => invoke<LidSnapshot>("lid_control", { request });
