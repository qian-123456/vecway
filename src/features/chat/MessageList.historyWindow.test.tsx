// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import { tNow } from "../../stores/language";
import { emptySessionLive, useLive } from "../../stores/live";
import { trimTranscriptWindow } from "../../stores/transcript";
import { useTurnNav } from "../../stores/turnNav";
import { ChatTrace } from "./ChatTrace";
import { MessageList } from "./MessageList";
import { TRIM_IDLE_MS } from "./historyWindowPolicy";

const capture = vi.hoisted(() => ({ current: null as Virtualizer<HTMLDivElement, Element> | null }));
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-virtual")>();
	return {
		...actual,
		useVirtualizer: (...args: Parameters<typeof actual.useVirtualizer>) => {
			const virtualizer = actual.useVirtualizer(...args);
			capture.current = virtualizer as unknown as Virtualizer<HTMLDivElement, Element>;
			return virtualizer;
		},
	};
});
vi.mock("../../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/ipc")>()),
	privacyList: vi.fn(async () => ({ entries: [], nativeStatus: "ok", nativeError: null })),
}));
vi.mock("../../lib/events", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/events")>()),
	onPrivacyChanged: vi.fn(async () => () => {}),
}));

const sid = "window-session";
const item = (id: string, kind: "user" | "assistant", text: string): TranscriptItem => ({
	id, kind, text, parentId: null, ts: "2026-01-01T00:00:00Z", thinking: null, toolCalls: [],
	toolResult: null, usage: null, model: null, stopReason: null, hidden: false,
});
const tail = [item("now-u", "user", "Current question"), item("now-a", "assistant", "Current answer")];
const older = [item("old-u", "user", "Older question"), item("old-a", "assistant", "Older answer")];
const windowPage = {
	olderCursor: { beforeOffset: 20, snapshotOffset: 80, stamp: "snapshot" }, snapshot: null,
	statsItems: [], prependVersion: 0,
};

beforeEach(() => {
	vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
	useLive.setState({ sessions: { [sid]: { ...emptySessionLive(), items: tail, historyWindow: windowPage } } });
	useTurnNav.getState().clearTurn();
});

