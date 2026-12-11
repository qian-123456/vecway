import type { TranscriptStatItem } from "../../lib/contracts";
import type { LiveRequest, SessionLive } from "../../stores/live";
import { type RequestStat, requestDedupeKey, requestStatFromItem } from "./requestStats";
import { tNow } from "../../stores/language";

export interface ComputedSessionStats {
	rounds: number;
	steps: number;
	totalTokens: number | null;
	inputTokens: number | null;
	outputTokens: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	cacheHitRate: number | null;
	/** Σ request durations reported by the model, failed requests included
	 * (their wait was real wall time); 0 when nothing recorded one. */
	modelDurationMs: number;
	toolDurationMs: number;
	/** Mean of the real per-request `ttft` values of successful requests; null when none were recorded. */
	avgTtftMs: number | null;
	/** Σ output ÷ Σ duration over successful requests that recorded a duration; null when none did. */
	tps: number | null;
	/** Number of successful model requests that recorded a duration. */
	timedRequests: number;
	hasData: boolean;
}

export type SessionStatsLiveInput = Partial<
	Pick<SessionLive, "pendingUserEchoes" | "liveRequests" | "tools">
>;

export const EMPTY_SESSION_STATS: ComputedSessionStats = {
	rounds: 0,
	steps: 0,
	totalTokens: 0,
	inputTokens: 0,
	outputTokens: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cacheHitRate: 0,
	modelDurationMs: 0,
	toolDurationMs: 0,
	avgTtftMs: null,
	tps: null,
	timedRequests: 0,
	hasData: false,
};

interface TranscriptStatsBase {
	length: number;
	rounds: number;
	assistantCount: number;
	toolCallCount: number;
	totalTokens: number | null;
	inputTokens: number | null;
	outputTokens: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	modelDurationMs: number;
	timedOutput: number | null;
	timedMs: number;
	timedRequests: number;
	ttftSum: number;
	ttftCount: number;
	missingTtft: boolean;
	persistedRequestKeys: Set<string>;
	toolCallTs: Map<string, number>;
	toolDurationMs: number;
	toolDurationByCallId: Map<string, number>;
	unresolvedToolResultIds: Set<string>;
}

const baseStatsCache = new WeakMap<readonly TranscriptStatItem[], TranscriptStatsBase>();
let lastBaseRef: WeakRef<readonly TranscriptStatItem[]> | null = null;

function createEmptyBase(): TranscriptStatsBase {
	return {
		length: 0,
		rounds: 0,
		assistantCount: 0,
		toolCallCount: 0,
		totalTokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheRead: 0,
		cacheWrite: 0,
		modelDurationMs: 0,
		timedOutput: 0,
		timedMs: 0,
		timedRequests: 0,
		ttftSum: 0,
		ttftCount: 0,
		missingTtft: false,
		persistedRequestKeys: new Set(),
		toolCallTs: new Map(),
		toolDurationMs: 0,
		toolDurationByCallId: new Map(),
		unresolvedToolResultIds: new Set(),
	};
}

function cloneBase(src: TranscriptStatsBase): TranscriptStatsBase {
	return {
		...src,
		persistedRequestKeys: new Set(src.persistedRequestKeys),
		toolCallTs: new Map(src.toolCallTs),
		toolDurationByCallId: new Map(src.toolDurationByCallId),
		unresolvedToolResultIds: new Set(src.unresolvedToolResultIds),
	};
}

function foldRequestStat(
	acc: Pick<
		TranscriptStatsBase,
		| "totalTokens"
		| "inputTokens"
		| "outputTokens"
		| "cacheRead"
		| "cacheWrite"
		| "modelDurationMs"
		| "timedOutput"
		| "timedMs"
		| "timedRequests"
		| "ttftSum"
		| "ttftCount"
		| "missingTtft"
	>,
	stat: RequestStat,
): void {
	const u = stat.usage;
	acc.inputTokens = acc.inputTokens != null && u?.input != null ? acc.inputTokens + u.input : null;
	acc.outputTokens = acc.outputTokens != null && u?.output != null ? acc.outputTokens + u.output : null;
	acc.cacheRead = acc.cacheRead != null && u?.cacheRead != null ? acc.cacheRead + u.cacheRead : null;
	acc.cacheWrite = acc.cacheWrite != null && u?.cacheWrite != null ? acc.cacheWrite + u.cacheWrite : null;
	acc.totalTokens = acc.totalTokens != null && u?.totalTokens != null ? acc.totalTokens + u.totalTokens : null;

	if (stat.durationMs != null && stat.durationMs > 0) {
		acc.modelDurationMs += stat.durationMs;
		if (!stat.error) {
			acc.timedMs += stat.durationMs;
			acc.timedOutput =
				acc.timedOutput != null && stat.usage?.output != null
					? acc.timedOutput + stat.usage.output
					: null;
			acc.timedRequests++;
		}
	}
	if (stat.ttftMs != null && !stat.error) {
		acc.ttftSum += stat.ttftMs;
		acc.ttftCount++;
	} else if (!stat.error) {
		acc.missingTtft = true;
	}
}

