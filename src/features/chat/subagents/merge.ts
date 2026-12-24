/**
 * Merge all data sources for one `task` tool call into display rows:
 * args (batch items) < details.progress/results < subagent_list summaries
 * < live subagent frames (newest wins). Pure + tested via live.test coverage
 * of the reducer; kept out of the component for clarity.
 */

import type { SubagentRunSegment, SubagentSummary } from "../../../lib/contracts";
import type { SubagentInfo } from "../../../stores/live";
import type {
	AgentProgress,
	SingleResult,
	SubagentStatus,
	TaskToolDetails,
} from "./types";

export interface TaskArgItem {
	id: string;
	agent?: string;
	task?: string;
	assignment?: string;
	description?: string;
	solutionSpace?: string;
}

export interface AgentRow {
	id: string;
	index: number;
	agent?: string;
	agentSource?: string;
	status: SubagentStatus;
	/** One-line label: description or first task line. */
	line?: string;
	assignment?: string;
	/** Verbatim prompt (progress.task / arg.task / file summary preview). */
	task?: string;
	/** provider/id from live progress or the jsonl model_change. */
	model?: string;
	modelRole?: string;
	thinkingLevel?: string;
	toolCount?: number;
	requests?: number;
	tokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	cost?: number;
	durationMs?: number;
	startedAt?: string;
	endedAt?: string;
	runSegments?: SubagentRunSegment[];
	currentTool?: string;
	currentToolDetail?: string;
	recentTools?: AgentProgress["recentTools"];
	output?: string;
	outputPath?: string;
	/** Absolute path of the `<id>.jsonl` session file (for the transcript tab). */
	filePath?: string;
	/** The disk id may include a numeric prefix absent from the dispatch args. */
	transcriptId?: string;
	/** Latest lifecycle/progress frame, for comparing with a stale disk snapshot. */
	lastUpdate?: number;
	error?: string;
	abortReason?: string;
	/** Nested task details (sub-subagents) from live progress. */
	inflightTaskDetails?: TaskToolDetails | null;
	/** Free-form description of the solution space the dispatcher gave this task. */
	solutionSpace?: string;
	/** Shared `context` of the parent `task` call. */
	sharedContext?: string;
}

const asObj = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

const asStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v : undefined;

const asNum = (v: unknown): number | undefined => {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string") {
		const n = Number.parseFloat(v);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
};

export function asTaskDetails(v: unknown): TaskToolDetails | null {
	const o = asObj(v);
	if (!Array.isArray(o.results) && !Array.isArray(o.progress) && !o.async) {
		return null;
	}
	return o as unknown as TaskToolDetails;
}

/** Parse `task` args: batch `{context, tasks[]}` or flat `{agent, task}`. */
export function parseTaskArgs(args: unknown): {
	context?: string;
	items: TaskArgItem[];
} {
	const o = asObj(args);
	const context = asStr(o.context);
	const raw = Array.isArray(o.tasks) ? o.tasks : null;
	if (raw) {
		return {
			context,
			items: raw.map((t, i) => {
				const it = asObj(t);
				return {
					id:
						asStr(it.id) ??
						asStr(it.name) ??
						`#${i + 1}`,
					agent: asStr(it.agent),
					task: asStr(it.task),
					assignment: asStr(it.assignment),
					description: asStr(it.description),
					solutionSpace: asStr(it.solutionSpace),
				};
			}),
		};
	}
	// Flat form: one implicit agent.
	if (asStr(o.task) || asStr(o.agent)) {
		return {
			context,
			items: [
				{
					id: asStr(o.id) ?? asStr(o.name) ?? "#1",
					agent: asStr(o.agent),
					task: asStr(o.task),
					assignment: asStr(o.assignment),
					description: asStr(o.description),
					solutionSpace: asStr(o.solutionSpace),
				},
			],
		};
	}
	return { context, items: [] };
}

export const normStatus = (s: unknown): SubagentStatus | undefined => {
	switch (s) {
		case "pending":
		case "running":
		case "completed":
		case "failed":
		case "aborted":
			return s;
		case "started":
			return "running";
		case "error":
			return "failed";
		case "abort":
		case "cancelled":
		case "canceled":
			return "aborted";
		default:
			return undefined;
	}
};

/** First non-empty line, used as the row label fallback (omp's fixed prompt prefix dropped). */
const firstLine = (t?: string): string | undefined =>
	t
		?.replace(/^Complete assignment thoroughly:\s*/, "")
		.split("\n")
		.map((l) => l.trim())
		.find(Boolean);

export const isTerminalStatus = (s: SubagentStatus | undefined): boolean =>
	s === "completed" || s === "failed" || s === "aborted";

