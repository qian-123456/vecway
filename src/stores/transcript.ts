import type {
	TranscriptItem,
	TranscriptStatItem,
	TranscriptWindowAfterCursor,
	TranscriptWindowCursor,
	TranscriptWindowPage,
} from "../lib/contracts";
import { getTranscript, getTranscriptWindow } from "../lib/ipc";
import { buildPreview, stripImageMarkers } from "../lib/transcriptPreview";
import type { TrimPlan } from "../features/chat/historyWindowPolicy";
import { transcriptTodoPhases } from "../features/chat/subagents/sessionPlan";
import { isPartialHistoryWindow, isTreeNavigatedSession, reconcileIndexedEchoes, reconcilePagedEchoes, useLive } from "./live";
import { useTree } from "./tree";
import { readingPosition } from "./readingPosition";

const requests = new Map<string, symbol>();
const olderRequests = new Map<string, Promise<boolean>>();
const newerRequests = new Map<string, Promise<boolean>>();
const hydrateRequests = new Map<string, Promise<boolean>>();
const fullRequests = new Map<string, {
	promise: Promise<boolean>;
	messageOnly: boolean;
	catchUp?: Promise<boolean>;
}>();

function joinFullRead(sessionId: string, messageOnly = false): Promise<boolean> | undefined {
	const request = fullRequests.get(sessionId);
	if (!request) return;
	// A refresh or tree navigation sharing the read still needs its result
	// even when the original question jump has since been interrupted.
	if (!messageOnly) request.messageOnly = false;
	return request.promise;
}

function sameCursor(a: TranscriptWindowCursor | null | undefined, b: TranscriptWindowCursor): boolean {
	return (
		a?.beforeOffset === b.beforeOffset &&
		(a.beforeId ?? null) === (b.beforeId ?? null) &&
		a.snapshotOffset === b.snapshotOffset &&
		a.stamp === b.stamp
	);
}

function sameAfterCursor(
	a: TranscriptWindowAfterCursor | null | undefined,
	b: TranscriptWindowAfterCursor,
): boolean {
	return (
		a?.afterOffset === b.afterOffset &&
		(a.afterId ?? null) === (b.afterId ?? null) &&
		a.snapshotOffset === b.snapshotOffset &&
		a.stamp === b.stamp
	);
}

/** Project a resident display item into the compact whole-session stats shape
 * (matching Rust's `WindowLine::into_stats`) before trimming a full window. */
function projectStatItem(item: TranscriptItem, needsAnswer: boolean): TranscriptStatItem | null {
	if (item.kind === "user") {
		return {
			id: item.id,
			kind: "user",
			ts: item.ts,
			...(item.userSubmittedAt !== undefined && { userSubmittedAt: item.userSubmittedAt }),
			...(!item.hidden && { tracePreview: buildPreview([stripImageMarkers(item.text ?? "")], "") }),
		};
	}
	if (item.kind === "assistant") {
		const tracePreview = needsAnswer && !item.hidden && item.text ? buildPreview([item.text], "") : "";
		return {
			id: item.id,
			kind: "assistant",
			ts: item.ts,
			...(tracePreview && { tracePreview }),
			stopReason: item.stopReason,
			usage: item.usage,
			duration: item.duration,
			completedAt: item.completedAt,
			ttft: item.ttft,
			errorMessage: item.errorMessage,
			toolCalls: item.toolCalls.map((c) => ({ id: c.id })),
		};
	}
	if (item.kind === "custom" && item.todoPhases !== undefined) {
		return { id: item.id, kind: "custom", ts: item.ts };
	}
	if (item.kind === "tool_result") {
		return {
			id: item.id,
			kind: "tool_result",
			ts: item.ts,
			toolResult: item.toolResult ? { toolCallId: item.toolResult.toolCallId } : null,
		};
	}
	return null;
}

function projectStatsFromItems(items: readonly TranscriptItem[]): TranscriptStatItem[] {
	const out: TranscriptStatItem[] = [];
	let needsAnswer = false;
	let previousPlan: TranscriptStatItem | undefined;
	for (const item of items) {
		const stat = projectStatItem(item, needsAnswer);
		if (!stat) continue;
		const phases = transcriptTodoPhases(item);
		if (phases) {
			if (previousPlan) delete previousPlan.todoPhases;
			stat.todoPhases = phases;
			previousPlan = stat;
		}
		if (stat.tracePreview !== undefined) needsAnswer = stat.kind === "user";
		out.push(stat);
	}
	return out;
}