function appendItemsToBase(
	base: TranscriptStatsBase,
	items: readonly TranscriptStatItem[],
	fromIndex: number,
): boolean {
	for (let i = fromIndex; i < items.length; i++) {
		const item = items[i];
		if (item.toolCalls && item.toolCalls.length > 0) {
			const ts = Date.parse(item.ts);
			for (const tc of item.toolCalls) {
				if (base.unresolvedToolResultIds.has(tc.id) || base.toolDurationByCallId.has(tc.id)) {
					return false;
				}
				if (!Number.isNaN(ts)) {
					base.toolCallTs.set(tc.id, ts);
				}
			}
		}
	}

	for (let i = fromIndex; i < items.length; i++) {
		const item = items[i];
		if (item.kind === "user") {
			base.rounds++;
		} else if (item.kind === "assistant" && item.stopReason !== "error") {
			// Failed requests (auto-retried provider errors) produced nothing.
			base.assistantCount++;
		}

		if (item.toolCalls && item.toolCalls.length > 0) {
			base.toolCallCount += item.toolCalls.length;
		}

		const stat = requestStatFromItem(item);
		if (stat) {
			const key = requestDedupeKey(stat);
			if (!base.persistedRequestKeys.has(key)) {
				base.persistedRequestKeys.add(key);
				foldRequestStat(base, stat);
			}
		}

		if (item.kind === "tool_result" && item.toolResult) {
			const tcId = item.toolResult.toolCallId;
			const callTs = base.toolCallTs.get(tcId);
			if (callTs == null) {
				base.unresolvedToolResultIds.add(tcId);
				continue;
			}
			const resultTs = Date.parse(item.ts);
			if (!Number.isNaN(resultTs) && resultTs > callTs) {
				const delta = resultTs - callTs;
				base.toolDurationMs += delta;
				base.toolDurationByCallId.set(tcId, (base.toolDurationByCallId.get(tcId) ?? 0) + delta);
			}
		}
	}

	base.length = items.length;
	return true;
}

function isStrictPrefix(
	prev: readonly TranscriptStatItem[],
	next: readonly TranscriptStatItem[],
): boolean {
	if (prev.length === 0 || prev.length > next.length) return false;
	for (let i = 0; i < prev.length; i++) {
		if (prev[i] !== next[i]) return false;
	}
	return true;
}

function getTranscriptStatsBase(items: readonly TranscriptStatItem[]): TranscriptStatsBase {
	const cached = baseStatsCache.get(items);
	if (cached && cached.length === items.length) {
		lastBaseRef = new WeakRef(items);
		return cached;
	}

	const prevItems = lastBaseRef?.deref();
	if (prevItems && prevItems !== items) {
		const prevBase = baseStatsCache.get(prevItems);
		if (prevBase && prevBase.length === prevItems.length && isStrictPrefix(prevItems, items)) {
			const incremental = cloneBase(prevBase);
			if (appendItemsToBase(incremental, items, prevItems.length)) {
				baseStatsCache.set(items, incremental);
				lastBaseRef = new WeakRef(items);
				return incremental;
			}
		}
	}

	const fresh = createEmptyBase();
	appendItemsToBase(fresh, items, 0);
	baseStatsCache.set(items, fresh);
	lastBaseRef = new WeakRef(items);
	return fresh;
}

/** Real stats of every model request in the session: transcript items first,
 * then the live requests of the current turn not yet in the transcript. */
export function sessionRequestStats(
	items: readonly TranscriptStatItem[] = [],
	live?: SessionStatsLiveInput,
): RequestStat[] {
	const stats: RequestStat[] = [];
	const seen = new Set<string>();
	const push = (stat: RequestStat) => {
		const key = requestDedupeKey(stat);
		if (seen.has(key)) return;
		seen.add(key);
		stats.push(stat);
	};
	for (const item of items) {
		const stat = requestStatFromItem(item);
		if (stat) push(stat);
	}
	// Live requests of the current turn, not yet persisted to the transcript.
	for (const req of newLiveRequestsFromKeys(seen, live)) push(req.stat);
	return stats;
}

/** Live requests whose stat the transcript does not carry yet. */
function newLiveRequestsFromKeys(
	persistedKeys: ReadonlySet<string>,
	live?: SessionStatsLiveInput,
): LiveRequest[] {
	if (!live?.liveRequests?.length) return [];
	const seen = new Set<string>();
	const out: LiveRequest[] = [];
	for (const req of live.liveRequests) {
		const key = requestDedupeKey(req.stat);
		if (persistedKeys.has(key) || seen.has(key)) continue;
		seen.add(key);
		out.push(req);
	}
	return out;
}

