import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import type { HistoryRow } from "./turnGrouping";
import {
	computePreloadMaxRows,
	planWindowTrim,
	PRELOAD_MAX_ROWS,
	PRELOAD_MIN_ROWS,
	shouldPreloadDirection,
} from "./historyWindowPolicy";

const makeItem = (id: string, kind: "user" | "assistant" = "user"): TranscriptItem => ({
	id,
	parentId: null,
	ts: "2026-01-01T00:00:00Z",
	kind,
	text: `message ${id}`,
	thinking: null,
	toolCalls: [],
	toolResult: null,
	usage: null,
	model: null,
	stopReason: null,
	hidden: false,
});

function makeTurnRows(turnCount: number, rowHeight: number, splitIndex?: number) {
	const rawItems: TranscriptItem[] = [];
	const rows: HistoryRow[] = [];
	const rowSpans: { start: number; end: number }[] = [];
	let cursor = 0;

	for (let i = 0; i < turnCount; i++) {
		const u = makeItem(`u-${i}`, "user");
		const a = makeItem(`a-${i}`, "assistant");
		rawItems.push(u, a);
		const turn = {
			type: "turn" as const,
			id: `turn-${i}`,
			userItem: u,
			intermediateSteps: [],
			answerItem: a,
			stepCount: 0,
			allItemIds: [u.id, a.id],
		};
		if (i === splitIndex) {
			rows.push({
				...turn,
				turnId: turn.id,
				turn,
				partIndex: 0,
				partCount: 2,
				isFirstTurnPart: true,
				isLastTurnPart: false,
				isContinuation: false,
				renderAnswerAnchor: true,
				ownsFirstFold: true,
				ownsLastFold: false,
				answerSliceIndex: 0,
			});
			rowSpans.push({ start: cursor, end: cursor + rowHeight });
			cursor += rowHeight;
			rows.push({
				...turn,
				id: `${turn.id}:part:1`,
				turnId: turn.id,
				turn,
				partIndex: 1,
				partCount: 2,
				isFirstTurnPart: false,
				isLastTurnPart: true,
				isContinuation: true,
				renderAnswerAnchor: false,
				ownsFirstFold: false,
				ownsLastFold: true,
				answerSliceIndex: 1,
			});
			rowSpans.push({ start: cursor, end: cursor + rowHeight });
			cursor += rowHeight;
		} else {
			rows.push({
				...turn,
				turnId: turn.id,
				turn,
				partIndex: 0,
				partCount: 1,
				isFirstTurnPart: true,
				isLastTurnPart: true,
				isContinuation: false,
				renderAnswerAnchor: true,
				ownsFirstFold: true,
				ownsLastFold: true,
			});
			rowSpans.push({ start: cursor, end: cursor + rowHeight });
			cursor += rowHeight;
		}
	}

	return { rawItems, rows, rowSpans, totalHeightPx: cursor };
}

