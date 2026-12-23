//! Shared serde contract types (docs/ARCHITECTURE.md §4).
//! Structs serialize camelCase; enums serialize snake_case.

use serde::{Deserialize, Serialize};

/// Id of the single global (通用对话) workspace row; it belongs to `SpaceMode::Chat`.
pub const GLOBAL_WORKSPACE_ID: &str = "global";

/// Sidebar space ("mode"): visually independent spaces; nothing is shared
/// across spaces (§4). Sessions record their space at creation. Built-in spaces
/// (`code`, `work`, `study`, `research`, `chat`) serialize as their lowercase
/// slugs; user-created spaces serialize as their custom slug id.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub enum SpaceMode {
    #[default]
    Code,
    Work,
    Study,
    Research,
    Chat,
    Custom(String),
}

impl SpaceMode {
    /// DB/serde representation.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Code => "code",
            Self::Work => "work",
            Self::Study => "study",
            Self::Research => "research",
            Self::Chat => "chat",
            Self::Custom(id) => id.as_str(),
        }
    }

    /// Unknown/blank strings degrade to Code (pre-migration rows, external
    /// sessions without a session_meta row). Non-empty custom slugs map to
    /// `SpaceMode::Custom`.
    pub fn from_str_lossy(s: &str) -> Self {
        let trimmed = s.trim();
        match trimmed {
            "" | "code" => Self::Code,
            "work" => Self::Work,
            "study" => Self::Study,
            "research" => Self::Research,
            "chat" => Self::Chat,
            other => Self::Custom(other.to_string()),
        }
    }

    pub fn is_builtin(&self) -> bool {
        !matches!(self, Self::Custom(_))
    }
}

impl Serialize for SpaceMode {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for SpaceMode {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str_lossy(&raw))
    }
}

/// Configurable space definition stored in `Settings::spaces`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceConfig {
    pub id: String,
    pub name: String,
    pub icon: String,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default = "default_true")]
    pub has_projects: bool,
    #[serde(default)]
    pub use_default_prompt: bool,
    #[serde(default)]
    pub prompt_header: String,
    #[serde(default)]
    pub prompt_middle: Option<String>,
    #[serde(default)]
    pub engineering_footer: bool,
    #[serde(default)]
    pub prompt_engineering_footer: Option<String>,
    #[serde(default)]
    pub prompt_footer: String,
    #[serde(default)]
    pub prompt_subagent_handoff: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub default_thinking: Option<String>,
    #[serde(default)]
    pub default_approval_mode: Option<String>,
}

/// One detected custom prompt file that takes precedence over a space template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpacePromptConflict {
    pub scope: String, // "global" | "project"
    pub path: String,
    pub kind: String, // "SYSTEM.md" | "SYSTEM_TEMPLATE.md"
    pub workspace_id: Option<String>,
    pub workspace_name: Option<String>,
}

/// Conflict report returned to the Spaces settings UI.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpacePromptConflictReport {
    pub global_conflict: Option<SpacePromptConflict>,
    pub project_conflicts: Vec<SpacePromptConflict>,
}

/// Static / default parts of the 3-part space system prompt template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTemplateParts {
    pub middle_skeleton: String,
    pub engineering_footer: String,
    pub general_footer: String,
    pub general_subagent_handoff: String,
    pub default_spaces: Vec<SpaceConfig>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    /// Agent turn running.
    Working,
    /// Pending tool approval (select "Approve"/"Deny").
    AwaitingApproval,
    /// Pending open question / other dialog.
    AwaitingAnswer,
    /// Turn finished, not yet accepted (待验收).
    Review,
    /// Accepted / nothing pending.
    #[default]
    Idle,
    /// Process crashed or turn ended with error.
    Error,
    /// Process gone but transcript tail is non-terminal.
    Interrupted,
    /// App stopped the process on idle; resumable.
    Suspended,
    /// An omp process outside the app holds the file (read-only observe).
    External,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingKind {
    Approval,
    Question,
    Review,
    Error,
    Interrupted,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBadge {
    pub branch: Option<String>,
    pub dirty: u32,
    pub worktree: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultBadge {
    /// "test" | "build"
    pub kind: String,
    pub ok: bool,
    pub at: String,
    pub summary: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    /// OMP session id (header.id).
    pub id: String,
    /// Always "omp".
    pub tool: String,
    /// Absolute jsonl path.
    pub file: String,
    /// A live session whose destination file has not been written yet.
    #[serde(default)]
    pub history_pending: bool,
    pub cwd: String,
    /// custom_name ?? title slot ?? first user message (truncated) ?? "未命名".
    pub title: String,
    /// "#115" or fork label "#115.2.1".
    pub label: String,
    pub created_at: String,
    /// Last conversation message time (falls back to file mtime when the transcript has none).
    pub updated_at: String,
    /// Fork parent session id (side chats).
    pub parent_id: Option<String>,
    /// 0 main, 1..=3.
    pub fork_depth: u8,
    /// "side" (side chat) | "fork" (full fork copy) | None (ordinary session).
    #[serde(default)]
    pub kind: Option<String>,
    pub status: SessionStatus,
    /// New output not yet seen (cleared by viewing).
    pub unread: bool,
    /// Cleared ONLY by an action.
    pub pending: Option<PendingKind>,
    /// App-owned RPC process running.
    pub live: bool,
    pub external_pid: Option<u32>,
    pub pinned: bool,
    pub archived: bool,
    /// Resolved membership (explicit override or path match); None = 未归档.
    pub workspace_id: Option<String>,
    /// Main repo root (git common dir parent) for grouping.
    pub repo_root: Option<String>,
    pub git: Option<GitBadge>,
    pub result: Option<ResultBadge>,
    /// ≤200 chars snippet.
    pub last_assistant: Option<String>,
    pub model: Option<String>,
    /// Inbox attention kind (derived; time window applied by consumers via `updated_at`).
    pub attention: Option<Attention>,
    /// Space recorded at session creation (`StartOpts.mode`); rows predating
    /// spaces and external sessions with no meta row are Code.
    pub mode: SpaceMode,
    /// SessionGroup inside this mode's 无项目 area; only sessions whose
    /// resolved workspace is the mode's global workspace can be grouped.
    pub group_id: Option<String>,
    /// True when this app created or has opened/continued the session (it
    /// spawned an RPC process for it); false = plain-CLI session. CLI-only
    /// sessions are excluded from the inbox and its unread badges.
    #[serde(default)]
    pub created_by_app: bool,
    /// Creation origin, independent of current ownership. Absent for legacy
    /// app-owned sessions whose original creator is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_externally: Option<bool>,
}

/// Per-session inbox attention kind (sidebar status marker hub).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Attention {
    /// 待回复: awaiting approval/answer.
    Awaiting,
    /// 中断: error/interrupted not yet viewed since it happened.
    Error,
    /// 已完成未查看: unread output or pending review.
    Unread,
    /// 运行中.
    Running,
}

/// Patch for `update_session_meta` (§7 A).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetaPatch {
    pub custom_name: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub workspace_id: Option<String>,
}

/// Per-space badge counters matching `notify::inbox_badge_count` and sidebar `useModeActivity`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeBadgeSummary {
    /// Non-archived app-owned sessions with awaiting/error/unread attention (windowed except awaiting).
    pub badge: u32,
    /// Non-archived app-owned sessions with `running` attention.
    pub running: u32,
}

/// Full-catalog summary counters for on-demand sidebar loading ("+ 展开 N 条") and cross-space badges.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCatalogSummary {
    /// Total non-empty sessions in the catalog.
    pub total_sessions: u32,
    /// Non-archived, non-pinned session counts keyed by `"<mode>|<workspaceId>"` or `"<mode>|__unassigned"`.
    pub by_workspace: std::collections::HashMap<String, u32>,
    /// Non-archived, non-pinned session counts keyed by `"<mode>|<workspaceId>|<normalizedCwd>"`.
    pub by_cwd: std::collections::HashMap<String, u32>,
    /// Non-archived, non-pinned global-workspace counts keyed by `"<mode>|grp:<groupId>"` or `"<mode>|__ungrouped"`.
    pub by_group: std::collections::HashMap<String, u32>,
    /// Per-space badge and running counters keyed by space mode slug.
    pub mode_activity: std::collections::HashMap<String, ModeBadgeSummary>,
    /// Total cross-space session inbox badge count (matches `notify::inbox_badge_count`).
    pub inbox_session_badge: u32,
}

/// Bounded cold-start session list plus full-catalog summary (`list_sessions_bootstrap`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBootstrapPage {
    pub sessions: Vec<SessionMeta>,
    pub summary: SessionCatalogSummary,
    pub has_more: bool,
    pub window_hours: u32,
}