/** Sum active duration across run segments (ignoring invalid/non-positive spans). */
export function segmentsDurationMs(
	segments: readonly SubagentRunSegment[] | undefined,
): number | undefined {
	if (!segments || segments.length === 0) return undefined;
	let total = 0;
	let hasValid = false;
	for (const seg of segments) {
		const start = Date.parse(seg.startedAt);
		const end = Date.parse(seg.endedAt);
		if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
		hasValid = true;
		if (end > start) total += end - start;
	}
	return hasValid && total > 0 ? total : undefined;
}

/** Active elapsed ms while running: prior closed segments plus current segment's live span. */
export function runningElapsedMs(
	segments: readonly SubagentRunSegment[] | undefined,
	startedAt: string | undefined,
	now: number,
): number | undefined {
	if (segments && segments.length > 0) {
		const last = segments[segments.length - 1];
		const lastStart = Date.parse(last.startedAt);
		if (Number.isFinite(lastStart)) {
			const prior = segmentsDurationMs(segments.slice(0, -1)) ?? 0;
			return prior + Math.max(0, now - lastStart);
		}
	}
	const start = startedAt ? Date.parse(startedAt) : Number.NaN;
	return Number.isFinite(start) ? Math.max(0, now - start) : undefined;
}

export const isFailure = (status: SubagentStatus): boolean => status === "failed" || status === "aborted";

/** Terminal evidence is scoped to one run. Without evidence of a newer run,
 * a success heuristic must never erase an explicit failure or cancellation. */
export function statusForRun(
	recorded: SubagentSummary | AgentRow | undefined,
	{ status, lastUpdate, startedAt, endedAt, runSegments }: Pick<AgentRow, "status" | "lastUpdate" | "startedAt" | "endedAt" | "runSegments">,
): SubagentStatus {
	if (!recorded || recorded.status === status) return status;
	const segments = recorded.runSegments;
	const recordedStart = segments?.[segments.length - 1]?.startedAt ?? recorded.startedAt;
	const incomingStart = runSegments?.[runSegments.length - 1]?.startedAt ?? startedAt;
	if (recordedStart && incomingStart) {
		const order = Date.parse(incomingStart) - Date.parse(recordedStart);
		if (order < 0) return recorded.status;
		if (order > 0) return status;
	}
	lastUpdate ??= endedAt ? Date.parse(endedAt) : undefined;
	if (lastUpdate !== undefined) {
		if (recordedStart && Date.parse(recordedStart) > lastUpdate) return recorded.status;
		const recordedEnd = recorded.endedAt ? Date.parse(recorded.endedAt) : Number.NaN;
		if (status !== "pending" && lastUpdate > recordedEnd) return status;
	}
	if (isFailure(status)) return status;
	if (isTerminalStatus(recorded.status)) return recorded.status;
	return status === "pending" ? recorded.status : status;
}

export function cleanFailureText(value: unknown): string | undefined {
	const text = asStr(value);
	return text?.replace(/^[\t ]*raw-http-request(?:-save-failed)?=.*(?:\r?\n)?/gm, "").trim() || undefined;
}

/** omp SingleResult can omit status entirely; exitCode=0 plus an explicit
 * runner error is still a failure, and aborts can have a nonzero exit. */
function resultStatus(result: SingleResult): SubagentStatus | undefined {
	const status = normStatus(result.status);
	if (status === "aborted" || result.aborted || asStr(result.abortReason)) return "aborted";
	const exit = asNum(result.exitCode);
	if (asStr(result.error) || (exit !== undefined && exit !== 0)) return "failed";
	return status ?? (exit === 0 ? "completed" : undefined);
}

function applyProgress(row: AgentRow, p: AgentProgress | SingleResult) {
	row.agent ??= asStr(p.agent);
	row.agentSource ??= asStr(p.agentSource);
	row.assignment ??= asStr(p.assignment);
	row.task ??= asStr(p.task);
	row.line ??= asStr(p.description) ?? firstLine(row.task ?? row.assignment);
	row.model ??=
		asStr(p.resolvedModelIdentity) ?? asStr(p.resolvedModel);
	row.modelRole ??= asStr(p.modelRole);
	row.thinkingLevel ??= asStr(p.resolvedThinkingLevel);
	row.toolCount ??= asNum(p.toolCount);
	row.requests ??= asNum(p.requests);
	row.tokens ??= asNum(p.tokens);
	row.contextTokens ??= asNum(p.contextTokens);
	row.contextWindow ??= asNum(p.contextWindow);
	const cost = asNum(p.cost);
	if (cost !== undefined && cost > 0) row.cost = cost;
	const dur = asNum(p.durationMs);
	if (dur !== undefined && dur > 0) row.durationMs = dur;
	row.currentTool = asStr(p.currentTool);
	row.currentToolDetail =
		asStr(p.currentToolIntent) ??
		asStr(p.currentToolArgsKey) ??
		(typeof p.currentToolArgs === "string" ? p.currentToolArgs : undefined);
	row.recentTools = Array.isArray(p.recentTools) ? p.recentTools : [];
	if (p.inflightTaskDetails) row.inflightTaskDetails = p.inflightTaskDetails;
	const r = p as SingleResult;
	row.output ??= asStr(r.output);
	row.outputPath ??= asStr(r.outputPath);
	if (isFailure(row.status)) {
		row.error = cleanFailureText(r.error) ?? cleanFailureText(r.stderr) ?? row.error ?? cleanFailureText(p.retryFailure?.errorMessage);
		row.abortReason ??= cleanFailureText(r.abortReason);
	}
}