function mergeStatsById(
	base: readonly TranscriptStatItem[],
	extra: readonly TranscriptStatItem[],
): TranscriptStatItem[] {
	if (extra.length === 0) return [...base];
	const seen = new Set<string>();
	let planIndex = -1;
	for (let i = 0; i < base.length; i++) {
		seen.add(base[i].id);
		if (base[i].todoPhases !== undefined) planIndex = i;
	}
	const merged = [...base];
	for (const item of extra) {
		if (!seen.has(item.id)) {
			seen.add(item.id);
			// Deltas carry their own latest snapshot. Release the previous one
			// without mutating the old window's shared rows.
			if (item.todoPhases !== undefined) {
				if (planIndex >= 0) merged[planIndex] = { ...merged[planIndex], todoPhases: undefined };
				planIndex = merged.length;
			}
			merged.push(item);
		}
	}
	return merged;
}

/** A removed session must not be recreated by reads already in flight. */
export function invalidateTranscriptCache(sessionIds: readonly string[]): void {
	for (const sessionId of sessionIds) {
		requests.delete(sessionId);
		olderRequests.delete(sessionId);
		newerRequests.delete(sessionId);
		hydrateRequests.delete(sessionId);
		fullRequests.delete(sessionId);
	}
}

/** Every writer of a real session's transcript cache shares request ordering. */
export function refreshTranscriptCache(sessionId: string, incremental = false): Promise<boolean> {
	const full = fullRequests.get(sessionId);
	if (full) {
		full.messageOnly = false;
		// A jump may have captured EOF before the last streaming frame was
		// flushed. One verified tail read covers all boundaries it overlapped.
		if (incremental) {
			return full.catchUp ??= full.promise.then((applied) =>
				applied && useLive.getState().sessions[sessionId] && !requests.has(sessionId)
					? readTranscriptCache(sessionId, true) : false,
			);
		}
		return full.promise;
	}
	if (incremental && useLive.getState().sessions[sessionId]?.historyWindow) {
		return appendTranscriptWindow(sessionId);
	}
	return readTranscriptCache(sessionId, incremental);
}

async function appendTranscriptWindow(sessionId: string): Promise<boolean> {
	const current = useLive.getState().sessions[sessionId];
	if (!current?.historyWindow || !current.nextOffset || isTreeNavigatedSession(sessionId)) {
		return openTranscriptWindow(sessionId);
	}
	const baselineOffset = current.nextOffset;
	const baselineTailId = current.tailId ?? null;
	const request = Symbol(sessionId);
	requests.set(sessionId, request);
	try {
		const page = await getTranscriptWindow(sessionId, null, null, {
			offset: baselineOffset,
			tailId: baselineTailId,
		});
		if (requests.get(sessionId) !== request) return false;
		if (!page.delta || page.reset || page.requiresFull) return openTranscriptWindow(sessionId);
		const store = useLive.getState();
		const live = store.sessions[sessionId];
		if (!live || live.nextOffset !== baselineOffset || (live.tailId ?? null) !== baselineTailId) return false;
		const history = live.historyWindow;
		if (!history) return false;
		if (page.items.length === 0 && page.nextOffset === live.nextOffset && (page.tailId ?? null) === (live.tailId ?? null)) return true;
		const partial = isPartialHistoryWindow(history);
		const nextStats =
			partial && page.statsItems?.length
				? mergeStatsById(history.statsItems, page.statsItems)
				: history.statsItems;
		if (history.newerCursor) {
			// Bottom is currently trimmed while the reader views older history.
			// Advance the file cursor and whole-session stats without splicing
			// live tail items across the trimmed gap.
			useLive.setState((state) => {
				const latest = state.sessions[sessionId];
				const hw = latest?.historyWindow;
				if (!latest || !hw) return state;
				return {
					sessions: {
						...state.sessions,
						[sessionId]: {
							...latest,
							nextOffset: page.nextOffset,
							tailId: page.tailId ?? null,
							historyWindow: { ...hw, statsItems: nextStats },
							...reconcileIndexedEchoes(sessionId, latest, latest.items, { ...hw, statsItems: nextStats },
								reconcilePagedEchoes(sessionId, latest, page.items, true)),
						},
					},
				};
			});
			return true;
		}
		store.appendItems(sessionId, page.items, page.nextOffset, page.tailId, {
			...history,
			statsItems: nextStats,
		});
		useTree.getState().invalidateStaleLeaf(sessionId, useLive.getState().sessions[sessionId]?.items ?? page.items);
		return true;
	} catch (error) {
		if (requests.get(sessionId) !== request) return false;
		throw error;
	} finally {
		if (requests.get(sessionId) === request) requests.delete(sessionId);
	}
}