/// Filter & pagination arguments for `list_sessions_page`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPageQuery {
    pub mode: Option<SpaceMode>,
    /// Workspace id, or `"__unassigned"` for `workspace_id.is_none()`.
    pub workspace_id: Option<String>,
    /// Session group id, or `"__ungrouped"` for `group_id.is_none()`.
    pub group_id: Option<String>,
    /// Optional cwd directory prefix (for worktree subgroups).
    pub cwd_prefix: Option<String>,
    #[serde(default)]
    pub include_archived: bool,
    #[serde(default)]
    pub archived_only: bool,
    #[serde(default)]
    pub exclude_pinned: bool,
    #[serde(default)]
    pub offset: usize,
    pub limit: Option<usize>,
}

/// One paged slice of sessions (`list_sessions_page`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPage {
    pub sessions: Vec<SessionMeta>,
    pub total: u32,
    pub has_more: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceKind {
    #[default]
    Project,
    Global,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub path: String,
    pub name: String,
    pub kind: WorkspaceKind,
    pub sort: i64,
    /// Space this workspace belongs to; the same disk directory may be a
    /// project in several modes (workspaces unique on (path, mode)).
    pub mode: SpaceMode,
    /// True when this project workspace's directory does not exist on disk.
    #[serde(default)]
    pub path_missing: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRelocation {
    pub workspace_id: String,
    pub old_path: String,
    pub new_path: String,
    pub old_name: String,
    pub new_name: String,
    pub mode: SpaceMode,
}

/// User-created named category inside a mode's 无项目 area — a grouping only,
/// not a directory (`session_groups` table; §6 v10).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGroup {
    pub id: String,
    pub mode: SpaceMode,
    pub name: String,
    pub sort: i64,
}

/// Unified observation layer: normalized transcript entries.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptKind {
    User,
    Assistant,
    ToolResult,
    Bash,
    Custom,
    Compaction,
    BranchSummary,
    ModelChange,
    System,
    #[default]
    Unknown,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub args: serde_json::Value,
    pub intent: Option<String>,
    /// True when heavy arg fields were omitted for the collapsed list view
    /// and full args can be fetched on demand via `get_tool_detail`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub args_omitted: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultInfo {
    pub tool_call_id: String,
    pub tool_name: String,
    pub text: String,
    pub is_error: bool,
    pub details: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ToolOutputImage>,
    /// True when output text, diff body, or inline images were omitted for the
    /// collapsed row and full content can be fetched via `get_tool_detail`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub body_omitted: bool,
    /// Original character length of the tool output text before filtering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_chars: Option<u64>,
    /// Diff added-line count for collapsed header badge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_adds: Option<u32>,
    /// Diff deleted-line count for collapsed header badge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_dels: Option<u32>,
    /// Image count for collapsed header badge when inline images are omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutputImage {
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub cache_write: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cost: Option<f64>,
}

/// Structured image reference attached to a transcript item.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachment {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AssistantContentPart {
    Text { text: String },
    Thinking { text: String },
    Narration { text: String },
    Tool { id: String },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptItem {
    pub id: String,
    pub parent_id: Option<String>,
    pub ts: String,
    /// User input's original submission time, before queueing or persistence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_submitted_at: Option<i64>,
    pub kind: TranscriptKind,
    pub text: Option<String>,
    pub thinking: Option<String>,
    /// Assistant content blocks in source order; narration is explicitly marked by omp.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assistant_parts: Vec<AssistantContentPart>,
    pub tool_calls: Vec<ToolCall>,
    pub tool_result: Option<ToolResultInfo>,
    /// User-authored OMP todo edits are hidden rows, not tool executions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo_phases: Option<Box<serde_json::Value>>,
    pub usage: Option<Usage>,
    pub model: Option<String>,
    pub stop_reason: Option<String>,
    /// Assistant only: provider/model error text preserved even when partial prose streamed first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// custom_message display:false, system reminders.
    pub hidden: bool,
    /// Attached images (blob refs, clip files, or unresolvable markers).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageAttachment>,
    /// Assistant only: whole-request duration in ms (omp `message.duration`).
    #[serde(default)]
    pub duration: Option<u64>,
    /// Assistant only: time to first token in ms (omp `message.ttft`).
    #[serde(default)]
    pub ttft: Option<u64>,
    /// Assistant only: completion time in epoch ms (omp `message.completedAt`).
    #[serde(default)]
    pub completed_at: Option<i64>,
    /// Compaction only: first entry the compacted context still keeps verbatim
    /// (omp `firstKeptEntryId`); earlier entries live on only in the summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_kept_entry_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPage {
    pub session_id: String,
    pub items: Vec<TranscriptItem>,
    /// Byte offset for incremental reads.
    pub next_offset: u64,
    pub reset: bool,
    /// Id of the entry ending at `next_offset`; pass it back with the next
    /// incremental read so a rewritten file (omp `/shake`) restarts from 0.
    #[serde(default)]
    pub tail_id: Option<String>,
}

/// Identity of a complete journal prefix. Appends do not invalidate it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWindowSnapshot {
    pub offset: u64,
    pub stamp: String,
}

/// A physical row boundary inside a previously observed complete prefix.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWindowCursor {
    pub before_offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_id: Option<String>,
    pub snapshot_offset: u64,
    pub stamp: String,
}

/// Forward pagination cursor for loading newer rows after the tail was trimmed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWindowAfterCursor {
    pub after_offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_id: Option<String>,
    pub snapshot_offset: u64,
    pub stamp: String,
}

/// Lightweight live-append guard. The full snapshot token remains required
/// when loading older pages.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWindowDelta {
    pub offset: u64,
    pub tail_id: Option<String>,
}

/// Whole-session statistics and bounded navigation snippets. No reasoning,
/// attachments, tool arguments, or tool result bodies.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptStatsItem {
    pub id: String,
    pub kind: TranscriptKind,
    pub ts: String,
    /// Original input time, not the later journal append time of a queued message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_submitted_at: Option<i64>,
    /// Present for visible questions (empty for image-only) and the first
    /// displayable assistant text of a turn. Hidden users remain stats-only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttft: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<TranscriptStatsToolCall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result: Option<TranscriptStatsToolResult>,
    /// Latest committed OMP task labels/statuses, even outside the loaded window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub todo_phases: Option<Box<serde_json::Value>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptStatsToolCall {
    pub id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptStatsToolResult {
    pub tool_call_id: String,
}

/// A desktop-only, bounded display page. Branching or ambiguous journals use
/// the traditional full transcript reader instead.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptWindowPage {
    pub session_id: String,
    pub items: Vec<TranscriptItem>,
    pub next_offset: u64,
    pub tail_id: Option<String>,
    pub older_cursor: Option<TranscriptWindowCursor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newer_cursor: Option<TranscriptWindowAfterCursor>,
    pub snapshot: Option<TranscriptWindowSnapshot>,
    pub reset: bool,
    pub requires_full: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub delta: bool,
    /// Opted-in latest read: the resident rows and stats still match `snapshot`.
    #[serde(skip_serializing_if = "is_false")]
    pub unchanged: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub stats_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats_items: Option<Vec<TranscriptStatsItem>>,
}

/// Inferred lifecycle of a subagent session file.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentStatus {
    #[default]
    Pending,
    Running,
    Completed,
    Failed,
    Aborted,
}

/// One active execution window of a subagent session (separated by `session_exit`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRunSegment {
    pub started_at: String,
    pub ended_at: String,
}

/// Lightweight per-agent summary for `subagent_list` (contract C5).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    pub id: String,
    pub status: SubagentStatus,
    /// From `model_change` (e.g. "provider/model-id").
    pub model: Option<String>,
    /// Only for the current switch; never forward raw provider errors.
    pub fallback_from: Option<String>,
    pub fallback_trigger: Option<String>,
    /// From `thinking_level_change`.
    pub thinking_level: Option<String>,
    /// omp agent type (scout / task / reviewer / ...) from `session_init.agent`.
    pub agent: Option<String>,
    /// First user message, whitespace-collapsed preview (≤160 chars).
    pub prompt: Option<String>,
    pub message_count: u32,
    /// toolCall blocks in assistant messages.
    pub tool_call_count: u32,
    /// Assistant messages = model requests.
    pub request_count: u32,
    /// input + output + cacheWrite (cacheRead excluded), AgentProgress.tokens style.
    pub tokens: Option<u64>,
    /// USD, summed over assistant usage.
    pub cost: Option<f64>,
    /// First / last entry timestamps in the jsonl (excluding `session_exit`).
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    /// Active run segments when a subagent was stopped (`session_exit`) and resumed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub run_segments: Vec<SubagentRunSegment>,
    /// `<id>.md|.json` artifact when present.
    pub output_path: Option<String>,
    /// Absolute path of `<id>.jsonl`.
    pub file_path: String,
}

