/**
 * Per-session live RPC state (§11 B). [B]
 * Reduces `rpc:frame` / `rpc:process` events into per-session state:
 * streaming flag, last get_state snapshot, pending UI dialogs, subagents,
 * in-flight assistant message, slash commands, live tool executions,
 * and a transcript cache shared with the heatmap.
 */

import { normalizeThinkContent } from "../lib/thinkTags";
import { recordDiagnostic } from "../lib/diagnostics";
import { saveReadingPosition, type ReadingPosition } from "./readingPosition";
import { toolOutputImages } from "../lib/toolOutputImages";
import { isSideChatPrompt, sideChatPromptToDisplay, trimSideChatItems } from "../features/chat/sideChatView";
import { parseAnnotationQuotes } from "../features/chat/annotationQuoteParse";
import { resolveCurrentModel } from "../lib/models";
import {
	type FallbackInfo,
	loadRetryHistory,
	MAX_RETRY_EPISODES,
	modelLabel,
	type RetryEpisode,
	type RetryNotice,
	retryNoticeFromFrame,
	saveRetryHistory,
} from "./retryNotice";
import { type DraftIdea, useComposer } from "./composer";
import { useSideChatView } from "../features/sidechat/viewStore";
import { copyPromptIdeas } from "../features/chat/promptIdeaRanges";
import { useSessions } from "./sessions";
import { pauseHeldAutoSend, useHeldQueue } from "../features/chat/heldQueue";
import { restoreQueuedMessageToComposer } from "../features/chat/restoreQueuedMessage";
import { PLAN_STATUS_KEY, type PlanStatus, parsePlanStatus } from "../features/chat/plan/planStatus";
import { asTodoPhases, todoResultPhases, type TodoPhases } from "../features/chat/subagents/sessionPlan";
import {
	AUTOMATION_STATUS_KEY,
	type AutomationDraftStatus,
	type AutomationSessionState,
	parseAutomationSessionState,
} from "../features/chat/automation/automationStatus";
import { handleSpaceStatusFrame } from "../features/chat/spaceBuilder/spaceBuilderStore";
import { createFrameBatcher, scheduleFlush } from "./frameBatch";
import { invalidateTranscriptCache, refreshTranscriptCache } from "./transcript";
import {
	type PersistedRow,
	isCompactionCancellation,
	parseLocalRows,
	serializeLocalRows,
} from "../features/chat/localRows";
import {
	type StreamSnapshot,
	clearSnapshot,
	loadSnapshot,
	mergeSnapshotIntoLive,
	saveSnapshot,
	snapshotFromLive,
	snapshotInItems,
	snapshotContinues,
} from "../features/chat/streamSnapshot";
import { tNow } from "./language";
import { appUpdateReconnect, rpcPendingUi } from "../lib/ipc";
import { toast } from "../lib/toast";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { create } from "zustand";
import type {
	AttachedIdeaItem,
	ImageAttachment,
	PendingUiRequest,
	ToolOutputImage,
	TranscriptItem,
	TranscriptStatItem,
	TranscriptWindowAfterCursor,
	TranscriptWindowCursor,
	TranscriptWindowSnapshot,
} from "../lib/contracts";
import type {
	AgentProgress,
	SubagentInfo,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
	SubagentStatus,
} from "../features/chat/subagents/types";
import type * as IpcModule from "../lib/ipc";
import {
	type RequestStat,
	requestStatFromMessage,
} from "../features/chat/requestStats";
import {
	onRpcFrame,
	onRpcProcess,
	onSessionsRemoved,
	onTreeNavigated,
	type RpcFramePayload,
	type RpcProcessPayload,
} from "../lib/events";

/** Slash command advertised by omp via `get_available_commands` /
 * `available_commands_update` (RpcAvailableSlashCommand). */
export interface SlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	/** Real wire shape: `{input?: {hint?}}`. `hint` is a normalized mirror. */
	input?: { hint?: string };
	hint?: string;
	subcommands?: { name: string; description?: string; usage?: string }[];
	source?: string;
}

/** Slash-command output block — omp `command_output` frames or app-local
 * results (e.g. the /status card). Placed in the thread at its anchor by
 * withLocalRows and persisted per session (§6 `local_rows`); never part of
 * the transcript file. */
export interface CommandOutputEntry {
	id: number;
	/** Slash command name that produced it, when known. */
	command?: string;
	text: string;
	ts: number;
	kind: "omp" | "app";
	/** App-local command run state: a running row becomes its result in place. */
	status?: "running" | "done" | "error";
	/** Id of the last transcript item when the row was created (thread position). */
	anchorId?: string | null;
}

// Re-exported for existing consumers (TopCapsule).
export type { SubagentInfo } from "../features/chat/subagents/types";

export interface LiveTool {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent: string | null;
	status: "running" | "done" | "error";
	/** Concatenated text of the (partial) result. */
	text: string;
	details: unknown | null;
	images?: ToolOutputImage[];
	bodyOmitted?: boolean;
	argsOmitted?: boolean;
	textChars?: number;
	diffAdds?: number;
	diffDels?: number;
	imageCount?: number;
	detailRevision?: number;
	/** Start time epoch ms */
	startedAt?: number;
	/** End time epoch ms */
	endedAt?: number;
}
/** Assistant/user message object as carried by message_* frames. */
export interface AgentMessage {
	role: string;
	customType?: string;
	content: unknown;
	display?: boolean;
	timestamp?: number;
	[key: string]: unknown;
}
/**
 * One completed model request (= one assistant message), recorded when its
 * `message_end` frame arrives. Carries the real per-request metrics omp
 * attaches to the message (`duration`, `ttft`, `usage`, `completedAt`).
 */
export interface LiveRequest {
	id: string;
	/** Ids of the toolCall parts in this message's content. */
	toolCallIds: string[];
	/** The message carried non-empty assistant text (the answer row). */
	hasText: boolean;
	/** The message's content in arrival order, so a live turn can keep the
	 * finished thinking / prose / tool rows where they happened. */
	parts: LiveRequestPart[];
	stat: RequestStat;
	/** Original message times only; metric fallbacks cannot prove persistence. */
	sourceTiming?: { completedAt?: number; timestamp?: number };
}

/** One ordered content part of a completed request. */
export type LiveRequestPart =
	| { kind: "thinking"; text: string; durationMs?: number }
	| { kind: "text"; text: string }
	| { kind: "narration"; text: string }
	| { kind: "tool"; id: string };

/**
 * Optimistic user bubble. `steer` marks an in-turn steer echo; `held` marks a
 * message sent while the session could not start a model request for it
 * (turn streaming, compaction/handoff running) — it counts as queued until
 * omp delivers it (`delivered`, from the user `message_start/end` frame).
 */
export type UserEcho = TranscriptItem & {
	steer?: boolean;
	held?: boolean;
	delivered?: boolean;
	/** OMP's input timestamp learned from the corresponding delivery frame. */
	deliveredAt?: number;
	/** When the app saw this steer leave the queue, not when it was submitted. */
	steerStartedAt?: number;
	/** Completed request boundary before delivery; independent of React rendering. */
	steerRequestCount?: number;
	/** Local lower bound, set before the prompt is dispatched. */
	dispatchedAt?: number;
	/** RPC acknowledgement id; prompt_result may still reject the submission. */
	promptRequestId?: string;
	/** Draft metadata stays on the echo while OMP can withdraw the input. */
	ideaIds?: readonly string[];
	ideaRanges?: readonly DraftIdea[];
	attachedIdeas?: readonly AttachedIdeaItem[];
	userText?: string;
	/** The queue lane at dispatch; unlike `steer`, remains explicit for follow-ups. */
	queueLane?: "steering" | "followUp";
	/** Visible cold-start / send progress before the RPC prompt is accepted. */
	deliveryPhase?: "waking" | "sending";
	/** Id of the last transcript item when the echo was sent (thread position). */
	anchorId?: string | null;
};

interface InputReceipt {
	text: string;
	submittedAt: number;
}

/** A confirmed mid-session model switch, shown as a divider after `anchorId`. */
export interface ModelSwitchNotice {
	id: number;
	/** `provider/id` of the new model. */
	model: string;
	/** Last transcript item when the switch was confirmed; null = head. */
	anchorId: string | null;
	ts: number;
	/** Confirmed while a turn was running: the new model applies from the next request. */
	pending?: boolean;
}

/** Compaction / handoff progress shown as a one-row divider in the thread. */
export type FlowNoticeKind = "compaction" | "handoff";
export interface FlowNotice {
	id: number;
	kind: FlowNoticeKind;
	status: "running" | "done" | "error";
	startedAt: number;
	endedAt?: number;
	/** Id of the last transcript item when it started: the divider sits after it. */
	anchorId: string | null;
	/** Settled by its own RPC, not by a potentially late auto_compaction_end. */
	manual?: boolean;
	tokensBefore?: number;
	tokensAfter?: number;
	/** Error / "nothing to compact" explanation. */
	detail?: string;
	/** Optional custom compaction instructions supplied by the user. */
	instructions?: string;
	/** Human-readable model label active during compaction. */
	modelLabel?: string;
	/** Wall-clock elapsed time in ms when settled. */
	elapsedMs?: number;
	/** True when settled due to a compaction timeout. */
	timedOut?: boolean;
}

export type FlowNoticeBeginMeta = Partial<
	Pick<FlowNotice, "instructions" | "modelLabel" | "tokensBefore" | "manual">
>;

export type FlowNoticeFinishPatch = Pick<FlowNotice, "status"> &
	Partial<
		Pick<
			FlowNotice,
			| "tokensBefore"
			| "tokensAfter"
			| "detail"
			| "instructions"
			| "modelLabel"
			| "elapsedMs"
			| "timedOut"
		>
	>;

/** omp's own queued user messages (`queue_update` / `get_state.queuedMessages`). */
export interface OmpQueue {
	steering: string[];
	followUp: string[];
}

export type OmpQueueLane = keyof OmpQueue;

export interface HistoryWindow {
	olderCursor: TranscriptWindowCursor | null;
	newerCursor?: TranscriptWindowAfterCursor | null;
	snapshot: TranscriptWindowSnapshot | null;
	/** The whole journal's metric fields, without its message bodies. */
	statsItems: TranscriptStatItem[];
	/** True right after a fast-tail cold open until background indexing completes. */
	statsPending?: boolean;
	/** Monotonic counter bumped on prepend or top-trim so MessageList anchors the viewport. */
	prependVersion: number;
}

/** True when `items` omits either older or newer persisted entries. */
export function isPartialHistoryWindow(window: HistoryWindow | undefined | null): boolean {
	return Boolean(window && (window.olderCursor || window.newerCursor));
}

export interface SessionLive {
	/** A turn is in flight. */
	streaming: boolean;
	/** Last get_state snapshot (from its `response` frame). */
	state: Record<string, unknown> | null;
	pendingUi: PendingUiRequest[];
	subagents: Record<string, SubagentInfo>;
	/** In-flight assistant message snapshot (message_update.message). */
	streamingMessage: AgentMessage | null;
	/** Optimistic user bubbles waiting for the transcript fetch to confirm
	 * them (rpc prompt accepted but not yet visible in the jsonl page). */
	pendingUserEchoes: UserEcho[];
	/** Recent steer deliveries keyed by OMP submission time for transcript handoff. */
	steerDeliveryTimes?: ReadonlyMap<number, number>;
	/** Inputs whose start already delivered an echo; their end must not deliver another. */
	startedInputMessages?: string[];
	/** History already consumed these inputs; late live frames must not consume another echo. */
	inputReceipts?: InputReceipt[];
	/** Journal rows that already confirmed an echo, including rows that slid out of the window. */
	confirmedInputIds?: string[];
	/** Failed prompt results that arrived before their invoke acknowledgement. */
	earlyPromptFailures?: string[];
	/** New side-chat fork's complete inherited entry IDs, until its own first prompt lands. */
	sideChatInheritedIds?: string[];
	/** Keep the same boundary when a first-question delivery is retried. */
	sideChatBaselinePrepared?: boolean;
	/** From available_commands_update / get_available_commands. */
	commands: SlashCommand[];
	/** Ephemeral slash-command outputs shown at the end of the thread. */
	commandOutputs: CommandOutputEntry[];
	/** Echoes of commands omp handled without writing a transcript item; they
	 * leave `pendingUserEchoes` and sit in the thread at their anchor (persisted). */
	localEchoes?: UserEcho[];
	/** Persisted local rows were merged into this session's state. */
	localRowsLoaded?: boolean;
	/** Retry / model-fallback rows of the turn in progress (live rows). */
	retryNotices?: RetryNotice[];
	/** Fallback switch of the turn in progress, undoable from its row. */
	retryFallback?: FallbackInfo;
	/** Finished turns' collapsed retry entries, oldest first (persisted). */
	retryHistory?: RetryEpisode[];
	retryHistoryLoaded?: boolean;
	/** Slash command last sent as a prompt; annotates command_output frames. */
	pendingCommand?: string | null;
	/** Live tool executions keyed by toolCallId (reset each turn). */
	tools: Record<string, LiveTool>;
	/** Transcript cache filled by SessionView; shared with HeatmapPanel. */
	items: TranscriptItem[];
	historyWindow?: HistoryWindow;
	/** Read-only bottom ~15–20 human-visible items retained after `items` is evicted
	 * so revisiting renders immediately without white flash. Never treated as full `items`. */
	tailPreviewItems?: readonly TranscriptItem[];
	/** Scroll anchor captured when leaving this session (for preview → full swap). */
	tailScrollAnchor?: ReadingPosition | null;
	/** Byte offset for incremental transcript reads. */
	nextOffset: number;
	/** `tailId` of the last page read: lets the backend detect that the file
	 * was rewritten under `nextOffset` and restart the read from 0. */
	tailId?: string | null;
	/** rpc:process liveness. */
	alive: boolean;
	/** Each process start supersedes pending reads, even without an intervening exit. */
	processGeneration?: number;
	/** Explicit transport exit; unlike initial alive=false, rejects late frames. */
	processExited?: boolean;
	/** Why an active turn lost its process, when the client initiated it. */
	interruption?: "disconnected" | "restart" | "stop";
	/** Intent recorded before an explicit stop/restart can emit a process exit. */
	exitIntent?: "restart" | "stop";
	/** Message scroll request queued for virtual list scrollToItem + highlight. */
	scrollRequest?: { itemId: string; timestamp: number; quote?: string } | null;
	/** Thinking timing for live turn: start/end epoch ms */
	thinkingStartedAt?: number | null;
	thinkingEndedAt?: number | null;
	/** Start of the latest run, estimated when attaching mid-flight. Retained
	 * after settlement for the processed turn's still-running subagents. */
	turnStartedAt?: number | null;
	/** OMP ended a model loop but will continue the same active run. */
	continuingTurnClock?: true;
	/** Completed thinking durations by message/item id */
	thinkingDurations?: Record<string, { startedAt: number; endedAt: number }>;
	/** Completed model requests of the current turn, in arrival order
	 * (reset together with `tools`). */
	liveRequests: LiveRequest[];
	/** Compaction / handoff dividers, oldest first. */
	flowNotices: FlowNotice[];
	/** Client-side 「已切换模型」 dividers until the persisted model_change entry arrives. */
	modelNotices?: ModelSwitchNotice[];
	/** Messages omp itself holds back (steer / follow-up); texts only. */
	ompQueue: OmpQueue;
	/** Plan-mode state from the plan extension's setStatus frames; absent until one arrives. */
	plan?: PlanStatus;
	/** Pending/resolved automation draft card from `omp-workspace-automation.ts`. */
	/** Interactive automation mode + draft cards published by `omp-workspace-automation.ts`. */
	automationState?: AutomationSessionState;
	/** Latest automation draft (derived alias for compatibility). */
	automationDraft?: AutomationDraftStatus;
	/** Retained half-answer of an interrupted run (crash / restart), restored
	 * as an "未完成回答" row until removed or a real source carries it. */
	restoredUnfinished?: StreamSnapshot | null;
}
export const emptySessionLive = (): SessionLive => ({
	streaming: false,
	state: null,
	pendingUi: [],
	subagents: {},
	streamingMessage: null,
	commands: [],
	commandOutputs: [],
	pendingCommand: null,
	liveRequests: [],
	flowNotices: [],
	modelNotices: [],
	ompQueue: { steering: [], followUp: [] },
	tools: {},
	items: [],
	pendingUserEchoes: [],
	nextOffset: 0,
	alive: false,
	scrollRequest: null,
	thinkingStartedAt: null,
	thinkingEndedAt: null,
	thinkingDurations: {},
});

/** True once the session has seen any user/assistant activity: a transcript
 * item, an unconfirmed optimistic echo, a turn in flight, or a streaming
 * assistant snapshot. Used to tell a blank draft from a live session. */
export const hasLiveUserActivity = (live: SessionLive | undefined | null): boolean =>
	live != null &&
	(live.items.length > 0 ||
		(live.tailPreviewItems?.length ?? 0) > 0 ||
		live.pendingUserEchoes.length > 0 ||
		live.streaming ||
		live.streamingMessage !== null);

type Frame = Record<string, unknown>;

const asFrame = (v: unknown): Frame =>
	typeof v === "object" && v !== null ? (v as Frame) : {};

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const resultText = (result: unknown): string => {
	const content = asFrame(result).content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => str(asFrame(c).text))
		.filter(Boolean)
		.join("\n");
};

let nextOutputId = 1;

/** omp ships the arg hint under `input.hint`; mirror it onto `hint`. */
function normalizeCommand(raw: unknown): SlashCommand | null {
	const c = asFrame(raw);
	const name = str(c.name);
	if (!name) return null;
	const input = asFrame(c.input);
	return {
		name,
		aliases: Array.isArray(c.aliases)
			? c.aliases.map(str).filter(Boolean)
			: undefined,
		description: str(c.description) || undefined,
		input: input.hint != null ? { hint: str(input.hint) } : undefined,
		hint: str(input.hint) || str(c.hint) || undefined,
		subcommands: Array.isArray(c.subcommands)
			? c.subcommands.map(asFrame).map((s) => ({
					name: str(s.name),
					description: str(s.description) || undefined,
					usage: str(s.usage) || undefined,
				}))
			: undefined,
		source: str(c.source) || undefined,
	};
}

