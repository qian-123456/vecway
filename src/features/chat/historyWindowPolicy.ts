/**
 * Unified bidirectional sliding-window policy for desktop chat history.
 *
 * Applies the exact same screen-based thresholds whether scrolling through
 * history or continuing to chat at the bottom:
 * - Steady-state resident window: ~10 screens
 * - Silent preload trigger: within ~4 screens of a loaded boundary (~5 screens/chunk)
 * - Far-end trim: once total loaded height exceeds ~20 screens, quietly drop items
 *   more than ~8 screens beyond the viewport while keeping whole turns intact.
 */
import type { TranscriptItem } from "../../lib/contracts";
import type { HistoryRow } from "./turnGrouping";

/** Trigger silent preload when viewport is within this many screens of a boundary. */
export const PRELOAD_TRIGGER_SCREENS = 4;
/** Target visual height (in screens) for each background preload chunk. */
export const PRELOAD_TARGET_SCREENS = 5;
/** Only consider trimming once total loaded content exceeds this many screens. */
export const TRIM_TRIGGER_TOTAL_SCREENS = 20;
/** Keep at least this many screens of buffer beyond each side of the viewport. */
export const TRIM_KEEP_BEYOND_SCREENS = 8;
/** Avoid micro-trims: require shedding at least this many screens of content. */
export const TRIM_MIN_SHED_SCREENS = 2;
/** Wait until the user pauses scrolling for this long before trimming. */
export const TRIM_IDLE_MS = 600;
/** Bounds for adaptive preload row counts. */
export const PRELOAD_MIN_ROWS = 50;
export const PRELOAD_MAX_ROWS = 250;
const PRELOAD_DEFAULT_ROWS = 120;
const MIN_VIEWPORT_PX = 320;

export interface RowSpan {
	start: number;
	end: number;
}

export type TrimPlan =
	| {
			side: "top";
			keepItemStart: number;
			firstKeptItemId: string;
			trimmedPx: number;
	  }
	| {
			side: "bottom";
			keepItemEnd: number;
			lastKeptItemId: string;
			trimmedPx: number;
	  };

/** Estimate how many raw transcript items cover ~5 screens of this conversation. */
export function computePreloadMaxRows(input: {
	itemCount: number;
	totalHeightPx: number;
	viewportPx: number;
}): number {
	const viewport = Math.max(MIN_VIEWPORT_PX, input.viewportPx);
	if (input.itemCount <= 0 || input.totalHeightPx <= 0) {
		return PRELOAD_DEFAULT_ROWS;
	}
	const screens = Math.max(0.5, input.totalHeightPx / viewport);
	const itemsPerScreen = input.itemCount / screens;
	const target = Math.round(itemsPerScreen * PRELOAD_TARGET_SCREENS);
	return Math.max(PRELOAD_MIN_ROWS, Math.min(PRELOAD_MAX_ROWS, target));
}

/** Decide whether the viewport is close enough to either boundary to preload silently. */
export function shouldPreloadDirection(input: {
	scrollTop: number;
	clientHeight: number;
	scrollHeight: number;
	hasOlder: boolean;
	hasNewer: boolean;
	following: boolean;
}): "older" | "newer" | null {
	const viewport = Math.max(MIN_VIEWPORT_PX, input.clientHeight);
	const triggerPx = PRELOAD_TRIGGER_SCREENS * viewport;
	const distTop = Math.max(0, input.scrollTop);
	const distBottom = Math.max(0, input.scrollHeight - input.scrollTop - input.clientHeight);

	if (input.hasNewer && distBottom < triggerPx) {
		return "newer";
	}
	if (input.hasOlder && !input.following && distTop < triggerPx) {
		return "older";
	}
	return null;
}

function rowGroupId(row: HistoryRow): string {
	return row.type === "turn" ? row.turnId : row.id;
}

function minPersistedIndex(
	rows: readonly HistoryRow[],
	fromRowIndex: number,
	idToIndex: Map<string, number>,
): number {
	for (let r = fromRowIndex; r < rows.length; r++) {
		let minIdx = Number.POSITIVE_INFINITY;
		for (const id of rows[r].allItemIds) {
			const idx = idToIndex.get(id);
			if (idx !== undefined && idx < minIdx) {
				minIdx = idx;
			}
		}
		if (minIdx !== Number.POSITIVE_INFINITY) return minIdx;
	}
	return -1;
}