describe("historyWindowPolicy", () => {
	it.each([
		{ scrollTop: 29000, following: true, first: 6, last: 7 },
		{ scrollTop: 100, following: false, first: 23, last: 24 },
	])("does not trim the visible turn when estimated positions are stale at $scrollTop", ({ scrollTop, following, first, last }) => {
		const input = { ...makeTurnRows(30, 1000), scrollTop, clientHeight: 800, following };
		expect(planWindowTrim(input)?.side).toBe(following ? "top" : "bottom");
		expect(planWindowTrim({ ...input, visibleRows: { first, last } })).toBeNull();
	});

	it("computes adaptive preload row counts clamped to bounds", () => {
		// Dense prose: ~2 items per screen -> 5 screens = 10 -> clamped up to PRELOAD_MIN_ROWS
		expect(
			computePreloadMaxRows({ itemCount: 20, totalHeightPx: 8000, viewportPx: 800 }),
		).toBe(PRELOAD_MIN_ROWS);
		// Medium tool chat: 24 items per screen -> 5 screens = 120
		expect(
			computePreloadMaxRows({ itemCount: 240, totalHeightPx: 8000, viewportPx: 800 }),
		).toBe(120);
		// Extremely tool-heavy chat: 80 items per screen -> 5 screens = 400 -> clamped to PRELOAD_MAX_ROWS
		expect(
			computePreloadMaxRows({ itemCount: 800, totalHeightPx: 8000, viewportPx: 800 }),
		).toBe(PRELOAD_MAX_ROWS);
	});

	it("triggers silent preload within 4 screens of either boundary and never while pinned at bottom", () => {
		const viewport = 800;
		const total = 12_000;
		// Pinned at bottom: never preload older even if content is short
		expect(
			shouldPreloadDirection({
				scrollTop: 100,
				clientHeight: viewport,
				scrollHeight: 900,
				hasOlder: true,
				hasNewer: false,
				following: true,
			}),
		).toBeNull();
		// Detached, 3.5 screens from top -> preload older
		expect(
			shouldPreloadDirection({
				scrollTop: 2800,
				clientHeight: viewport,
				scrollHeight: total,
				hasOlder: true,
				hasNewer: false,
				following: false,
			}),
		).toBe("older");
		// Detached, 5 screens from top and 6 screens from bottom -> neither
		expect(
			shouldPreloadDirection({
				scrollTop: 4000,
				clientHeight: viewport,
				scrollHeight: total,
				hasOlder: true,
				hasNewer: true,
				following: false,
			}),
		).toBeNull();
		// Within 3 screens of bottom with newer history -> preload newer
		expect(
			shouldPreloadDirection({
				scrollTop: total - viewport - 2400,
				clientHeight: viewport,
				scrollHeight: total,
				hasOlder: true,
				hasNewer: true,
				following: false,
			}),
		).toBe("newer");
	});

	it("does not trim until total loaded height exceeds 20 screens", () => {
		const viewport = 800;
		const { rawItems, rows, rowSpans, totalHeightPx } = makeTurnRows(20, 800); // exactly 20 screens
		expect(
			planWindowTrim({
				rows,
				rowSpans,
				totalHeightPx,
				scrollTop: totalHeightPx - viewport,
				clientHeight: viewport,
				following: true,
				rawItems,
			}),
		).toBeNull();
	});

	it("trims top turns when chatting at the bottom past 20 screens, leaving ~9–10 screens resident", () => {
		const viewport = 800;
		// 24 turns × 800px = 24 screens; split turn 14 into two continuation rows to verify turn-boundary preservation
		const { rawItems, rows, rowSpans, totalHeightPx } = makeTurnRows(24, 800, 14);
		const plan = planWindowTrim({
			rows,
			rowSpans,
			totalHeightPx,
			scrollTop: totalHeightPx - viewport,
			clientHeight: viewport,
			following: true,
			rawItems,
		});
		expect(plan?.side).toBe("top");
		if (plan?.side === "top") {
			// Viewport is at [19200..20000], keepBeyond = 6400 -> cutOffset = 12800.
			// Never splits a turn, so firstKeptItemId is a user item.
			expect(plan.firstKeptItemId).toMatch(/^u-/);
			const remainingPx = totalHeightPx - plan.trimmedPx;
			expect(remainingPx).toBeGreaterThanOrEqual(9 * viewport);
			expect(remainingPx).toBeLessThanOrEqual(12 * viewport);
		}
	});

	it("trims bottom turns when scrolled far up in history past 20 screens without splitting a turn", () => {
		const viewport = 800;
		// 24 turns × 800px = 24 screens, turn 9 split across two rows
		const { rawItems, rows, rowSpans, totalHeightPx } = makeTurnRows(24, 800, 9);
		const plan = planWindowTrim({
			rows,
			rowSpans,
			totalHeightPx,
			scrollTop: 400,
			clientHeight: viewport,
			following: false,
			rawItems,
		});
		expect(plan?.side).toBe("bottom");
		if (plan?.side === "bottom") {
			// Kept slice ends on a complete turn's assistant reply, never mid-turn.
			expect(plan.lastKeptItemId).toMatch(/^a-/);
			const remainingPx = totalHeightPx - plan.trimmedPx;
			expect(remainingPx).toBeGreaterThanOrEqual(9 * viewport);
			expect(remainingPx).toBeLessThanOrEqual(12 * viewport);
		}
	});

	it("uses the minimum rawItems index within a boundary row even when allItemIds is unsorted", () => {
		const viewport = 800;
		const { rawItems, rows, rowSpans, totalHeightPx } = makeTurnRows(24, 800);
		// Reverse allItemIds on every row (simulating leftover hidden/tool ids appended after primary id)
		const unsortedRows = rows.map((row) => ({
			...row,
			allItemIds: [...row.allItemIds].reverse(),
		}));
		const topPlan = planWindowTrim({
			rows: unsortedRows,
			rowSpans,
			totalHeightPx,
			scrollTop: totalHeightPx - viewport,
			clientHeight: viewport,
			following: true,
			rawItems,
		});
		expect(topPlan?.side).toBe("top");
		if (topPlan?.side === "top") {
			// Must land on the turn's earliest item (u-*), never skipping it to a-*
			expect(topPlan.firstKeptItemId).toMatch(/^u-/);
		}
		const bottomPlan = planWindowTrim({
			rows: unsortedRows,
			rowSpans,
			totalHeightPx,
			scrollTop: 400,
			clientHeight: viewport,
			following: false,
			rawItems,
		});
		expect(bottomPlan?.side).toBe("bottom");
		if (bottomPlan?.side === "bottom") {
			// Must end on the previous turn's last item (a-*), never including the trimmed row's u-*
			expect(bottomPlan.lastKeptItemId).toMatch(/^a-/);
		}
	});
});