// Most processes advertise the same commands and skills. Reuse the last
// matching immutable catalog without keeping a closed session's data alive.
let lastCommands: WeakRef<SlashCommand[]> | undefined;

function sameCommand(a: SlashCommand, b: SlashCommand): boolean {
	return a.name === b.name && a.description === b.description && a.source === b.source &&
		a.hint === b.hint && a.input?.hint === b.input?.hint &&
		a.aliases?.length === b.aliases?.length &&
		(!a.aliases || a.aliases.every((alias, i) => alias === b.aliases?.[i])) &&
		a.subcommands?.length === b.subcommands?.length &&
		(!a.subcommands || a.subcommands.every((sub, i) => {
			const other = b.subcommands?.[i];
			return other && sub.name === other.name && sub.description === other.description && sub.usage === other.usage;
		}));
}

function normalizeCommands(list: unknown): SlashCommand[] {
	if (!Array.isArray(list) || !list.length) return [];
	const previous = lastCommands?.deref();
	const out: SlashCommand[] = [];
	for (const raw of list) {
		const c = normalizeCommand(raw);
		if (!c) continue;
		const old = previous?.[out.length];
		out.push(old && sameCommand(c, old) ? old : c);
	}
	if (previous && previous.length === out.length && out.every((command, i) => command === previous[i])) {
		return previous;
	}
	if (out.length) lastCommands = new WeakRef(out);
	return out;
}

/** Human label for a subagent row: description, else agent type, else task
 * first line, else the id. Kept populated for TopCapsule consumers. */
function subagentLabel(
	id: string,
	parts: { description?: string; agent?: string; task?: string },
): string {
	const desc = parts.description?.trim();
	if (desc) return desc;
	const taskLine = parts.task?.split("\n")[0]?.trim();
	if (taskLine) return taskLine.length > 80 ? `${taskLine.slice(0, 80)}…` : taskLine;
	return parts.agent?.trim() || id;
}

/** Normalize lifecycle/progress status strings ("started" = running); unknown
 * values fall back so UI lookups never crash. */
const SUB_STATUSES = new Set<SubagentStatus>([
	"pending",
	"running",
	"completed",
	"failed",
	"aborted",
]);
function subStatus(v: unknown, fallback: SubagentStatus): SubagentStatus {
	// Agent ids identify one run: late progress/snapshots cannot restart it.
	if (fallback === "completed" || fallback === "failed" || fallback === "aborted") return fallback;
	if (v === "started") return "running";
	return SUB_STATUSES.has(v as SubagentStatus)
		? (v as SubagentStatus)
		: fallback;
}

const isTerminalSubagentStatus = (status: SubagentStatus): boolean =>
	status === "completed" || status === "failed" || status === "aborted";

/** Finished agents live as long as the session's state (omp's `get_subagents`
 * drops terminal entries), so once terminal they keep only the collapsed
 * summary fields needed for DI-12 counts, duration/cost/token rollups, and
 * opening `SubagentSheet` (which reads full details from disk). */
function slimSubagent(info: SubagentInfo): SubagentInfo {
	if (!isTerminalSubagentStatus(info.status)) return info;
	const p = info.progress;
	const progress: AgentProgress | undefined = p
		? {
				index: p.index,
				id: p.id,
				agent: p.agent,
				...(p.agentSource ? { agentSource: p.agentSource } : {}),
				status: info.status,
				task: "",
				...(p.description ? { description: p.description } : {}),
				recentTools: [],
				recentOutput: [],
				toolCount: p.toolCount,
				requests: p.requests,
				tokens: p.tokens,
				...(p.contextTokens !== undefined ? { contextTokens: p.contextTokens } : {}),
				...(p.contextWindow !== undefined ? { contextWindow: p.contextWindow } : {}),
				cost: p.cost,
				durationMs: p.durationMs,
				...(p.modelRole ? { modelRole: p.modelRole } : {}),
				...(p.resolvedModel ? { resolvedModel: p.resolvedModel } : {}),
				...(p.resolvedModelIdentity ? { resolvedModelIdentity: p.resolvedModelIdentity } : {}),
				...(p.resolvedThinkingLevel ? { resolvedThinkingLevel: p.resolvedThinkingLevel } : {}),
			}
		: undefined;
	return {
		status: info.status,
		label: info.label,
		...(info.index !== undefined ? { index: info.index } : {}),
		...(info.agent ? { agent: info.agent } : {}),
		...(info.agentSource ? { agentSource: info.agentSource } : {}),
		...(info.description ? { description: info.description } : {}),
		...(info.sessionFile ? { sessionFile: info.sessionFile } : {}),
		...(info.parentToolCallId ? { parentToolCallId: info.parentToolCallId } : {}),
		...(progress ? { progress } : {}),
		...(info.lastUpdate !== undefined ? { lastUpdate: info.lastUpdate } : {}),
		...(info.asyncResultAt !== undefined ? { asyncResultAt: info.asyncResultAt } : {}),
	};
}

let nextEchoId = 1;