/** Background hydration after a fast-tail cold open: waits on the warmed Rust
 * index to fill whole-session stats and upgrade provisional cursors. Requests
 * `maxRows: 1` so Rust does not redundantly materialize and serialize 250 full
 * display items that hydration discards. */
function hydrateTranscriptWindowStats(sessionId: string): Promise<boolean> {
	const existing = hydrateRequests.get(sessionId);
	if (existing) return existing;
	const flight: Promise<boolean> = getTranscriptWindow(sessionId, null, null, null, { maxRows: 1 })
		.then(async (page) => {
			if (hydrateRequests.get(sessionId) !== flight) return false;
			if (fullRequests.has(sessionId)) return false;
			const live = useLive.getState().sessions[sessionId];
			const history = live?.historyWindow;
			if (!live || !history || !history.statsPending) return false;
			if (page.requiresFull) return loadCompleteTranscript(sessionId);
			if (page.reset) return openTranscriptWindow(sessionId, { fastTail: false });
			useLive.setState((state) => {
				const cur = state.sessions[sessionId];
				const hw = cur?.historyWindow;
				if (!cur || !hw || !hw.statsPending) return state;
				let nextOlder = hw.olderCursor;
				if (nextOlder && nextOlder.stamp === "" && page.snapshot) {
					const sameHead =
						!page.olderCursor &&
						page.items.length > 0 &&
						cur.items.length > 0 &&
						page.items[0].id === cur.items[0].id;
					if (sameHead) {
						nextOlder = null;
					} else if (
						page.olderCursor &&
						(nextOlder.beforeOffset === page.olderCursor.beforeOffset ||
							(nextOlder.beforeId && nextOlder.beforeId === page.olderCursor.beforeId))
					) {
						nextOlder = page.olderCursor;
					} else {
						// Keep the resident window's own boundary (`beforeOffset`/`beforeId`)
						// and upgrade it with the authoritative snapshot stamp — even if the
						// hydrated probe page has a different boundary or `olderCursor === null`.
						nextOlder = {
							...nextOlder,
							snapshotOffset: page.snapshot.offset,
							stamp: page.snapshot.stamp,
						};
					}
				}
				const partial = Boolean(nextOlder || hw.newerCursor);
				const nextStats = partial
					? mergeStatsById(page.statsItems ?? [], hw.statsItems)
					: [];
				const nextWindow = {
					...hw, olderCursor: nextOlder, snapshot: hw.snapshot ?? page.snapshot,
					statsPending: false, statsItems: nextStats,
				};
				return {
					sessions: {
						...state.sessions,
						[sessionId]: {
							...cur,
							historyWindow: nextWindow,
							...reconcileIndexedEchoes(sessionId, cur, cur.items, nextWindow,
								reconcilePagedEchoes(sessionId, cur, page.items)),
						},
					},
				};
			});
			return true;
		})
		.catch(() => false)
		.finally(() => {
			if (hydrateRequests.get(sessionId) === flight) hydrateRequests.delete(sessionId);
		});
	hydrateRequests.set(sessionId, flight);
	return flight;
}

function matchesWindowSnapshot(page: TranscriptWindowPage, known: TranscriptWindowPage["snapshot"]): boolean {
	return Boolean(
		known?.stamp &&
			known.offset === page.nextOffset &&
			known.offset === page.snapshot?.offset &&
			known.stamp === page.snapshot.stamp,
	);
}