/// `subagent_transcript` payload (contract C5).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTranscript {
    pub agent_id: String,
    /// Absolute path of `<id>.jsonl`.
    pub file: String,
    pub summary: SubagentSummary,
    /// Latest failed/aborted run's reason, without the provider's HTTP dump path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    /// `session_init` entry, when the file carries one.
    pub system_prompt: Option<String>,
    /// First user message verbatim (the spawned assignment).
    pub prompt: Option<String>,
    /// Normalized entries at/after `fromByte` (same shape as `get_transcript`).
    pub items: Vec<TranscriptItem>,
    /// `<id>.md|.json` content, else the last assistant text.
    pub output: Option<String>,
    /// Artifact path when the output came from a file.
    pub output_path: Option<String>,
    /// Byte cursor for incremental tailing.
    pub next_byte: u64,
    /// True when `fromByte` exceeded file size and the read restarted at 0.
    pub reset: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionInfo {
    pub session_id: String,
    pub session_file: String,
    pub pid: u32,
    pub cwd: String,
}

/// `rpc_omp_staleness`: current omp binary identity vs live sessions' spawn identity.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpStaleness {
    /// Canonical exe path + mtime + size of the binary a new spawn would exec; None if unresolvable.
    pub fingerprint: Option<String>,
    /// Live sessions spawned from a different binary identity.
    pub stale_session_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOpts {
    pub cwd: String,
    /// --resume <path>
    pub resume_file: Option<String>,
    /// --model
    pub model: Option<String>,
    /// --approval-mode; default from settings.
    pub approval_mode: Option<String>,
    /// For side chats: send `new_session {parentSession}` after ready.
    pub parent_session_id: Option<String>,
    /// Pre-assigned label (side chats).
    pub label: Option<String>,
    /// --plan-yolo: read-only plan mode, auto-approving plan into implementation.
    pub plan_yolo: Option<bool>,
    /// --fork <path>: native fork of the parent session file (keeps prefix cache).
    pub fork_file: Option<String>,
    /// --append-system-prompt: hidden instructions kept out of the visible
    /// transcript (side chats use it for the reference-only boundary).
    pub append_system_prompt: Option<String>,
    /// Space the new session belongs to; persisted to `session_meta.mode`
    /// (None leaves the row untouched → defaults to Code on insert).
    pub mode: Option<SpaceMode>,
    /// SessionGroup in the mode's 无项目 area; `Some(id)` assigns it (validated:
    /// group must exist in the same mode), `None` leaves the row untouched.
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUiRequest {
    pub session_id: String,
    /// Raw extension_ui_request.
    pub request: serde_json::Value,
    pub received_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoKind {
    Approval,
    Question,
    Error,
    Interrupted,
    Review,
    ServiceLeft,
    /// A scheduled-task run finished; payload: {"scheduleId","runId","ok":bool}.
    ScheduleRun,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoSource {
    System,
    /// Always visible (not gated by the system-detection switch).
    Schedule,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Open,
    Done,
    Ignored,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    pub id: String,
    pub kind: TodoKind,
    pub source: TodoSource,
    pub status: TodoStatus,
    pub session_id: Option<String>,
    pub title: String,
    pub detail: String,
    /// Approval/Question: {"uiRequest": <raw request>}.
    pub payload: serde_json::Value,
    /// Higher = more urgent; Approval 50, Question 40, Error 30, Interrupted 25, Review 20, ServiceLeft 15, ScheduleRun 12.
    pub priority: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoCounts {
    pub open: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BacklogKind {
    Idea,
    Bug,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedIdeaItem {
    pub id: String,
    pub kind: BacklogKind,
    pub text: String,
    #[serde(default)]
    pub images: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BacklogStatus {
    Inbox,
    Dispatched,
    Done,
    Closed,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogRef {
    /// "session" | "file" | "annotation"
    pub kind: String,
    pub session_id: Option<String>,
    pub path: Option<String>,
    pub text: Option<String>,
    pub lines: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogItem {
    pub id: String,
    pub text: String,
    pub kind: BacklogKind,
    pub refs: Vec<BacklogRef>,
    pub status: BacklogStatus,
    pub target_session_id: Option<String>,
    /// Successful completion of the explicitly associated composer prompt, if recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_completed_at: Option<String>,
    /// An admitted composer prompt still owns this idea's active run.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub run_in_progress: bool,
    /// Project directory the item belongs to (None = global).
    pub project_dir: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// Set when moved to the trash; rows older than 7 days are purged on startup.
    pub deleted_at: Option<String>,
}

/// One image asset to copy into `<stem>.assets/` during Markdown export.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogExportAsset {
    pub placeholder: String,
    pub source_path: String,
}

/// Patch for `backlog_update` (§7 D).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogPatch {
    pub text: Option<String>,
    pub kind: Option<BacklogKind>,
    pub status: Option<BacklogStatus>,
    pub target_session_id: Option<String>,
    /// Replaces the item's refs wholesale (e.g. when an image token is deleted while editing).
    pub refs: Option<Vec<BacklogRef>>,
    /// Re-files the item under this project dir; empty string = no project (global).
    pub project_dir: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub path: String,
    /// M A D R ??
    pub status: String,
    pub added: u32,
    pub deleted: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSummary {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub files: Vec<GitFileChange>,
    pub has_uncommitted: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub sha: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub ts: String,
}

/// Commit log page plus where this worktree branched off its base.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistory {
    pub commits: Vec<GitCommit>,
    /// merge-base of HEAD with `base`; None when there is no base or it fails.
    pub fork_point: Option<String>,
    /// The branch the timeline forked from (e.g. "main" or "origin/main");
    /// None means HEAD is the base / could not be resolved.
    pub base: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    /// Number of uncommitted changes (0 = clean).
    pub dirty: u32,
    pub session_ids: Vec<String>,
    /// Commits on HEAD not in the local base branch (main/master).
    pub ahead: u32,
    /// Commits in the local base branch not in HEAD.
    pub behind: u32,
}

/// Detailed information about a local or remote Git branch.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    /// Full ref-derived name (e.g. "main", "dev", "origin/main").
    pub name: String,
    /// Short display name without remote prefix.
    pub display_name: String,
    /// Whether this is a remote tracking branch.
    pub is_remote: bool,
    /// Remote name (e.g. "origin") if is_remote or tracking.
    pub remote: Option<String>,
    /// Upstream tracking branch name if local (e.g. "origin/main").
    pub upstream: Option<String>,
    /// Whether this branch is currently checked out in a worktree.
    pub is_current_worktree: bool,
    /// Absolute path of the worktree checking this branch out (if any).
    pub worktree_path: Option<String>,
    /// Last commit SHA (short, ~7 chars).
    pub last_commit_sha: Option<String>,
    /// Last commit subject.
    pub last_commit_message: Option<String>,
    /// Relative commit time (e.g. "10 minutes ago", "3 days ago").
    pub last_commit_time: Option<String>,
    /// Number of commits ahead of upstream.
    pub ahead: u32,
    /// Number of commits behind upstream.
    pub behind: u32,
    /// Whether this branch is merged into default base (main/master).
    pub is_merged: bool,
}

/// Result of `git_sync_with_base`: commits merged in from base, and commits
/// the local base branch was fast-forwarded by.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseSyncResult {
    pub merged_from_base: u32,
    pub fast_forwarded: u32,
}

/// Preview of a branch merge operation without touching the working tree.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    pub can_merge: bool,
    pub has_conflicts: bool,
    pub conflicting_files: Vec<String>,
    pub commits_ahead: u32,
    pub commits_behind: u32,
    pub target_branch: String,
    pub source_branch: String,
}

/// GitHub PR URL info.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrUrlInfo {
    pub pr_url: Option<String>,
    pub remote_url: Option<String>,
    pub is_github: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFileStat {
    pub path: String,
    pub added: u32,
    pub deleted: u32,
    pub binary: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnFile {
    pub path: String,
    /// "A" created during the turn, "M" modified, "D" deleted.
    pub status: String,
}

/// Per-turn checkpoint written by the omp-workspace-checkpoints extension,
/// enriched with `restorable` / `undone` from the repo's hidden refs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpoint {
    pub turn_id: String,
    pub session_id: String,
    pub user_item_id: Option<String>,
    pub prompt: String,
    pub before: String,
    pub after: String,
    pub head_before: Option<String>,
    pub head_after: Option<String>,
    /// Newest first.
    pub commits: Vec<String>,
    pub files: Vec<TurnFile>,
    pub ended_at: String,
    pub restorable: bool,
    pub undone: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUndoResult {
    pub restored: Vec<String>,
    pub deleted: Vec<String>,
    pub conflicts: Vec<String>,
    pub head_reset: bool,
    pub warning: Option<String>,
    /// How many turns the cascade actually marked undone (older turns roll
    /// back every later non-undone turn too).
    pub turns_undone: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TmRun {
    pub id: String,
    pub repo: String,
    pub sha: String,
    pub worktree: String,
    pub command: String,
    pub pid: Option<u32>,
    pub url: Option<String>,
    pub log_tail: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    pub pid: u32,
    pub name: String,
    pub port: u16,
    pub cwd: Option<String>,
    pub command: String,
    pub url: String,
    pub session_id: Option<String>,
    pub started_by_app: bool,
    /// Resident set size in KiB, captured at scan time.
    pub memory_kb: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemoryInfo {
    pub resident_mb: f64,
    pub formatted: String,
    pub processes: u32,
    /// Only confirmed members were counted; the formatted value is not a full total.
    #[serde(default)]
    pub partial: bool,
}

/// One memory bucket in `perf_breakdown`: byte total + process count.
/// `bytes` is None when the value is unknown (e.g. `ps` scan failed).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfBucket {
    pub bytes: Option<u64>,
    pub processes: u32,
    /// A known subtotal excludes processes we could not attribute or measure.
    #[serde(default)]
    pub partial: bool,
}

/// One running omp-workspace app instance (one window per git worktree).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInstance {
    pub pid: u32,
    /// Short safe label: git branch of its cwd, else cwd basename, else "pid N".
    /// Never contains process arguments.
    pub label: String,
    pub cwd: Option<String>,
    /// True for the process serving this window.
    pub is_this: bool,
}

/// Result of `perf_breakdown`: where physical memory goes + active windows.
/// `app` is this instance's own physical footprint (identical to
/// `app_memory_usage`); other omp-workspace instances are never included. OMP
/// buckets are disjoint by PID and use the same physical-footprint metric;
/// members that cannot be read are skipped and a bucket with none readable is
/// unknown. No RSS sums or overlap compensation are used.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfBreakdown {
    pub app: PerfBucket,
    pub omp_spawned: PerfBucket,
    pub omp_external: PerfBucket,
    /// OMP legend segment: exactly spawned + external when both are known.
    pub bar_omp_bytes: Option<u64>,
    /// Other processes/system: used - app - bar_omp (floored at 0).
    pub other_bytes: Option<u64>,
    /// Total physical RAM; None when the OS probe failed.
    pub total_bytes: Option<u64>,
    /// Physical RAM used; None when the OS probe failed.
    pub used_bytes: Option<u64>,
    /// `total - used`; shown as 空闲.
    pub free_bytes: Option<u64>,
    /// Running omp-workspace instances including this window.
    pub instances: Vec<AppInstance>,
    /// Milliseconds since Unix epoch at collection time.
    pub generated_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInfo {
    pub url: String,
    pub qr_svg: String,
    pub expires_at: String,
    /// SHA-256 fingerprint of the active TLS certificate (AA:BB:… uppercase), if available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_sha256: Option<String>,
    /// Direct deep-link URL (`vecway://pair?...`) for native mobile apps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_url: Option<String>,
    /// SVG QR code for `app_url`, for system camera direct app launch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_qr_svg: Option<String>,
}

/// Which reachable base URL a pairing link is built on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairingTarget {
    #[default]
    Lan,
    Tunnel,
    Ipv6,
}

/// Cloudflare DDNS (AAAA record, DNS-only) for the IPv6 direct listener.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DdnsStatus {
    pub enabled: bool,
    /// API token present in the vault (value never leaves the backend).
    pub token_set: bool,
    pub hostname: Option<String>,
    /// Last IPv6 address successfully written to the AAAA record.
    pub last_ip: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    /// True after 401/403/429 or repeated failure: no further API calls until a manual sync.
    pub halted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDevice {
    pub id: String,
    pub name: String,
    pub user_agent: Option<String>,
    pub created_at: String,
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobileDeviceWorkKind {
    Session,
    Terminal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDeviceWork {
    pub id: String,
    pub kind: MobileDeviceWorkKind,
    pub title: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileStatus {
    pub running: bool,
    pub port: u16,
    pub lan_url: Option<String>,
    /// LAN direct HTTPS listener (self-signed cert) is bound.
    #[serde(default)]
    pub lan_tls_running: bool,
    #[serde(default)]
    pub lan_tls_port: u16,
    /// `https://<lan_ip>:<lan_tls_port>` when the LAN TLS listener is bound.
    #[serde(default)]
    pub lan_tls_url: Option<String>,
    pub tunnel_url: Option<String>,
    pub cloudflared_installed: bool,
    pub cloudflared_logged_in: bool,
    /// IPv6 direct HTTPS listener is bound.
    pub ipv6_running: bool,
    pub ipv6_port: u16,
    /// Selected global-unicast IPv6 address of this machine, if any.
    pub ipv6_address: Option<String>,
    /// `https://<ddns hostname>:<port>` when DDNS is synced, else `https://[addr]:<port>`.
    pub ipv6_url: Option<String>,
    /// SHA-256 fingerprint of the self-signed certificate, colon-separated uppercase hex.
    pub cert_sha256: Option<String>,
    pub ddns: DdnsStatus,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub available: bool,
    pub tokens: Option<u64>,
    pub cost: Option<f64>,
    /// "token-tracker" | "transcript"
    pub source: String,
}

/// Persisted request activity grouped by the machine's local calendar day.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityUsage {
    pub days: Vec<ActivityDayUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDayUsage {
    pub date: String,
    /// Sum of known requests; None when all requests that day lack usage.
    pub tokens: Option<u64>,
    pub missing_requests: u64,
    pub sessions: u64,
    pub turns: u64,
    pub top_model: Option<String>,
}

/// Role of a full-text search hit's message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchRole {
    User,
    Assistant,
}

/// One snippet piece; `hit` marks the matched query tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchSegment {
    pub text: String,
    pub hit: bool,
}

/// Best matching message of one session for `search_sessions`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub session_id: String,
    pub entry_id: String,
    pub role: SearchRole,
    pub ts: String,
    pub segments: Vec<SearchSegment>,
    pub truncated_start: bool,
    pub truncated_end: bool,
    pub match_count: u32,
}

/// Full-text index progress (`search_index_status`, `search_index:progress`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexStatus {
    pub indexed: u32,
    pub total: u32,
    pub building: bool,
}

/// Last-known config of a session recovered from its transcript, for the
/// composer while no RPC process is alive (a live `get_state` supersedes it).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    /// Last `thinking_level_change` (`configured` when present).
    pub thinking_level: Option<String>,
    /// Prompt tokens of the last assistant request; None when unknown
    /// (no assistant usage yet, or a compaction happened after it).
    pub context_tokens: Option<u64>,
    /// Latest complete `ompws-plan-state` custom record's raw data object.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_state: Option<serde_json::Value>,
    /// Latest complete `ompws-automation-state` (or legacy `ompws-automation-draft`) custom record's raw data object.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation_state: Option<serde_json::Value>,
    /// Latest complete `ompws-space-state` custom record's raw data object.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_state: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Default true: record bounded, content-free diagnostics locally.
    #[serde(default = "default_true")]
    pub diagnostics_enabled: bool,
    /// Default true.
    pub system_detection: bool,
    /// Default false.
    pub smart_context_routing: bool,
    /// Default 5; 0 = never.
    #[serde(default = "default_idle_suspend_minutes")]
    pub idle_suspend_minutes: u32,
    /// Default "write".
    pub default_approval_mode: String,
    /// Default "omp".
    pub omp_binary: String,
    /// Default false: follow OMP's own agy resolution unless user opts into reusing local `agy`.
    #[serde(default)]
    pub use_local_agy: bool,
    /// Session notifications and sound are enabled by default.
    pub notify_turn_end: bool,
    pub notify_approval: bool,
    pub notify_exit: bool,
    #[serde(default = "default_true")]
    pub notify_sound: bool,
    /// Opt in to app playback instead of the native sound on macOS desktop.
    #[serde(default)]
    pub notify_app_sound: bool,
    /// App playback only, as a percentage of the output volume.
    #[serde(default = "default_notify_sound_volume")]
    pub notify_sound_volume: u8,
    /// Default true.
    pub capsule_visible: bool,
    /// Default false.
    pub mobile_enabled: bool,
    /// Default 7788.
    pub mobile_port: u16,
    /// "off" | "quick" | "named"; default "off".
    pub tunnel_mode: String,
    pub tunnel_name: Option<String>,
    pub tunnel_hostname: Option<String>,
    /// IPv6 direct HTTPS listener (self-signed cert). Default false.
    #[serde(default)]
    pub mobile_ipv6_enabled: bool,
    /// Default 7789.
    #[serde(default = "default_mobile_ipv6_port")]
    pub mobile_ipv6_port: u16,
    /// Default 7790 (LAN TLS listener for native mobile apps).
    #[serde(default = "default_mobile_lan_tls_port")]
    pub mobile_lan_tls_port: u16,
    /// Cloudflare DDNS (AAAA, DNS-only) for the IPv6 address. Default false.
    /// The API token lives in the vault (slug `cloudflare-ddns`), never here.
    #[serde(default)]
    pub ddns_enabled: bool,
    #[serde(default)]
    pub ddns_zone_id: Option<String>,
    #[serde(default)]
    pub ddns_hostname: Option<String>,
    /// Default "CommandOrControl+Shift+I".
    pub quick_capture_shortcut: String,
    /// "HH:MM" quiet-hours window for notifications; None or half-open pair = off.
    pub notify_quiet_from: Option<String>,
    pub notify_quiet_to: Option<String>,
    /// Default model for new sessions (stored for future use, not yet consumed).
    pub new_session_model: Option<String>,
    /// Default true: dock badge shows the open todo count.
    pub dock_badge_enabled: bool,
    /// Default true: background refresh of session summaries.
    pub session_turn_auto_refresh: bool,
    /// Default true: split sessions under a project by git worktree/branch.
    #[serde(default = "default_true")]
    pub session_group_by_worktree: bool,
    /// Turn checkpoints for app-launched sessions (spawn adds `-e` with the
    /// checkpoints extension). None = never asked; Some(false) = declined/off.
    #[serde(default)]
    pub turn_checkpoints: Option<bool>,
    /// Auto-send queued mid-stream messages one-by-one when the turn ends
    /// (None = never set → treated as enabled).
    #[serde(default)]
    pub queue_auto_send: Option<bool>,
    /// Run `omp update` automatically when the startup check finds a new
    /// version (None = never set → treated as off).
    #[serde(default)]
    pub omp_auto_update: Option<bool>,
    /// Inbox window in hours (default 24, valid 1..=720): non-blocking todos older
    /// than this are hidden from the inbox.
    #[serde(default = "default_inbox_window_hours")]
    pub inbox_window_hours: u32,
    /// Hours between automatic omp update checks while the app runs (default 24, valid 1..=720).
    #[serde(default = "default_omp_check_interval_hours")]
    pub omp_check_interval_hours: u32,
    /// Git delivery mode for main branch: "pr" (default, opens GitHub PR) or "direct" (merges locally and pushes to main).
    #[serde(default = "default_git_delivery_mode")]
    pub git_delivery_mode: String,
    /// AI doctor (heatmap diagnosis) model; default "smol"; empty falls back to "smol".
    #[serde(default = "default_doctor_model")]
    pub doctor_model: String,
    /// "manual" (default) | "idle" | "scheduled".
    #[serde(default = "default_doctor_auto_mode")]
    pub doctor_auto_mode: String,
    /// Idle minutes before auto diagnosis (idle mode); default 30.
    #[serde(default = "default_doctor_idle_minutes")]
    pub doctor_idle_minutes: u32,
    /// "HH:MM" daily diagnosis time (scheduled mode); default "23:00".
    #[serde(default = "default_doctor_schedule_time")]
    pub doctor_schedule_time: String,
    /// Show real values in privacy chips by default (None ⇒ true).
    #[serde(default)]
    pub privacy_reveal_default: Option<bool>,
    /// Default true: append the app worktree's git branch to the OS window title
    /// ("omp-workspace · <branch>") so parallel instances are distinguishable.
    /// serde default covers stored settings predating this key.
    #[serde(default = "default_true")]
    pub window_worktree_title: bool,
    /// Dedicated default model for new side-chat forks (`<selector>` or
    /// `<selector>:<thinking-level>`). None = inherit the parent session's model.
    #[serde(default)]
    pub side_chat_model: Option<String>,
    /// Default true: bundle the visualize skill into app sessions
    /// (`--plugin-dir ~/.omp-workspace/plugins/omp-workspace-visualize`) so the
    /// model can emit ```` ```visualize ```` fragments the chat renders inline.
    /// serde default covers stored settings predating this key.
    #[serde(default = "default_true")]
    pub visualize_enabled: bool,
    /// Composer send shortcut: "enter" (default; Enter sends, Shift+Enter newline) or
    /// "mod-enter" (⌘/Ctrl+Enter sends, Enter newline). serde default covers older stored settings.
    #[serde(default = "default_send_shortcut")]
    pub send_shortcut: String,
    /// Follow-up behavior when a message is sent while a turn is running: "steer" (default),
    /// "queue" (held until the turn ends), or "interrupt" (abort the turn, then send).
    #[serde(default = "default_follow_up_behavior")]
    pub follow_up_behavior: String,
    /// Default true: keep automations running in background after closing the app.
    #[serde(default = "default_true")]
    pub automation_background_enabled: bool,
    /// Global policy for future automatic triggers; never inferred from a schedule.
    #[serde(default)]
    pub automation_overlap_policy: AutomationOverlapPolicy,
    /// Default script result reporting mode for new automations.
    #[serde(default)]
    pub automation_default_result_mode: ScheduleResultMode,
    /// Optional default model selector for new automations (`<provider>/<id>`).
    #[serde(default)]
    pub automation_default_model: Option<String>,
    /// Optional default thinking level for new automations.
    #[serde(default)]
    pub automation_default_thinking: Option<String>,
    /// Editable prefill template for mock-environment automation testing (`{{name}}` placeholder).
    #[serde(default)]
    pub automation_prompt_mock_test: Option<String>,
    /// Editable prefill template for single-shot real-environment automation testing.
    #[serde(default)]
    pub automation_prompt_real_once_test: Option<String>,
    /// Editable prefill template for iterative real-environment automation debugging.
    #[serde(default)]
    pub automation_prompt_real_loop_test: Option<String>,
    /// Editable prefill template for "Ask AI to adjust" on an automation draft card.
    #[serde(default)]
    pub automation_prompt_adjust: Option<String>,
    /// Optional fixed directory for exporting ideas as Markdown files. None = follow the item's project dir.
    #[serde(default)]
    pub ideas_export_dir: Option<String>,
    /// Active global dispatch prompt preset ID when sending or automating attached ideas/bugs.
    #[serde(default = "default_ideas_dispatch_preset_id")]
    pub ideas_dispatch_preset_id: String,
    /// Built-in and custom dispatch prompt presets configurable in Settings.
    #[serde(default = "crate::backlog::prompt::default_dispatch_presets")]
    pub ideas_dispatch_presets: Vec<IdeaDispatchPreset>,
    /// User-configurable spaces (built-in 5 + custom spaces) with 3-part prompt templates and optional defaults.
    #[serde(default = "crate::spaces::default_spaces")]
    pub spaces: Vec<SpaceConfig>,
}

/// Configurable prompt wrapper preset applied when dispatching ideas/bugs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaDispatchPreset {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default)]
    pub builtin: bool,
}

fn default_ideas_dispatch_preset_id() -> String {
    "confirm".to_string()
}

fn default_idle_suspend_minutes() -> u32 {
    5
}

fn default_true() -> bool {
    true
}

fn default_notify_sound_volume() -> u8 {
    65
}

fn default_doctor_model() -> String {
    "smol".to_string()
}

fn default_doctor_auto_mode() -> String {
    "manual".to_string()
}

fn default_doctor_idle_minutes() -> u32 {
    30
}

fn default_doctor_schedule_time() -> String {
    "23:00".to_string()
}

fn default_git_delivery_mode() -> String {
    "pr".to_string()
}

fn default_send_shortcut() -> String {
    "enter".to_string()
}

fn default_follow_up_behavior() -> String {
    "steer".to_string()
}

fn default_inbox_window_hours() -> u32 {
    24
}

fn default_omp_check_interval_hours() -> u32 {
    24
}

fn default_mobile_ipv6_port() -> u16 {
    7789
}

fn default_mobile_lan_tls_port() -> u16 {
    7790
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            diagnostics_enabled: true,
            system_detection: true,
            smart_context_routing: false,
            idle_suspend_minutes: default_idle_suspend_minutes(),
            default_approval_mode: "yolo".to_string(),
            omp_binary: "omp".to_string(),
            use_local_agy: false,
            notify_turn_end: true,
            notify_approval: true,
            notify_exit: true,
            notify_sound: true,
            notify_app_sound: false,
            notify_sound_volume: default_notify_sound_volume(),
            capsule_visible: true,
            mobile_enabled: false,
            mobile_port: 7788,
            tunnel_mode: "off".to_string(),
            tunnel_name: None,
            tunnel_hostname: None,
            mobile_ipv6_enabled: false,
            mobile_ipv6_port: default_mobile_ipv6_port(),
            mobile_lan_tls_port: default_mobile_lan_tls_port(),
            ddns_enabled: false,
            ddns_zone_id: None,
            ddns_hostname: None,
            quick_capture_shortcut: "CommandOrControl+Shift+I".to_string(),
            notify_quiet_from: None,
            notify_quiet_to: None,
            new_session_model: None,
            dock_badge_enabled: true,
            session_turn_auto_refresh: true,
            session_group_by_worktree: true,
            turn_checkpoints: None,
            queue_auto_send: None,
            omp_auto_update: None,
            inbox_window_hours: default_inbox_window_hours(),
            omp_check_interval_hours: default_omp_check_interval_hours(),
            git_delivery_mode: default_git_delivery_mode(),
            doctor_model: default_doctor_model(),
            doctor_auto_mode: default_doctor_auto_mode(),
            doctor_idle_minutes: default_doctor_idle_minutes(),
            doctor_schedule_time: default_doctor_schedule_time(),
            privacy_reveal_default: None,
            window_worktree_title: true,
            side_chat_model: None,
            visualize_enabled: true,
            send_shortcut: default_send_shortcut(),
            follow_up_behavior: default_follow_up_behavior(),
            automation_background_enabled: true,
            automation_overlap_policy: AutomationOverlapPolicy::Skip,
            automation_default_result_mode: ScheduleResultMode::Structured,
            automation_default_model: None,
            automation_default_thinking: None,
            automation_prompt_mock_test: None,
            automation_prompt_real_once_test: None,
            automation_prompt_real_loop_test: None,
            automation_prompt_adjust: None,
            ideas_export_dir: None,
            ideas_dispatch_preset_id: default_ideas_dispatch_preset_id(),
            ideas_dispatch_presets: crate::backlog::prompt::default_dispatch_presets(),
            spaces: crate::spaces::default_spaces(),
        }
    }
}