const ECHO_IMAGE_RE =
	/\[(?:Image|图片)\s*#\d+(?:,\s*\d+x\d+)?(?::\s*([^\]]+))?\]|\[(?:Image|图片):\s*([^\]]+)\]|!\[[^\]]*\]\(([^)\s]+)\)/g;

/** Extract the path embedded in an image marker like `[Image #1: /a.png]` or `[图片: /a.png]`. */
export function imageMarkerPath(marker?: string | null): string | null {
	if (!marker) return null;
	const m = marker.match(/^\[(?:Image|图片)(?:\s*#\d+(?:,\s*\d+x\d+)?)?:\s*([^\]]+)\]\s*$/u);
	return m?.[1]?.trim() || null;
}

/** Merge structured attachments and inline references. A numbered marker names
 * an attachment slot, not a second file: persisted images may use blob paths
 * while the marker retains the original clipboard path. */
export function collectUserImages(
	text: string,
	images?: ImageAttachment[],
): ImageAttachment[] {
	const all: ImageAttachment[] = [...(images ?? [])];
	const known = new Set<string>();
	for (const img of all) {
		if (img.path) known.add(img.path);
		const mp = imageMarkerPath(img.marker);
		if (mp) known.add(mp);
	}
	const markerNumber = (marker?: string | null) =>
		marker?.match(/^\[(?:Image|图片)\s*#(\d+)/)?.[1];
	const slots = new Map(
		all.flatMap((img) => {
			const num = markerNumber(img.marker);
			return num ? [[num, img] as const] : [];
		}),
	);
	const matches = [...text.matchAll(ECHO_IMAGE_RE)];
	const reservedNums = new Set(
		matches.map((m) => markerNumber(m[0])).filter((n): n is string => Boolean(n)),
	);
	// Track initial structured slots whose marker carries no path (e.g. persisted native
	// `[图片 #1]` blocks) so legacy unnumbered `[图片: path]` tags claim them instead of duplicating.
	const claimedInitial = new Set<number>();
	const initialCount = all.length;
	let i = all.length;
	for (const m of matches) {
		const path = (m[1] ?? m[2] ?? m[3])?.trim() || null;
		const num = markerNumber(m[0]);
		const existing = num ? slots.get(num) : undefined;
		if (existing) {
			const idx = all.indexOf(existing);
			if (idx >= 0 && idx < initialCount) claimedInitial.add(idx);
			// A resolvable inline path also repairs an unresolved structured blob.
			if (!existing.path && path) {
				const replacement = { ...existing, path };
				all[idx] = replacement;
				slots.set(num!, replacement);
				known.add(path);
			} else if (path) {
				known.add(path);
			}
			continue;
		}
		if (path && known.has(path)) continue;
		if (!num && path) {
			const freeIdx = all.findIndex((img, idx) => {
				if (idx >= initialCount || claimedInitial.has(idx)) return false;
				if (imageMarkerPath(img.marker)) return false;
				const slotNum = markerNumber(img.marker);
				return !slotNum || !reservedNums.has(slotNum);
			});
			if (freeIdx >= 0) {
				claimedInitial.add(freeIdx);
				const current = all[freeIdx];
				const replacement: ImageAttachment = {
					...current,
					path: current.path ?? path,
					marker: m[0],
				};
				all[freeIdx] = replacement;
				known.add(path);
				continue;
			}
		}
		if (path) known.add(path);
		const image = { id: `pending-img-${i++}`, path, marker: m[0] };
		all.push(image);
		if (num) slots.set(num, image);
	}
	return all;
}
/** Build the optimistic user bubble for a just-accepted prompt. */
export function makeUserEcho(
	text: string,
	images?: ImageAttachment[],
): TranscriptItem {
	const all = collectUserImages(text, images);
	return {
		id: `pending-echo-${nextEchoId++}`,
		parentId: null,
		ts: new Date().toISOString(),
		kind: "user",
		text,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
		...(all.length > 0 ? { images: all } : {}),
	};
}

const stripMarkers = (t: string) =>
	t.replace(
		/\[(?:Image|图片)\s*#\d+(?:,\s*\d+x\d+)?(?::\s*[^\]]+)?\]|\[图片(?::\s*[^\]]+)?\]/gi,
		"",
	);

const flat = (t: string) => stripMarkers(t).replace(/\s+/g, " ").trim();

/** OMP may add transport wrappers, but quoting another prompt is not sending it again. */
export const echoMatches = (echoText: string, itemText: string): boolean => {
	const e = flat(echoText);
	const u = flat(itemText);
	if (e !== "" && u !== "") {
		if (e === u) return true;
		const echoQuote = parseAnnotationQuotes(echoText);
		const itemQuote = parseAnnotationQuotes(itemText);
		if (echoQuote || itemQuote) {
			// OMP may leave out a quote block, but the body of that prompt must
			// still be the same; the quote itself cannot acknowledge an input.
			return echoQuote && !itemQuote ? flat(echoQuote.body) === u :
				itemQuote && !echoQuote ? flat(itemQuote.body) === e : false;
		}
		return u.includes(e) || e.includes(u);
	}
	if (e === "" && u === "") {
		const markerRe = /\[(?:Image|图片)\s*#\d+|🖼️\s*#\d+/i;
		return markerRe.test(echoText) && markerRe.test(itemText);
	}
	return false;
};

/** Hidden inherited side-chat history cannot confirm a visible optimistic input. */
function echoConfirmationItems(sessionId: string, items: TranscriptItem[], inheritedIds?: string[]): TranscriptItem[] {
	if (inheritedIds !== undefined) {
		const inherited = new Set(inheritedIds);
		return trimSideChatItems(items.filter((item) => !inherited.has(item.id)), true);
	}
	return useSessions.getState().sessions[sessionId]?.kind === "side"
		? trimSideChatItems(items, true)
		: items;
}

/** Index of the echo that `texts` confirm: an exact (flattened) text match
 * wins over a substring match, so a stale prefix echo never steals the slot
 * of the full message it is contained in. */
function findEchoIndex<T extends { text?: string | null }>(
	echoes: readonly T[],
	texts: readonly string[],
	eligible: (e: T) => boolean = () => true,
): number {
	const flats = texts.map(flat);
	const exact = echoes.findIndex((e) => eligible(e) && flats.some((t) => t !== "" && t === flat(e.text ?? "")));
	if (exact >= 0) return exact;
	return echoes.findIndex((e) => eligible(e) && texts.some((t) => echoMatches(e.text ?? "", t)));
}

function findPendingInputEcho(
	echoes: readonly UserEcho[],
	texts: readonly string[],
	submittedAt: number | undefined,
	queue: OmpQueue,
): number {
	const eligible = (e: UserEcho) => !e.delivered && e.deliveryPhase !== "waking" &&
		(submittedAt === undefined || submittedAt >= (e.dispatchedAt ?? Date.parse(e.ts)));
	const first = findEchoIndex(echoes, texts, eligible);
	// A steer can pass an older identical follow-up that OMP still lists.
	if (first >= 0 && echoes[first].held && !echoes[first].steer) {
		const text = flat(echoes[first].text ?? "");
		if (texts.some((t) => flat(t) === text) && queue.followUp.some((t) => flat(t) === text)) {
			const steer = echoes.findIndex((e) => e.steer && eligible(e) && flat(e.text ?? "") === text);
			if (steer >= 0) return steer;
		}
	}
	return first;
}

/**
 * Match each new history entry at most once. A queued message keeps its original
 * OMP submission timestamp, even if the outer entry was appended much later.
 * Old rows first seen on a refresh must not acknowledge a newer identical send.
 */
function reconcileEchoes(live: SessionLive, items: TranscriptItem[], alreadyFresh = false): Partial<SessionLive> {
	if (!live.pendingUserEchoes.length || !items.length) return {};
	const known = alreadyFresh ? undefined : new Set(live.items.map((item) => item.id));
	let pending = live.pendingUserEchoes;
	let receipts = live.inputReceipts;
	let confirmedIds = live.confirmedInputIds;
	for (const item of items) {
		if (item.kind !== "user" || item.hidden || known?.has(item.id) || confirmedIds?.includes(item.id)) continue;
		known?.add(item.id);
		const raw = item.text ?? "";
		const shown = isSideChatPrompt(raw) ? sideChatPromptToDisplay(raw) : raw;
		const submittedAt = item.userSubmittedAt;
		const texts = shown === raw ? [raw] : [raw, shown];
		const confirmed = submittedAt === undefined ? -1 : findEchoIndex(pending, texts, (e) => e.deliveredAt === submittedAt);
		const legacy = confirmed >= 0 ? -1 : findEchoIndex(pending, texts, (e) =>
			!!e.delivered && (e.deliveredAt === undefined || submittedAt === undefined));
		const i = confirmed >= 0 ? confirmed : legacy >= 0 ? legacy : findPendingInputEcho(pending, texts, submittedAt, live.ompQueue);
		if (i < 0) continue;
		confirmedIds = [...(confirmedIds ?? []).slice(-31), item.id];
		if (!pending[i].delivered && submittedAt !== undefined) {
			receipts = [...(receipts ?? []).slice(-31), { text: raw, submittedAt }];
		}
		pending = [...pending.slice(0, i), ...pending.slice(i + 1)];
		if (pending.length === 0) break;
	}
	return pending === live.pendingUserEchoes ? {} : {
		pendingUserEchoes: pending, inputReceipts: receipts, confirmedInputIds: confirmedIds,
	};
}

/** Apply persistence evidence from a page without changing the reader's window. */
export function reconcilePagedEchoes(
	sessionId: string,
	live: SessionLive,
	items: TranscriptItem[],
	afterResident = false,
): Partial<SessionLive> {
	if (!live.pendingUserEchoes.length || !items.length) return {};
	const side = useSessions.getState().sessions[sessionId]?.kind === "side";
	const confirmation = echoConfirmationItems(sessionId, side && afterResident ? [...live.items, ...items] : items,
		live.sideChatInheritedIds);
	return reconcileEchoes(live, confirmation);
}

const hasSubmissionClock = (value: number | undefined): value is number =>
	value !== undefined && Number.isSafeInteger(value) && value > 0;

/** The sparse index can confirm an already delivered input whose full row is
 * outside the reader. Only unambiguous original submission clocks are identity;
 * the preview may omit image markers, quoted text, or the end of the prompt. */
export function reconcileIndexedEchoes(
	sessionId: string,
	live: SessionLive,
	items: readonly TranscriptItem[],
	window: HistoryWindow | undefined,
	fullEvidence: Partial<SessionLive> = {},
): Partial<SessionLive> {
	if (!window || !isPartialHistoryWindow(window) || window.statsPending || !window.statsItems.length) return fullEvidence;
	const echoes = fullEvidence.pendingUserEchoes ?? live.pendingUserEchoes;
	if (!echoes.some((e) => e.delivered && hasSubmissionClock(e.deliveredAt))) return fullEvidence;
	// The whole-session index can include fork-inherited user rows.
	if (live.sideChatInheritedIds || useSessions.getState().sessions[sessionId]?.kind === "side") return fullEvidence;
	const clocks = new Map<number, string | null>();
	for (const echo of echoes) {
		const at = echo.deliveredAt;
		if (echo.delivered && hasSubmissionClock(at)) {
			clocks.set(at, clocks.has(at) ? null : echo.id);
		}
	}
	const matches = new Map<number, TranscriptStatItem | null>();
	for (const stat of window.statsItems) {
		const at = stat.userSubmittedAt;
		if (stat.kind === "user" && at !== undefined && clocks.get(at)) {
			matches.set(at, matches.has(at) ? null : stat);
		}
	}
	let confirmedIds = fullEvidence.confirmedInputIds ?? live.confirmedInputIds;
	const settled = new Set<string>();
	for (const [at, stat] of matches) {
		if (!stat || stat.tracePreview === undefined || confirmedIds?.includes(stat.id) ||
			items.some((item) => item.id === stat.id)) continue;
		const id = clocks.get(at);
		if (id) {
			settled.add(id);
			confirmedIds = [...(confirmedIds ?? []).slice(-31), stat.id];
		}
	}
	return settled.size === 0 ? fullEvidence : {
		...fullEvidence,
		pendingUserEchoes: echoes.filter((echo) => !settled.has(echo.id)),
		confirmedInputIds: confirmedIds,
	};
}

const queueTexts = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Parse omp's `{steering, followUp}` queue snapshot (queue_update / get_state). */
export const ompQueueFrom = (v: unknown): OmpQueue => {
	const o = asFrame(v);
	return { steering: queueTexts(o.steering), followUp: queueTexts(o.followUp) };
};

/** A compaction or handoff is running: no model request starts until it ends. */
export const isFlowBusy = (live: Pick<SessionLive, "flowNotices" | "state">): boolean =>
	live.flowNotices.some((n) => n.status === "running") || live.state?.isCompacting === true;

/**
 * Ids of optimistic user bubbles that are queued, i.e. not yet part of any
 * model request. An echo is queued while omp still lists its text in its
 * steering/follow-up queue (`queue_update`), or when it was sent while the
 * session was busy (`held`) and omp has not delivered it yet (`delivered` is
 * set by the user `message_start/end` frame). Confirmed echoes leave
 * `pendingUserEchoes` entirely (reconcileEchoes), so "sent" = not in the set.
 */
export function queuedEchoIds(
	live: Pick<SessionLive, "pendingUserEchoes" | "ompQueue">,
): Set<string> {
	const ids = new Set(queuedEchoSlots(live).keys());
	for (const echo of live.pendingUserEchoes) {
		if (echo.held && !echo.delivered) ids.add(echo.id);
	}
	return ids;
}

/** Plain text of a `message_*` frame's user message. */
function userMessageText(msg: Frame): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.map((p) => (asFrame(p).type === "text" ? str(asFrame(p).text) : ""))
		.filter(Boolean)
		.join("\n");
}

/** Text a delivered user input is matched on: the user message text, or the
 * typed `/skill:x args` prompt of a custom skill-prompt message (whose
 * content is the skill body, not what the user typed). `null` = not a user
 * input frame. */
function deliveredInputText(msg: Frame): string | null {
	if (msg.role === "user") return userMessageText(msg);
	if (msg.role === "custom") {
		const prompt = asFrame(msg.details).prompt;
		if (typeof prompt === "string" && prompt !== "") return prompt;
	}
	return null;
}

function rememberSteerDelivery(
	previous: SessionLive["steerDeliveryTimes"],
	submittedAt: number | undefined,
	startedAt: number,
) {
	if (submittedAt === undefined) return previous;
	const recent = new Map(previous);
	recent.delete(submittedAt);
	recent.set(submittedAt, startedAt);
	if (recent.size > 32) {
		const oldest = recent.keys().next().value;
		if (oldest !== undefined) recent.delete(oldest);
	}
	return recent;
}

/** One user/skill message has two boundaries but consumes only one queued echo. */
function deliverInput(sessionId: string, live: SessionLive, frame: Frame, text: string): SessionLive {
	const stamp = asFrame(frame.message).timestamp;
	const submittedAt = typeof stamp === "number" ? stamp : undefined;
	const key = str(frame.messageId) || `input:${submittedAt ?? ""}:${text}`;
	const started = live.startedInputMessages ?? [];
	const seenStart = started.includes(key);
	const startedInputMessages = frame.type === "message_start"
		? seenStart ? started : [...started, key]
		: seenStart ? started.filter((id) => id !== key) : started;
	if (seenStart) return { ...live, startedInputMessages };

	const receipts = live.inputReceipts ?? [];
	const receipt = submittedAt === undefined ? -1 : findEchoIndex(receipts, [text], (r) => r.submittedAt === submittedAt);
	if (receipt >= 0) {
		return { ...live, startedInputMessages, inputReceipts: receipts.filter((_, i) => i !== receipt) };
	}

	const echoes = live.pendingUserEchoes;
	const startedAt = Date.now();
	const i = findPendingInputEcho(echoes, [text], submittedAt, live.ompQueue);
	if (i < 0) return { ...live, startedInputMessages };
	const next = {
		...live,
		startedInputMessages,
		steerDeliveryTimes: echoes[i]?.steer
			? rememberSteerDelivery(live.steerDeliveryTimes, submittedAt, startedAt)
			: live.steerDeliveryTimes,
		pendingUserEchoes: echoes.map((e, j) =>
			j === i ? {
				...e, delivered: true, deliveredAt: submittedAt, deliveryPhase: undefined,
				...(e.steer && {
					steerStartedAt: startedAt,
					steerRequestCount: live.streamingMessage ? undefined : live.liveRequests.length,
				}),
			} : e),
	};
	return { ...next, ...reconcileIndexedEchoes(sessionId, next, next.items, next.historyWindow) };
}

/** The terminal `agent_end` ended because the user stopped the turn. */
function agentEndAborted(frame: Frame): boolean {
	if (frame.aborted === true) return true;
	if (!Array.isArray(frame.messages)) return false;
	for (let i = frame.messages.length - 1; i >= 0; i--) {
		const m = asFrame(frame.messages[i]);
		if (m.role === "assistant") return m.stopReason === "aborted";
	}
	return false;
}

/** Held, undelivered echoes omp no longer lists in its queue. */
function unlistedHeldEchoes(echoes: UserEcho[], queue: OmpQueue): UserEcho[] {
	const slots = queuedEchoSlots({ pendingUserEchoes: echoes, ompQueue: queue });
	return echoes.filter((echo) => echo.held && !echo.delivered && !slots.has(echo.id));
}

function dropUnlistedHeldEchoes(echoes: UserEcho[], queue: OmpQueue): UserEcho[] {
	const drop = new Set(unlistedHeldEchoes(echoes, queue).map((e) => e.id));
	return drop.size ? echoes.filter((e) => !drop.has(e.id)) : echoes;
}

/** Id of the last transcript item: where a new local row is anchored. */
export const lastItemId = (live: Pick<SessionLive, "items">): string | null =>
	live.items[live.items.length - 1]?.id ?? null;

/**
 * omp handled `/command` itself (command_output / not agent-invoked / error)
 * and never writes it to the transcript, so its echo would wait for a user
 * item forever. Move the latest matching echo out of `pendingUserEchoes` into
 * `localEchoes`: it stays in the thread at its anchor and is persisted.
 */
export function moveLocalEcho(live: SessionLive, command: string | null | undefined): SessionLive {
	if (!command) return live;
	const prefix = `/${command}`;
	let idx = -1;
	live.pendingUserEchoes.forEach((e, i) => {
		const t = (e.text ?? "").trimStart();
		if (t === prefix || t.startsWith(`${prefix} `)) idx = i;
	});
	if (idx < 0) return live;
	const { held: _held, delivered: _delivered, steer: _steer, ...echo } = live.pendingUserEchoes[idx];
	return {
		...live,
		pendingUserEchoes: live.pendingUserEchoes.filter((_, i) => i !== idx),
		localEchoes: [...(live.localEchoes ?? []), echo].slice(-50),
	};
}

/** Move the turn's retry rows into the persisted history (one entry per turn). */
export function archiveRetry(live: SessionLive, now: number): Partial<SessionLive> {
	const notices = live.retryNotices;
	if (!notices || notices.length === 0) return {};
	const episode: RetryEpisode = {
		id: `rt-${now}-${nextOutputId++}`,
		endedAt: now,
		notices,
		...(live.retryFallback ? { fallback: live.retryFallback } : {}),
	};
	return {
		retryNotices: [],
		retryFallback: undefined,
		retryHistory: [...(live.retryHistory ?? []), episode].slice(-MAX_RETRY_EPISODES),
	};
}

/** Add a switch notice when `next` differs from the cached state's model. */
export function noteModelSwitch(live: SessionLive, next: unknown): SessionLive {
	const to = resolveCurrentModel(next).value;
	const from = resolveCurrentModel(live.state?.model).value;
	if (!to || !from || to === from || live.items.length === 0) return live;
	const anchorId = live.items[live.items.length - 1].id;
	const notices = live.modelNotices ?? [];
	const last = notices[notices.length - 1];
	if (last && last.model === to && last.anchorId === anchorId) return live;
	return {
		...live,
		modelNotices: [
			...notices,
			{ id: nextOutputId++, model: to, anchorId, ts: Date.now(), pending: live.streaming || undefined },
		].slice(-20),
	};
}

// A model change keeps the last token count as an estimate until get_state
// refreshes it, but must not carry the previous model's capacity or percentage.
function usageAfterModelUpdate(previous: Record<string, unknown>, next: unknown): unknown {
	const key = modelLabel(next);
	const window = asFrame(next).contextWindow;
	if (!key || (key === modelLabel(previous.model) && (window === undefined || window === asFrame(previous.model).contextWindow))) {
		return previous.contextUsage;
	}
	const tokens = asFrame(previous.contextUsage).tokens;
	return typeof tokens === "number" ? { tokens } : undefined;
}

function clearCompactedContext(live: SessionLive): SessionLive {
	return live.state?.contextUsage == null ? live : { ...live, state: { ...live.state, contextUsage: undefined } };
}

function clearCompacting(live: SessionLive): SessionLive {
	return live.state?.isCompacting === true ? { ...live, state: { ...live.state, isCompacting: false } } : live;
}

/** A departed host cannot deliver the terminal frame of an automatic flow. */
function closeProcessFlow(live: SessionLive): SessionLive {
	const next = clearCompacting(live);
	const running = live.flowNotices.find((n) => !n.manual && n.status === "running");
	return running ? finishFlowNotice(next, running.id, {
		status: "error", detail: tNow("chat.flow.processDisconnected"),
	}, Date.now()) : next;
}

/** Add a running compaction/handoff divider anchored after the last transcript item. */
export function beginFlowNotice(
	live: SessionLive,
	kind: FlowNoticeKind,
	id: number,
	now: number,
	meta?: FlowNoticeBeginMeta,
): SessionLive {
	const instructions = meta?.instructions?.trim() || undefined;
	const modelLabel = meta?.modelLabel?.trim() || undefined;
	const notice: FlowNotice = {
		id,
		kind,
		status: "running",
		startedAt: now,
		anchorId: live.items[live.items.length - 1]?.id ?? null,
		...(meta?.manual ? { manual: true } : {}),
		...(instructions ? { instructions } : {}),
		...(modelLabel ? { modelLabel } : {}),
		...(meta?.tokensBefore !== undefined ? { tokensBefore: meta.tokensBefore } : {}),
	};
	return { ...live, flowNotices: [...live.flowNotices, notice].slice(-20) };
}

/** Settle a divider in place; a missing id is ignored. */
export function finishFlowNotice(
	live: SessionLive,
	id: number,
	patch: FlowNoticeFinishPatch,
	now: number,
): SessionLive {
	if (!live.flowNotices.some((n) => n.id === id)) return live;
	return {
		...live,
		flowNotices: live.flowNotices.map((n) => {
			if (n.id !== id) return n;
			const elapsedMs = patch.elapsedMs ?? Math.max(0, now - n.startedAt);
			return { ...n, ...patch, endedAt: now, elapsedMs };
		}),
	};
}

/** One finished model request from an assistant `message_end` message. */
function liveRequestFromMessage(
	msg: AgentMessage,
	fallbackTs: number,
	existing: LiveRequest[],
	thinkingMs?: number,
): LiveRequest {
	const content = normalizeThinkContent(
		Array.isArray(msg.content) ? msg.content : [],
	);
	const toolCallIds: string[] = [];
	const parts: LiveRequestPart[] = [];
	let hasText = false;
	let thinkingTimed = false;
	for (const part of content) {
		const o = asFrame(part);
		if (o.type === "tool_use" || o.type === "toolCall") {
			const id = str(o.id);
			if (id) {
				toolCallIds.push(id);
				parts.push({ kind: "tool", id });
			}
		} else if (o.type === "thinking" || o.type === "thought") {
			const text = str(o.thinking ?? o.text);
			if (!text) continue;
			if (o.narration === true) {
				if (text.trim()) parts.push({ kind: "narration", text });
			} else {
				// The store tracks one thinking span per request: it belongs to
				// the first thinking part.
				parts.push({
					kind: "thinking",
					text,
					durationMs: thinkingTimed ? undefined : thinkingMs,
				});
				thinkingTimed = true;
			}
		} else if (o.type === "text" && typeof o.text === "string" && o.text.length > 0) {
			if (o.narration !== true) hasText = true;
			if (o.text.trim()) {
				parts.push({
					kind: o.narration === true ? "narration" : "text",
					text: o.text,
				});
			}
		}
	}
	// Prefer the provider's response id; fall back to the message id and
	// finally to a stable per-turn sequence number.
	const id =
		str(msg.responseId) ||
		str(msg.id) ||
		`req-${existing.length + 1}`;
	const completedAt = typeof msg.completedAt === "number" && Number.isFinite(msg.completedAt)
		? msg.completedAt : undefined;
	const timestamp = typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)
		? msg.timestamp : undefined;
	return {
		id,
		toolCallIds,
		hasText,
		parts,
		sourceTiming: completedAt !== undefined || timestamp !== undefined
			? { completedAt, timestamp } : undefined,
		stat: requestStatFromMessage(
			msg as unknown as Record<string, unknown>,
			fallbackTs,
		),
	};
}

/** Dialog methods that wait for a host answer (mirrors the Rust side). */
const INTERACTIVE_METHODS = new Set(["select", "confirm", "input", "editor", "form"]);

function requestId(req: unknown): string {
	return str(asFrame(req).id);
}

/** The store knows when this turn started (its own start frame, or the
 * get_state reattach approximation) and the turn has ended: later activity
 * frames are out-of-order replays of the settled turn, so they must not reopen
 * its live rows (the wake-up / next user turn would replay them). */
const turnSettled = (live: SessionLive): boolean =>
	!live.streaming && live.turnStartedAt != null;

const EMPTY_STREAMING_CONTENT: unknown[] = [];
const normalizedStreamingContentCache = new WeakMap<AgentMessage, unknown[]>();

/**
 * Return streaming-normalized content for an in-flight assistant message,
 * reusing the result already computed by `reduce()` for the same snapshot.
 */
export function normalizedStreamingContent(msg: AgentMessage | null): unknown[] {
	if (!msg || !Array.isArray(msg.content)) return EMPTY_STREAMING_CONTENT;
	const cached = normalizedStreamingContentCache.get(msg);
	if (cached !== undefined) return cached;
	const normalized = normalizeThinkContent(msg.content, { streaming: true });
	normalizedStreamingContentCache.set(msg, normalized);
	return normalized;
}

// Keep committed snapshots on the same per-session state as get_state. The
// tool map is turn-scoped and gets cleared at settlement and on reattach.
function withTodoPhases(live: SessionLive, todoPhases: TodoPhases | undefined): SessionLive {
	return todoPhases ? { ...live, state: { ...live.state, todoPhases } } : live;
}

function reduce(
	live: SessionLive,
	frame: Frame,
	sessionId: string,
): SessionLive {
	if (live.processExited) return live;
	switch (frame.type) {
		case "agent_start":
		case "turn_start":
			return {
				...live,
				streaming: true,
				interruption: live.streaming ? live.interruption : undefined,
				exitIntent: live.streaming ? live.exitIntent : undefined,
				thinkingStartedAt: null,
				thinkingEndedAt: null,
			};
		case "message_update": {
			const msg = asFrame(frame.message) as AgentMessage;
			// Only assistant messages stream; a `user` echo (or toolResult with
			// role "user") must not occupy streamingMessage — it would render as
			// an assistant bubble and then vanish on message_end.
			if (msg.role && msg.role !== "assistant") return live;
			if (turnSettled(live)) return live;
			const ts =
				typeof frame.timestamp === "number"
					? frame.timestamp
					: typeof msg.timestamp === "number"
						? msg.timestamp
						: Date.now();
			let thinkingStartedAt = live.thinkingStartedAt ?? null;
			let thinkingEndedAt = live.thinkingEndedAt ?? null;
			const content = normalizedStreamingContent(msg);
			const hasThinking = content.some((p) => {
				const o = asFrame(p);
				return (o.type === "thinking" || o.type === "thought") && o.narration !== true;
			});
			const hasText = content.some((p) => {
				const o = asFrame(p);
				return (
					o.type === "text" &&
					typeof o.text === "string" &&
					o.text.length > 0
				);
			});
			if (hasThinking && !thinkingStartedAt) {
				thinkingStartedAt = ts;
			}
			if (hasText && thinkingStartedAt && !thinkingEndedAt) {
				thinkingEndedAt = ts;
			}
			return {
				...live,
				streamingMessage: msg,
				thinkingStartedAt,
				thinkingEndedAt,
			};
		}
		case "message_end": {
			const ts =
				typeof frame.timestamp === "number" ? frame.timestamp : Date.now();
			// The completed message carries the real per-request metrics
			// (duration / ttft / usage / completedAt).
			const ended = asFrame(frame.message) as AgentMessage;
			if (ended.role === "custom" && ended.customType === "async-result") {
				const jobs = asFrame(ended.details).jobs;
				if (!Array.isArray(jobs)) return live;
				const receivedAt = ended.timestamp ?? ts;
				let subagents = live.subagents;
				for (const job of jobs) {
					const row = asFrame(job);
					if (row.type !== "task") continue;
					const id = str(row.agentId) || str(row.jobId);
					const status = row.status === "cancelled" ? "aborted" : subStatus(row.status, "pending");
					if (!id || !isTerminalSubagentStatus(status)) continue;
					const previous = subagents[id];
					if (previous?.lastUpdate !== undefined && previous.lastUpdate > receivedAt && !isTerminalSubagentStatus(previous.status)) continue;
					if (previous?.asyncResultAt !== undefined && previous.asyncResultAt >= receivedAt) continue;
					if (subagents === live.subagents) subagents = { ...subagents };
					subagents[id] = {
						...previous,
						label: previous?.label ?? (str(row.label) || id),
						status,
						progress: previous?.status === status ? previous.progress : undefined,
						lastUpdate: receivedAt,
						asyncResultAt: receivedAt,
					};
				}
				return subagents === live.subagents ? live : { ...live, subagents };
			}
			const isAssistant = !ended.role || ended.role === "assistant";
			const deliveredText = deliveredInputText(ended as Frame);
			if (deliveredText !== null) {
				return deliverInput(sessionId, live, frame, deliveredText);
			}
			if (turnSettled(live)) return live;
			// Skip ends for messages we never tracked (e.g. user echoes).
			if (!isAssistant) return live;
			const thinkingEndedAt =
				live.thinkingStartedAt && !live.thinkingEndedAt
					? ts
					: live.thinkingEndedAt;
			const msgId =
				str(frame.messageId) ||
				(typeof live.streamingMessage?.id === "string"
					? live.streamingMessage.id
					: "");
			let thinkingDurations = live.thinkingDurations;
			if (msgId && live.thinkingStartedAt && thinkingEndedAt) {
				thinkingDurations = { ...thinkingDurations };
				thinkingDurations[msgId] = {
					startedAt: live.thinkingStartedAt,
					endedAt: thinkingEndedAt,
				};
			}
			// Record the finished model request even when we never saw its
			// streaming snapshot (no message_update for this message).
			const request = liveRequestFromMessage(
				ended,
				ts,
				live.liveRequests,
				live.thinkingStartedAt && thinkingEndedAt
					? thinkingEndedAt - live.thinkingStartedAt
					: undefined,
			);
			return {
				...live,
				streamingMessage: null,
				thinkingEndedAt,
				thinkingDurations,
				liveRequests: [...live.liveRequests, request],
			};
		}
		case "tool_execution_start": {
			const id = str(frame.toolCallId);
			if (!id) return live;
			if (turnSettled(live)) return live;
			const startTs =
				typeof frame.timestamp === "number" ? frame.timestamp : Date.now();
			return {
				...live,
				tools: {
					...live.tools,
					[id]: {
						toolCallId: id,
						toolName: str(frame.toolName),
						args: frame.args,
						argsOmitted: frame.argsOmitted === true,
						intent: typeof frame.intent === "string" ? frame.intent : null,
						status: "running",
						text: "",
						details: null,
						startedAt: startTs,
					},
				},
			};
		}
		case "tool_execution_update": {
			const id = str(frame.toolCallId);
			const tool = live.tools[id];
			if (!tool) return live;
			const partial = asFrame(frame.partialResult);
			return {
				...live,
				tools: {
					...live.tools,
					[id]: {
						...tool,
						detailRevision: (tool.detailRevision ?? 0) + 1,
						text: resultText(partial),
						// TaskToolDetails arrive here (progress/results), keep them.
						details: partial.details ?? tool.details,
						images: toolOutputImages(partial.content) ?? tool.images,
						bodyOmitted: partial.bodyOmitted === true,
						argsOmitted: typeof partial.argsOmitted === "boolean" ? partial.argsOmitted : tool.argsOmitted,
						textChars: typeof partial.textChars === "number" ? partial.textChars : undefined,
						diffAdds: typeof partial.diffAdds === "number" ? partial.diffAdds : undefined,
						diffDels: typeof partial.diffDels === "number" ? partial.diffDels : undefined,
						imageCount: typeof partial.imageCount === "number" ? partial.imageCount : undefined,
					},
				},
			};
		}
		case "tool_execution_end": {
			const id = str(frame.toolCallId);
			const tool = live.tools[id];
			const result = asFrame(frame.result);
			if ((tool?.toolName ?? frame.toolName) === "todo" && !turnSettled(live) &&
				frame.isError !== true && result.isError !== true) {
				// Reattach may miss the corresponding tool_execution_start.
				live = withTodoPhases(live, todoResultPhases(result.details));
			}
			if (!tool) return live;
			const endTs =
				typeof frame.timestamp === "number" ? frame.timestamp : Date.now();
			const completed: LiveTool = {
				...tool,
				detailRevision: (tool.detailRevision ?? 0) + 1,
				status: frame.isError === true ? "error" : "done",
				text: resultText(result) || tool.text,
				details: result.details ?? null,
				images: toolOutputImages(result.content) ?? tool.images,
				argsOmitted: typeof result.argsOmitted === "boolean" ? result.argsOmitted : tool.argsOmitted,
				bodyOmitted: result.bodyOmitted === true,
				textChars: typeof result.textChars === "number" ? result.textChars : tool.textChars,
				diffAdds: typeof result.diffAdds === "number" ? result.diffAdds : tool.diffAdds,
				diffDels: typeof result.diffDels === "number" ? result.diffDels : tool.diffDels,
				imageCount: typeof result.imageCount === "number" ? result.imageCount : tool.imageCount,
				endedAt: endTs,
			};
			if (!["ask", "task", "agent", "vecway_automation"].includes(tool.toolName)) {
				const details = asFrame(completed.details);
				const diff = typeof details.diff === "string" ? details.diff : "";
				let adds = 0;
				let dels = 0;
				for (const line of diff.split("\n")) {
					if (line.startsWith("+") && !line.startsWith("+++")) adds++;
					if (line.startsWith("-") && !line.startsWith("---")) dels++;
				}
				completed.textChars = typeof result.textChars === "number" ? result.textChars : completed.text.length || tool.textChars;
				completed.diffAdds = typeof result.diffAdds === "number" ? result.diffAdds : diff ? adds : tool.diffAdds;
				completed.diffDels = typeof result.diffDels === "number" ? result.diffDels : diff ? dels : tool.diffDels;
				completed.imageCount = typeof result.imageCount === "number" ? result.imageCount : completed.images?.length ?? tool.imageCount ?? 0;
				completed.bodyOmitted = result.bodyOmitted === true || Boolean(completed.textChars || diff || completed.diffAdds || completed.diffDels || completed.imageCount);
				completed.text = "";
				completed.images = undefined;
				const { diff: _diff, ...summary } = details;
				completed.details = summary;
			}
			return {
				...live,
				tools: {
					...live.tools,
					[id]: completed,
				},
			};
		}
		case "turn_end": {
			const ts =
				typeof frame.timestamp === "number" ? frame.timestamp : Date.now();
			const thinkingEndedAt =
				live.thinkingStartedAt && !live.thinkingEndedAt
					? ts
					: live.thinkingEndedAt;
			// Tool results are persisted to the transcript; live tool map clears
			// on the next turn_start implicitly via tool_execution ids.
			// `turn_end` carries no terminal flag (only `agent_end` does): it
			// never ends the run.
			return { ...live, thinkingEndedAt };
		}
		case "session_settled":
		case "agent_end": {
			if (frame.isTerminal === false) {
				// Finished turn that only a background-job result can resume:
				// the agent is idle (omp reports idle), so stop the turn spinner
				// and drop the turn's live rows (requests, tools, retries) like a
				// terminal end: the wake-up / next user turn must not replay them.
				// Running detached children stay observable through
				// `live.subagents` (lifecycle / progress frames), not the tool map.
				if (frame.awaitingAsyncWork !== true) {
					return live.streaming && !live.continuingTurnClock
						? { ...live, continuingTurnClock: true }
						: live;
				}
				return {
					...live,
					streaming: false,
					pendingUi: [],
					streamingMessage: null,
					tools: {},
					liveRequests: [],
					thinkingDurations: {},
					...archiveRetry(live, typeof frame.timestamp === "number" ? frame.timestamp : Date.now()),
				};
			}
			// An aborted turn never delivers the held inputs omp no longer
			// lists (it withdrew them): their bubbles would read "queued" forever.
			const pendingUserEchoes = agentEndAborted(frame)
				? dropUnlistedHeldEchoes(live.pendingUserEchoes, live.ompQueue)
				: live.pendingUserEchoes;
			return {
				...live,
				exitIntent: undefined,
				pendingUserEchoes,
				streaming: false,
				pendingUi: [],
				streamingMessage: null,
				tools: {},
				liveRequests: [],
				thinkingDurations: {},
				// Turn finished: collapse its retry rows into a history entry.
				...archiveRetry(live, typeof frame.timestamp === "number" ? frame.timestamp : Date.now()),
			};
		}
		case "auto_compaction_start": {
			if (live.flowNotices.some((n) => n.status === "running")) return live;
			const kind = str(frame.action) === "handoff" ? "handoff" : "compaction";
			return beginFlowNotice(live, kind, nextOutputId++, Date.now());
		}
		case "auto_compaction_end": {
			live = clearCompacting(live);
			const error = str(frame.errorMessage);
			const successful = frame.skipped !== true && frame.aborted !== true && !error && frame.result != null;
			const next = successful ? clearCompactedContext(live) : live;
			const running = [...live.flowNotices].reverse().find((n) => n.status === "running");
			if (!running || running.manual) return next;
			const now = Date.now();
			if (frame.skipped === true || (running.kind === "compaction" &&
				(frame.aborted === true || isCompactionCancellation(error)))) {
				return { ...live, flowNotices: live.flowNotices.filter((n) => n.id !== running.id) };
			}
			if (frame.aborted === true || error) {
				return finishFlowNotice(
					live,
					running.id,
					{ status: "error", detail: error || tNow("shell.cancelled") },
					now,
				);
			}
			const before = asFrame(frame.result).tokensBefore;
			return finishFlowNotice(
				next,
				running.id,
				{ status: "done", ...(typeof before === "number" ? { tokensBefore: before } : {}) },
				now,
			);
		}
		case "queue_update":
			return { ...live, ompQueue: ompQueueFrom(frame) };
		case "message_start": {
			// A user input entering the conversation = a held echo got delivered.
			const msg = asFrame(frame.message);
			const text = deliveredInputText(msg);
			if (text === null) return live;
			return deliverInput(sessionId, live, frame, text);
		}
		case "extension_ui_request": {
			const method = str(frame.method);
			if (method === "cancel") {
				const target = str(frame.targetId) || str(frame.id);
				return {
					...live,
					pendingUi: live.pendingUi.filter(
						(r) => requestId(r.request) !== target,
					),
				};
			}
			if (method === "setStatus" && str(frame.statusKey) === PLAN_STATUS_KEY) {
				const plan = parsePlanStatus(frame.statusText);
				return plan ? { ...live, plan } : live;
			}
			if (method === "setStatus" && str(frame.statusKey) === AUTOMATION_STATUS_KEY) {
				const automationState = parseAutomationSessionState(frame.statusText);
				if (!automationState) return live;
				const latest = automationState.drafts[automationState.drafts.length - 1];
				return { ...live, automationState, automationDraft: latest };
			}
			if (method === "setStatus" && handleSpaceStatusFrame(sessionId, str(frame.statusKey), frame.statusText)) {
				return live;
			}
			if (!INTERACTIVE_METHODS.has(method)) return live;
			return {
				...live,
				pendingUi: [
					...live.pendingUi,
					{
						sessionId,
						request: frame,
						receivedAt: new Date().toISOString(),
					},
				],
			};
		}
		case "available_commands_update": {
			const commands = normalizeCommands(frame.commands);
			return commands === live.commands ? live : { ...live, commands };
		}
		case "auto_retry_start":
		case "auto_retry_end":
		case "retry_fallback_applied":
		case "retry_fallback_succeeded": {
			const n = retryNoticeFromFrame(frame);
			if (!n) return live;
			const notices = live.retryNotices ?? [];
			// OMP confirms the fallback first, then closes the retry saga with the
			// same success. Keep a single recovery entry with the precise outcome.
			if (frame.type === "auto_retry_end" && frame.success === true &&
				notices[notices.length - 1]?.kind === "fallback_ok") {
				return { ...live, ...archiveRetry(live, n.ts) };
			}
			// The retry saga's end closes this episode even when a local
			// continuation failed before it could emit another agent_end.
			const next: SessionLive = {
				...live,
				retryNotices: [
					...notices,
					{ ...n, id: nextOutputId++, anchor: live.liveRequests.length },
				].slice(-20),
			};
			if (frame.type === "auto_retry_end" ||
				(frame.type === "retry_fallback_succeeded" && !notices.some((notice) => notice.kind === "retry"))) {
				return { ...next, ...archiveRetry(next, n.ts) };
			}
			if (frame.type !== "retry_fallback_applied") return next;
			const to = modelLabel(frame.to);
			// Original model: from the event, else the session state at fallback time.
			const from = modelLabel(frame.from) || resolveCurrentModel(live.state?.model).value;
			if (!from || !to) return next;
			const thinking = typeof live.state?.thinkingLevel === "string" ? live.state.thinkingLevel : undefined;
			return {
				...next,
				retryFallback: {
					id: `fb-${Date.now()}-${nextOutputId++}`,
					from,
					to,
					...(thinking ? { thinking } : {}),
				},
			};
		}
		case "command_output": {
			// Slash commands executed by omp emit their text here instead of as a
			// normal message. Surface it as an ephemeral block in the thread.
			const text = str(frame.text);
			if (!text.trim()) return live;
			return moveLocalEcho(
				{
					...live,
					commandOutputs: [
						...live.commandOutputs,
						{
							id: nextOutputId++,
							command: live.pendingCommand ?? undefined,
							text,
							ts: Date.now(),
							kind: "omp",
							anchorId: lastItemId(live),
						} satisfies CommandOutputEntry,
					].slice(-50),
				},
				live.pendingCommand,
			);
		}
		case "config_update": {
			// `{model?, thinkingLevel?}` — refresh the cached get_state fields.
			const state = { ...(live.state ?? {}) };
			if ("model" in frame && frame.model !== undefined) {
				state.contextUsage = usageAfterModelUpdate(state, frame.model);
				state.model = frame.model;
			}
			if (typeof frame.thinkingLevel === "string")
				state.thinkingLevel = frame.thinkingLevel;
			return { ...live, state };
		}
		case "session_info_update": {
			// `{title?, sessionId?}` from e.g. `set_session_name`.
			const sessionName =
				str(frame.sessionName) || str(frame.title) || undefined;
			if (!sessionName || !live.state) return live;
			return { ...live, state: { ...live.state, sessionName } };
		}
		case "todo_auto_clear":
			return withTodoPhases(live, []);
		case "todo_updated":
			return withTodoPhases(live, asTodoPhases(frame.phases));
		case "goal_updated": {
			// `{goal, state}` — `state` is the same GoalModeState get_state.goal
			// carries (it is null after a drop); refresh the cached snapshot.
			const goal =
				"state" in frame ? frame.state : (frame.goal ?? null);
			return {
				...live,
				state: { ...(live.state ?? {}), goal: goal ?? null },
			};
		}
		case "prompt_result": {
			// A prompt completes independently of the session's current run.
			// Local commands, rejected queued prompts, or an older run's result
			// may arrive while another reply streams; agent_end owns settlement.
			const pendingCommand = live.pendingCommand ?? null;
			if (/already processing/i.test(str(frame.error))) {
				return { ...live, streaming: true, pendingCommand: null };
			}
			if (
				pendingCommand &&
				frame.status === "error" &&
				str(frame.error).trim()
			) {
				return moveLocalEcho(
					{
						...live,
						pendingCommand: null,
						commandOutputs: [
							...live.commandOutputs,
							{
								id: nextOutputId++,
								command: pendingCommand,
								text: str(frame.error),
								ts: Date.now(),
								kind: "omp",
								anchorId: lastItemId(live),
							} satisfies CommandOutputEntry,
						].slice(-50),
					},
					pendingCommand,
				);
			}
			const completed = { ...live, pendingCommand: null };
			return frame.agentInvoked === false ? moveLocalEcho(completed, pendingCommand) : completed;
		}
		case "error": {
			// Transport/process errors (e.g. socket closed) must not leave a turn stuck.
			return {
				...live,
				streaming: false,
				pendingUi: [],
				streamingMessage: null,
				tools: {},
				liveRequests: [],
				thinkingDurations: {},
				...archiveRetry(live, Date.now()),
			};
		}
		case "subagent_lifecycle": {
			// Frame: {type, payload:{id, agent, agentSource, description?, status,
			// sessionFile?, parentToolCallId?, index, detached?}}; "started" = running.
			// Finished agents are kept client-side: omp's get_subagents snapshot
			// drops terminal entries.
			const p = asFrame(frame.payload) as unknown as SubagentLifecyclePayload;
			const id = typeof p.id === "string" ? p.id : "";
			if (!id) return live;
			const prev = live.subagents[id];
			const at = typeof frame.timestamp === "number" ? frame.timestamp : Date.now();
			const opensNewRun = p.status === "started" && prev?.lastUpdate !== undefined &&
				typeof frame.timestamp === "number" && at > prev.lastUpdate;
			if (prev?.asyncResultAt !== undefined && !opensNewRun) return live;
			const status = opensNewRun ? "running" : subStatus(p.status, prev?.status ?? "pending");
			return {
				...live,
				subagents: {
					...live.subagents,
					[id]: slimSubagent({
						...prev,
						status,
						index: p.index ?? prev?.index,
						agent: p.agent ?? prev?.agent,
						agentSource: p.agentSource ?? prev?.agentSource,
						description: p.description ?? prev?.description,
						sessionFile: p.sessionFile ?? prev?.sessionFile,
						parentToolCallId:
							p.parentToolCallId ?? prev?.parentToolCallId,
						label:
							prev && isTerminalSubagentStatus(prev.status) && !p.description && prev.label
								? prev.label
								: subagentLabel(id, { ...prev, description: p.description ?? prev?.description, agent: p.agent ?? prev?.agent, task: prev?.task }),
						progress: opensNewRun ? undefined : prev?.progress,
						lastUpdate: at,
						asyncResultAt: undefined,
					}),
				},
			};
		}
		case "subagent_progress": {
			// Frame: {type, payload:{index, agent, agentSource, task,
			// parentToolCallId?, assignment?, progress: AgentProgress, sessionFile?}}.
			const p = asFrame(frame.payload) as unknown as SubagentProgressPayload;
			const prog = asFrame(p.progress) as unknown as AgentProgress;
			const id =
				typeof prog.id === "string"
					? prog.id
					: typeof p.id === "string"
						? p.id
						: "";
			if (!id) return live;
			const prev = live.subagents[id];
			const status = subStatus(prog.status, prev?.status ?? "running");
			if (prev?.asyncResultAt !== undefined) return live;
			const desc = prog.description ?? p.description ?? prev?.description;
			return {
				...live,
				subagents: {
					...live.subagents,
					[id]: slimSubagent({
						...prev,
						status,
						index: p.index ?? prog.index ?? prev?.index,
						agent: p.agent ?? prog.agent ?? prev?.agent,
						agentSource:
							p.agentSource ?? prog.agentSource ?? prev?.agentSource,
						description: desc,
						task: p.task ?? prog.task ?? prev?.task,
						assignment:
							p.assignment ?? prog.assignment ?? prev?.assignment,
						sessionFile: p.sessionFile ?? prev?.sessionFile,
						parentToolCallId:
							p.parentToolCallId ?? prev?.parentToolCallId,
						progress: prog,
						label:
							prev && isTerminalSubagentStatus(prev.status) && !desc && prev.label
								? prev.label
								: subagentLabel(id, {
										description: desc,
										agent: p.agent ?? prog.agent ?? prev?.agent,
										task: p.task ?? prog.task ?? prev?.task,
									}),
						lastUpdate: Date.now(),
					}),
				},
			};
		}
		case "response": {
			if (frame.command === "prompt") {
				const pendingCommand = live.pendingCommand ?? null;
				if (frame.success !== true) {
					// omp rejected the prompt because a turn is running: the turn is still
					// live, so mark it streaming instead of wiping the live turn state.
					if (/already processing/i.test(str(frame.error))) {
						return { ...live, streaming: true, pendingCommand: null };
					}
					const failed: SessionLive = {
						...live,
						pendingCommand: null,
					};
					if (!pendingCommand || !str(frame.error).trim()) return failed;
					return moveLocalEcho(
						{
							...failed,
							commandOutputs: [
								...live.commandOutputs,
								{
									id: nextOutputId++,
									command: pendingCommand,
									text: str(frame.error),
									ts: Date.now(),
									kind: "omp",
									anchorId: lastItemId(live),
								} satisfies CommandOutputEntry,
							].slice(-50),
						},
						pendingCommand,
					);
				}
				const data = asFrame(frame.data);
				if (data.agentInvoked === false && pendingCommand) {
					return moveLocalEcho({ ...live, pendingCommand: null }, pendingCommand);
				}
				return live;
			}
			const data = asFrame(frame.data);
			if (frame.success !== true) return live;
			switch (frame.command) {
				case "set_todos":
					return withTodoPhases(live, asTodoPhases(data.todoPhases));
				case "get_state": {
					// The confirmed new model: compare the snapshot omp just returned
					// against the previous one (a payload-less `model_changed` only
					// triggers this get_state).
					const noted = noteModelSwitch(live, data.model);
					const previous = live.state ?? {};
					const oldModel = modelLabel(previous.model);
					const newModel = modelLabel(data.model);
					const changedModel = !!oldModel && !!newModel && oldModel !== newModel;
					const state = {
						...previous,
						...data,
						model: "model" in data ? data.model : previous.model,
						thinkingLevel: "thinkingLevel" in data ? data.thinkingLevel : changedModel ? undefined : previous.thinkingLevel,
						contextUsage: "contextUsage" in data ? data.contextUsage : usageAfterModelUpdate(previous, data.model),
					};
					const ompQueue =
						data.queuedMessages !== undefined
							? ompQueueFrom(data.queuedMessages)
							: live.ompQueue;
					if (data.isStreaming !== true) {
						// Reattached after the turn's agent_end was missed (e.g. a
						// disconnect): omp is idle, so drop the stale live rows the
						// way the end does — the wake-up / next user turn must not
						// replay them.
						const removedRows = live.liveRequests.length + Object.keys(live.tools).length + (live.streamingMessage ? 1 : 0);
						if (removedRows > 0) recordDiagnostic({
							event: "frontend.state_reconciled", source: "state_reconcile",
							occurredAt: new Date().toISOString(), sessionId, removedRows,
							alive: live.alive, streaming: false, outcome: "observed",
						});
						return {
							...noted,
							state,
							streaming: false,
							streamingMessage: null,
							tools: {},
							liveRequests: [],
							thinkingDurations: {},
							...archiveRetry(
								live,
								typeof frame.timestamp === "number" ? frame.timestamp : Date.now(),
							),
							ompQueue,
						};
					}
					return { ...noted, state, streaming: true, ompQueue };
				}
				case "get_available_commands": {
					const commands = normalizeCommands(data.commands);
					return commands.length ? { ...live, commands } : live;
				}
				case "compact":
					return frame.data == null ? live : clearCompactedContext(live);
				case "set_model": {
					// A successful set_model returns the selected Model: that is the
					// confirmed switch, applied from the next request on.
					if (!modelLabel(data)) return live;
					const noted = noteModelSwitch(live, data);
					const previous = live.state ?? {};
					return { ...noted, state: { ...previous, model: data, contextUsage: usageAfterModelUpdate(previous, data) } };
				}
				case "set_fast_mode": {
					const prev = live.state ?? {};
					const fastModeEnabled = typeof data.enabled === "boolean" ? data.enabled : prev.fastModeEnabled;
					const fastModeActive = typeof data.active === "boolean" ? data.active : prev.fastModeActive;
					if (fastModeEnabled === prev.fastModeEnabled && fastModeActive === prev.fastModeActive) return live;
					return {
						...live,
						state: {
							...prev,
							...(fastModeEnabled !== undefined ? { fastModeEnabled } : {}),
							...(fastModeActive !== undefined ? { fastModeActive } : {}),
						},
					};
				}
				case "set_slow_mode": {
					const prev = live.state ?? {};
					const slowModeEnabled = typeof data.enabled === "boolean" ? data.enabled : prev.slowModeEnabled;
					if (slowModeEnabled === prev.slowModeEnabled) return live;
					return {
						...live,
						state: {
							...prev,
							...(slowModeEnabled !== undefined ? { slowModeEnabled } : {}),
						},
					};
				}
				case "get_subagents": {
					// Only running agents are listed; finished ones stay client-side.
					if (!Array.isArray(data.subagents)) return live;
					const subagents = { ...live.subagents };
					for (const raw of data.subagents) {
						const sa = asFrame(raw);
						const id = str(sa.id);
						if (!id) continue;
						const prev = subagents[id];
						const prog =
							typeof sa.progress === "object" && sa.progress !== null
								? (sa.progress as AgentProgress)
								: prev?.progress;
						subagents[id] = slimSubagent({
							...prev,
							status: subStatus(sa.status, prev?.status ?? "running"),
							index:
								typeof sa.index === "number"
									? sa.index
									: prev?.index,
							agent: str(sa.agent) || prev?.agent,
							agentSource: str(sa.agentSource) || prev?.agentSource,
							description:
								str(sa.description) || prev?.description,
							task: str(sa.task) || prev?.task,
							assignment: str(sa.assignment) || prev?.assignment,
							sessionFile:
								str(sa.sessionFile) || prev?.sessionFile,
							parentToolCallId:
								str(sa.parentToolCallId) ||
								prev?.parentToolCallId,
							progress: prog ?? prev?.progress,
							label:
								prev && isTerminalSubagentStatus(prev.status) && !str(sa.description) && prev.label
									? prev.label
									: subagentLabel(id, {
											description:
												str(sa.description) || prev?.description,
											agent: str(sa.agent) || prev?.agent,
											task: str(sa.task) || prev?.task,
										}),
							lastUpdate:
								typeof sa.lastUpdate === "number"
									? sa.lastUpdate
									: Date.now(),
						});
					}
					return { ...live, subagents };
				}
				default:
					return live;
			}
		}
		default:
			return live;
	}
}

export interface LiveState {
	sessions: Record<string, SessionLive>;
	/** Reduce one rpc:frame event into session state. */
	reduceFrame(payload: RpcFramePayload): void;
	/** Reduce one rpc:process event into session state. */
	reduceProcess(payload: RpcProcessPayload): void;
	/** Optimistically drop a dialog after rpc_ui_respond succeeds. */
	dismissUi(sessionId: string, requestId: string): void;
	/** Seed pendingUi from rpc_pending_ui when opening a live session. */
	setPendingUi(sessionId: string, list: PendingUiRequest[]): void;
	/** Replace/extend the transcript cache for a session. Pending user echoes
	 * are reconciled against the incoming page (FIFO per user item). */
	setItems(sessionId: string, items: TranscriptItem[], nextOffset: number, tailId?: string | null, window?: HistoryWindow): void;
	appendItems(sessionId: string, items: TranscriptItem[], nextOffset: number, tailId?: string | null, window?: HistoryWindow): void;
	/** Optimistically append a user bubble after rpc_send accepts a prompt;
	 * dropped once a transcript page confirms a matching user item. */
	addUserEcho(
		sessionId: string,
		text: string,
		images?: ImageAttachment[],
		/** Sent with streamingBehavior "steer" (lands inside the running turn). */
		steer?: boolean,
		ideaIds?: readonly string[],
		ideaRanges?: readonly DraftIdea[],
		attachedIdeas?: readonly AttachedIdeaItem[],
		userText?: string,
	): string | null;
	/** Drop a pending echo by id (its send failed or was cancelled). */
	removeUserEcho(sessionId: string, echoId: string): void;
	/** Update the echo's delivery phase; for dispatch, supply the actual RPC routing. */
	setUserEchoPhase(
		sessionId: string,
		echoId: string,
		phase: UserEcho["deliveryPhase"],
		behavior?: "steer" | "followUp",
	): void;
	acknowledgeUserEcho(sessionId: string, echoId: string, requestId?: string): void;
	/** Scroll the message stream to a transcript item (used by HeatmapPanel). With
	 * `quote`, only that text is highlighted (whole item if it can't be found). */
	scrollToItem(sessionId: string, itemId: string, quote?: string): void;
	/** Consume/clear the scroll request for a session. */
	clearScrollRequest(sessionId: string): void;
	/** Remember the slash command just sent as a prompt so the following
	 * `command_output` frames can be labelled with it. */
	noteCommandSent(sessionId: string, name: string): void;
	/** Push an app-local command result (/status card, action confirmations). */
	addCommandOutput(sessionId: string, command: string, text: string): void;
	/** Dismiss one ephemeral command output block. */
	dismissCommandOutput(sessionId: string, id: number): void;
	/** Add a running status row for a local slash command; returns its id. */
	beginCommandRun(sessionId: string, command: string, text: string): number;
	/** Turn a running row into its final result (done / error) in place. */
	finishCommandRun(
		sessionId: string,
		id: number,
		status: "done" | "error",
		text: string,
	): void;
	/** Add a running compaction/handoff divider to the thread; returns its id. */
	beginFlowNotice(sessionId: string, kind: FlowNoticeKind, meta?: FlowNoticeBeginMeta): number;
	/** Settle a divider (done / error) in place. */
	finishFlowNotice(sessionId: string, id: number, patch: FlowNoticeFinishPatch): void;
	/** Remove a divider (cancelled before anything happened). */
	dismissFlowNotice(sessionId: string, id: number): void;
	/** Clear an acknowledged abort, including state-only reattachments. */
	acknowledgeCompactionAbort(sessionId: string, noticeId: number | undefined): void;
	/** Load this session's persisted retry history (once). */
	hydrateRetryHistory(sessionId: string): void;
	/** Load this session's persisted local rows (once). */
	hydrateLocalRows(sessionId: string): void;
	/** Restore the retained half-answer snapshot, if any (once): into the live
	 * state when the session is still streaming, else as an "未完成回答" row. */
	hydrateStreamSnapshot(sessionId: string): void;
	/** Drop the restored "未完成回答" row (user action) and its retention. */
	removeUnfinishedAnswer(sessionId: string): void;
	/** Mark a fallback as undone everywhere it is shown. */
	markFallbackUndone(sessionId: string, fallbackId: string): void;
}

function stampTurnStart(prev: SessionLive, next: SessionLive, frame: Frame): SessionLive {
	if (!next.streaming) {
		return next.continuingTurnClock ? { ...next, continuingTurnClock: undefined } : next;
	}
	if (next === prev) return next;
	// OMP announces every model loop with agent_start. A non-terminal end
	// that kept the run active is what makes the next loop a continuation.
	// get_state can say "streaming" during prompt setup (including compaction)
	// before the real agent_start, so the streaming flag alone is not identity.
	const agentStarted = frame.type === "agent_start";
	const continued = prev.streaming && prev.continuingTurnClock;
	if (!prev.streaming || (agentStarted && !continued) ||
		(next.turnStartedAt == null && (agentStarted || frame.type === "turn_start" ||
			(frame.type === "response" && frame.command === "get_state")))) {
		return {
			...next,
			turnStartedAt: typeof frame.timestamp === "number" ? frame.timestamp : Date.now(),
			continuingTurnClock: undefined,
		};
	}
	return agentStarted && continued ? { ...next, continuingTurnClock: undefined } : next;
}

// A Stop response may race prompt_result or agent_end. Remember only actual
// restorations during that request, not echoes removed by persisted history.
const queueRestorationObservers = new Map<string, Set<(echoId: string) => void>>();

export function trackQueueRestorations(sessionId: string, echoes: readonly UserEcho[]): {
	restored: ReadonlySet<string>;
	stop: () => void;
} {
	const restored = new Set<string>();
	let observers = queueRestorationObservers.get(sessionId);
	if (!observers) queueRestorationObservers.set(sessionId, observers = new Set());
	const observe = (id: string) => { if (echoes.some((echo) => echo.id === id)) restored.add(id); };
	observers.add(observe);
	return { restored, stop: () => {
		observers.delete(observe);
		if (!observers.size) queueRestorationObservers.delete(sessionId);
	} };
}

export function restoreUserEchoToDraft(sessionId: string, echo: UserEcho): void {
	const observers = queueRestorationObservers.get(sessionId);
	if (observers) for (const observe of observers) observe(echo.id);
	restoreQueuedMessageToComposer(sessionId, echo);
}

/** Match queue entries one-to-one in their actual lane, including legacy echoes
 * that predate explicit dispatch bookkeeping. Identical cross-lane text is not identity. */
export function queuedEchoSlots(
	live: Pick<SessionLive, "pendingUserEchoes" | "ompQueue">,
): Map<string, OmpQueueLane> {
	const remaining = {
		steering: live.ompQueue.steering.map((text) => ({ text })),
		followUp: live.ompQueue.followUp.map((text) => ({ text })),
	};
	const slots = new Map<string, OmpQueueLane>();
	const assign = (echo: UserEcho, lane: OmpQueueLane) => {
		const index = remaining[lane].findIndex((entry) => entry.text === (echo.text ?? ""));
		if (index < 0) return false;
		remaining[lane].splice(index, 1);
		slots.set(echo.id, lane);
		return true;
	};
	for (const echo of live.pendingUserEchoes) {
		if (!echo.delivered && (echo.queueLane || echo.held || echo.steer)) {
			assign(echo, echo.queueLane ?? (echo.steer ? "steering" : "followUp"));
		}
	}
	// OMP can move a queued entry between lanes. Reserve dispatch-lane matches
	// first, then assign only leftover slots; delivered duplicates never compete.
	for (const echo of live.pendingUserEchoes) {
		if (!echo.delivered && !slots.has(echo.id)) {
			if (!assign(echo, "steering")) assign(echo, "followUp");
		}
	}
	return slots;
}

export function ompQueueSlot(
	queue: OmpQueue, echo: UserEcho, echoes: readonly UserEcho[] = [echo],
): OmpQueueLane | null {
	return queuedEchoSlots({ ompQueue: queue, pendingUserEchoes: [...echoes] }).get(echo.id) ?? null;
}

/** Track a user-initiated process exit before the IPC can emit its exit event. */
export function setExitIntent(sessionId: string, intent: SessionLive["exitIntent"]): void {
	useLive.setState((state) => {
		const live = state.sessions[sessionId];
		if (!live || live.exitIntent === intent) return state;
		return { sessions: { ...state.sessions, [sessionId]: { ...live, exitIntent: intent } } };
	});
}

/** Optimistically update a session's interactive automation draft card state. */
export function setAutomationDraftStatus(
	sessionId: string,
	automationDraft: AutomationDraftStatus,
): void {
	useLive.setState((state) => {
		const live = state.sessions[sessionId];
		if (!live) return state;
		const existing = live.automationState?.drafts ?? [];
		const idx = existing.findIndex((d) => d.draftId === automationDraft.draftId);
		const nextDrafts =
			idx >= 0
				? existing.map((d, i) => (i === idx ? automationDraft : d))
				: [...existing, automationDraft];
		// Preserve automation mode across draft confirmation/dismissal until explicitly disabled.
		const nextState: AutomationSessionState = {
			mode: live.automationState?.mode ?? "active",
			drafts: nextDrafts,
		};
		return {
			sessions: {
				...state.sessions,
				[sessionId]: {
					...live,
					automationState: nextState,
					automationDraft,
				},
			},
		};
	});
}

/** Optimistically update a session's on-demand automation mode flag. */
export function setAutomationSessionMode(
	sessionId: string,
	mode: "active" | "idle",
): void {
	useLive.setState((state) => {
		const live = state.sessions[sessionId];
		if (!live) return state;
		const nextState: AutomationSessionState = {
			mode,
			drafts: live.automationState?.drafts ?? [],
		};
		return {
			sessions: {
				...state.sessions,
				[sessionId]: { ...live, automationState: nextState },
			},
		};
	});
}

export const useLive = create<LiveState>((set) => ({
	sessions: {},
	reduceFrame: ({ sessionId, frame }) => {
		const f = asFrame(frame);
		let dropped: UserEcho[] = [];
		set((s) => {
			const existing = s.sessions[sessionId];
			const prev = existing ?? { ...emptySessionLive(), alive: true };
			const next = stampTurnStart(prev, reduce(prev, f, sessionId), f);
			if (next === existing) return s;
			if (f.type === "agent_end" && next.pendingUserEchoes !== prev.pendingUserEchoes) {
				const kept = new Set(next.pendingUserEchoes.map((e) => e.id));
				dropped = prev.pendingUserEchoes.filter((e) => !kept.has(e.id));
			}
			if (f.type === "prompt_result" && (f.status === "aborted" || f.status === "error")) {
				const id = str(f.id);
				const echo = id ? next.pendingUserEchoes.find((e) => e.promptRequestId === id) : undefined;
				if (echo && !echo.delivered) {
					dropped.push(echo);
					return { sessions: { ...s.sessions, [sessionId]: {
						...next,
						pendingUserEchoes: next.pendingUserEchoes.filter((e) => e !== echo),
					} } };
				}
				if (id && !echo && next.pendingUserEchoes.some((e) => e.deliveryPhase === "sending")) {
					return { sessions: { ...s.sessions, [sessionId]: {
						...next,
						earlyPromptFailures: [...(next.earlyPromptFailures ?? []).slice(-31), id],
					} } };
				}
			}
			return { sessions: { ...s.sessions, [sessionId]: next } };
		});
		// A transport acknowledgement isn't delivery. An aborted preflight
		// (e.g. cancelled compaction) may never produce a user message.
		for (const echo of dropped) restoreUserEchoToDraft(sessionId, echo);
		const messageBoundary = f.type === "message_start" || f.type === "message_end";
		const role = messageBoundary ? str(asFrame(f.message).role) : "";
		const nextRequest = f.type === "message_start" && role === "assistant";
		if ((nextRequest || f.type === "turn_end") && shownTranscripts.has(sessionId) &&
			!useSessions.getState().sessions[sessionId]?.historyPending &&
			useLive.getState().sessions[sessionId]?.pendingUserEchoes.some((echo) =>
				echo.delivered && (!nextRequest || echo.steer))) {
			// A delivered steer belongs in history before the next request's tools.
			// A turn boundary also catches up if OMP had not flushed the earlier read.
			void refreshTranscriptCache(sessionId, true).catch(() => {});
		}
		if (f.type === "agent_end" && !useLive.getState().sessions[sessionId]?.streaming) {
			const pending = useSessions.getState().sessions[sessionId];
			if (pending?.historyPending) {
				const ipc = ipcMod ??= import("../lib/ipc");
				// The catalog watcher normally publishes readiness. Also check
				// after the first turn, in case the watcher missed the write.
				void ipc.then((m) => m.getSessionMeta(sessionId)).then((meta) => {
					const current = useSessions.getState().sessions[sessionId];
					if (meta && !meta.historyPending && current?.historyPending && current.file === pending.file) {
						useSessions.getState().upsert([meta]);
					}
				}).catch(() => {});
			}
		}
		if (role === "user" || role === "assistant") {
			const meta = useSessions.getState().sessions[sessionId];
			if (meta) useSessions.getState().upsert([{ ...meta, updatedAt: new Date().toISOString() }]);
		}
		// `session_info_update` carries a new title from /rename —
		// patch the session list optimistically; the file watcher follows.
		if (f.type === "session_info_update") {
			const title = str(f.sessionName) || str(f.title);
			if (title) {
				void import("./sessions")
					.then(({ useSessions }) => {
						const meta = useSessions.getState().sessions[sessionId];
						if (meta && meta.title !== title) {
							useSessions
								.getState()
								.upsert([{ ...meta, title }]);
						}
					})
					.catch(() => {});
			}
		}
	},
	reduceProcess: ({ sessionId, running, exitCode }) => {
		const current = useLive.getState().sessions[sessionId];
		recordDiagnostic({
			event: "frontend.process_observed", source: "process_observed",
			occurredAt: new Date().toISOString(), sessionId, alive: running,
			streaming: current?.streaming, outcome: "observed",
			...(exitCode !== null ? { exitCode } : {}),
			...(!running && current?.exitIntent ? { exitIntent: current.exitIntent } : {}),
		});
		if (!running && current?.streaming) pauseHeldAutoSend(sessionId);
		set((s) => {
			const prior = s.sessions[sessionId] ?? emptySessionLive();
			// Replacement can publish a start without a separate exit for the old host.
			const live = !running || prior.alive ? closeProcessFlow(prior) : prior;
			const snapshot = !running && live.streaming ? snapshotFromLive(live, Date.now()) : null;
			const next = running
				? {
						...live,
						alive: true,
						processGeneration: (live.processGeneration ?? 0) + 1,
						processExited: false,
						exitIntent: undefined,
						startedInputMessages: [],
						inputReceipts: undefined,
					}
				: {
						...live,
						alive: false,
						processExited: true,
						// An external writer can subsequently change the persisted plan.
						state: live.state?.todoPhases === undefined ? live.state : { ...live.state, todoPhases: undefined },
						streaming: false,
						turnStartedAt: null,
						continuingTurnClock: undefined,
						streamingMessage: null,
						pendingUi: [],
						tools: {},
						liveRequests: [],
						thinkingDurations: {},
						interruption: live.streaming ? (live.exitIntent ?? "disconnected") : live.interruption,
						exitIntent: undefined,
						restoredUnfinished: snapshot ?? live.restoredUnfinished,
						...archiveRetry(live, Date.now()),
					};
			return { sessions: { ...s.sessions, [sessionId]: next } };
		});
		if (!running) {
			evictLeftTranscripts();
		}
	},
	dismissUi: (sessionId, reqId) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						pendingUi: live.pendingUi.filter(
							(r) => requestId(r.request) !== reqId,
						),
					},
				},
			};
		}),
	setPendingUi: (sessionId, list) =>
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			if (live.processExited) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: { ...live, pendingUi: list, alive: true },
				},
			};
		}),
	setItems: (sessionId, items, nextOffset, tailId, historyWindow) => {
		tailPreviewOrder = tailPreviewOrder.filter((id) => id !== sessionId);
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			const confirmation = echoConfirmationItems(sessionId, items, live.sideChatInheritedIds);
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						items,
						historyWindow,
						tailPreviewItems: undefined,
						nextOffset,
						tailId: tailId ?? null,
						sideChatInheritedIds: confirmation.length ? undefined : live.sideChatInheritedIds,
						...reconcileIndexedEchoes(sessionId, live, items, historyWindow, reconcileEchoes(live, confirmation)),
					},
				},
			};
		});
		trackHiddenTranscript(sessionId);
	},
	appendItems: (sessionId, items, nextOffset, tailId, historyWindow) => {
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			const known = new Set(live.items.map((i) => i.id));
			const fresh = items.filter((i) => {
				if (known.has(i.id)) return false;
				known.add(i.id);
				return true;
			});
			const merged = fresh.length ? [...live.items, ...fresh] : live.items;
			const confirmation = echoConfirmationItems(sessionId, merged, live.sideChatInheritedIds);
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						items: merged,
						historyWindow: historyWindow ?? live.historyWindow,
						nextOffset,
						tailId: tailId ?? null,
						sideChatInheritedIds: confirmation.length ? undefined : live.sideChatInheritedIds,
						...reconcileIndexedEchoes(sessionId, live, merged, historyWindow ?? live.historyWindow,
							reconcileEchoes(live, confirmation === merged ? fresh : confirmation, confirmation === merged)),
					},
				},
			};
		});
		trackHiddenTranscript(sessionId);
	},
	addUserEcho: (sessionId, text, images, steer, ideaIds, ideaRanges, attachedIdeas, userText) => {
		const trimmed = text.trim();
		if (!trimmed) return null;
		const echo: UserEcho = makeUserEcho(trimmed, images);
		if (ideaIds?.length) echo.ideaIds = ideaIds;
		if (ideaRanges?.length) {
			const start = text.length - text.trimStart().length;
			echo.ideaRanges = copyPromptIdeas(ideaRanges, start, start + trimmed.length);
		}
		if (attachedIdeas?.length) echo.attachedIdeas = attachedIdeas;
		if (userText !== undefined) echo.userText = userText;
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			echo.anchorId = lastItemId(live);
			// Only a steer into an in-flight turn is in-turn; anything else is a
			// next-turn bubble.
			if (steer && live.streaming) echo.steer = true;
			// Sent while a turn streams or a compaction/handoff runs: queued
			// until omp actually delivers it.
			if (live.streaming || isFlowBusy(live)) echo.held = true;
			if (echo.held) echo.queueLane = steer ? "steering" : "followUp";
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						pendingUserEchoes: [...live.pendingUserEchoes, echo],
						...(steer ? {} : archiveRetry(live, Date.now())),
					},
				},
			};
		});
		return echo.id;
	},
	removeUserEcho: (sessionId, echoId) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live || !live.pendingUserEchoes.some((e) => e.id === echoId)) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						pendingUserEchoes: live.pendingUserEchoes.filter((e) => e.id !== echoId),
					},
				},
			};
		}),
	setUserEchoPhase: (sessionId, echoId, phase, behavior) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			const target = live.pendingUserEchoes.find((e) => e.id === echoId);
			if (!target || target.delivered || (phase !== "sending" && target.deliveryPhase === phase)) return s;
			const updated: UserEcho = { ...target, deliveryPhase: phase };
			if (phase === "sending") {
				updated.dispatchedAt = Date.now();
				updated.steer = behavior === "steer" || undefined;
				updated.held = behavior !== undefined || isFlowBusy(live) || undefined;
				updated.queueLane = behavior ? behavior === "steer" ? "steering" : "followUp" : undefined;
			}
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						pendingUserEchoes: live.pendingUserEchoes.map((e) => e === target ? updated : e),
					},
				},
			};
		}),
	acknowledgeUserEcho: (sessionId, echoId, requestId) => {
		let rejected: UserEcho | undefined;
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			const target = live.pendingUserEchoes.find((e) => e.id === echoId);
			if (!target && !live.earlyPromptFailures) return s;
			if (target && !target.delivered && requestId && live.earlyPromptFailures?.includes(requestId)) {
				rejected = target;
			}
			const pendingUserEchoes = rejected
				? live.pendingUserEchoes.filter((e) => e !== rejected)
				: target
					? live.pendingUserEchoes.map((e) => e === target ? { ...e, deliveryPhase: undefined, promptRequestId: requestId } : e)
					: live.pendingUserEchoes;
			return { sessions: { ...s.sessions, [sessionId]: {
				...live,
				pendingUserEchoes,
				earlyPromptFailures: pendingUserEchoes.some((e) => e.deliveryPhase === "sending")
					? live.earlyPromptFailures?.filter((id) => id !== requestId)
					: undefined,
			} } };
		});
		if (rejected) restoreUserEchoToDraft(sessionId, rejected);
	},
	scrollToItem: (sessionId, itemId, quote) => {
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						scrollRequest: { itemId, timestamp: Date.now(), quote },
					},
				},
			};
		});
	},
	clearScrollRequest: (sessionId) => {
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live || !live.scrollRequest) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						scrollRequest: null,
					},
				},
			};
		});
	},
	noteCommandSent: (sessionId, name) =>
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			return {
				sessions: {
					...s.sessions,
					[sessionId]: { ...live, pendingCommand: name },
				},
			};
		}),
	addCommandOutput: (sessionId, command, text) =>
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			if (!text.trim()) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						commandOutputs: [
							...live.commandOutputs,
							{
								id: nextOutputId++,
								command,
								text,
								ts: Date.now(),
								kind: "app",
								anchorId: lastItemId(live),
						} satisfies CommandOutputEntry,
						].slice(-50),
					},
				},
			};
		}),
	beginCommandRun: (sessionId, command, text) => {
		const id = nextOutputId++;
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						commandOutputs: [
							...live.commandOutputs,
							{
								id,
								command,
								text,
								ts: Date.now(),
								kind: "app",
								anchorId: lastItemId(live),
								status: "running",
							} satisfies CommandOutputEntry,
						].slice(-50),
					},
				},
			};
		});
		return id;
	},
	finishCommandRun: (sessionId, id, status, text) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			const exists = live.commandOutputs.some((o) => o.id === id);
			const outputs = exists
				? live.commandOutputs.map((o) =>
						o.id === id ? { ...o, status, text, ts: Date.now() } : o,
					)
				: [
						...live.commandOutputs,
						{
							id,
							text,
							ts: Date.now(),
							kind: "app",
							status,
							anchorId: lastItemId(live),
						} satisfies CommandOutputEntry,
					].slice(-50);
			return {
				sessions: { ...s.sessions, [sessionId]: { ...live, commandOutputs: outputs } },
			};
		}),
	beginFlowNotice: (sessionId, kind, meta) => {
		const id = nextOutputId++;
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			return {
				sessions: {
					...s.sessions,
					[sessionId]: beginFlowNotice(live, kind, id, Date.now(), meta),
				},
			};
		});
		return id;
	},
	finishFlowNotice: (sessionId, id, patch) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: finishFlowNotice(live, id, patch, Date.now()),
				},
			};
		}),
	acknowledgeCompactionAbort: (sessionId, noticeId) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live || live.flowNotices.find((n) => n.status === "running")?.id !== noticeId) return s;
			const next = clearCompacting(live);
			return { sessions: { ...s.sessions, [sessionId]: noticeId === undefined ? next : {
				...next, flowNotices: next.flowNotices.filter((n) => n.id !== noticeId),
			} } };
		}),
	dismissFlowNotice: (sessionId, id) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						flowNotices: live.flowNotices.filter((n) => n.id !== id),
					},
				},
			};
		}),
	dismissCommandOutput: (sessionId, id) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						commandOutputs: live.commandOutputs.filter(
							(o) => o.id !== id,
						),
					},
				},
			};
		}),
	hydrateLocalRows: (sessionId) => {
		if (!useLive.getState().sessions[sessionId]?.localRowsLoaded) loadLocalRows(sessionId, true);
	},
	hydrateStreamSnapshot: (sessionId) => {
		if (streamSnapshotsHydrated.has(sessionId)) return;
		streamSnapshotsHydrated.add(sessionId);
		if (streamSnapshotsHydrated.size > MAX_STREAM_SNAPSHOTS_HYDRATED) {
			const oldest = streamSnapshotsHydrated.keys().next().value;
			if (oldest !== undefined) streamSnapshotsHydrated.delete(oldest);
		}
		const snap = loadSnapshot(sessionId);
		if (!snap) return;
		const live = useLive.getState().sessions[sessionId];
		// Committed content is never an in-flight message, even if a newer
		// request is already running when this session view mounts.
		if (live && snapshotInItems(snap, live.items, live.streaming)) {
			clearSnapshot(sessionId);
			return;
		}
		if (live?.streaming) {
			// Still streaming (get_state confirmed): merge the snapshot into the
			// live state — same source, incoming frames overwrite it. The
			// in-flight half sentence shows again until the next message_update.
			useLive.setState((s) => {
				const cur = s.sessions[sessionId];
				if (!cur?.streaming) return s;
				return {
					sessions: {
						...s.sessions,
						[sessionId]: {
							...cur,
							...mergeSnapshotIntoLive(cur, snap),
							streamingMessage: cur.streamingMessage ?? snap.streamingMessage,
							restoredUnfinished: snap,
						},
					},
				};
			});
			return;
		}
		useLive.setState((s) => {
			const cur = s.sessions[sessionId] ?? emptySessionLive();
			if (cur.streaming || cur.restoredUnfinished) return s;
			// The transcript may already carry the content (omp finished writing
			// before the process died): dedupe instead of showing a stale row.
			if (snapshotInItems(snap, cur.items)) {
				clearSnapshot(sessionId);
				return s;
			}
			return {
				sessions: { ...s.sessions, [sessionId]: { ...cur, restoredUnfinished: snap } },
			};
		});
	},
	removeUnfinishedAnswer: (sessionId) => {
		clearSnapshot(sessionId);
		useLive.setState((s) => {
			const cur = s.sessions[sessionId];
			if (!cur?.restoredUnfinished) return s;
			return {
				sessions: { ...s.sessions, [sessionId]: { ...cur, restoredUnfinished: null } },
			};
		});
	},
	hydrateRetryHistory: (sessionId) =>
		set((s) => {
			const live = s.sessions[sessionId] ?? emptySessionLive();
			if (live.retryHistoryLoaded) return s;
			const stored = loadRetryHistory(sessionId);
			const have = new Set((live.retryHistory ?? []).map((e) => e.id));
			const merged = [...stored.filter((e) => !have.has(e.id)), ...(live.retryHistory ?? [])];
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						retryHistoryLoaded: true,
						retryHistory: merged.slice(-MAX_RETRY_EPISODES),
					},
				},
			};
		}),
	markFallbackUndone: (sessionId, fallbackId) =>
		set((s) => {
			const live = s.sessions[sessionId];
			if (!live) return s;
			const mark = (f: FallbackInfo | undefined): FallbackInfo | undefined =>
				f && f.id === fallbackId ? { ...f, undone: true } : f;
			return {
				sessions: {
					...s.sessions,
					[sessionId]: {
						...live,
						retryFallback: mark(live.retryFallback),
						retryHistory: live.retryHistory?.map((e) => ({ ...e, fallback: mark(e.fallback) })),
					},
				},
			};
		}),
}));