/** Open a regular desktop chat at the latest page. Tree/side-chat readers use the full reader. */
export async function openTranscriptWindow(
	sessionId: string,
	options?: { fastTail?: boolean },
): Promise<boolean> {
	const all = joinFullRead(sessionId);
	if (all) return all;
	if (isTreeNavigatedSession(sessionId)) return readTranscriptCache(sessionId, false);
	const cached = useLive.getState().sessions[sessionId];
	// A jump or branch read may already have materialized the entire journal.
	// Revalidate its tail instead of replacing it with a much shorter cold page.
	if (!cached?.historyWindow && cached?.nextOffset && cached.tailId && cached.items.length) {
		return readTranscriptCache(sessionId, true);
	}
	const request = Symbol(sessionId);
	requests.set(sessionId, request);
	newerRequests.delete(sessionId);
	const history = cached?.historyWindow;
	const known = history?.snapshot ?? null;
	// A delta can advance nextOffset past the last indexed snapshot. A trimmed
	// bottom needs a real latest page even if the journal itself is unchanged.
	const residentTail =
		known?.stamp &&
		known.offset === cached.nextOffset &&
		history?.olderCursor &&
		!history.newerCursor &&
		!history.statsPending &&
		history.statsItems.length > 0
			? cached.items[cached.items.length - 1]
			: undefined;
	const allowFastTail = !known && options?.fastTail !== false;
	try {
		const page: TranscriptWindowPage = allowFastTail
			? await getTranscriptWindow(sessionId, null, null, null, { fastTail: true })
			: residentTail
				? await getTranscriptWindow(sessionId, null, known, null, { reuseIfUnchanged: true })
				: await getTranscriptWindow(sessionId, null, known);
		if (requests.get(sessionId) !== request) return false;
		const current = useLive.getState().sessions[sessionId];
		const previous = current?.historyWindow;
		const leaf = useTree.getState().leaf[sessionId];
		const savedItem = readingPosition(sessionId, current?.tailScrollAnchor)?.anchorItemId;
		if (page.requiresFull || isTreeNavigatedSession(sessionId)) return readTranscriptCache(sessionId, false);
		if (page.unchanged) {
			// A trim raced this read. Reopen without opting in so the new gap
			// is filled by the actual latest page, not an unbounded full read.
			if (residentTail && previous?.newerCursor) return openTranscriptWindow(sessionId);
			// An independent prepend may have completed (even the last page).
			// Never overwrite its cursor, anchors or stats with an empty response.
			if (
				!residentTail || !previous || previous.snapshot !== known ||
				page.sessionId !== sessionId || page.reset || page.delta || page.statsPending ||
				!matchesWindowSnapshot(page, known) ||
				current.nextOffset !== page.nextOffset || current.tailId !== page.tailId ||
				current.items[current.items.length - 1] !== residentTail ||
				previous.statsPending || (previous.olderCursor && previous.statsItems !== history?.statsItems) ||
				(leaf && !current.items.some((item) => item.id === leaf)) ||
				(savedItem && !current.items.some((item) => item.id === savedItem))
			) {
				return readTranscriptCache(sessionId, false);
			}
			useTree.getState().invalidateStaleLeaf(sessionId, current.items);
			return true;
		}
		const latestIds = new Set(page.items.map((item) => item.id));
		const keep = Boolean(
			known &&
				previous &&
				!previous.newerCursor &&
				!page.reset &&
				current?.items.some((item) => latestIds.has(item.id)),
		);
		const canShow = (id: string) =>
			latestIds.has(id) || (keep && current?.items.some((item) => item.id === id));
		if (page.olderCursor && ((leaf && !canShow(leaf)) || (savedItem && !canShow(savedItem)))) {
			return readTranscriptCache(sessionId, false);
		}
		const store = useLive.getState();
		// If a large append pushes the entire previous page out of the new window,
		// merging would create an invisible gap. Keep the latest continuous page.
		const olderCursor = keep && previous ? previous.olderCursor : page.olderCursor;
		const statsPending = Boolean(page.statsPending);
		if (olderCursor && !page.statsItems && !statsPending) return readTranscriptCache(sessionId, false);
		const statsItems = olderCursor ? (page.statsItems ?? []) : [];
		const historyWindow = {
			olderCursor,
			newerCursor: null,
			snapshot: page.snapshot,
			statsItems:
				keep &&
				previous &&
				previous.olderCursor &&
				!previous.statsPending &&
				previous.statsItems.length > 0 &&
				current?.nextOffset === page.nextOffset &&
				matchesWindowSnapshot(page, previous.snapshot)
					? previous.statsItems
					: statsItems,
			statsPending,
			prependVersion: previous?.prependVersion ?? 0,
		};
		if (keep) store.appendItems(sessionId, page.items, page.nextOffset, page.tailId, historyWindow);
		else store.setItems(sessionId, page.items, page.nextOffset, page.tailId, historyWindow);
		useTree.getState().invalidateStaleLeaf(sessionId, useLive.getState().sessions[sessionId]?.items ?? page.items);
		if (statsPending) {
			void hydrateTranscriptWindowStats(sessionId);
		}
		return true;
	} catch (error) {
		if (requests.get(sessionId) !== request) return false;
		throw error;
	} finally {
		if (requests.get(sessionId) === request) requests.delete(sessionId);
	}
}

