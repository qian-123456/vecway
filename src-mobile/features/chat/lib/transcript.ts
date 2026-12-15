/**
 * Transcript buffer: incremental page merge (offset / tailId / reset), cross-page tool results,
 * request stats side table and optimistic-message reconciliation. Pure: never mutates its inputs.
 */
import { appendUnique, normalizeTranscript, resultDetails } from "../../../core/normalize";
import type { Item, ToolItem, TranscriptItem, TranscriptPage } from "../../../core/types";
import { requestStatFromItem, type RequestStat } from "./requestStats";

export interface TranscriptState {
	items: Item[];
	/** Byte offset to resume reading from (`?from=`). */
	offset: number;
	/** Id of the entry ending at `offset`; lets the server detect a rewritten file. */
	tailId: string | null;
	/** Per assistant item id: request stats (duration/ttft are not part of the normalized Item). */
	stats: Record<string, RequestStat>;
	/** Raw id → parentId for every transcript entry (including hidden/tool_result rows dropped during normalization). */
	parentById?: Record<string, string | null>;
	/** True when older visible items exist before `oldestIndex` on the server. */
	hasMore: boolean;
	/** Exclusive upper index into server visible items for the next `loadOlder()` page. */
	oldestIndex: number | null;
	/** True while an older-history page request is in flight. */
	loadingOlder: boolean;
}

export const EMPTY_TRANSCRIPT: TranscriptState = {
	items: [],
	offset: 0,
	tailId: null,
	stats: {},
	parentById: {},
	hasMore: false,
	oldestIndex: null,
	loadingOlder: false,
};

export interface MergeResult {
	state: TranscriptState;
	/** Texts of user rows that arrived with this page (for optimistic reconciliation). */
	newUserTexts: string[];
	changed: boolean;
}

export interface TranscriptQueryOptions {
	limit?: number;
	before?: number;
}

/** Query string of the next transcript read (initial tail page, incremental append, or older-history page). */
export function transcriptQuery(
	state: Pick<TranscriptState, "offset" | "tailId">,
	opts?: TranscriptQueryOptions,
): string {
	if (opts?.before !== undefined) {
		const limitPart = opts.limit !== undefined ? `&limit=${opts.limit}` : "";
		return `from=0&before=${opts.before}${limitPart}`;
	}
	const base = `from=${state.offset}${state.tailId ? `&tail=${encodeURIComponent(state.tailId)}` : ""}`;
	if (state.offset === 0 && opts?.limit !== undefined) {
		return `${base}&limit=${opts.limit}`;
	}
	return base;
}

/** Locate the tool a result belongs to in already-buffered rows (a result can land in a later page than its call). */
function ownerIndex(items: readonly Item[], callId: string): number {
	for (let i = items.length - 1; i >= 0; i--) {
		const tools = items[i].tools;
		for (let k = tools.length - 1; k >= 0; k--) if (tools[k].id === callId) return i;
	}
	return -1;
}

/**
 * Tool calls of fresh assistant rows start "running" (= unresolved): core marks every call `done`, but a call
 * without a persisted result is still pending (or was aborted) and must not show a success state.
 */
function markUnresolved(items: Item[], raw: readonly TranscriptItem[]): void {
	const resolved = new Set<string>();
	for (const r of raw) if (r && r.kind === "tool_result" && r.toolResult) resolved.add(r.toolResult.toolCallId);
	for (const it of items) {
		if (it.kind !== "assistant" || !it.tools.length) continue;
		it.tools = it.tools.map((t) => (resolved.has(t.id) ? t : { ...t, status: "running" as const }));
	}
}

export function mergePage(prev: TranscriptState, page?: TranscriptPage | null): MergeResult {
	if (!page) return { state: prev, newUserTexts: [], changed: false };
	const base = page.reset ? EMPTY_TRANSCRIPT : prev;
	let items = base.items;
	let stats = base.stats;
	let parentById = base.parentById ?? {};
	let parentChanged = false;
	const raw = (page.items ?? []).filter((r): r is TranscriptItem => !!r);
	for (const r of raw) {
		if (!r.id) continue;
		const nextParent = r.parentId ?? null;
		if (parentById[r.id] !== nextParent || !(r.id in parentById)) {
			if (!parentChanged) parentById = { ...parentById };
			parentById[r.id] = nextParent;
			parentChanged = true;
		}
	}
	let patched = false;
	const rest: TranscriptItem[] = [];
	for (const r of raw) {
		if (r.kind === "tool_result" && r.toolResult) {
			const idx = ownerIndex(items, r.toolResult.toolCallId);
			if (idx >= 0) {
				const owner = items[idx];
				const res = r.toolResult;
				const details = resultDetails(res.details);
				const diff = details?.diff;
				const tools: ToolItem[] = owner.tools.map((t) => {
					if (t.id !== res.toolCallId) return t;
					const nextDiff = diff ?? t.diff;
					const nextDetails = details ? { ...t.details, ...details } : t.details;
					return {
						...t,
						status: res.isError ? "error" : "done",
						result: res.text || "",
						...(nextDiff ? { diff: nextDiff } : {}),
						...(nextDetails ? { details: nextDetails } : {}),
						...(res.images?.length ? { images: res.images } : {}),
					};
				});
				if (items === base.items) items = items.slice();
				items[idx] = { ...owner, tools };
				patched = true;
				continue;
			}
		}
		rest.push(r);
	}
	const fresh = normalizeTranscript(rest);
	markUnresolved(fresh, rest);
	for (const r of rest) {
		if (r.kind !== "assistant") continue;
		const stat = requestStatFromItem(r);
		if (stat) {
			// Empty polls and user/tool-only pages need no history-sized stats copy.
			if (stats === base.stats) stats = { ...base.stats };
			stats[r.id] = stat;
		}
	}
	const merged = appendUnique(items, fresh);
	// appendUnique already excluded buffered IDs. Only a reset starts from an
	// empty buffer and needs an extra lookup against the previous transcript.
	const replayIds = page.reset ? new Set(prev.items.map((item) => item.id)) : null;
	const newUserTexts: string[] = [];
	for (let i = items.length; i < merged.length; i++) {
		const row = merged[i];
		if (row.role === "user" && row.text && !replayIds?.has(row.id)) newUserTexts.push(row.text.trim());
	}
	const offset = page.nextOffset || base.offset;
	const tailId = page.tailId ?? null;
	const hasMore = typeof page.hasMore === "boolean" ? page.hasMore : base.hasMore;
	const oldestIndex = typeof page.oldestIndex === "number" ? page.oldestIndex : base.oldestIndex;
	const loadingOlder = page.reset ? false : base.loadingOlder;
	const changed =
		!!page.reset ||
		patched ||
		parentChanged ||
		merged !== items ||
		offset !== prev.offset ||
		tailId !== prev.tailId ||
		hasMore !== prev.hasMore ||
		oldestIndex !== prev.oldestIndex;
	return { state: { items: merged, offset, tailId, stats, parentById, hasMore, oldestIndex, loadingOlder }, newUserTexts, changed };
}