// ---- Streaming snapshot retention (未完成半句恢复) ----

/** Sessions whose snapshot was already restored this app run. */
const streamSnapshotsHydrated = new Set<string>();
const MAX_STREAM_SNAPSHOTS_HYDRATED = 200;
const snapshotTimers = new Map<string, Parameters<typeof clearTimeout>[0]>();
const SNAPSHOT_SAVE_THROTTLE_MS = 3_000;

function flushPendingSnapshots(): void {
	if (snapshotTimers.size === 0) return;
	const sessions = useLive.getState().sessions;
	const now = Date.now();
	for (const [sid, timer] of snapshotTimers.entries()) {
		clearTimeout(timer);
		snapshotTimers.delete(sid);
		const cur = sessions[sid];
		if (!cur?.streaming) continue;
		const snap = snapshotFromLive(cur, now);
		if (snap) saveSnapshot(sid, snap);
	}
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", flushPendingSnapshots);
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") flushPendingSnapshots();
	});
}

useLive.subscribe((s, prev) => {
	for (const sid in s.sessions) {
		const live = s.sessions[sid];
		const before = prev.sessions[sid];
		if (live === before) continue;
		if (live.retryHistory && live.retryHistory !== before?.retryHistory) {
			saveRetryHistory(sid, live.retryHistory);
		}
		syncLocalRows(sid, live, before);
		// Stream in progress: keep the latest snapshot, throttled per session.
		const restored = live.restoredUnfinished;
		if (restored && (
			live.items !== before?.items || restored !== before?.restoredUnfinished
		) && snapshotInItems(restored, live.items, live.streaming)) {
			clearSnapshot(sid);
			useLive.setState((st) => {
				const cur = st.sessions[sid];
				if (cur?.restoredUnfinished !== restored) return st;
				return {
					sessions: {
						...st.sessions,
						[sid]: {
							...cur,
							restoredUnfinished: null,
							// Only the seeded object is stale. A newer frame owns
							// its own message and must survive transcript cleanup.
							streamingMessage: cur.streamingMessage === restored.streamingMessage ? null : cur.streamingMessage,
						},
					},
				};
			});
			continue;
		}
		if (restored && live.streaming &&
			live.streamingMessage !== before?.streamingMessage &&
			live.streamingMessage !== restored.streamingMessage &&
			snapshotContinues(restored, live.streamingMessage)) {
			useLive.setState((st) => {
				const cur = st.sessions[sid];
				if (cur?.restoredUnfinished !== restored) return st;
				return {
					sessions: {
						...st.sessions,
						[sid]: { ...cur, ...mergeSnapshotIntoLive(cur, restored), restoredUnfinished: null },
					},
				};
			});
			continue;
		}
		if (live.streaming) {
			if (
				live.streamingMessage === before?.streamingMessage &&
				live.tools === before?.tools &&
				live.liveRequests === before?.liveRequests
			) {
				continue;
			}
			if (!snapshotTimers.has(sid)) {
				snapshotTimers.set(
					sid,
					setTimeout(() => {
						snapshotTimers.delete(sid);
						const cur = useLive.getState().sessions[sid];
						if (!cur?.streaming) return;
						const snap = snapshotFromLive(cur, Date.now());
						if (snap) saveSnapshot(sid, snap);
					}, SNAPSHOT_SAVE_THROTTLE_MS),
				);
			}
			continue;
		}
		if (before?.streaming === true) {
			// The turn is over: stop tracking. A normal end commits the content
			// to the transcript, so the retention is cleared; a dead process
			// (crash / app kill / restart) keeps it — the half answer may exist
			// nowhere else and the restore path dedupes if it does.
			clearTimeout(snapshotTimers.get(sid));
			snapshotTimers.delete(sid);
			if (live.processExited && live.restoredUnfinished) saveSnapshot(sid, live.restoredUnfinished);
			if (!live.processExited) {
				clearSnapshot(sid);
				// A settled normal turn supersedes any prior tree-navigation pin.
				treeNavigatedSessions.delete(sid);
			}
			evictLeftTranscripts();
		} else if (before && !shownTranscripts.has(sid) && leftTranscripts.length && (
			(before.pendingUserEchoes !== live.pendingUserEchoes &&
				before.pendingUserEchoes.some((echo) => !echo.delivered) &&
				!live.pendingUserEchoes.some((echo) => !echo.delivered)) ||
			((before.flowNotices !== live.flowNotices || before.state !== live.state) &&
				isFlowBusy(before) && !isFlowBusy(live))
		)) {
			// The last reader may have left while this guard was active. No
			// expiry timer runs for pinned history, so retry on release.
			evictLeftTranscripts();
		}
	}
});