/**
 * Compute a safe, turn-aligned trim from the farthest end when total loaded height
 * exceeds 20 screens. Returns `null` when within budget or no safe cut exists.
 */
export function planWindowTrim(input: {
	rows: readonly HistoryRow[];
	rowSpans: readonly RowSpan[];
	totalHeightPx: number;
	scrollTop: number;
	clientHeight: number;
	following: boolean;
	/** Real visible rows can differ from virtual spans while the DOM is settling. */
	visibleRows?: { first: number; last: number };
	rawItems: readonly TranscriptItem[];
}): TrimPlan | null {
	const { rows, rowSpans, totalHeightPx, clientHeight, following, rawItems } = input;
	if (rows.length < 3 || rowSpans.length !== rows.length || rawItems.length < 4) {
		return null;
	}
	const viewport = Math.max(MIN_VIEWPORT_PX, clientHeight);
	if (totalHeightPx <= TRIM_TRIGGER_TOTAL_SCREENS * viewport) {
		return null;
	}

	const keepBeyondPx = TRIM_KEEP_BEYOND_SCREENS * viewport;
	const minShedPx = TRIM_MIN_SHED_SCREENS * viewport;
	const effectiveTop = following
		? Math.max(0, totalHeightPx - viewport)
		: Math.max(0, input.scrollTop);
	const viewportBottom = Math.min(totalHeightPx, effectiveTop + viewport);
	const distTop = effectiveTop;
	const distBottom = Math.max(0, totalHeightPx - viewportBottom);

	// Prefer trimming the farther end first so we naturally center the resident window
	// around the viewport (and when chatting at the bottom, trim from the top).
	const checkTop = distTop > keepBeyondPx + minShedPx;
	const checkBottom = !following && distBottom > keepBeyondPx + minShedPx;
	if (!checkTop && !checkBottom) return null;

	const idToIndex = new Map<string, number>();
	for (let i = 0; i < rawItems.length; i++) {
		idToIndex.set(rawItems[i].id, i);
	}

	const tryTop = (): TrimPlan | null => {
		const cutOffset = effectiveTop - keepBeyondPx;
		let keepRow = 0;
		while (keepRow < rows.length - 1 && rowSpans[keepRow].end < cutOffset) {
			keepRow++;
		}
		// Never split a multi-row turn across the trim boundary.
		const group = rowGroupId(rows[keepRow]);
		while (keepRow > 0 && rowGroupId(rows[keepRow - 1]) === group) {
			keepRow--;
		}
		if (keepRow <= 0 || keepRow >= rows.length) return null;
		if (input.visibleRows && keepRow > input.visibleRows.first) return null;
		const trimmedPx = rowSpans[keepRow].start;
		if (trimmedPx < minShedPx) return null;
		const keepItemStart = minPersistedIndex(rows, keepRow, idToIndex);
		if (keepItemStart <= 0 || keepItemStart >= rawItems.length) return null;
		return {
			side: "top",
			keepItemStart,
			firstKeptItemId: rawItems[keepItemStart].id,
			trimmedPx,
		};
	};

	const tryBottom = (): TrimPlan | null => {
		const cutOffset = viewportBottom + keepBeyondPx;
		let keepLastRow = rows.length - 1;
		while (keepLastRow > 0 && rowSpans[keepLastRow].start > cutOffset) {
			keepLastRow--;
		}
		// Keep the entire turn at the bottom boundary intact.
		const group = rowGroupId(rows[keepLastRow]);
		while (keepLastRow + 1 < rows.length && rowGroupId(rows[keepLastRow + 1]) === group) {
			keepLastRow++;
		}
		if (keepLastRow < 0 || keepLastRow >= rows.length - 1) return null;
		if (input.visibleRows && keepLastRow < input.visibleRows.last) return null;
		const trimmedPx = Math.max(0, totalHeightPx - rowSpans[keepLastRow].end);
		if (trimmedPx < minShedPx) return null;
		const keepItemEnd = minPersistedIndex(rows, keepLastRow + 1, idToIndex);
		if (keepItemEnd <= 0 || keepItemEnd >= rawItems.length) return null;
		return {
			side: "bottom",
			keepItemEnd,
			lastKeptItemId: rawItems[keepItemEnd - 1].id,
			trimmedPx,
		};
	};

	if (checkTop && (!checkBottom || distTop >= distBottom)) {
		return tryTop() ?? (checkBottom ? tryBottom() : null);
	}
	return tryBottom() ?? (checkTop ? tryTop() : null);
}