/** A jump to a nonresident record or tree navigation can materialize the complete history. */
export function loadCompleteTranscript(sessionId: string, reason?: "message"): Promise<boolean> {
	const messageOnly = reason === "message";
	const existing = joinFullRead(sessionId, messageOnly);
	if (existing) return existing;
	olderRequests.delete(sessionId);
	newerRequests.delete(sessionId);
	hydrateRequests.delete(sessionId);
	const flight = readTranscriptCache(sessionId, false, false, () =>
		!fullRequests.get(sessionId)?.messageOnly || Boolean(useLive.getState().sessions[sessionId]?.scrollRequest),
	).finally(() => {
		if (fullRequests.get(sessionId)?.promise === flight) fullRequests.delete(sessionId);
	});
	fullRequests.set(sessionId, { promise: flight, messageOnly });
	return flight;
}

/** Prepending has its own request lane and does not advance the live file cursor. */
export function loadOlderTranscript(
	sessionId: string,
	beforeApply: () => void,
	maxRows?: number,
): Promise<boolean> {
	const existing = olderRequests.get(sessionId);
	if (existing) return existing;
	const cursor = useLive.getState().sessions[sessionId]?.historyWindow?.olderCursor;
	if (!cursor || fullRequests.has(sessionId)) return Promise.resolve(false);
	const reqPromise =
		maxRows != null
			? getTranscriptWindow(sessionId, cursor, null, null, { maxRows })
			: getTranscriptWindow(sessionId, cursor);
	const flight: Promise<boolean> = reqPromise
		.then(async (page) => {
			if (olderRequests.get(sessionId) !== flight) return false;
			const live = useLive.getState().sessions[sessionId];
			const history = live?.historyWindow;
			if (!history || !sameCursor(history.olderCursor, cursor)) return false;
			if (page.requiresFull) return loadCompleteTranscript(sessionId);
			if (page.reset) return openTranscriptWindow(sessionId, { fastTail: false });
			const knownIds = new Set(live.items.map((item) => item.id));
			const older = page.items.filter((item) => !knownIds.has(item.id));
			if (older.length) beforeApply();
			useLive.setState((state) => {
				const cur = state.sessions[sessionId];
				const hw = cur?.historyWindow;
				if (!cur || !hw || !sameCursor(hw.olderCursor, cursor)) return state;
				const nextPartial = Boolean(page.olderCursor || hw.newerCursor);
				return {
					sessions: {
						...state.sessions,
						[sessionId]: {
							...cur,
							items: older.length ? [...older, ...cur.items] : cur.items,
							...reconcilePagedEchoes(sessionId, cur, older),
							historyWindow: {
								...hw,
								olderCursor: page.olderCursor,
								snapshot: hw.snapshot ?? page.snapshot,
								statsItems: nextPartial ? hw.statsItems : [],
								prependVersion: hw.prependVersion + (older.length ? 1 : 0),
							},
						},
					},
				};
			});
			return older.length > 0;
		})
		.finally(() => {
			if (olderRequests.get(sessionId) === flight) olderRequests.delete(sessionId);
		});
	olderRequests.set(sessionId, flight);
	return flight;
}