// ---- Two-tier hidden transcript retention (D3) ----
//
// Tier 1 (warm): keep at most 1 most-recently-left session with full `items`
// for a 30s hot window (<= 4 MB estimated weight) so quick A/B comparison is
// zero-cost.
// Tier 2 (tail preview): older left sessions (or warm sessions past 30s / 4 MB)
// drop full `items` (resetting `nextOffset`/`tailId`) and heavy transient state
// (`tools`/`liveRequests`/terminal `subagents`, even when `alive === true` as
// long as not streaming), while keeping only the bottom ~15–20 human-visible
// items + scroll anchor in `tailPreviewItems` (max 8 sessions, total < 1 MB).
// `live.items` is NEVER mutated or truncated in-place.

export const WARM_IDLE_TRANSCRIPTS = 1;
export const WARM_IDLE_TRANSCRIPT_MS = 30_000;
export const WARM_IDLE_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
export const MAX_TAIL_PREVIEW_SESSIONS = 8;
export const MAX_TAIL_PREVIEW_BYTES = 1024 * 1024;
const MAX_SINGLE_TAIL_PREVIEW_BYTES = 128 * 1024;
const MAX_TAIL_PREVIEW_ITEMS = 20;
const TAIL_PREVIEW_TEXT_CAP = 12_000;
const TAIL_PREVIEW_THINKING_CAP = 4_000;