export function computeSessionStats(
	items: readonly TranscriptStatItem[] = [],
	live?: SessionStatsLiveInput,
): ComputedSessionStats {
	const base = getTranscriptStatsBase(items);

	let rounds = base.rounds;
	let assistantCount = base.assistantCount;
	let toolCallCount = base.toolCallCount;
	let toolDurationMs = base.toolDurationMs;

	const acc = {
		totalTokens: base.totalTokens,
		inputTokens: base.inputTokens,
		outputTokens: base.outputTokens,
		cacheRead: base.cacheRead,
		cacheWrite: base.cacheWrite,
		modelDurationMs: base.modelDurationMs,
		timedOutput: base.timedOutput,
		timedMs: base.timedMs,
		timedRequests: base.timedRequests,
		ttftSum: base.ttftSum,
		ttftCount: base.ttftCount,
		missingTtft: base.missingTtft,
	};

	// The running turn is not in the transcript page yet: its user message is
	// still a pending echo (reconciled away once the jsonl carries it, so no
	// double count), and each finished live request is a step plus its tools.
	// Failed requests produced nothing and are not steps.
	rounds += live?.pendingUserEchoes?.length ?? 0;
	for (const req of newLiveRequestsFromKeys(base.persistedRequestKeys, live)) {
		if (!req.stat.error) {
			assistantCount++;
			toolCallCount += req.toolCallIds.length;
		}
		foldRequestStat(acc, req.stat);
	}

	// Live tool execution times for the current turn (precise startedAt/endedAt).
	// Subtract any persisted duration for the same toolCallId so we never double-count.
	if (live?.tools) {
		for (const [tcId, tool] of Object.entries(live.tools)) {
			const persistedDuration = base.toolDurationByCallId.get(tcId);
			if (persistedDuration != null) {
				toolDurationMs -= persistedDuration;
			}
			if (tool.startedAt && tool.endedAt && tool.endedAt >= tool.startedAt) {
				toolDurationMs += tool.endedAt - tool.startedAt;
			}
		}
	}

	const steps = assistantCount + toolCallCount;

	// Cache hit rate: cacheRead / total input. `cacheWrite` tokens were computed
	// this request (cache miss, now stored) and `input` is the uncached remainder,
	// so misses = input + cacheWrite, hits = cacheRead.
	const totalInput =
		acc.cacheRead != null && acc.cacheWrite != null && acc.inputTokens != null
			? acc.cacheRead + acc.cacheWrite + acc.inputTokens
			: null;
	const cacheHitRate =
		totalInput == null || acc.cacheRead == null
			? null
			: totalInput > 0
				? Math.min(100, Math.max(0, (acc.cacheRead / totalInput) * 100))
				: 0;

	return {
		rounds,
		steps,
		totalTokens: acc.totalTokens,
		inputTokens: acc.inputTokens,
		outputTokens: acc.outputTokens,
		cacheRead: acc.cacheRead,
		cacheWrite: acc.cacheWrite,
		cacheHitRate,
		modelDurationMs: acc.modelDurationMs,
		toolDurationMs,
		avgTtftMs: !acc.missingTtft && acc.ttftCount > 0 ? acc.ttftSum / acc.ttftCount : null,
		tps: acc.timedMs > 0 && acc.timedOutput != null ? acc.timedOutput / (acc.timedMs / 1000) : null,
		timedRequests: acc.timedRequests,
		hasData: rounds > 0 || steps > 0 || (acc.totalTokens != null && acc.totalTokens > 0),
	};
}

export function formatDuration(ms: number): string {
	if (!ms || ms <= 0) return tNow("chatView.sessionStats.durationZero");
	const totalSec = Math.round(ms / 1000);
	if (totalSec < 60) {
		return tNow("chatView.sessionStats.durationSecs", { s: totalSec });
	}
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) {
		return secs > 0
			? tNow("chatView.sessionStats.durationMinsSecs", { m: mins, s: secs })
			: tNow("chatView.sessionStats.durationMins", { m: mins });
	}
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins > 0
		? tNow("chatView.sessionStats.durationHoursMins", { h: hours, m: remMins })
		: tNow("chatView.sessionStats.durationHours", { h: hours });
}

export function formatTokens(tokens: number): string {
	if (!tokens || tokens <= 0) return "0 tok";
	if (tokens >= 1_000_000_000) {
		return `${(tokens / 1_000_000_000).toFixed(1)}B tok`;
	}
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1)}M tok`;
	}
	if (tokens >= 1_000) {
		return `${(tokens / 1_000).toFixed(1)}k tok`;
	}
	return `${tokens} tok`;
}