function applySummary(row: AgentRow, s: SubagentSummary, callEndedAt?: number | null) {
	// The parent end time is an upper bound on this result, never the
	// child's duration or proof that this result is newer than the disk.
	const segment = s.runSegments?.[s.runSegments.length - 1];
	const newerRun = segment && (callEndedAt != null
		? Date.parse(segment.startedAt) > callEndedAt
		: (s.runSegments?.length ?? 0) > 1);
	row.status = newerRun ? s.status : statusForRun(s, row);
	if (newerRun) {
		row.error = row.abortReason = row.output = undefined;
	}
	row.transcriptId = s.id;
	row.model ??= s.model ?? undefined;
	row.thinkingLevel ??= s.thinkingLevel ?? undefined;
	row.line ??= firstLine(s.prompt ?? undefined);
	if (s.toolCallCount) row.toolCount = s.toolCallCount;
	if (s.requestCount) row.requests = s.requestCount;
	if (s.tokens != null) row.tokens = s.tokens;
	if (s.cost != null) row.cost = s.cost;
	if (s.startedAt) row.startedAt = s.startedAt;
	if (s.endedAt) row.endedAt = s.endedAt;
	if (s.runSegments?.length) row.runSegments = s.runSegments;
	row.outputPath ??= s.outputPath ?? undefined;
	row.filePath ??= s.filePath;
	const segMs = segmentsDurationMs(s.runSegments);
	if (segMs !== undefined) {
		row.durationMs = segMs;
	} else if (s.startedAt && s.endedAt) {
		const ms = Date.parse(s.endedAt) - Date.parse(s.startedAt);
		if (Number.isFinite(ms) && ms > 0) row.durationMs = ms;
	}
}

const normPrompt = (t?: string | null): string =>
	(t ?? "")
		.replace(/^Complete assignment thoroughly:\s*/, "")
		.replace(/\s+/g, " ")
		.trim();

/** True when a file summary's prompt is the same task text as this row's. */
function promptMatches(row: AgentRow, prompt: string | null): boolean {
	const p = normPrompt(prompt);
	if (!p) return false;
	for (const t of [row.task, row.assignment]) {
		const n = normPrompt(t);
		if (n && (n === p || p.startsWith(n) || n.startsWith(p))) return true;
	}
	return false;
}

function applyLive(row: AgentRow, s: SubagentInfo) {
	row.status = statusForRun(row, s);
	if (row.status === s.status) row.lastUpdate = s.lastUpdate;
	row.agent ??= s.agent;
	row.agentSource ??= s.agentSource;
	row.assignment ??= s.assignment;
	row.task ??= s.task;
	row.line ??= s.description ?? firstLine(s.task);
	if (s.progress) applyProgress(row, s.progress);
	row.filePath ??= s.sessionFile;
}

/**
 * `liveSubagents`: `useLive` subagent map; only entries whose
 * `parentToolCallId` equals `toolCallId` are merged.
 */