type WeightedRows = readonly (TranscriptItem | TranscriptStatItem)[];
const transcriptWeights = new WeakMap<WeightedRows, number>();

// Estimate the normalized JSON held by WebKit without serializing/copying it.
// Only measure hidden histories; stop at the limit and memoize immutable pages.
function transcriptWeight(items: WeightedRows, cap = WARM_IDLE_TRANSCRIPT_BYTES): number {
	const cached = transcriptWeights.get(items);
	if (cached !== undefined && cached <= cap) return cached;
	let bytes = 0;
	function count(value: unknown): void {
		if (typeof value === "string") bytes += 16 + 2 * value.length;
		else if (Array.isArray(value)) {
			bytes += 32;
			for (const row of value) {
				bytes += 8;
				count(row);
				if (bytes > cap) break;
			}
		} else if (value && typeof value === "object") {
			bytes += 32;
			for (const key in value) {
				bytes += 8;
				count((value as Record<string, unknown>)[key]);
				if (bytes > cap) break;
			}
		} else bytes += 8;
	}
	count(items);
	if (bytes <= cap) transcriptWeights.set(items, bytes);
	return bytes;
}

const shownTranscripts = new Map<string, number>();
/** Least recently left first. */
let leftTranscripts: Array<{ id: string; leftAt: number }> = [];
/** LRU order of sessions retaining a Tier 2 `tailPreviewItems` snapshot (MRU last). */
let tailPreviewOrder: string[] = [];
let warmEvictTimer: ReturnType<typeof setTimeout> | null = null;
/** Sessions in `tree:navigated` state or active tree edit-and-resend (skip compression). */
const treeNavigatedSessions = new Set<string>();
const treeResendSessions = new Set<string>();
const MAX_TREE_NAVIGATED_SESSIONS = 64;