/**
 * Prepend an older transcript page (`?from=0&before=<oldestIndex>&limit=...`) before existing items
 * while preserving live tail cursors (`offset`, `tailId`) and existing item object references.
 */
export function prependOlderPage(prev: TranscriptState, page?: TranscriptPage | null): MergeResult {
	if (!page) {
		if (!prev.loadingOlder) return { state: prev, newUserTexts: [], changed: false };
		return { state: { ...prev, loadingOlder: false }, newUserTexts: [], changed: false };
	}
	const raw = (page.items ?? []).filter((r): r is TranscriptItem => !!r);
	let parentById = prev.parentById ?? {};
	let parentChanged = false;
	for (const r of raw) {
		if (!r.id) continue;
		const nextParent = r.parentId ?? null;
		if (parentById[r.id] !== nextParent || !(r.id in parentById)) {
			if (!parentChanged) parentById = { ...parentById };
			parentById[r.id] = nextParent;
			parentChanged = true;
		}
	}
	const older = normalizeTranscript(raw);
	markUnresolved(older, raw);
	const stats = { ...prev.stats };
	for (const r of raw) {
		if (r.kind !== "assistant" || stats[r.id]) continue;
		const stat = requestStatFromItem(r);
		if (stat) stats[r.id] = stat;
	}

	const existingIds = new Set(prev.items.map((item) => item.id));
	const uniqueOlder = older.filter((item) => !existingIds.has(item.id));

	// Reconcile orphan tool_result rows at the start of `prev.items` whose call sits in `uniqueOlder`.
	const consumedPrev = new Set<number>();
	if (uniqueOlder.length > 0) {
		for (let i = 0; i < prev.items.length; i++) {
			const row = prev.items[i];
			if (row.kind !== "tool_result" || row.tools.length !== 1) break;
			const orphan = row.tools[0];
			const idx = ownerIndex(uniqueOlder, orphan.id);
			if (idx < 0) continue;
			const owner = uniqueOlder[idx];
			uniqueOlder[idx] = {
				...owner,
				tools: owner.tools.map((t) =>
					t.id === orphan.id
						? {
								...t,
								status: orphan.status,
								result: orphan.result,
								...(orphan.diff ? { diff: orphan.diff } : {}),
								...(orphan.details ? { details: { ...t.details, ...orphan.details } } : {}),
								...(orphan.images ? { images: orphan.images } : {}),
							}
						: t,
				),
			};
			consumedPrev.add(i);
		}
	}

	const keptPrev = consumedPrev.size > 0 ? prev.items.filter((_, i) => !consumedPrev.has(i)) : prev.items;
	const items = uniqueOlder.length > 0 ? [...uniqueOlder, ...keptPrev] : keptPrev;
	const hasMore = typeof page.hasMore === "boolean" ? page.hasMore : false;
	const oldestIndex = typeof page.oldestIndex === "number" ? page.oldestIndex : hasMore ? prev.oldestIndex : 0;
	const changed = uniqueOlder.length > 0 || consumedPrev.size > 0 || parentChanged;
	return {
		state: {
			items,
			offset: prev.offset,
			tailId: prev.tailId,
			stats,
			parentById,
			hasMore,
			oldestIndex,
			loadingOlder: false,
		},
		newUserTexts: [],
		changed,
	};
}

/* ---------------------------------------------------------------- optimistic */

export interface OptimisticMsg {
	/** Local id, stable across renders. */
	id: string;
	/** Prompt text exactly as sent (attachment tokens included). */
	text: string;
	/** Object URLs of attached images, shown in the pending bubble. */
	imageUrls: string[];
	failed?: boolean;
}

/**
 * Drop optimistic bubbles that the transcript now shows. The match also accepts a persisted text that
 * ends with the optimistic one.
 */
export function reconcileOptimistic(optimistic: readonly OptimisticMsg[], newUserTexts: readonly string[]): OptimisticMsg[] {
	if (!newUserTexts.length || !optimistic.length) return optimistic as OptimisticMsg[];
	const pool = newUserTexts.slice();
	const keep = optimistic.filter((o) => {
		const want = o.text.trim();
		const k = pool.findIndex((u) => u === want || u.endsWith(want));
		if (k >= 0) {
			pool.splice(k, 1);
			return false;
		}
		return true;
	});
	return keep.length === optimistic.length ? (optimistic as OptimisticMsg[]) : keep;
}