/// Privacy placeholder risk tier (§4 [P]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SecretRisk {
    Safe,
    Risky,
}

/// One marked secret value (§4 [P]).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretEntry {
    pub id: String,
    pub value: String,
    pub label: Option<String>,
    /// Current placeholder `⟦LABEL_xxxx⟧`.
    pub placeholder: String,
    /// Legacy placeholders kept restorable (rows from before placeholders became
    /// immutable; no new rows are created).
    pub aliases: Vec<String>,
    pub risk: SecretRisk,
    pub track: bool,
    pub in_library: bool,
    pub library_prompted: bool,
    pub created_at: String,
    /// Number of sessions this entry is linked to (delete/untrack confirmation).
    pub session_count: u32,
    /// Per-session "protect only from here" cutoffs (epoch ms). Backend-only:
    /// feeds `secrets.json`, never serialized to the frontend.
    #[serde(default, skip_serializing)]
    pub cutoffs: std::collections::BTreeMap<String, i64>,
}

/// Which part of the session history a new mark protects (§7 `privacy_mark`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrivacyMarkScope {
    /// Only messages from now on; earlier history stays untouched.
    Future,
    /// The whole session history (default).
    #[default]
    All,
}

/// Partial update for `privacy_update`; `label: Some("")` clears the label.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretEntryPatch {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub track: Option<bool>,
    #[serde(default)]
    pub in_library: Option<bool>,
    #[serde(default)]
    pub library_prompted: Option<bool>,
}