/** Mark a session as tree-navigated so hidden eviction skips compressing it. */
export function markTreeNavigated(sessionId: string): void {
	treeNavigatedSessions.delete(sessionId);
	treeNavigatedSessions.add(sessionId);
	if (treeNavigatedSessions.size > MAX_TREE_NAVIGATED_SESSIONS) {
		const oldest = treeNavigatedSessions.keys().next().value;
		if (oldest !== undefined) treeNavigatedSessions.delete(oldest);
	}
}

/** Clear the tree-navigated compression skip flag for a session. */
export function clearTreeNavigated(sessionId: string): void {
	treeNavigatedSessions.delete(sessionId);
}

/** Track active tree edit-and-resend state (called by `stores/tree.ts` without a cycle). */
export function setTreeResendActive(sessionId: string, active: boolean): void {
	if (active) treeResendSessions.add(sessionId);
	else treeResendSessions.delete(sessionId);
}

/** Record the scroll anchor captured when leaving a session (used on preview -> full swap). */
export function setTailScrollAnchor(sessionId: string, anchor: ReadingPosition | null): void {
	saveReadingPosition(sessionId, anchor);
	useLive.setState((s) => {
		const live = s.sessions[sessionId];
		if (!live || live.tailScrollAnchor === anchor) return s;
		return {
			sessions: {
				...s.sessions,
				[sessionId]: { ...live, tailScrollAnchor: anchor },
			},
		};
	});
}

/** A substring can pin the entire original buffer after the journal is
 * evicted. Materialize just the bounded preview (at most 12k UTF-16 units). */
function previewText(value: string | null, limit: number): string | null {
	if (!value || value.length <= limit) return value;
	const last = value.charCodeAt(limit - 1);
	const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
	const units = new Uint16Array(end + 1);
	for (let i = 0; i < end; i++) units[i] = value.charCodeAt(i);
	units[end] = 0x2026;
	return String.fromCharCode(...units);
}

function slimPreviewItem(item: TranscriptItem): TranscriptItem {
	const text = previewText(item.text, TAIL_PREVIEW_TEXT_CAP);
	const thinking = previewText(item.thinking, TAIL_PREVIEW_THINKING_CAP);
	const toolResult = item.toolResult
		? {
				toolCallId: item.toolResult.toolCallId,
				toolName: item.toolResult.toolName,
				text: "",
				isError: item.toolResult.isError,
				details: null,
				bodyOmitted: true,
				textChars: item.toolResult.textChars ?? (item.toolResult.text.length || undefined),
				diffAdds: item.toolResult.diffAdds,
				diffDels: item.toolResult.diffDels,
				imageCount: item.toolResult.imageCount ?? (item.toolResult.images?.length || undefined),
			}
		: null;
	const toolCalls =
		item.toolCalls.length > 0
			? item.toolCalls.map((call) => ({
					id: call.id,
					name: call.name,
					args: call.argsOmitted ? null : call.args,
					intent: call.intent,
					...(call.argsOmitted ? { argsOmitted: true } : {}),
				}))
			: item.toolCalls;
	return {
		...item,
		text,
		thinking,
		// Structured parts carry a second copy of the same full answer. When
		// truncated, render the preview from the bounded text fields instead.
		assistantParts: text === item.text && thinking === item.thinking ? item.assistantParts : undefined,
		toolCalls,
		toolResult,
	};
}

/**
 * Extract a compact read-only tail snapshot (last 1–2 user/assistant turns,
 * up to 20 human-visible items, <= 128 KB) without mutating `items`.
 */
export function extractTailPreviewItems(
	items: readonly TranscriptItem[],
	isSideChat = false,
): TranscriptItem[] {
	if (items.length === 0) return [];
	const scoped = isSideChat ? trimSideChatItems(items, true) : items;
	if (scoped.length === 0) return [];

	// Locate the start of the last 2 user turns (falling back to last 1 turn, then last 20 items).
	const userIndices: number[] = [];
	for (let i = scoped.length - 1; i >= 0 && userIndices.length < 2; i--) {
		const it = scoped[i];
		if (!it.hidden && it.kind === "user") userIndices.push(i);
	}
	let start = userIndices.length === 2 ? userIndices[1] : (userIndices[0] ?? Math.max(0, scoped.length - MAX_TAIL_PREVIEW_ITEMS));
	if (scoped.length - start > MAX_TAIL_PREVIEW_ITEMS) {
		const lastUser = userIndices[0];
		if (lastUser !== undefined && scoped.length - lastUser <= MAX_TAIL_PREVIEW_ITEMS) {
			start = lastUser;
		} else {
			start = Math.max(0, scoped.length - MAX_TAIL_PREVIEW_ITEMS);
		}
	}

	let preview = scoped.slice(start).map(slimPreviewItem);
	// If the final turn exceeded MAX_TAIL_PREVIEW_ITEMS and dropped its user prompt,
	// prepend that single user prompt so the visible turn keeps its question header.
	const lastUser = userIndices[0];
	if (lastUser !== undefined && lastUser < start) {
		preview = [slimPreviewItem(scoped[lastUser]), ...preview.slice(-(MAX_TAIL_PREVIEW_ITEMS - 1))];
	}
	// Enforce per-session preview byte cap by shedding oldest items first.
	while (preview.length && transcriptWeight(preview, MAX_SINGLE_TAIL_PREVIEW_BYTES) > MAX_SINGLE_TAIL_PREVIEW_BYTES) {
		preview = preview.slice(1);
	}
	return preview;
}

function isSideChatTranscript(live: SessionLive, kind?: string | null): boolean {
	return kind === "side" || live.sideChatInheritedIds !== undefined ||
		live.items.some((item) => item.kind === "user" && isSideChatPrompt(item.text)) ||
		live.tailPreviewItems?.some((item) => item.kind === "user" && isSideChatPrompt(item.text)) === true;
}

function isUnstartedSideChat(live: SessionLive, kind?: string | null): boolean {
	return (kind === "side" || live.sideChatInheritedIds !== undefined) &&
		!live.items.some((item) => item.kind === "user" && isSideChatPrompt(item.text));
}

export function isTreeNavigatedSession(id: string): boolean {
	return treeNavigatedSessions.has(id) || treeResendSessions.has(id);
}

function keepActiveSubagentsOnly(live: SessionLive): Record<string, SubagentInfo> {
	if (!live.alive) return {};
	let anyActive = false;
	const active: Record<string, SubagentInfo> = {};
	for (const [subId, info] of Object.entries(live.subagents)) {
		if (info.status === "pending" || info.status === "running") {
			active[subId] = info;
			anyActive = true;
		}
	}
	return anyActive ? active : {};
}

/**
 * Mark a session's transcript as on screen; release when the reader goes away.
 * Multiple views of the same session share the hold.
 */
export function holdTranscript(sessionId: string): () => void {
	shownTranscripts.set(sessionId, (shownTranscripts.get(sessionId) ?? 0) + 1);
	leftTranscripts = leftTranscripts.filter((entry) => entry.id !== sessionId);
	if (useLive.getState().sessions[sessionId]?.localRowsLoaded === false || localRowsReadOnly.has(sessionId)) {
		loadLocalRows(sessionId, true);
	}
	return () => {
		const n = (shownTranscripts.get(sessionId) ?? 1) - 1;
		if (n > 0) {
			shownTranscripts.set(sessionId, n);
			return;
		}
		shownTranscripts.delete(sessionId);
		trackHiddenTranscript(sessionId);
	};
}

function trackHiddenTranscript(id: string): void {
	if (shownTranscripts.has(id)) return;
	if (!leftTranscripts.some((entry) => entry.id === id)) {
		leftTranscripts.push({ id, leftAt: Date.now() });
	}
	evictLeftTranscripts();
}

export function evictLeftTranscripts(now = Date.now()): void {
	if (warmEvictTimer !== null) {
		clearTimeout(warmEvictTimer);
		warmEvictTimer = null;
	}
	if (!leftTranscripts.length && !tailPreviewOrder.length) return;
	let nextExpiryMs = Number.POSITIVE_INFINITY;
	const evictedIds: string[] = [];
	const newestLeft = leftTranscripts[leftTranscripts.length - 1];
	const switchGraceMs = newestLeft ? Math.max(0, 16 - (now - newestLeft.leftAt)) : 0;

	useLive.setState((s) => {
		let sessions = s.sessions;
		let keptWarm = 0;
		let warmBytes = 0;
		let keptWarmLocalRows = false;
		const remaining: Array<{ id: string; leftAt: number }> = [];

		for (let i = leftTranscripts.length - 1; i >= 0; i--) {
			const entry = leftTranscripts[i];
			const { id, leftAt } = entry;
			if (shownTranscripts.has(id)) continue;
			const live = sessions[id];
			let keepLocalRows = localRowsLoading.has(id);
			if (live?.localRowsLoaded && !localRowsReadOnly.has(id)) {
				const ageMs = Math.max(0, now - leftAt);
				if (!keptWarmLocalRows && ageMs < WARM_IDLE_TRANSCRIPT_MS) {
					keptWarmLocalRows = true;
					keepLocalRows = true;
					nextExpiryMs = Math.min(nextExpiryMs, Math.max(1, WARM_IDLE_TRANSCRIPT_MS - ageMs));
				} else if (ageMs < WARM_IDLE_TRANSCRIPT_MS && switchGraceMs > 0) {
					// A tab swap can clean up the outgoing reader before the
					// previous tab reclaims its hold in the same commit.
					keepLocalRows = true;
					nextExpiryMs = Math.min(nextExpiryMs, switchGraceMs);
				} else {
					const unloaded = unloadLocalRows(id, live);
					if (unloaded === live) keepLocalRows = true;
					else {
						if (sessions === s.sessions) sessions = { ...sessions };
						sessions[id] = unloaded;
					}
				}
			}
			const hasHeavyData =
				live != null &&
				(live.items.length > 0 ||
					(live.historyWindow?.statsItems?.length ?? 0) > 0 ||
					Object.keys(live.tools).length > 0 ||
					live.liveRequests.length > 0 ||
					Object.keys(live.subagents).length > 0 ||
					live.streamingMessage !== null);
			if (!live || !hasHeavyData) {
				if (keepLocalRows) remaining.push(entry);
				continue;
			}

			const meta = useSessions.getState().sessions[id];
			// A loaded history window/cursor proves the backing transcript even if the
			// paged catalog has since dropped this session's metadata.
			const hasPersistedTranscript = Boolean(
				meta?.file || live.historyWindow || live.nextOffset > 0 || live.tailId != null,
			);
			// An interrupted reply lives separately in restoredUnfinished or on disk.
			// Retain it across eviction without pinning the reloadable history and index.
			if (
				!hasPersistedTranscript ||
				live.streaming ||
				(live.alive && isFlowBusy(live)) ||
				live.pendingUserEchoes.some((echo) => !echo.delivered) ||
				isUnstartedSideChat(live, meta?.kind) ||
				isTreeNavigatedSession(id)
			) {
				remaining.push(entry);
				continue;
			}

			const ageMs = Math.max(0, now - leftAt);
			if (keptWarm < WARM_IDLE_TRANSCRIPTS && ageMs < WARM_IDLE_TRANSCRIPT_MS) {
				let weight = transcriptWeight(live.items);
				if (weight + warmBytes <= WARM_IDLE_TRANSCRIPT_BYTES && live.historyWindow?.statsItems?.length) {
					weight += transcriptWeight(live.historyWindow.statsItems);
				}
				if (weight + warmBytes <= WARM_IDLE_TRANSCRIPT_BYTES) {
					warmBytes += weight;
					keptWarm++;
					remaining.push(entry);
					nextExpiryMs = Math.min(nextExpiryMs, Math.max(1, WARM_IDLE_TRANSCRIPT_MS - ageMs));
					continue;
				}
			}

			// Tier 2 compression: clear full `items`, reset `nextOffset`/`tailId`, and
			// release heavy transient objects (even when `live.alive === true` as long as
			// idle), while capturing only the bottom ~15–20 visible items in `tailPreviewItems`.
			invalidateTranscriptCache([id]);
			evictedIds.push(id);
			const preview =
				live.items.length > 0
					? extractTailPreviewItems(live.items, isSideChatTranscript(live, meta?.kind))
					: live.tailPreviewItems
						? [...live.tailPreviewItems]
						: [];
			if (sessions === s.sessions) sessions = { ...sessions };
			sessions[id] = {
				...sessions[id],
				items: [],
				historyWindow: undefined,
				nextOffset: 0,
				tailId: null,
				streamingMessage: null,
				tools: {},
				liveRequests: [],
				subagents: keepActiveSubagentsOnly(live),
				thinkingDurations: {},
				tailPreviewItems: preview.length > 0 ? preview : undefined,
			};
			tailPreviewOrder = tailPreviewOrder.filter((pid) => pid !== id);
			if (preview.length > 0) tailPreviewOrder.push(id);
			if (keepLocalRows) remaining.push(entry);
		}
		leftTranscripts = remaining.reverse();

		// Enforce Tier 2 bounds (max 8 sessions, total < 1 MB).
		let previewCount = 0;
		let previewBytes = 0;
		const keptPreviews: string[] = [];
		for (let i = tailPreviewOrder.length - 1; i >= 0; i--) {
			const id = tailPreviewOrder[i];
			const live = sessions[id];
			const preview = live?.tailPreviewItems;
			if (!live || !preview || preview.length === 0) continue;
			const weight = transcriptWeight(preview, MAX_TAIL_PREVIEW_BYTES);
			if (
				previewCount < MAX_TAIL_PREVIEW_SESSIONS &&
				previewBytes + weight <= MAX_TAIL_PREVIEW_BYTES
			) {
				previewCount++;
				previewBytes += weight;
				keptPreviews.push(id);
				continue;
			}
			if (sessions === s.sessions) sessions = { ...sessions };
			sessions[id] = {
				...live,
				tailPreviewItems: undefined,
			};
		}
		tailPreviewOrder = keptPreviews.reverse();

		return sessions === s.sessions ? s : { sessions };
	});

	if (evictedIds.length > 0) {
		void import("./tree")
			.then((tree) => tree.evictTreeLeafEntries?.(evictedIds))
			.catch(() => {});
	}
	if (Number.isFinite(nextExpiryMs)) {
		warmEvictTimer = setTimeout(() => {
			warmEvictTimer = null;
			evictLeftTranscripts();
		}, nextExpiryMs);
	}
}