export function mergeAgents(input: {
	args: unknown;
	details: TaskToolDetails | null;
	fileList?: SubagentSummary[] | null;
	liveSubagents?: Record<string, SubagentInfo>;
	toolCallId: string;
	/**
	 * Outcome of the dispatching tool call. An `error` call started nothing
	 * beyond what its own details/live entries prove: file summaries (matched
	 * by id or prompt, so they can belong to a later re-dispatch) never enrich
	 * its rows, and rows nothing confirms as running end up failed.
	 */
	callStatus?: "running" | "done" | "error" | "called";
	callEndedAt?: number | null;
	/** Tool result text, used as the failure reason of settled rows. */
	resultText?: string;
}): { context?: string; rows: AgentRow[] } {
	const { context, items } = parseTaskArgs(input.args);
	const rows = new Map<string, AgentRow>();
	const byIndex = new Map<number, AgentRow>();
	const get = (id: string, index?: number): AgentRow => {
		let r = rows.get(id);
		if (!r && index !== undefined && byIndex.has(index)) {
			// Positional placeholders and named args may acquire an omp numeric
			// prefix when the actual child id arrives for this index.
			const placeholder = byIndex.get(index)!;
			if (placeholder.id.startsWith("#") || id.replace(/^\d+-/, "") === placeholder.id) {
				rows.delete(placeholder.id);
				placeholder.id = id;
				rows.set(id, placeholder);
				return placeholder;
			}
		}
		if (!r) {
			r = { id, index: index ?? rows.size, status: "pending" };
			rows.set(id, r);
			if (index !== undefined && !byIndex.has(index)) {
				byIndex.set(index, r);
			}
		}
		return r;
	};

	items.forEach((it, i) => {
		const r = get(it.id, i);
		r.index = i;
		r.agent = it.agent;
		r.assignment = it.assignment;
		r.task = it.task ?? it.assignment;
		r.line = it.description ?? firstLine(r.task);
		r.solutionSpace = it.solutionSpace;
	});

	const owned = new Set<string>();
	const progress = input.details?.progress;
	if (Array.isArray(progress)) {
		for (const p of progress) {
			const id = asStr(p.id);
			if (!id) continue;
			const idx = asNum(p.index);
			const r = get(id, idx);
			owned.add(r.id);
			if (idx !== undefined) r.index = idx;
			r.status = normStatus(p.status) ?? r.status;
			applyProgress(r, p);
		}
	}
	const results = input.details?.results;
	if (Array.isArray(results)) {
		for (const res of results) {
			const id = asStr(res.id);
			if (!id) continue;
			const idx = asNum(res.index);
			const r = get(id, idx);
			owned.add(r.id);
			if (idx !== undefined) r.index = idx;
			const outcome = resultStatus(res);
			if (outcome && (isTerminalStatus(outcome) || !isTerminalStatus(r.status))) {
				r.status = outcome;
			}
			applyProgress(r, res);
		}
	}
	// A lifecycle frame can be the only source of the child's real id.
	const live = Object.entries(input.liveSubagents ?? {}).filter(([, s]) => s.parentToolCallId === input.toolCallId);
	for (const [id, s] of live) owned.add(get(id, s.index).id);
	// The file list holds every subagent of the whole session; it only enriches
	// rows that already belong to this tool call, never adds rows.
	const failedCall = input.callStatus === "error";
	const unmatched = [...rows.values()].filter(
		(r) => !failedCall || owned.has(r.id),
	);
	for (const s of input.fileList ?? []) {
		const byId = rows.get(s.id);
		const target =
			(byId && (!failedCall || owned.has(s.id)) ? byId : undefined) ??
			unmatched.find((r) => !r.filePath && promptMatches(r, s.prompt));
		if (target) applySummary(target, s, input.callEndedAt);
	}
	const confirmedLive = new Set<string>();
	for (const [id, s] of live) {
		const r = get(id, s.index);
		applyLive(r, s);
		if (!isTerminalStatus(normStatus(s.status))) confirmedLive.add(r.id);
	}
	// Only the child's own timestamps/durations are trusted. The parent call's
	// start/end spans the whole batch and must not be used as a per-agent time;
	// unknown stays unknown.
	for (const r of rows.values()) {
		if (!isFailure(r.status)) {
			r.error = undefined;
			r.abortReason = undefined;
		}
		if (!isTerminalStatus(r.status)) continue;
		const segMs = segmentsDurationMs(r.runSegments);
		if (segMs !== undefined) {
			r.durationMs = segMs;
		} else if (r.startedAt && r.endedAt) {
			const ms = Date.parse(r.endedAt) - Date.parse(r.startedAt);
			if (Number.isFinite(ms) && ms > 0) r.durationMs = ms;
		}
	}
	if (failedCall) {
		const why = cleanFailureText(input.resultText);
		for (const r of rows.values()) {
			if (isFailure(r.status)) r.error ??= why;
			if (isTerminalStatus(r.status) || confirmedLive.has(r.id)) continue;
			r.status = "failed";
			r.error ??= why;
			r.currentTool = undefined;
			r.currentToolDetail = undefined;
		}
	}

	const rowsOut = [...rows.values()].sort(
		(a, b) => a.index - b.index || a.id.localeCompare(b.id),
	);
	for (const r of rowsOut) {
		if (context) r.sharedContext = context;
	}
	return { context, rows: rowsOut };
}