/// Return value of `privacy_list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacySnapshot {
    pub entries: Vec<SecretEntry>,
    /// "ok" | "conflict" | "error" (OMP global secrets.yml write status).
    pub native_status: String,
    pub native_error: Option<String>,
}

/// Return value of `privacy_classify`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretClassification {
    /// "safe" | "risky" | "reject".
    pub level: String,
    /// TOO_SHORT | INVALID_VALUE | SHORT | COMMON.
    pub reason: Option<String>,
    pub session_occurrences: u32,
}

/// Return value of `app_paths` (§7 LEAD).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPaths {
    pub data_dir: String,
    pub global_dir: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub provider: String,
    pub id: String,
    pub name: String,
    /// Thinking levels this model supports (omp `thinking` array), e.g.
    /// ["low","medium","high","xhigh","max"]. Empty when unknown/unsupported.
    #[serde(default)]
    pub thinking: Vec<String>,
    /// Context window in tokens from `omp models --json`; `None` when unknown.
    #[serde(default)]
    pub context_window: Option<u64>,
    /// `reasoning` from `omp models --json`: the model can think even when no
    /// thinking levels are configured. `None` when the catalog does not say.
    #[serde(default)]
    pub reasoning: Option<bool>,
    /// Effective image input from OMP catalog metadata. Absent when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_input: Option<bool>,
    /// Do not offer an input-only edit for filtered or variant-routed models.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub image_review_blocked: bool,
}