/** Catalog rebuilds may briefly remove a session. Keep drafts, their
 * side-chat tab identities and unsent held messages until it stays gone. */
const COMPOSER_PRUNE_GRACE_MS = 30_000;

/**
 * A session left the catalog (deleted): drop everything the stores and
 * module-level caches keep for it. Its transcript is gone with it, nothing
 * has to be refetched.
 */
export function pruneRemovedSessions(ids: readonly string[]): void {
	if (ids.length === 0) return;
	const gone = new Set(ids);
	invalidateTranscriptCache(ids);
	leftTranscripts = leftTranscripts.filter((entry) => !gone.has(entry.id));
	tailPreviewOrder = tailPreviewOrder.filter((id) => !gone.has(id));
	for (const id of gone) {
		saveReadingPosition(id, null);
		treeNavigatedSessions.delete(id);
		treeResendSessions.delete(id);
		streamSnapshotsHydrated.delete(id);
		clearSnapshot(id);
		clearTimeout(snapshotTimers.get(id));
		snapshotTimers.delete(id);
		localRowsLoading.delete(id);
		localRowsReadOnly.delete(id);
		localRowsSavedJson.delete(id);
		clearTimeout(localRowsTimers.get(id));
		localRowsTimers.delete(id);
		const pendingWrite = localRowsSaving.get(id);
		if (pendingWrite) {
			pendingWrite.cancelled = true;
			pendingWrite.queued = false;
		}
		try {
			// Same key as retryNotice.saveRetryHistory.
			globalThis.localStorage?.removeItem(`omp.retryHistory.${id}`);
		} catch {
			/* storage unavailable */
		}
	}
	// Edit drafts are keyed by item id: collect them before the transcripts go.
	const itemIds: string[] = [];
	for (const id of gone) for (const item of useLive.getState().sessions[id]?.items ?? []) itemIds.push(item.id);
	// Dynamic: these modules pull in UI code that imports this store (cycle).
	void Promise.all([
		import("../features/chat/ask/AskPanel"),
		import("../features/chat/toolCardState"),
		import("../features/chat/editDrafts"),
		import("./ui"),
		import("./filePreview"),
		import("./tree"),
		import("../features/chat/PlanPanel"),
	]).then(([ask, tool, list, ui, files, tree, plan]) => {
		ask.pruneAskState(ids);
		tool.pruneToolCards(ids);
		list.pruneEditDrafts(itemIds);
		ui.pruneRightSessions(ids);
		files.useFilePreview.getState().pruneSessions(ids);
		tree.pruneTreeSessions?.(ids);
		plan.prunePlanPanelCaches?.(ids);
	});
	void import("../features/chat/Composer")
		.then((composer) => {
			for (const id of ids) composer.clearComposerSessionIntent?.(id);
		})
		.catch(() => {});
	useLive.setState((s) => {
		let sessions = s.sessions;
		for (const id of gone) {
			if (!(id in sessions)) continue;
			if (sessions === s.sessions) sessions = { ...sessions };
			delete sessions[id];
		}
		return sessions === s.sessions ? s : { sessions };
	});
	setTimeout(() => {
		const known = useSessions.getState().sessions;
		const still = [...gone].filter((id) => !(id in known));
		if (!still.length) return;
		useHeldQueue.getState().pruneSessions(still);
		useSideChatView.getState().pruneSessions(still);
		// forkDraft imports send → stopHint, which subscribes to useLive at
		// module load. A static import would run it before this store exists.
		void import("../features/sessions/forkDraft").then(({ pruneForkDrafts }) => {
			const sessions = useSessions.getState().sessions;
			pruneForkDrafts(still.filter((id) => !(id in sessions)));
		});
		useComposer.getState().pruneSessions(still);
	}, COMPOSER_PRUNE_GRACE_MS);
}

// ---- Local rows persistence (docs/ARCHITECTURE.md §6 `local_rows`) ----

const localRowsLoading = new Map<string, symbol>();
/** Sessions whose stored rows could not be read: never overwrite them. */
const localRowsReadOnly = new Set<string>();
/** Last acknowledged payload, for resident rows only; never retain the JSON itself. */
const localRowsSavedJson = new Map<string, string>();

/** Length + 53-bit cyrb53 hash: enough to tell "unchanged" from "changed". */
function localRowsDigest(rows: PersistedRow[]): string {
	const json = JSON.stringify(rows);
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < json.length; i++) {
		const ch = json.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return `${json.length}:${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}
const localRowsTimers = new Map<string, Parameters<typeof clearTimeout>[0]>();
interface LocalRowsSave {
	done: Promise<void>;
	queued: boolean;
	cancelled: boolean;
}
const localRowsSaving = new Map<string, LocalRowsSave>();

/** The reader is gone and its warm slot expired. Never unload a dirty payload. */
function unloadLocalRows(sessionId: string, live: SessionLive): SessionLive {
	const digest = localRowsSavedJson.get(sessionId);
	if (!live.localRowsLoaded || digest === undefined ||
		localRowsTimers.has(sessionId) || localRowsSaving.has(sessionId) ||
		localRowsDigest(serializeLocalRows(live.localEchoes ?? [], live.commandOutputs, live.flowNotices)) !== digest
	) return live;
	localRowsSavedJson.delete(sessionId);
	return {
		...live,
		localRowsLoaded: false,
		localEchoes: undefined,
		commandOutputs: live.commandOutputs.some((row) => row.status !== "running")
			? live.commandOutputs.filter((row) => row.status === "running")
			: live.commandOutputs,
		flowNotices: live.flowNotices.some((row) => row.status !== "running")
			? live.flowNotices.filter((row) => row.status === "running")
			: live.flowNotices,
	};
}

function evictHiddenLocalRows(sessionId: string): void {
	if (!shownTranscripts.has(sessionId) && leftTranscripts.some((entry) => entry.id === sessionId)) {
		evictLeftTranscripts();
	}
}

function mergeLocalRows(sessionId: string, stored: PersistedRow[], readable: boolean, reader: boolean): void {
	localRowsLoading.delete(sessionId);
	if (readable) localRowsReadOnly.delete(sessionId);
	else localRowsReadOnly.add(sessionId);
	// A cold session can receive RPC/app rows without getting a new reader.
	// Reuse its cold status after the merge and drain it after the write.
	if (!shownTranscripts.has(sessionId) && !leftTranscripts.some((entry) => entry.id === sessionId)) {
		if (reader && useLive.getState().sessions[sessionId]?.localRowsLoaded !== false) {
			leftTranscripts.push({ id: sessionId, leftAt: Date.now() });
		} else {
			leftTranscripts.unshift({ id: sessionId, leftAt: Date.now() - WARM_IDLE_TRANSCRIPT_MS });
		}
	}
	const echoes: UserEcho[] = [];
	const outputs: CommandOutputEntry[] = [];
	const flows: FlowNotice[] = [];
	for (const r of stored) {
		if (r.t === "echo") {
			echoes.push({
				...makeUserEcho(r.text, r.images),
				id: `local-echo-h${nextEchoId++}`,
				ts: r.ts,
				anchorId: r.anchorId,
			});
			// Restored echoes use runtime-unique ids. Treat this identity change
			// alone as durable, without rewriting the stored payload on reopen.
			r.id = echoes[echoes.length - 1].id;
		} else if (r.t === "output") {
			outputs.push({
				id: nextOutputId++,
				ts: r.ts,
				anchorId: r.anchorId,
				text: r.text,
				kind: r.kind,
				...(r.command ? { command: r.command } : {}),
				...(r.status ? { status: r.status } : {}),
			});
		} else {
			flows.push({
				id: nextOutputId++,
				kind: r.kind,
				status: r.status,
				startedAt: r.startedAt,
				anchorId: r.anchorId,
				...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}),
				...(r.tokensBefore !== undefined ? { tokensBefore: r.tokensBefore } : {}),
				...(r.tokensAfter !== undefined ? { tokensAfter: r.tokensAfter } : {}),
				...(r.detail ? { detail: r.detail } : {}),
				...(r.instructions ? { instructions: r.instructions } : {}),
				...(r.modelLabel ? { modelLabel: r.modelLabel } : {}),
				...(r.elapsedMs !== undefined ? { elapsedMs: r.elapsedMs } : {}),
				...(r.timedOut ? { timedOut: true } : {}),
			});
		}
	}
	if (readable) localRowsSavedJson.set(sessionId, localRowsDigest(stored));
	useLive.setState((s) => {
		const live = s.sessions[sessionId] ?? emptySessionLive();
		return {
			sessions: {
				...s.sessions,
				[sessionId]: {
					...live,
					localRowsLoaded: true,
					localEchoes: [...echoes, ...(live.localEchoes ?? [])].slice(-50),
					commandOutputs: [...outputs, ...live.commandOutputs].slice(-50),
					flowNotices: [...flows, ...live.flowNotices].slice(-20),
				},
			},
		};
	});
	if (!readable) evictHiddenLocalRows(sessionId);
}

/** Merge stored rows on first view, after cold eviction, or before a background save. */
function loadLocalRows(sessionId: string, reader = false): void {
	if (localRowsLoading.has(sessionId)) return;
	const request = Symbol(sessionId);
	localRowsLoading.set(sessionId, request);
	const ipc = ipcMod ??= import("../lib/ipc");
	const previousWrite = localRowsSaving.get(sessionId)?.done;
	void (previousWrite ? previousWrite.then(() => ipc) : ipc)
		.then((m) => m.localRowsGet(sessionId))
		.then(
			(raw) => {
				if (localRowsLoading.get(sessionId) !== request) return;
				const rows = parseLocalRows(raw);
				const readable = Array.isArray(raw) && rows.length === raw.length;
				mergeLocalRows(sessionId, readable ? rows : [], readable, reader);
			},
			// Command missing (app not restarted since the update) or DB error:
			// keep working in memory, leave the stored rows untouched.
			() => {
				if (localRowsLoading.get(sessionId) === request) mergeLocalRows(sessionId, [], false, reader);
			},
		);
}

function saveLocalRows(sessionId: string): void {
	localRowsTimers.delete(sessionId);
	const live = useLive.getState().sessions[sessionId];
	if (!live?.localRowsLoaded || localRowsReadOnly.has(sessionId)) return;
	const inFlight = localRowsSaving.get(sessionId);
	if (inFlight) {
		inFlight.queued = true;
		return;
	}
	const rows = serializeLocalRows(live.localEchoes ?? [], live.commandOutputs, live.flowNotices);
	const digest = localRowsDigest(rows);
	if (digest === localRowsSavedJson.get(sessionId)) {
		evictHiddenLocalRows(sessionId);
		return;
	}
	const ipc = ipcMod ??= import("../lib/ipc");
	function finish(written: boolean): void {
		localRowsSaving.delete(sessionId);
		if (!request.cancelled) {
			if (written) localRowsSavedJson.set(sessionId, digest);
			else localRowsSavedJson.delete(sessionId);
		}
		// A debounce may have elapsed during the write. Save the newest full
		// snapshot next (not the snapshot that was queued at that time).
		if (request.queued && !localRowsTimers.has(sessionId)) saveLocalRows(sessionId);
		else if (written && !request.cancelled) evictHiddenLocalRows(sessionId);
	}
	const request: LocalRowsSave = {
		queued: false,
		cancelled: false,
		done: ipc
			.then((m) => request.cancelled ? undefined : m.localRowsSet(sessionId, rows))
			.then(() => finish(true), () => finish(false)),
	};
	localRowsSaving.set(sessionId, request);
}

// Persist each session's local rows whenever they change (debounced); a
// session with settled rows but no stored copy read yet is hydrated first.
function syncLocalRows(sid: string, live: SessionLive, before?: SessionLive): void {
	if (
		live.localEchoes === before?.localEchoes &&
		live.commandOutputs === before?.commandOutputs &&
		live.flowNotices === before?.flowNotices
	) return;
	if (!live.localRowsLoaded) {
		const settled = serializeLocalRows(live.localEchoes ?? [], live.commandOutputs ?? [], live.flowNotices ?? []);
		if (settled.length > 0) loadLocalRows(sid);
		return;
	}
	clearTimeout(localRowsTimers.get(sid));
	localRowsTimers.set(sid, setTimeout(() => {
		localRowsTimers.delete(sid);
		saveLocalRows(sid);
	}, 300));
}

let ipcMod: Promise<typeof IpcModule> | null = null;

let unlisteners: Promise<UnlistenFn>[] | null = null;

/** Wire `rpc:frame`/`rpc:process` once; safe to call at app start. */
export function startLiveEvents(): void {
	if (unlisteners) return;
	const { reduceFrame, reduceProcess } = useLive.getState();
	const batcher = createFrameBatcher((payload) => {
		reduceFrame(payload);
		const frame = payload.frame;
		const ty =
			frame && typeof frame === "object" && "type" in frame && typeof frame.type === "string"
				? frame.type
				: undefined;
		if (
			ty === "model_changed" ||
			ty === "thinking_level_changed" ||
			ty === "turn_end" ||
			ty === "auto_compaction_end"
		) {
			ipcMod ??= import("../lib/ipc");
			void ipcMod
				.then((m) => m.rpcSend(payload.sessionId, { type: "get_state", eventOnly: true }))
				.catch(() => {});
		}
	}, scheduleFlush);
	unlisteners = [
		onRpcFrame(batcher.push),
		onRpcProcess((payload) => {
			// Apply already-received frames before the exit rejects late frames.
			batcher.flush();
			reduceProcess(payload);
			// On (re)attach, seed the subagent map: lifecycle frames before our
			// attach are missed and get_subagents lists the running ones.
			if (payload.running) {
				ipcMod ??= import("../lib/ipc");
				void ipcMod
					.then((m) =>
						m.rpcSend(payload.sessionId, { type: "get_subagents" }),
					)
					.catch(() => {});
				recordDiagnostic({
					event: "frontend.reconnect_started", source: "reconnect",
					occurredAt: new Date().toISOString(), sessionId: payload.sessionId,
				});
				void ipcMod
					.then((m) =>
						m.rpcSend(payload.sessionId, { type: "get_state", eventOnly: true }),
					)
					.then(() => recordDiagnostic({
						event: "frontend.reconnect_finished", source: "reconnect",
						occurredAt: new Date().toISOString(), sessionId: payload.sessionId, outcome: "ok",
					}))
					.catch(() => {
						recordDiagnostic({
							event: "frontend.reconnect_finished", source: "reconnect",
							occurredAt: new Date().toISOString(), sessionId: payload.sessionId, outcome: "error",
						});
					});
			}
		}),
		onSessionsRemoved(pruneRemovedSessions),
		...(typeof onTreeNavigated === "function"
			? [onTreeNavigated((payload) => markTreeNavigated(payload.sessionId))]
			: []),
	];
	// Reconnect emits process (which requests state/subagents above), then missed frames.
	void Promise.all(unlisteners).then(async () => {
		const recovered = await appUpdateReconnect();
		await Promise.all(recovered.map(async (sessionId) => {
			const pending = useLive.getState().sessions[sessionId]?.pendingUi;
			const [list] = await Promise.all([
				rpcPendingUi(sessionId),
				shownTranscripts.has(sessionId) ? refreshTranscriptCache(sessionId, true) : undefined,
			]);
			// Never overwrite a newer request or resurrect one answered during the read.
			const live = useLive.getState().sessions[sessionId];
			if (live?.alive && live.pendingUi === pending && (list.length || pending?.length)) {
				useLive.getState().setPendingUi(sessionId, list);
			}
		}));
	}).catch((error) => {
		toast.error(`${tNow("settingsSections.about.appReconnectFailed")} ${String(error)}`);
	});
}

/** Reset module-level transcript retention bookkeeping (unit tests only). */
export function resetTranscriptRetentionForTest(): void {
	if (warmEvictTimer !== null) {
		clearTimeout(warmEvictTimer);
		warmEvictTimer = null;
	}
	shownTranscripts.clear();
	leftTranscripts = [];
	tailPreviewOrder = [];
	treeNavigatedSessions.clear();
	treeResendSessions.clear();
}

// Auto-wire inside the Tauri webview so module B doesn't touch main.tsx.
if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
	startLiveEvents();
}