/** Load newer rows forward after the bottom of the window was trimmed while reading history. */
export function loadNewerTranscript(sessionId: string, maxRows?: number): Promise<boolean> {
	const existing = newerRequests.get(sessionId);
	if (existing) return existing;
	const cursor = useLive.getState().sessions[sessionId]?.historyWindow?.newerCursor;
	if (!cursor || fullRequests.has(sessionId)) return Promise.resolve(false);
	const flight: Promise<boolean> = getTranscriptWindow(sessionId, null, null, null, {
		after: cursor,
		maxRows: maxRows ?? null,
	})
		.then(async (page) => {
			if (newerRequests.get(sessionId) !== flight) return false;
			const live = useLive.getState().sessions[sessionId];
			const history = live?.historyWindow;
			if (!history || !sameAfterCursor(history.newerCursor, cursor)) return false;
			if (page.requiresFull) return loadCompleteTranscript(sessionId);
			if (page.reset) return openTranscriptWindow(sessionId, { fastTail: false });
			let added = 0;
			useLive.setState((state) => {
				const cur = state.sessions[sessionId];
				const hw = cur?.historyWindow;
				if (!cur || !hw || !sameAfterCursor(hw.newerCursor, cursor)) return state;
				const knownIds = new Set(cur.items.map((item) => item.id));
				const newer = page.items.filter((item) => !knownIds.has(item.id));
				added = newer.length;
				const nextNewer = page.newerCursor ?? null;
				const reachedTail = nextNewer === null;
				const nextPartial = Boolean(hw.olderCursor || nextNewer);
				const nextStats = !nextPartial
					? []
					: reachedTail && page.statsItems?.length
						? page.statsItems
						: hw.statsItems;
				const items = newer.length ? [...cur.items, ...newer] : cur.items;
				const historyWindow = {
					...hw,
					newerCursor: nextNewer,
					snapshot: reachedTail ? (page.snapshot ?? hw.snapshot) : hw.snapshot,
					statsItems: nextStats,
				};
				return {
					sessions: {
						...state.sessions,
						[sessionId]: {
							...cur,
							items,
							...reconcileIndexedEchoes(sessionId, cur, items, historyWindow,
								reconcilePagedEchoes(sessionId, cur, newer, true)),
							nextOffset: reachedTail ? page.nextOffset : cur.nextOffset,
							tailId: reachedTail ? (page.tailId ?? null) : cur.tailId,
							historyWindow,
						},
					},
				};
			});
			return added > 0 || !page.newerCursor;
		})
		.finally(() => {
			if (newerRequests.get(sessionId) === flight) newerRequests.delete(sessionId);
		});
	newerRequests.set(sessionId, flight);
	return flight;
}

/**
 * Quietly evict far-away items from either the top or bottom of the resident
 * window once total loaded height exceeds the sliding-window budget.
 * Always preserves whole-session stats and constructs an id-backed cursor so
 * scrolling back reloads seamlessly from Rust's line-offset index.
 */