/// CLI success is not a completeness certificate; failed reads are errors.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogSnapshot {
    pub models: Vec<Model>,
    pub source: &'static str,
    pub completeness: &'static str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<ModelCatalogWarning>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ModelCatalogWarning {
    InvalidConfig,
    DiscoveryFailed { provider: String },
    DiscoveryTimedOut { provider: String },
    AuthenticationRequired { provider: String },
}

/// One `models.yml` `providers.<providerId>.modelOverrides.<modelId>.contextWindow`
/// edit; `context_window: None` deletes the override.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelContextWindowEdit {
    pub provider_id: String,
    pub model_id: String,
    pub context_window: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCheck {
    pub exists: bool,
    pub is_dir: bool,
    /// File size in bytes (0 for directories / missing paths).
    pub size: u64,
    /// True when the file is a known image (by extension, or magic bytes when extensionless).
    #[serde(default)]
    pub is_image: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub readonly: bool,
}

/// API protocol used to talk to a provider.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderApi {
    /// OpenAI-compatible endpoints (`/models`, `/chat/completions`).
    #[default]
    OpenaiCompletions,
    /// OpenAI Responses API (`/responses`) — distinct wire format from chat completions.
    OpenaiResponses,
    /// Anthropic Messages API.
    Anthropic,
    /// Google Gemini API.
    Gemini,
    /// Local Ollama engine (no API key needed).
    Ollama,
}

/// A provider model entry: bare id or a spec with per-model limits.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ModelEntry {
    /// Simple form — just the model id (keeps existing providers.json data valid).
    Id(String),
    Spec(ModelSpec),
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelSpec {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    /// Explicit `models.yml` input modalities for this model entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
}

impl ModelEntry {
    pub fn id(&self) -> &str {
        match self {
            ModelEntry::Id(id) => id,
            ModelEntry::Spec(spec) => &spec.id,
        }
    }
}

impl From<String> for ModelEntry {
    fn from(id: String) -> Self {
        ModelEntry::Id(id)
    }
}

impl From<&str> for ModelEntry {
    fn from(id: &str) -> Self {
        ModelEntry::Id(id.to_string())
    }
}

/// Why a provider row's key is (not) usable; see `providers::rows`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderKeyKind {
    Plaintext,
    EnvVar,
    Command,
    Oauth,
    LoginStored,
    None,
    Missing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyState {
    pub kind: ProviderKeyKind,
    pub env_var: Option<String>,
    pub env_set: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderOrigin {
    /// models.yml block with a `baseUrl`.
    Custom,
    /// models.yml block without a `baseUrl` over an OMP built-in.
    Override,
    /// No models.yml block.
    Builtin,
}

/// One OMP provider as the settings page shows it. Never carries key material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRow {
    /// OMP provider id, verbatim.
    pub id: String,
    pub display_name: Option<String>,
    /// `sanitize_slug(id)`.
    pub slug: String,
    pub origin: ProviderOrigin,
    /// "models.yml" | "config.yml" | "agent.db" | "models.db" | "built-in"
    pub sources: Vec<String>,
    pub base_url: Option<String>,
    /// OMP api string, verbatim.
    pub api: Option<String>,
    pub models: Vec<ModelEntry>,
    pub key: ProviderKeyState,
    pub enabled: bool,
    pub testable: bool,
    /// Built-in default endpoint (models.db cache / known built-in); `None` for a pure custom provider.
    pub default_base_url: Option<String>,
    /// `models` listed in this provider's models.yml block (`[]` when none).
    pub extra_models: Vec<ModelEntry>,
    /// Block has `auth: none`, or a keyless local engine without a block.
    pub auth_none: bool,
    /// `providers.<id>.discovery.type` in models.yml (e.g. "openai-models-list", "proxy").
    #[serde(default)]
    pub discovery_type: Option<String>,
}

/// Editable fields of a custom provider block in models.yml.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpsert {
    /// `None` = create; `Some(old id)` = edit (renames when `id` differs).
    pub original_id: Option<String>,
    pub id: String,
    pub display_name: Option<String>,
    pub base_url: String,
    pub api: String,
    pub models: Vec<ModelEntry>,
    /// `true` writes `auth: none` and removes `apiKey`; `false` removes `auth: none`.
    pub auth_none: bool,
    /// `Some(type)` enables/preserves `discovery: { type }`; `None` removes `discovery`.
    #[serde(default)]
    pub discovery_type: Option<String>,
}

/// Editable fields of a built-in provider's override block in models.yml.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinOverride {
    pub id: String,
    /// `None` / empty removes the `baseUrl` override.
    pub base_url: Option<String>,
    pub auth_none: bool,
    /// Non-empty requires an effective baseUrl (explicit or the default).
    pub extra_models: Vec<ModelEntry>,
}

/// Result of `provider_test`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub detail: String,
}

/// Unsaved provider form values used to probe a model before saving.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbeDraft {
    pub base_url: String,
    pub api: String,
    pub api_key: Option<String>,
    pub env_var: Option<String>,
    #[serde(default)]
    pub auth_none: bool,
}

