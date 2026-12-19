// @vitest-environment jsdom
/** Rail hover: the preview card opens after a delay, never while selecting text, and brushing past cancels it. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import { emptySessionLive, useLive, type HistoryWindow } from "../../stores/live";
import { ChatTrace, traceIdOfRow } from "./ChatTrace";

const user = (n: number) =>
	({
		id: `u${n}`,
		parentId: null,
		ts: new Date().toISOString(),
		kind: "user",
		text: `question number ${n}`,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
	}) as TranscriptItem;

const mount = () => {
	const scrollRef = createRef<HTMLDivElement>();
	return render(
		<div ref={scrollRef}>
			<ChatTrace sessionId="s1" scrollRef={scrollRef} />
		</div>,
	);
};

const dash = (i: number) => screen.getAllByRole("button")[i];
let scrollHeight: number;

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	scrollHeight = 2000;
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => scrollHeight);
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
	useLive.setState({
		sessions: { s1: { ...emptySessionLive(), items: [1, 2, 3, 4].map(user) } },
	});
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const indexedQuestion = (n: number) => {
	const { id, ts, kind, text } = user(n);
	return { id, ts, kind, tracePreview: text ?? "" };
};

describe("ChatTrace history windows", () => {
	const questions = [1, 2, 3, 4, 5, 6].map(indexedQuestion);
	const stats = [
		...questions.slice(0, 3),
		{ id: "answer-3", ts: questions[2].ts, kind: "assistant" as const, tracePreview: "Answer to question 3" },
		...questions.slice(3),
	];
	const olderCursor = { beforeOffset: 0, snapshotOffset: 100, stamp: "snapshot" };
	const newerCursor = { afterOffset: 0, snapshotOffset: 100, stamp: "snapshot" };
	const update = (items: TranscriptItem[], window?: Partial<HistoryWindow>) => {
		useLive.setState(({ sessions }) => ({
			sessions: {
				...sessions,
				s1: {
					...sessions.s1,
					items,
					historyWindow: window && {
						olderCursor: null,
						snapshot: null,
						statsItems: stats,
						prependVersion: 0,
						...window,
					},
				},
			},
		}));
	};

	it.each([false, true])("uses the definitive 16-question index with only four resident (pending: %s)", (pending) => {
		const all = Array.from({ length: 16 }, (_, i) => indexedQuestion(i + 1));
		const statsItems = [
			all[0],
			{ id: "answer-1", ts: all[0].ts, kind: "assistant" as const, tracePreview: "First indexed answer" },
			...all.slice(1),
		];
		const tail = [13, 14, 15, 16].map(user);
		update(tail, { olderCursor, statsPending: pending, statsItems: pending ? [] : statsItems });
		mount();
		if (pending) {
			expect(screen.queryByRole("navigation")).toBeNull();
			act(() => update(tail, { olderCursor, statsItems }));
		}
		expect(screen.getAllByRole("button")).toHaveLength(16);
		expect(dash(12).getAttribute("aria-posinset")).toBe("13");
		fireEvent.focus(dash(0));
		expect(screen.getByText("question number 1")).toBeTruthy();
		expect(screen.getByText("First indexed answer")).toBeTruthy();
		fireEvent.click(dash(0));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u1");
	});

	it("keeps question 15 at its real position even if the resident page starts there", () => {
		const statsItems = Array.from({ length: 16 }, (_, i) => indexedQuestion(i + 1));
		update([user(15), user(16)], { olderCursor, statsItems });
		mount();
		fireEvent.focus(dash(14));
		expect(screen.getByText("question number 15")).toBeTruthy();
		fireEvent.click(dash(14));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u15");
		fireEvent.click(dash(0));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u1");
	});

	it("keeps indexed questions through batched preload and both trims, then invalidates hidden and removed questions", () => {
		// The resident slice fits on one screen, but both partial-history
		// cursors still permit jumps beyond it.
		scrollHeight = 400;
		const tail = [
			user(3),
			{ ...user(30), id: "answer-3", kind: "assistant" as const, text: "Answer to question 3" },
			user(4), user(5), user(6),
		];
		update(tail, { olderCursor });
		mount();
		expect(screen.getAllByRole("button")).toHaveLength(6);

		act(() => {
			update([user(1), user(2), ...tail], { olderCursor: null, newerCursor });
			update([user(1)], { newerCursor });
		});
		expect(screen.getAllByRole("button")).toHaveLength(6);
		fireEvent.focus(dash(2));
		expect(screen.getByText("question number 3")).toBeTruthy();
		expect(screen.getByText("Answer to question 3")).toBeTruthy();
		fireEvent.click(dash(2));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u3");

		act(() => update([user(6)], { olderCursor }));
		expect(screen.getAllByRole("button")).toHaveLength(6);
		fireEvent.click(dash(0));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u1");

		act(() => update([{ ...user(3), hidden: true }], { olderCursor, newerCursor }));
		expect(screen.getAllByRole("button")).toHaveLength(5);
		expect(screen.queryByText("question number 3")).toBeNull();
		fireEvent.click(dash(2));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u4");

		act(() => update([user(6)], {
			olderCursor,
			statsItems: stats
				.filter(({ id }) => id !== "answer-3" && id !== "u5" && id !== "u6")
				.map((stat) => stat.id === "u3" ? { ...stat, tracePreview: undefined } : stat),
		}));
		expect(screen.getAllByRole("button")).toHaveLength(4);
		fireEvent.click(dash(3));
		expect(useLive.getState().sessions.s1.scrollRequest?.itemId).toBe("u6");

		act(() => update([user(6)]));
		act(() => update([user(7)], { olderCursor, statsItems: [indexedQuestion(7)] }));
		expect(screen.queryByRole("navigation")).toBeNull();
	});

	it("does not render the rail for a complete four-question chat that fits", () => {
		scrollHeight = 400;
		mount();
		expect(screen.queryByRole("navigation")).toBeNull();
	});

	it("recognizes continuation rows by turn ID without outranking a direct ID match", () => {
		const row = document.createElement("div");
		row.dataset.turnId = "turn-u1";
		expect(traceIdOfRow(row, new Set(["u1"]))).toBe("u1");
		expect(traceIdOfRow(row, new Set(["u1", "turn-u1"]))).toBe("turn-u1");
		expect(traceIdOfRow(row, new Set(["u2"]))).toBeNull();
	});
});

describe("ChatTrace hover preview", () => {
	it("opens only after the hover delay", () => {
		mount();
		fireEvent.pointerEnter(dash(1));
		act(() => void vi.advanceTimersByTime(150));
		expect(screen.queryByText("question number 2")).toBeNull();
		act(() => void vi.advanceTimersByTime(100));
		expect(screen.getByText("question number 2")).toBeTruthy();
	});

	it("brushing past the rail (leave before the delay) never opens the card", () => {
		mount();
		fireEvent.pointerEnter(dash(1));
		act(() => void vi.advanceTimersByTime(100));
		fireEvent.pointerLeave(dash(1).closest("div.pointer-events-auto") as HTMLElement);
		act(() => void vi.advanceTimersByTime(500));
		expect(screen.queryByText("question number 2")).toBeNull();
	});

	it("does not open while a text selection exists", () => {
		vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
		mount();
		fireEvent.pointerEnter(dash(1));
		act(() => void vi.advanceTimersByTime(500));
		expect(screen.queryByText("question number 2")).toBeNull();
	});


	it("a press after the hover started cancels the pending open", () => {
		mount();
		fireEvent.pointerEnter(dash(1));
		act(() => void vi.advanceTimersByTime(100));
		fireEvent.pointerDown(document.body);
		act(() => void vi.advanceTimersByTime(500));
		expect(screen.queryByText("question number 2")).toBeNull();
	});

	it("a press closes an already open card immediately", () => {
		mount();
		fireEvent.pointerEnter(dash(1));
		act(() => void vi.advanceTimersByTime(250));
		expect(screen.getByText("question number 2")).toBeTruthy();
		fireEvent.pointerDown(document.body);
		expect(screen.queryByText("question number 2")).toBeNull();
	});

	it("a new selection closes an already open card immediately", () => {
		mount();
		fireEvent.pointerEnter(dash(1));
		act(() => void vi.advanceTimersByTime(250));
		vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
		act(() => void document.dispatchEvent(new Event("selectionchange")));
		expect(screen.queryByText("question number 2")).toBeNull();
	});
	it("does not open while a mouse button is held", () => {
		mount();
		fireEvent.pointerEnter(dash(1), { buttons: 1 });
		act(() => void vi.advanceTimersByTime(500));
		expect(screen.queryByText("question number 2")).toBeNull();
	});
});