export function trimTranscriptWindow(
	sessionId: string,
	plan: TrimPlan,
	beforeApply?: () => void,
): boolean {
	if (
		olderRequests.has(sessionId) ||
		newerRequests.has(sessionId) ||
		fullRequests.has(sessionId) ||
		isTreeNavigatedSession(sessionId)
	) {
		return false;
	}
	const live = useLive.getState().sessions[sessionId];
	const history = live?.historyWindow;
	if (!live || !history || history.statsPending) return false;
	if (live.streaming || live.streamingMessage || live.pendingUserEchoes.length > 0) return false;

	// Ensure whole-session stats survive trimming even when the session started
	// small (< 1 window) and grew while chatting at the bottom.
	const hadPartial = isPartialHistoryWindow(history);
	const statsItems =
		history.statsItems.length > 0
			? history.statsItems
			: !hadPartial
				? projectStatsFromItems(live.items)
				: null;
	if (!statsItems) return false;

	const snapshotOffset = history.snapshot?.offset ?? live.nextOffset;
	const stamp = history.snapshot?.stamp ?? "";

	if (plan.side === "top") {
		if (
			plan.keepItemStart <= 0 ||
			plan.keepItemStart >= live.items.length ||
			live.items[plan.keepItemStart]?.id !== plan.firstKeptItemId
		) {
			return false;
		}
		beforeApply?.();
		const kept = live.items.slice(plan.keepItemStart);
		const olderCursor: TranscriptWindowCursor = {
			beforeOffset: 0,
			beforeId: plan.firstKeptItemId,
			snapshotOffset,
			stamp,
		};
		useLive.setState((state) => {
			const cur = state.sessions[sessionId];
			const hw = cur?.historyWindow;
			if (!cur || !hw || cur.items !== live.items) return state;
			return {
				sessions: {
					...state.sessions,
					[sessionId]: {
						...cur,
						items: kept,
						historyWindow: {
							...hw,
							olderCursor,
							statsItems,
							prependVersion: hw.prependVersion + 1,
						},
					},
				},
			};
		});
		return true;
	}

	if (
		plan.keepItemEnd <= 0 ||
		plan.keepItemEnd >= live.items.length ||
		live.items[plan.keepItemEnd - 1]?.id !== plan.lastKeptItemId
	) {
		return false;
	}
	const kept = live.items.slice(0, plan.keepItemEnd);
	const newerCursor: TranscriptWindowAfterCursor = {
		afterOffset: 0,
		afterId: plan.lastKeptItemId,
		snapshotOffset,
		stamp,
	};
	useLive.setState((state) => {
		const cur = state.sessions[sessionId];
		const hw = cur?.historyWindow;
		if (!cur || !hw || cur.items !== live.items) return state;
		return {
			sessions: {
				...state.sessions,
				[sessionId]: {
					...cur,
					items: kept,
					historyWindow: {
						...hw,
						newerCursor,
						statsItems,
					},
				},
			},
		};
	});
	return true;
}

/** Read the child fork, never the parent's live cache, before its first prompt. */
export async function prepareSideChatFirstPrompt(sessionId: string): Promise<void> {
	if (useLive.getState().sessions[sessionId]?.sideChatBaselinePrepared) return;
	if (!(await readTranscriptCache(sessionId, false, true)))
		throw new Error("Side-chat history changed before its first prompt");
}

async function readTranscriptCache(
	sessionId: string,
	incremental: boolean,
	prepareFirstPrompt = false,
	shouldApply?: () => boolean,
): Promise<boolean> {
	const request = Symbol(sessionId);
	requests.set(sessionId, request);
	const live = useLive.getState().sessions[sessionId];
	const from = incremental ? (live?.nextOffset ?? 0) : 0;
	try {
		const page = await getTranscript(
			sessionId,
			incremental ? from : undefined,
			incremental ? live?.tailId : undefined,
		);
		if (requests.get(sessionId) !== request || (shouldApply && !shouldApply())) return false;
		if (
			prepareFirstPrompt &&
			(!Array.isArray(page.items) || !Number.isSafeInteger(page.nextOffset) || page.nextOffset < 0)
		) {
			throw new Error("Invalid side-chat transcript baseline");
		}
		const store = useLive.getState();
		if (!incremental || from === 0 || page.reset) {
			store.setItems(sessionId, page.items, page.nextOffset, page.tailId);
		} else {
			store.appendItems(sessionId, page.items, page.nextOffset, page.tailId);
		}
		useTree
			.getState()
			.invalidateStaleLeaf(sessionId, useLive.getState().sessions[sessionId]?.items ?? page.items);
		if (prepareFirstPrompt) {
			// read_page(from=0) returns every complete row, without a row limit.
			useLive.setState((state) => {
				const current = state.sessions[sessionId];
				if (!current || current.sideChatBaselinePrepared) return state;
				return {
					sessions: {
						...state.sessions,
						[sessionId]: {
							...current,
							sideChatInheritedIds: page.items.map((item) => item.id),
							sideChatBaselinePrepared: true,
						},
					},
				};
			});
		}
		return true;
	} catch (error) {
		if (requests.get(sessionId) !== request) return false;
		throw error;
	} finally {
		if (requests.get(sessionId) === request) requests.delete(sessionId);
	}
}