/// Event payload emitted during OAuth/RPC login flow (`providers:oauth`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OauthUiEvent {
    pub kind: String,
    pub provider_id: String,
    pub url: Option<String>,
    pub launch_url: Option<String>,
    pub instructions: Option<String>,
    pub request_id: Option<String>,
    pub method: Option<String>,
    pub title: Option<String>,
    pub placeholder: Option<String>,
    pub timeout_ms: Option<u64>,
    pub message: Option<String>,
    pub ok: Option<bool>,
    pub error: Option<String>,
}

// ---- E: Schedules (定时任务) ----

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleNotify {
    /// Every finished run creates an inbox todo.
    #[default]
    All,
    /// Only failed runs and runs that stopped for approval/an answer.
    Important,
    /// Never create an inbox todo.
    None,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunMode {
    #[default]
    Local,
    Worktree,
}

/// Global policy for overlapping automatic occurrences. Manual runs retain
/// their active-run guard; running executions keep their claimed policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationOverlapPolicy {
    #[default]
    Skip,
    Coalesce,
    Queue,
    Parallel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScheduleCadence {
    Interval {
        minutes: u32,
    },
    /// `weekdays` empty: every `every` days (default 1) at local `time`.
    /// `weekdays` non-empty: every `every` weeks (default 1) on those weekdays
    /// (0 = Sunday … 6 = Saturday). `anchor` is a local date `YYYY-MM-DD` that
    /// fixes the day/week phase when `every` > 1; the store fills today's local
    /// date when missing.
    Daily {
        time: String,
        #[serde(default)]
        weekdays: Vec<u32>,
        #[serde(
            default = "default_schedule_every",
            skip_serializing_if = "schedule_every_is_one"
        )]
        every: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<String>,
    },
    /// One-shot at an absolute instant (RFC3339 UTC).
    Once {
        at: String,
    },
    /// Every `every` months (default 1) on `day` (1-31, clamped to the month's
    /// length) at local `time` (HH:MM). `anchor` (local date `YYYY-MM-DD`)
    /// fixes the month phase when `every` > 1.
    Monthly {
        day: u32,
        time: String,
        #[serde(
            default = "default_schedule_every",
            skip_serializing_if = "schedule_every_is_one"
        )]
        every: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<String>,
    },
}

fn default_schedule_every() -> u32 {
    1
}