afterEach(() => {
	cleanup();
	localStorage.removeItem("vecway.readingPositions.v1");
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("MessageList with a paged transcript", () => {
	it.each([true, false])("keeps the latest reply in view when a full read replaces a page (following=%s)", (following) => {
		vi.useFakeTimers();
		const turns = Array.from({ length: 180 }, (_, i) => [
			item(`u${i}`, "user", `Question ${i}`), item(`a${i}`, "assistant", `Answer ${i}`),
		]).flat();
		const answer = Array.from({ length: 200 }, (_, i) => `Line ${i}: ${"latest answer ".repeat(5)}`).join("\n\n");
		const recent = [tail[0], { ...tail[1], text: answer }];
		const store = useLive.getState();
		store.setItems(sid, recent, 80, "now-a", { ...windowPage, prependVersion: 3 });
		const el = document.createElement("div");
		document.body.append(el);
		let topPx = 0;
		Object.defineProperties(el, {
			scrollTop: {
				get: () => topPx,
				set: (value: number) => { topPx = Math.max(0, Math.min(value, el.scrollHeight - el.clientHeight)); },
			},
			clientHeight: { value: 600 },
			scrollHeight: { get: () => capture.current?.getTotalSize() ?? 0 },
		});
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) return new DOMRect(0, 0, 800, 600);
			const row = this.closest<HTMLElement>("[data-row-key]");
			const span = row && capture.current!.measurementsCache[Number(row.dataset.index)];
			return span ? new DOMRect(0, span.start - el.scrollTop, 800, span.size) : new DOMRect();
		});
		render(<MessageList sessionId={sid} scrollRef={{ current: el }} />, { container: el });
		const v = capture.current!;
		act(() => vi.advanceTimersByTime(1000));
		el.scrollTop = el.scrollHeight - el.clientHeight;
		if (!following) {
			fireEvent.wheel(el, { deltaY: -120 });
			el.scrollTop = v.measurementsCache[Math.floor(v.measurementsCache.length / 2)].start + 25;
		}
		fireEvent.scroll(el);
		const paragraph = Array.from(el.querySelectorAll("p")).find((p) => {
			const rect = p.getBoundingClientRect();
			return rect.top < 600 && rect.bottom > 0 && p.textContent?.includes("latest answer");
		})!;
		expect(paragraph).toBeDefined();
		const top = paragraph.getBoundingClientRect().top;
		act(() => store.setItems(sid, [...turns, ...recent], 90, "now-a"));
		expect(el.contains(paragraph)).toBe(true);
		if (following) {
			expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
		} else {
			expect(paragraph.getBoundingClientRect().top).toBe(top);
			act(() => vi.advanceTimersByTime(1000));
			expect(paragraph.getBoundingClientRect().top).toBe(top);
		}
	});

	it("keeps the same long-answer paragraph mounted at the same height through an idle trim", async () => {
		vi.useFakeTimers();
		const paragraphs = Array.from({ length: 250 }, (_, i) =>
			`Paragraph ${i}: ${"a line of explanatory text ".repeat(2)}`).join("\n\n");
		const items = [1, 2, 3, 4].flatMap(n => [
			item(`u${n}`, "user", `Question ${n}`),
			item(`a${n}`, "assistant", paragraphs),
		]);
		useLive.setState({ sessions: { [sid]: {
			...emptySessionLive(), items, historyWindow: { ...windowPage, olderCursor: null },
		} } });
		const scrollRef = createRef<HTMLDivElement>();
		const loadAll = vi.fn(async () => false);
		vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2400);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
		render(<>
			<ChatTrace sessionId={sid} scrollRef={scrollRef} />
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef}
					onTrimHistoryWindow={(plan, capture) => trimTranscriptWindow(sid, plan, capture)}
					onLoadOlderHistory={async () => false}
					onLoadAllHistory={loadAll} />
			</div>
		</>);
		const rail = screen.getByRole("navigation");
		expect(rail.querySelectorAll("button")).toHaveLength(4);
		const el = scrollRef.current!;
		const v = capture.current!;
		const lastTurn = v.measurementsCache.filter(row => String(row.key).startsWith("turn-u4#"));
		const middle = lastTurn[Math.floor(lastTurn.length / 2)];
		Object.defineProperties(el, {
			clientHeight: { value: 600 },
			scrollHeight: { get: () => v.getTotalSize() },
		});
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) return new DOMRect(0, 0, 800, 600);
			const row = this.closest<HTMLElement>("[data-row-key]");
			const span = row && v.measurementsCache[Number(row.dataset.index)];
			return span ? new DOMRect(0, span.start - el.scrollTop, 800, span.size) : new DOMRect();
		});
		el.scrollTop = el.scrollHeight - el.clientHeight;
		fireEvent.wheel(el, { deltaY: -100 });
		el.scrollTop = middle.start + 25;
		fireEvent.scroll(el);
		const selector = `[data-row-key="${middle.key}"] p`;
		const paragraph = el.querySelector(selector)!;
		const top = paragraph.getBoundingClientRect().top;
		act(() => vi.advanceTimersByTime(TRIM_IDLE_MS + 1));
		expect(useLive.getState().sessions[sid].items.map(row => row.id)).toEqual(["u4", "a4"]);
		expect(el.querySelector(selector) === paragraph).toBe(true);
		expect(paragraph.getBoundingClientRect().top).toBe(top);
		expect(screen.getByRole("navigation") === rail).toBe(true);
		expect(rail.querySelectorAll("button")).toHaveLength(4);
		expect(loadAll).not.toHaveBeenCalled();
		fireEvent.click(rail.querySelector("button")!);
		expect(loadAll).toHaveBeenCalledTimes(1);
		expect(useLive.getState().sessions[sid].scrollRequest?.itemId).toBe("u1");
		await act(async () => { await Promise.resolve(); });
		expect(useLive.getState().sessions[sid].scrollRequest).toBeFalsy();
	});

	it.each([false, true])("lands on an unloaded question with a retained live reply (%s)", async (retainingReply) => {
		const items = Array.from({ length: 16 }, (_, i) => [
			item(`u${i + 1}`, "user", `Question ${i + 1}`),
			item(`a${i + 1}`, "assistant", `Answer ${i + 1}`),
		]).flat();
		const statsItems = items.map(({ id, ts, kind, text }) => ({ id, ts, kind, tracePreview: text! }));
		useLive.setState({ sessions: { [sid]: {
			...emptySessionLive(), items: items.slice(-2), historyWindow: { ...windowPage, statsItems },
		} } });
		const scrollRef = createRef<HTMLDivElement>();
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(9600);
		const loadAll = vi.fn(async () => {
			await Promise.resolve();
			useLive.getState().setItems(sid, items, 80, "a16");
			return true;
		});
		render(<>
			<ChatTrace sessionId={sid} scrollRef={scrollRef} />
			<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} onLoadAllHistory={loadAll} /></div>
		</>);
		if (retainingReply) {
			act(() => {
				const store = useLive.getState();
				store.reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
				store.reduceFrame({ sessionId: sid, frame: { type: "message_update", message: {
					role: "assistant", content: [{ type: "text", text: "Uncommitted text from the current reply" }],
				} } });
			});
			act(() => useLive.getState().reduceFrame({ sessionId: sid, frame: { type: "agent_end" } }));
			expect(screen.getByText("Uncommitted text from the current reply")).toBeTruthy();
		}
		const el = scrollRef.current!;
		el.scrollTop = 9000;
		fireEvent.scroll(el);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) return new DOMRect(0, 0, 800, 600);
			const row = this.closest<HTMLElement>("[data-row-key]");
			return row ? new DOMRect(0, Number(row.dataset.index) * 600 - el.scrollTop, 800, 600) : new DOMRect();
		});
		expect(el.querySelector("#msg-u1")).toBeNull();
		const buttons = screen.getByRole("navigation").querySelectorAll("button");
		expect(buttons).toHaveLength(16);
		await act(async () => { fireEvent.click(buttons[0]); });
		expect(loadAll).toHaveBeenCalledTimes(1);
		expect(el.querySelector("#msg-u1")?.getBoundingClientRect().top).toBe(0);
		expect(useLive.getState().sessions[sid].scrollRequest).toBeFalsy();
	});

	it("reserves header space, preserves the row offset when prepending, and does not flag new replies", async () => {
		let beforeApply: () => void = () => {};
		let finish: (applied: boolean) => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return new Promise<boolean>((resolve) => { finish = resolve; });
		});
		const onScrollState = vi.fn();
		const scrollRef = createRef<HTMLDivElement>();
		render(<div ref={scrollRef}>
			<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} onScrollState={onScrollState} />
		</div>);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 2200 }, clientHeight: { value: 600 } });
		const virtualizer = capture.current!;
		const oldRow = virtualizer.measurementsCache[0];
		expect(oldRow.start).toBe(40);
		const olderButton = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		fireEvent.click(olderButton);
		fireEvent.click(olderButton);
		expect(loadOlder).toHaveBeenCalledTimes(1);
		fireEvent.wheel(el, { deltaY: -180 });
		el.scrollTop = oldRow.start + 23;
		fireEvent.scroll(el);
		onScrollState.mockClear();
		await act(async () => {
			beforeApply();
			useLive.setState((s) => ({ sessions: { [sid]: {
				...s.sessions[sid], items: [...older, ...tail],
				historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
			} } }));
			finish(true);
		});
		const row = virtualizer.measurementsCache.find((it) => it.key === oldRow.key)!;
		expect(row.index).toBe(1);
		expect(el.scrollTop).toBe(row.start + 23);
		expect(olderButton.isConnected).toBe(false);
		expect(onScrollState.mock.calls.some(([state]) => state.hasNewMessages)).toBe(false);
	});

	it("keeps a missing search target pending, avoids a retry loop, and handles a later click", async () => {
		const loadAll = vi.fn(async () => false);
		const scrollRef = createRef<HTMLDivElement>();
		const view = <div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} onLoadAllHistory={loadAll} /></div>;
		const { rerender } = render(view);
		await act(async () => { useTurnNav.getState().showTurn(sid, "old-u"); });
		expect(loadAll).toHaveBeenCalledTimes(1);
		expect(useTurnNav.getState().revealTurn?.userItemId).toBe("old-u");
		rerender(<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} onLoadAllHistory={loadAll} sessionWorking /></div>);
		expect(loadAll).toHaveBeenCalledTimes(1);
		await act(async () => { useTurnNav.getState().showTurn(sid, "old-u"); });
		expect(loadAll).toHaveBeenCalledTimes(2);
		act(() => useLive.getState().setItems(sid, [...older, ...tail], 80, "now-a"));
		expect(useTurnNav.getState().revealTurn).toBeNull();
	});

	it("eliminates prepend DOM drift by snapping scrollTop to the anchor element's exact visual top", async () => {
		let beforeApply: () => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return Promise.resolve(true);
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} />
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 2400, configurable: true }, clientHeight: { value: 600, configurable: true } });
		vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
			top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}),
		} as DOMRect);

		const anchorEl = el.querySelector<HTMLElement>("[data-row-key]")!;
		const anchorKey = anchorEl.dataset.rowKey!;
		let anchorVisualTop = 140; // 40px below scroller top (100)
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) {
				return { top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
			}
			if (this.dataset?.rowKey === anchorKey) {
				return { top: anchorVisualTop, bottom: anchorVisualTop + 200, left: 0, right: 800, width: 800, height: 200, x: 0, y: anchorVisualTop, toJSON: () => ({}) } as DOMRect;
			}
			return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = 200;
		fireEvent.scroll(el);

		// Simulate unmeasured prepended rows pushing the anchor element 34px lower in DOM flow.
		const olderBtn = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		await act(async () => {
			fireEvent.click(olderBtn);
			beforeApply();
			anchorVisualTop = 174; // +34px drift!
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: [...older, ...tail],
						historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
					},
				},
			}));
		});
		// ScrollTop was compensated by the exact +34px visual drift (200 -> 234, or anchorRow.start + drift).
		expect(el.scrollTop).toBeGreaterThan(200);
		const row = capture.current!.measurementsCache.find((it) => String(it.key) === anchorKey)!;
		expect(el.scrollTop === 234 || el.scrollTop === row.start + 160 + 34).toBe(true);
		rectSpy.mockRestore();
	});

	it("silently preloads older and newer pages on scroll near boundaries and jumps to tail on send", async () => {
		const loadOlder = vi.fn(async () => true);
		const loadNewer = vi.fn(async () => true);
		const jumpLatest = vi.fn(async () => true);
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: [...older, ...tail],
					tailId: "future-tail",
					historyWindow: {
						...windowPage,
						newerCursor: { afterOffset: 80, afterId: "now-a", snapshotOffset: 200, stamp: "snapshot" },
					},
				},
			},
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList
					sessionId={sid}
					scrollRef={scrollRef}
					onLoadOlderHistory={loadOlder}
					onLoadNewerHistory={loadNewer}
					onJumpToLatestHistory={jumpLatest}
				/>
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 9000, configurable: true }, clientHeight: { value: 600, configurable: true } });

		// Scroll near bottom with newerCursor -> triggers silent forward preload
		fireEvent.wheel(el, { deltaY: 180 });
		el.scrollTop = 7600;
		fireEvent.scroll(el);
		expect(loadNewer).toHaveBeenCalledTimes(1);

		// Scroll near top -> triggers silent upward preload
		fireEvent.wheel(el, { deltaY: -180 });
		el.scrollTop = 600;
		fireEvent.scroll(el);
		expect(loadOlder).toHaveBeenCalledTimes(1);

		// Sending a prompt while bottom-trimmed jumps back to latest window
		await act(async () => {
			useLive.getState().addUserEcho(sid, "new prompt");
		});
		expect(jumpLatest).toHaveBeenCalledTimes(1);
	});

	it("restores scroll anchor via anchorItemId fallback when a boundary partial turn merges on prepend", async () => {
		// Resident window starts mid-turn (assistant reply without its user prompt).
		const partialTail = [
			item("mid-a", "assistant", "Orphaned assistant part"),
			item("next-u", "user", "Next question"),
			item("next-a", "assistant", "Next answer"),
		];
		const prependedHead = [
			item("prev-u", "user", "Previous question"),
			item("prev-a", "assistant", "Previous answer"),
			item("mid-u", "user", "Prompt that owns mid-a"),
		];
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: partialTail,
					historyWindow: windowPage,
				},
			},
		});
		let beforeApply: () => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return Promise.resolve(true);
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} />
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 2400, configurable: true }, clientHeight: { value: 600, configurable: true } });
		const virtualizer = capture.current!;
		const firstRow = virtualizer.measurementsCache[0];
		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = firstRow.start + 15;
		fireEvent.scroll(el);

		const olderBtn = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		await act(async () => {
			fireEvent.click(olderBtn);
			beforeApply();
			// Prepending `mid-u` merges `mid-a` into a turn keyed by `mid-u` instead of `mid-a`.
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: [...prependedHead, ...partialTail],
						historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
					},
				},
			}));
		});
		// ScrollTop shifted down to the merged turn containing `mid-a`, not stuck near 0!
		const mergedTurnRow = virtualizer.measurementsCache.find((row) => String(row.key).includes("mid-u"));
		expect(mergedTurnRow).toBeDefined();
		expect(el.scrollTop).toBe(mergedTurnRow!.start + 15);
	});

	it("cancels pending DOM snap on user scroll/drag so ResizeObserver never yanks viewport backward", async () => {
		const roCallbacks: ResizeObserverCallback[] = [];
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					roCallbacks.push(cb);
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		let beforeApply: () => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return Promise.resolve(true);
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} />
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 2400, configurable: true }, clientHeight: { value: 600, configurable: true } });
		const anchorEl = el.querySelector<HTMLElement>("[data-row-key]")!;
		const anchorKey = anchorEl.dataset.rowKey!;
		let anchorVisualTop = 140;
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) {
				return { top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
			}
			if (this.dataset?.rowKey === anchorKey) {
				return { top: anchorVisualTop, bottom: anchorVisualTop + 200, left: 0, right: 800, width: 800, height: 200, x: 0, y: anchorVisualTop, toJSON: () => ({}) } as DOMRect;
			}
			return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = 200;
		fireEvent.scroll(el);

		const olderBtn = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		await act(async () => {
			fireEvent.click(olderBtn);
			beforeApply();
			anchorVisualTop = 160;
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: [...older, ...tail],
						historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
					},
				},
			}));
		});

		// User drags scrollbar / moves scrollTop elsewhere within 200ms
		const userMovedTop = 50;
		fireEvent.pointerDown(el);
		el.scrollTop = userMovedTop;
		fireEvent.scroll(el);
		fireEvent.pointerUp(window);

		// A late ResizeObserver callback must NOT yank scrollTop back to the old anchor visualTop
		anchorVisualTop = 300;
		act(() => {
			for (const cb of roCallbacks) cb([], {} as ResizeObserver);
		});
		expect(el.scrollTop).toBe(userMovedTop);
		rectSpy.mockRestore();
	});

	it("scrollToBottomRef jumps to latest when bottom-trimmed and re-arms follow-bottom", async () => {
		const jumpLatest = vi.fn(async () => {
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: tail,
						historyWindow: { ...windowPage, newerCursor: null },
					},
				},
			}));
			return true;
		});
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: older,
					tailId: "now-a",
					historyWindow: {
						...windowPage,
						newerCursor: { afterOffset: 40, afterId: "old-a", snapshotOffset: 80, stamp: "snapshot" },
					},
				},
			},
		});
		const scrollRef = createRef<HTMLDivElement>();
		const scrollToBottomRef = { current: null as (() => void) | null };
		const onScrollState = vi.fn();
		render(
			<div ref={scrollRef}>
				<MessageList
					sessionId={sid}
					scrollRef={scrollRef}
					onJumpToLatestHistory={jumpLatest}
					scrollToBottomRef={scrollToBottomRef}
					onScrollState={onScrollState}
				/>
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 3000, configurable: true }, clientHeight: { value: 600, configurable: true } });
		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = 100;
		fireEvent.scroll(el);
		expect(onScrollState.mock.calls[onScrollState.mock.calls.length - 1]?.[0]).toMatchObject({ nearBottom: false });

		await act(async () => {
			scrollToBottomRef.current?.();
		});
		expect(jumpLatest).toHaveBeenCalledTimes(1);
		expect(el.scrollTop).toBe(3000);
		expect(onScrollState.mock.calls[onScrollState.mock.calls.length - 1]?.[0]).toMatchObject({ nearBottom: true });
	});

	it("anchors a headless partial boundary turn to its inner answer node so a prepended user bubble causes 0px shift", async () => {
		const partialTail = [
			item("mid-a", "assistant", "Orphaned assistant answer visible at top"),
			item("next-u", "user", "Next question"),
			item("next-a", "assistant", "Next answer"),
		];
		const prependedHead = [
			item("prev-u", "user", "Previous question"),
			item("prev-a", "assistant", "Previous answer"),
			item("mid-u", "user", "User prompt that joins mid-a"),
		];
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: partialTail,
					historyWindow: windowPage,
				},
			},
		});
		let beforeApply: () => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return Promise.resolve(true);
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} />
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 2400, configurable: true }, clientHeight: { value: 600, configurable: true } });

		// Simulate viewport at top (69..669), headless answer `#msg-mid-a` at y=176 (visualTop = 107).
		// After prepending, the outer merged row's top sits at y=176, while `#msg-mid-a` was pushed
		// +74px down by the newly prepended user bubble (`mid-u`).
		let answerTop = 176;
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) {
				return { top: 69, bottom: 669, left: 0, right: 800, width: 800, height: 600, x: 0, y: 69, toJSON: () => ({}) } as DOMRect;
			}
			if (this.id === "msg-mid-a") {
				return { top: answerTop, bottom: answerTop + 180, left: 0, right: 800, width: 800, height: 180, x: 0, y: answerTop, toJSON: () => ({}) } as DOMRect;
			}
			if (this.dataset?.rowKey) {
				return { top: 121, bottom: 420, left: 0, right: 800, width: 800, height: 299, x: 0, y: 121, toJSON: () => ({}) } as DOMRect;
			}
			return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = 100;
		fireEvent.scroll(el);

		const olderBtn = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		await act(async () => {
			fireEvent.click(olderBtn);
			beforeApply();
			answerTop = 250; // +74px pushed down by the newly prepended user bubble!
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: [...prependedHead, ...partialTail],
						historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
					},
				},
			}));
		});
		// ScrollTop compensated by the exact +74px drift of `#msg-mid-a` (100 -> 174),
		// instead of leaving `#msg-mid-a` shifted down by the prepended user bubble.
		expect(el.scrollTop).toBe(174);
		rectSpy.mockRestore();
	});

	it("preserves reading position when prepending into a multi-part headless turn anchored on a continuation answer slice", async () => {
		// Long multi-paragraph answer so `buildHistoryRows` splits it into `#0` and `#1`,
		// where continuation slice `#1` has `allItemIds: []` and `answerSliceIndex: 1`.
		const longAnswer = Array.from(
			{ length: 24 },
			(_, i) => `Paragraph ${i + 1}: ${"long explanation text ".repeat(14)}`,
		).join("\n\n");
		const partialTail = [
			item("mid-a", "assistant", longAnswer),
			item("next-u", "user", "Next question"),
			item("next-a", "assistant", "Next answer"),
		];
		const prependedHead = [
			item("prev-u", "user", "Previous question"),
			item("prev-a", "assistant", "Previous answer"),
			item("mid-u", "user", "User prompt that joins mid-a"),
		];
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: partialTail,
					historyWindow: windowPage,
				},
			},
		});
		let beforeApply: () => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return Promise.resolve(true);
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} />
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, {
			scrollHeight: { value: 6000, configurable: true },
			clientHeight: { value: 600, configurable: true },
		});
		const virtualizer = capture.current!;
		const slice1Row = virtualizer.measurementsCache.find((row) => String(row.key).endsWith("#1"));
		expect(slice1Row).toBeDefined();

		// Viewport scrolled to continuation slice `#1` (`msg-mid-a-answer-part-1`), where `#0` is above the fold.
		let slice1Top = 100;
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) {
				return { top: 69, bottom: 669, left: 0, right: 800, width: 800, height: 600, x: 0, y: 69, toJSON: () => ({}) } as DOMRect;
			}
			if (this.id === "msg-mid-a-answer-part-1") {
				return { top: slice1Top, bottom: slice1Top + 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: slice1Top, toJSON: () => ({}) } as DOMRect;
			}
			if (this.dataset?.rowKey && String(this.dataset.rowKey).endsWith("#0")) {
				// Part 0 is scrolled above the fold (`bottom <= vpRect.top + 1`)
				return { top: -500, bottom: 40, left: 0, right: 800, width: 800, height: 540, x: 0, y: -500, toJSON: () => ({}) } as DOMRect;
			}
			if (this.dataset?.rowKey && String(this.dataset.rowKey).endsWith("#1")) {
				return { top: slice1Top, bottom: slice1Top + 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: slice1Top, toJSON: () => ({}) } as DOMRect;
			}
			return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = slice1Row!.start;
		fireEvent.scroll(el);

		const olderBtn = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		await act(async () => {
			fireEvent.click(olderBtn);
			beforeApply();
			slice1Top = 900; // Pushed +800px down by prepended turn + user bubble
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: [...prependedHead, ...partialTail],
						historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
					},
				},
			}));
		});
		// Must not lose anchor (`NO_ANCHOR` -> stuck at old scrollTop): scrollTop advanced by +800px.
		expect(el.scrollTop).toBeGreaterThan(slice1Row!.start);
		rectSpy.mockRestore();
	});

	it("keeps pending DOM snap alive across pointerdown/pointerup click on Load older messages", async () => {
		const roCallbacks: ResizeObserverCallback[] = [];
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					roCallbacks.push(cb);
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		let beforeApply: () => void = () => {};
		const loadOlder = vi.fn((before: () => void) => {
			beforeApply = before;
			return Promise.resolve(true);
		});
		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} onLoadOlderHistory={loadOlder} />
			</div>,
		);
		const el = scrollRef.current!;
		Object.defineProperties(el, { scrollHeight: { value: 2400, configurable: true }, clientHeight: { value: 600, configurable: true } });
		const anchorEl = el.querySelector<HTMLElement>("[data-row-key]")!;
		const anchorKey = anchorEl.dataset.rowKey!;
		let anchorVisualTop = 140;
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === el) {
				return { top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
			}
			if (this.dataset?.rowKey === anchorKey) {
				return { top: anchorVisualTop, bottom: anchorVisualTop + 200, left: 0, right: 800, width: 800, height: 200, x: 0, y: anchorVisualTop, toJSON: () => ({}) } as DOMRect;
			}
			return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		fireEvent.wheel(el, { deltaY: -120 });
		el.scrollTop = 200;
		fireEvent.scroll(el);

		const olderBtn = screen.getByRole("button", { name: tNow("chatView.sessionView.loadOlderHistory") });
		// Real user click fires pointerDown + pointerUp inside the scroller before click.
		fireEvent.pointerDown(olderBtn);
		fireEvent.pointerUp(window);
		await act(async () => {
			fireEvent.click(olderBtn);
			beforeApply();
			anchorVisualTop = 160;
			useLive.setState((s) => ({
				sessions: {
					[sid]: {
						...s.sessions[sid],
						items: [...older, ...tail],
						historyWindow: { ...windowPage, olderCursor: null, prependVersion: 1 },
					},
				},
			}));
		});
		const afterInitialSnap = el.scrollTop;
		// Browser delivers async scroll event caused by the programmatic scrollTop write.
		fireEvent.scroll(el);
		// Late ResizeObserver settles prepended row height by +25px: snap must still be alive.
		anchorVisualTop = 165;
		act(() => {
			for (const cb of roCallbacks) cb([], {} as ResizeObserver);
		});
		expect(el.scrollTop).toBe(afterInitialSnap + 25);
		rectSpy.mockRestore();
	});
});