/// `every` defaults to 1 and is omitted from JSON when it has the default
/// value, keeping legacy cadence documents byte-identical.
fn schedule_every_is_one(every: &u32) -> bool {
    *every == 1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleLifecycle {
    Active,
    Paused,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunStatus {
    Running,
    Ok,
    Error,
    Skipped,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleAgentTrigger {
    /// Run the agent prompt on every trigger (if probe_command is set, pass its stdout).
    #[default]
    Always,
    /// Run probe_command first; wake the agent only when the probe signals updates.
    OnSignal,
    /// Pure local script/command mode; never wake OMP.
    Never,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleResultMode {
    /// Script outputs structured JSON (`{ status, summary, details?, sessionId? }`) or plain text (0 extra LLM tokens).
    #[default]
    Structured,
    /// After non-quiet script output, call the lightweight summary model to produce a human-readable conclusion.
    LlmSummary,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleRunPhase {
    ProbeQuiet,
    ProbeOnly,
    #[default]
    Agent,
    Awaiting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub name: String,
    pub prompt: String,
    #[serde(default)]
    pub attached_ideas: Vec<AttachedIdeaItem>,
    /// Optional per-automation dispatch preset ID overriding global settings (`None` = follow global).
    #[serde(default)]
    pub ideas_dispatch_preset_id: Option<String>,
    pub cwd: String,
    #[serde(default)]
    pub mode: SpaceMode,
    pub run_mode: ScheduleRunMode,
    pub cadence: ScheduleCadence,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub approval_mode: Option<String>,
    pub enabled: bool,
    pub next_run_at: Option<String>,
    pub last_run_at: Option<String>,
    /// Status of the most recent run (derived from schedule_runs).
    pub last_run_status: Option<ScheduleRunStatus>,
    /// Inbox policy per finished run (stored; default `all`).
    pub notify: ScheduleNotify,
    /// false = reuse the previous run's session when resumable (local mode only).
    pub new_chat_each_run: bool,
    pub created_at: String,
    pub updated_at: String,
    /// Stop repeating after this instant (RFC3339 UTC); null = never.
    pub end_at: Option<String>,
    /// Derived, not stored: `completed` = a `once` schedule that already ran, or a
    /// recurring one past `end_at` or at its `max_runs` cap; `paused` = disabled
    /// but not completed; else `active`.
    pub lifecycle: ScheduleLifecycle,
    /// Stop after this many runs (recurring only; `once` ignores it); NULL = unlimited.
    pub max_runs: Option<u32>,
    /// Runs started so far (counts toward `max_runs`).
    pub runs_done: u32,
    #[serde(default)]
    pub probe_command: Option<String>,
    #[serde(default)]
    pub probe_description: Option<String>,
    #[serde(default)]
    pub agent_trigger: ScheduleAgentTrigger,
    #[serde(default)]
    pub result_mode: ScheduleResultMode,
    #[serde(default)]
    pub invokes_external_model: bool,
    #[serde(default)]
    pub last_run_phase: Option<ScheduleRunPhase>,
    #[serde(default)]
    pub last_run_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDraft {
    pub id: Option<String>,
    pub name: String,
    pub prompt: String,
    #[serde(default)]
    pub attached_ideas: Vec<AttachedIdeaItem>,
    #[serde(default)]
    pub ideas_dispatch_preset_id: Option<String>,
    pub cwd: String,
    #[serde(default)]
    pub mode: SpaceMode,
    #[serde(default)]
    pub run_mode: ScheduleRunMode,
    pub cadence: ScheduleCadence,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub approval_mode: Option<String>,
    /// Inbox policy; absent = `all` (backend default).
    #[serde(default)]
    pub notify: ScheduleNotify,
    /// false = reuse the previous run's session when resumable; absent = true.
    #[serde(default = "default_schedule_new_chat")]
    pub new_chat_each_run: bool,
    /// Stop repeating after this instant (RFC3339 UTC); null/absent = never.
    /// Ignored for `once` cadences.
    pub end_at: Option<String>,
    /// Stop after this many runs (>= 1); null/absent = unlimited.
    /// Ignored for `once` cadences.
    pub max_runs: Option<u32>,
    #[serde(default = "default_schedule_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub probe_command: Option<String>,
    #[serde(default)]
    pub probe_description: Option<String>,
    #[serde(default)]
    pub agent_trigger: ScheduleAgentTrigger,
    #[serde(default)]
    pub result_mode: ScheduleResultMode,
    #[serde(default)]
    pub invokes_external_model: bool,
}

fn default_schedule_enabled() -> bool {
    true
}

fn default_schedule_new_chat() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRun {
    pub id: String,
    pub schedule_id: String,
    pub session_id: Option<String>,
    pub status: ScheduleRunStatus,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub summary: Option<String>,
    #[serde(default)]
    pub phase: ScheduleRunPhase,
    #[serde(default)]
    pub probe_output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_repo_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeTestResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub output: String,
    pub outcome: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationAuthorResult {
    pub schedule_id: String,
    pub name: String,
    pub cadence: ScheduleCadence,
    pub agent_trigger: ScheduleAgentTrigger,
    #[serde(default)]
    pub result_mode: ScheduleResultMode,
    #[serde(default)]
    pub invokes_external_model: bool,
    pub probe_description: Option<String>,
    pub probe_command: Option<String>,
    pub prompt: String,
    pub notify: ScheduleNotify,
    pub explanation: String,
}

// ---- Skills & Extensions catalog ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillIssue {
    /// Frontmatter parsed but contains no description.
    MissingDescription,
    /// Description exceeds the 1024-char Agent Skills spec limit.
    DescriptionTooLong,
    /// SKILL.md missing, unreadable, non-UTF-8, or the skill dir is a dangling symlink.
    Unreadable,
    /// Skill directory has no SKILL.md but contains other Markdown files.
    MissingSkillMd,
}

/// Which agent ecosystem provided the discovery root this skill was found in.
/// Classified from the root path, independent of `source` (project vs user).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillProvider {
    /// ~/.omp/agent/skills or <proj>/.omp/skills
    Native,
    /// ~/.claude/skills or <proj>/.claude/skills
    Claude,
    /// ~/.agents|~/.agent/skills or <proj>/.agents|.agent/skills
    Agents,
    /// ~/.codex/skills or <proj>/.codex/skills
    Codex,
    /// <proj>/.github/skills
    Github,
    /// ~/.omp/agent/managed-skills
    Managed,
}

/// One directory that contains a copy of a skill name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillLocation {
    pub dir: String,
    pub path: String,
    pub source: String,
    pub provider: SkillProvider,
    pub root: String,
    /// True for the copy whose metadata the item shows (discovery precedence).
    pub active: bool,
    /// True when the directory entry is a symbolic link.
    pub symlink: bool,
    /// Real target of the link, when the entry is a symbolic link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_target: Option<String>,
    pub issues: Vec<SkillIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillItem {
    pub name: String,
    pub description: String,
    pub source: String,
    /// Agent ecosystem of the discovery root (e.g. "native", "claude").
    pub provider: SkillProvider,
    pub path: String,
    pub dir: String,
    /// Display install root: home-abbreviated (`~/.omp/agent/skills`) or
    /// project-relative (`./.omp/skills`).
    pub root: String,
    /// Number of discovery roots containing a skill with this same name (>= 1).
    pub copies: u32,
    /// Every discovery root containing this name, in precedence order.
    #[serde(default)]
    pub locations: Vec<SkillLocation>,
    /// Health issues; empty means healthy.
    pub issues: Vec<SkillIssue>,
    /// Estimated resident system-prompt cost: name + description chars + 4.
    pub prompt_chars: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUsage {
    pub name: String,
    pub count: u64,
    /// ISO-8601 timestamp of the most recent in-window trigger.
    pub last_used_at: Option<String>,
}

/// Result of `skills_usage`: per-skill trigger counts over `days` days.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillUsageReport {
    pub days: u32,
    pub total_triggers: u64,
    pub scanned_files: u64,
    pub usage: Vec<SkillUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionItem {
    pub name: String,
    pub path: String,
    pub source: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsCatalog {
    pub skills: Vec<SkillItem>,
    pub extensions: Vec<ExtensionItem>,
}

// --- bounded local diagnostics (mirrored in src/lib/contracts.ts) ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FrontendDiagnosticEvent {
    #[serde(rename = "frontend.ipc_started")]
    IpcStarted,
    #[serde(rename = "frontend.ipc_finished")]
    IpcFinished,
    #[serde(rename = "frontend.error")]
    Error,
    #[serde(rename = "frontend.reading_changed")]
    ReadingChanged,
    #[serde(rename = "frontend.state_reconciled")]
    StateReconciled,
    #[serde(rename = "frontend.process_observed")]
    ProcessObserved,
    #[serde(rename = "frontend.reconnect_started")]
    ReconnectStarted,
    #[serde(rename = "frontend.reconnect_finished")]
    ReconnectFinished,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FrontendDiagnosticSource {
    Bootstrap,
    RootBoundary,
    AppBoundary,
    AsideBoundary,
    WindowError,
    UnhandledRejection,
    ResourceError,
    Ipc,
    StateReconcile,
    ProcessObserved,
    Reconnect,
    Restore,
    Layout,
    History,
    Follow,
    Jump,
    Stream,
    Compaction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticCode {
    InvalidCommand,
    NotLive,
    ProcessNotRunning,
    StdinClosed,
    CommandTimeout,
    ResponseChannelClosed,
    UpstreamRejected,
    SpawnFailed,
    StartupTimeout,
    ProtocolInvalid,
    IoPermissionDenied,
    IoNotFound,
    IoOther,
    CwdMissing,
    SessionHeld,
    GitStageFailed,
    GitCommitFailed,
    ImageDecodeFailed,
    ImageEncodeFailed,
    UnexpectedError,
    JsError,
    PromiseRejection,
    ResourceLoadError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticOutcome {
    Ok,
    Error,
    Reused,
    Resumed,
    Observed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticExitIntent {
    Stop,
    Restart,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReadingWindowChange {
    Prepend,
    TopTrim,
    FullRead,
}

/// Optional, whitelisted context; bounded strings are validated at ingestion.
/// Keep these fields aligned with FrontendDiagnosticInput without serde flatten,
/// so both wire objects can reject unknown fields.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagnosticContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<DiagnosticCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<DiagnosticOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_column: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streaming: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_rows: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_intent: Option<DiagnosticExitIntent>,
}

/// Frontend-only diagnostic input; never contains raw errors or arbitrary data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FrontendDiagnosticInput {
    pub event: FrontendDiagnosticEvent,
    /// UTC RFC3339 event time, validated by the diagnostic ingestion boundary.
    pub occurred_at: String,
    pub source: FrontendDiagnosticSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<DiagnosticCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<DiagnosticOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_column: Option<u32>,
    /// At most eight LF-separated relative file:line:column locations, <=2 KiB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frames: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub following: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_change: Option<ReadingWindowChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_kept: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streaming: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_rows: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_intent: Option<DiagnosticExitIntent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticAckStatus {
    Accepted,
    Disabled,
}

/// Queue submission acknowledgment, not a persistence guarantee.
/// Health counters are cumulative for the current backend run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagnosticAck {
    pub status: DiagnosticAckStatus,
    pub accepted: u16,
    pub dropped_events: u64,
    pub write_failures: u64,
    pub rejected_events: u64,
}

/// Full on-demand tool payload returned by `get_tool_detail`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDetail {
    pub tool_call_id: String,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<serde_json::Value>,
    pub text: String,
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ToolOutputImage>,
}

/// One match inside a single session (`session_find`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadFindMatch {
    pub item_id: String,
    pub occurrence: u32,
}

/// Compact per-tool-call stats for backend-computed heatmap distribution.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapToolCallStat {
    pub id: String,
    pub name: String,
    pub args_chars: u64,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
}

/// Compact per-tool-result stats for backend-computed heatmap distribution.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapToolResultStat {
    pub tool_call_id: String,
    pub tool_name: String,
    pub text_chars: u64,
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
}

/// Compact per-transcript-item stats returned by `session_heatmap_index`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHeatmapEntry {
    pub id: String,
    pub kind: TranscriptKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub text_chars: u64,
    pub thinking_chars: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<HeatmapToolCallStat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_result: Option<HeatmapToolResultStat>,
    pub hidden: bool,
}

/// One Vecway-critical OMP area touched between current and target versions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpTouchedArea {
    pub area: String,
    pub label: String,
    pub files: Vec<String>,
}

/// Gate 1 pre-update GitHub source diff compatibility report (`omp_update_preflight`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpPreflightReport {
    /// `"safe"` | `"review"` | `"unreachable"`
    pub status: String,
    pub current_version: String,
    pub target_version: String,
    pub compare_url: String,
    pub total_changed_files: u32,
    pub touched_areas: Vec<OmpTouchedArea>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// One individual check inside `OmpSelfTestReport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpSelfTestCheck {
    pub id: String,
    pub label: String,
    /// `"critical"` | `"warning"`
    pub severity: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Gate 2 offline zero-token OMP engine compatibility self-test report (`omp_engine_selftest`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpSelfTestReport {
    pub passed: bool,
    pub critical_failure: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub duration_ms: u64,
    pub checks: Vec<OmpSelfTestCheck>,
}

/// User-visible progress stage emitted on `"omp:update-stage"` during `omp_update_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpUpdateStageEvent {
    /// `"backing_up"` | `"updating"` | `"verifying"` | `"rolling_back"` | `"done"`
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_model_entry_untagged_roundtrip() {
        // Old format: array of strings
        let old_json = r#"["gpt-4o", "claude-3-5-sonnet"]"#;
        let entries: Vec<ModelEntry> = serde_json::from_str(old_json).unwrap();
        assert_eq!(
            entries,
            vec![
                ModelEntry::Id("gpt-4o".into()),
                ModelEntry::Id("claude-3-5-sonnet".into())
            ]
        );
        assert_eq!(entries[0].id(), "gpt-4o");
        assert_eq!(entries[1].id(), "claude-3-5-sonnet");

        // New format: objects with spec
        let new_json =
            r#"[{"id":"m","contextWindow":200000},{"id":"m2","maxTokens":8192,"name":"M2"}]"#;
        let spec_entries: Vec<ModelEntry> = serde_json::from_str(new_json).unwrap();
        assert_eq!(
            spec_entries,
            vec![
                ModelEntry::Spec(ModelSpec {
                    id: "m".into(),
                    name: None,
                    context_window: Some(200000),
                    max_tokens: None,
                    ..ModelSpec::default()
                }),
                ModelEntry::Spec(ModelSpec {
                    id: "m2".into(),
                    name: Some("M2".into()),
                    context_window: None,
                    max_tokens: Some(8192),
                    ..ModelSpec::default()
                }),
            ]
        );
        assert_eq!(spec_entries[0].id(), "m");
        assert_eq!(spec_entries[1].id(), "m2");

        // Mixed format
        let mixed_json = r#"["bare-id", {"id":"spec-id","contextWindow":128000}]"#;
        let mixed: Vec<ModelEntry> = serde_json::from_str(mixed_json).unwrap();
        assert_eq!(mixed[0], ModelEntry::Id("bare-id".into()));
        assert_eq!(
            mixed[1],
            ModelEntry::Spec(ModelSpec {
                id: "spec-id".into(),
                name: None,
                context_window: Some(128000),
                max_tokens: None,
                ..ModelSpec::default()
            })
        );
    }
}
