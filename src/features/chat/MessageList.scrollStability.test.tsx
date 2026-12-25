// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import { emptySessionLive, useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { notifyPaneResize } from "../../stores/paneResize";
import { useUi } from "../../stores/ui";
import type { Virtualizer } from "@tanstack/react-virtual";

const virtualizerCapture = vi.hoisted(() => ({ current: null as Virtualizer<HTMLDivElement, Element> | null }));
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-virtual")>();
	return {
		...actual,
		useVirtualizer: (...args: Parameters<typeof actual.useVirtualizer>) => {
			const v = actual.useVirtualizer(...args);
			virtualizerCapture.current = v as unknown as Virtualizer<HTMLDivElement, Element>;
			return v;
		},
	};
});

vi.mock("../../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/ipc")>()),
	rpcSend: vi.fn(async () => ({})),
	privacyList: vi.fn(async () => ({ entries: [], nativeStatus: "ok", nativeError: null })),
}));

vi.mock("../../lib/events", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/events")>()),
	onPrivacyChanged: vi.fn(async () => () => {}),
}));

import { MessageList } from "./MessageList";

const makeItem = (
	partial: Partial<TranscriptItem> & { id: string; kind: TranscriptItem["kind"] },
): TranscriptItem =>
	({
		parentId: null,
		ts: "2026-11-13T08:00:00.000Z",
		text: null,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
		...partial,
	}) as TranscriptItem;

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (value: string) => value });
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
	useLive.setState({ sessions: {} });
	useSessions.setState({ sessions: {} });
});

afterEach(() => {
	cleanup();
	localStorage.removeItem("vecway.readingPositions.v1");
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function attachScrollMetrics(
	el: HTMLDivElement,
	metrics: { scrollHeight: number; clientHeight: number; initialScrollTop?: number },
) {
	let scrollHeight = metrics.scrollHeight;
	let clientHeight = metrics.clientHeight;
	let scrollTop = metrics.initialScrollTop ?? 0;

	Object.defineProperty(el, "scrollHeight", {
		configurable: true,
		get: () => scrollHeight,
	});
	Object.defineProperty(el, "clientHeight", {
		configurable: true,
		get: () => clientHeight,
	});
	Object.defineProperty(el, "scrollTop", {
		configurable: true,
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight)));
		},
	});

	return {
		setScrollHeight(next: number) {
			scrollHeight = next;
			scrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, scrollHeight - clientHeight)));
		},
		setClientHeight(next: number) {
			clientHeight = next;
		},
		getScrollTop: () => scrollTop,
	};
}

it("shows a collapsed compaction failure in place and removes it on dismissal", () => {
	const sid = "compaction-error";
	const startedAt = Date.parse("2026-12-19T10:15:00Z");
	useLive.setState({ sessions: { [sid]: {
		...emptySessionLive(),
		localRowsLoaded: true,
		items: [
			makeItem({ id: "before", kind: "user", text: "question", ts: "2026-12-19T10:14:00Z" }),
			makeItem({ id: "after", kind: "assistant", text: "answer", ts: "2026-12-19T10:23:00Z" }),
		],
		flowNotices: [{
			id: 1, kind: "compaction", status: "error", anchorId: "gone", startedAt,
			endedAt: startedAt + 5000, detail: "provider unavailable",
		}],
	} } });
	const scrollRef = createRef<HTMLDivElement>();
	const view = render(<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} /></div>);
	const toggle = view.getByRole("button", { name: /压缩失败/ });
	expect(view.queryByText("provider unavailable")).toBeNull();
	expect(view.getByRole("button", { name: "重试压缩" })).toBeTruthy();
	fireEvent.click(toggle);
	expect(view.getByText("provider unavailable")).toBeTruthy();
	fireEvent.click(view.getByRole("button", { name: "关闭" }));
	expect(view.queryByText(/压缩失败/)).toBeNull();
	expect(useLive.getState().sessions[sid].flowNotices).toEqual([]);
});

describe("MessageList streaming scroll stability", () => {
	it.each([false, true])("keeps the same reply pixels when the committed footer changes height (detached=%s)", (detached) => {
		vi.useFakeTimers();
		const sid = "anchor-handoff";
		const question = makeItem({ id: "u1", kind: "user", text: "Describe the work" });
		const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of the answer.`).join("\n\n");
		const store = useLive.getState();
		const frame = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: sid, frame });
		store.setItems(sid, [question], 1);
		frame({ type: "agent_start" });
		frame({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text }] } });
		const scrollRef = createRef<HTMLDivElement>();
		const { container } = render(<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} /></div>);
		const el = scrollRef.current!;
		const ctl = attachScrollMetrics(el, { scrollHeight: 2600, clientHeight: 600, initialScrollTop: 2000 });
		el.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
		const rect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.id === "msg-live-answer") return new DOMRect(0, 1750 - el.scrollTop, 800, 800);
			if (this.dataset.messageItemId === "a1") return new DOMRect(0, 1768 - el.scrollTop, 800, 850);
			return rect.call(this);
		});
		if (detached) {
			fireEvent.wheel(el, { deltaY: -180 });
			el.scrollTop = 1800;
		}
		fireEvent.scroll(el);
		const topBefore = container.querySelector("#msg-live-answer")!.getBoundingClientRect().top;
		act(() => {
			ctl.setScrollHeight(2672);
			frame({ type: "agent_end" });
			store.appendItems(sid, [makeItem({ id: "a1", kind: "assistant", text, stopReason: "stop" })], 2);
		});
		const committed = container.querySelector('[data-message-item-id="a1"]')!;
		expect(committed.getBoundingClientRect().top).toBe(topBefore);
		act(() => vi.advanceTimersByTime(1));
		expect(committed.getBoundingClientRect().top).toBe(topBefore);
	});

	it("never jumps back to the turn start when a tall streamed reply finishes while following", () => {
		const longReply = Array.from(
			{ length: 40 },
			(_, i) => `第 ${i + 1} 段回复正文，包含足够多内容以超过单屏高度。`,
		).join("\n\n");

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: [makeItem({ id: "u1", kind: "user", text: "请详细解释架构" })],
					streamingMessage: {
						role: "assistant",
						content: [{ type: "text", text: longReply }],
					} as never,
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId="s1" scrollRef={scrollRef} />
			</div>,
		);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: 2600,
			clientHeight: 600,
			initialScrollTop: 2000,
		});

		// Stream finishes and transcript commits the full reply
		act(() => {
			useLive.setState((state) => ({
				sessions: {
					...state.sessions,
					s1: {
						...state.sessions.s1,
						streaming: false,
						streamingMessage: null,
						items: [
							makeItem({ id: "u1", kind: "user", text: "请详细解释架构" }),
							makeItem({
								id: "a1",
								kind: "assistant",
								text: longReply,
								stopReason: "stop",
							}),
						],
					},
				},
			}));
		});

		// Must stay pinned at the bottom (2000), NEVER jumping back to top/prompt (0)
		expect(ctl.getScrollTop()).toBe(2000);
	});

	it("preserves the user's mid-reply reading scrollTop when streaming finishes after scrolling up", () => {
		const longReply = Array.from(
			{ length: 45 },
			(_, i) => `第 ${i + 1} 段流式内容，用户正在中途向上翻阅阅读这一部分。`,
		).join("\n\n");

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: [makeItem({ id: "u1", kind: "user", text: "生成一份长报告" })],
					streamingMessage: {
						role: "assistant",
						content: [{ type: "text", text: longReply }],
					} as never,
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		render(
			<div ref={scrollRef}>
				<MessageList sessionId="s1" scrollRef={scrollRef} />
			</div>,
		);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: 3000,
			clientHeight: 600,
			initialScrollTop: 2400,
		});

		// User scrolls up mid-stream to read at scrollTop = 950
		act(() => {
			fireEvent.wheel(scroller, { deltaY: -180 });
			scroller.scrollTop = 950;
			fireEvent.scroll(scroller);
		});
		expect(ctl.getScrollTop()).toBe(950);
		const onWrite = vi.spyOn(scroller, "scrollTop", "set");

		// Reply finishes streaming and commits to the virtualized transcript
		act(() => {
			useLive.setState((state) => ({
				sessions: {
					...state.sessions,
					s1: {
						...state.sessions.s1,
						streaming: false,
						streamingMessage: null,
						items: [
							makeItem({ id: "u1", kind: "user", text: "生成一份长报告" }),
							makeItem({
								id: "a1",
								kind: "assistant",
								text: longReply,
								stopReason: "stop",
							}),
						],
					},
				},
			}));
		});

		// Must remain right at the user's reading position (950), neither jumping to 0 nor yanking to 2400
		expect(ctl.getScrollTop()).toBe(950);
		expect(onWrite).not.toHaveBeenCalled();
	});

	it("does not detach follow-bottom when clicking outside the message scroller (e.g. composer)", () => {
		let nowMs = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => nowMs);

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: [makeItem({ id: "u1", kind: "user", text: "继续输出" })],
					streamingMessage: {
						role: "assistant",
						content: [{ type: "text", text: "第一段内容\n\n第二段内容" }],
					} as never,
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		const composerRef = createRef<HTMLTextAreaElement>();
		render(
			<div>
				<div ref={scrollRef}>
					<MessageList sessionId="s1" scrollRef={scrollRef} />
				</div>
				<textarea ref={composerRef} aria-label="composer" />
			</div>,
		);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: 1600,
			clientHeight: 600,
			initialScrollTop: 1000,
		});

		// Advance past FOLLOW_SETTLE_MS (250ms), click composer outside scroller,
		// and trigger a late-content-growth scroll event (dist = 400 >= NEAR_BOTTOM_PX)
		nowMs += 500;
		act(() => {
			fireEvent.pointerDown(composerRef.current!);
			ctl.setScrollHeight(2000);
			fireEvent.scroll(scroller);
			fireEvent.pointerUp(composerRef.current!);
		});

		// Subsequent commit still follows to bottom (1400) because outside click did not detach
		nowMs += 50;
		act(() => {
			useLive.setState((state) => ({
				sessions: {
					...state.sessions,
					s1: {
						...state.sessions.s1,
						streaming: false,
						streamingMessage: null,
						items: [
							makeItem({ id: "u1", kind: "user", text: "继续输出" }),
							makeItem({ id: "a1", kind: "assistant", text: "第一段内容\n\n第二段内容", stopReason: "stop" }),
						],
					},
				},
			}));
		});

		expect(ctl.getScrollTop()).toBe(1400);
	});

	it("does not yank scrollTop to the bottom when expanding TurnDiffCard in an idle chat at the bottom", () => {
		let rowHeight = 600;
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => rowHeight);
		let roCallbacks: Array<{ el: Element; cb: (entries: unknown[]) => void }> = [];
		vi.stubGlobal(
			"ResizeObserver",
			class {
				private cb: (entries: unknown[]) => void;
				constructor(cb: (entries: unknown[]) => void) {
					this.cb = cb;
				}
				observe(el: Element) {
					roCallbacks.push({ el, cb: this.cb });
				}
				unobserve() {}
				disconnect() {
					roCallbacks = roCallbacks.filter((item) => item.cb !== this.cb);
				}
			},
		);

		const bigDiff = [
			"@@ -1,2 +1,80 @@",
			" const base = 1;",
			...Array.from({ length: 78 }, (_, i) => `+export const line_${i} = ${i};`),
		].join("\n");

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: false,
					items: [
						makeItem({ id: "u1", kind: "user", text: "修改代码" }),
						makeItem({
							id: "a-step",
							kind: "assistant",
							toolCalls: [{ id: "c1", name: "edit", args: { path: "/repo/src/a.ts" }, intent: null }],
							stopReason: "toolUse",
						}),
						makeItem({
							id: "r1",
							kind: "tool_result",
							toolResult: {
								toolCallId: "c1",
								toolName: "edit",
								text: "edited",
								isError: false,
								details: { diff: bigDiff },
							},
						}),
						makeItem({
							id: "a-final",
							kind: "assistant",
							text: "修改已完成。",
							stopReason: "stop",
						}),
					],
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		const { getByRole } = render(
			<div ref={scrollRef}>
				<MessageList sessionId="s1" sessionCwd="/repo" scrollRef={scrollRef} />
			</div>,
		);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: 1600,
			clientHeight: 600,
			initialScrollTop: 1000,
		});

		const diffBtn = getByRole("button", { name: /1 个文件已更改/ });
		act(() => {
			fireEvent.pointerDown(diffBtn);
			fireEvent.click(diffBtn);
			fireEvent.pointerUp(diffBtn);
			// Simulate the expanded DiffView growing the row and scrollHeight by +2400px
			rowHeight = 3000;
			ctl.setScrollHeight(4000);
			for (const { el, cb } of [...roCallbacks]) {
				cb([{ target: el, borderBoxSize: [{ blockSize: 3000, inlineSize: 800 }] }]);
			}
		});

		// Must stay anchored at 1000 (header stays under cursor), NEVER teleporting to 3400!
		expect(ctl.getScrollTop()).toBe(1000);
	});

	it("invalidates narrow-width heights and keeps an idle chat following across the wide breakpoint", () => {
		vi.useFakeTimers();
		let width = 420;
		let rowHeight = 900;
		const callbacks = new Map<ResizeObserver, { cb: ResizeObserverCallback; nodes: Set<Element> }>();
		vi.stubGlobal("ResizeObserver", class {
			constructor(cb: ResizeObserverCallback) { callbacks.set(this as unknown as ResizeObserver, { cb, nodes: new Set() }); }
			observe(node: Element) { callbacks.get(this as unknown as ResizeObserver)!.nodes.add(node); }
			unobserve() {}
			disconnect() { callbacks.delete(this as unknown as ResizeObserver); }
		});
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => rowHeight);
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, items: [
			makeItem({ id: "u1", kind: "user", text: "Explain layout" }),
			makeItem({ id: "a1", kind: "assistant", text: "A completed reply", stopReason: "stop" }),
		] } } });
		const scrollRef = createRef<HTMLDivElement>();
		render(<div ref={scrollRef}><MessageList sessionId="s1" scrollRef={scrollRef} /></div>);
		const el = scrollRef.current!;
		const ctl = attachScrollMetrics(el, { scrollHeight: 3000, clientHeight: 600, initialScrollTop: 2400 });
		act(() => { vi.advanceTimersByTime(1000); });
		const v = virtualizerCapture.current!;
		const measure = vi.spyOn(v, "measure");
		v.itemSizeCache.set("stale-unmounted-row", 1900);
		act(() => {
			width = 880;
			rowHeight = 400;
			ctl.setScrollHeight(1800);
			el.scrollTop = 900;
			for (const [observer, { cb, nodes }] of [...callbacks]) {
				if (nodes.has(el)) cb([], observer);
			}
			vi.advanceTimersByTime(0);
		});
		expect(measure).toHaveBeenCalled();
		expect(v.itemSizeCache.has("stale-unmounted-row")).toBe(false);
		expect(ctl.getScrollTop()).toBe(1200);
		// A subsequent tail commit still follows: resizing must not detach the machine.
		act(() => {
			ctl.setScrollHeight(2200);
			useLive.setState((state) => ({ sessions: { ...state.sessions, s1: { ...state.sessions.s1, items: [
				...state.sessions.s1.items,
				makeItem({ id: "u2", kind: "user", text: "Next question" }),
			] } } }));
		});
		expect(ctl.getScrollTop()).toBe(1600);
	});

	it.each([false, true])("keeps the last tool row reachable when the composer grows (detached=%s)", (detached) => {
		vi.useFakeTimers();
		let viewportHeight = 600;
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => viewportHeight);
		const observers = new Map<ResizeObserver, { callback: ResizeObserverCallback; targets: Set<Element> }>();
		vi.stubGlobal("ResizeObserver", class {
			constructor(callback: ResizeObserverCallback) { observers.set(this as unknown as ResizeObserver, { callback, targets: new Set() }); }
			observe(target: Element) { observers.get(this as unknown as ResizeObserver)!.targets.add(target); }
			unobserve(target: Element) { observers.get(this as unknown as ResizeObserver)!.targets.delete(target); }
			disconnect() { observers.delete(this as unknown as ResizeObserver); }
		});
		const sid = "composer-resize";
		const store = useLive.getState();
		store.setItems(sid, [
			makeItem({ id: "u", kind: "user", text: "Check the connection" }),
			makeItem({ id: "tools", kind: "assistant", toolCalls: [{ id: "check", name: "run", args: { text: "连接测试" }, intent: null }] }),
		], 2);
		const scrollRef = createRef<HTMLDivElement>();
		render(<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} /></div>);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, { scrollHeight: 2200, clientHeight: viewportHeight, initialScrollTop: 1600 });
		act(() => vi.advanceTimersByTime(1000));
		if (detached) {
			fireEvent.wheel(scroller, { deltaY: -180 });
			scroller.scrollTop = 1200;
			fireEvent.scroll(scroller);
		}
		act(() => {
			viewportHeight = 400;
			ctl.setClientHeight(viewportHeight);
			for (const [observer, { callback, targets }] of [...observers]) {
				if (targets.has(scroller)) callback([], observer);
			}
		});
		expect(ctl.getScrollTop()).toBe(detached ? 1200 : 1800);
		act(() => {
			ctl.setScrollHeight(2500);
			store.reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
		});
		expect(ctl.getScrollTop()).toBe(detached ? 1200 : 2100);
	});

	it("follows the next output after the visible model divider is replaced by history", () => {
		vi.useFakeTimers();
		const sid = "model-switch-follow";
		const store = useLive.getState();
		const frame = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: sid, frame });
		const state = (id: string) => frame({ type: "response", command: "get_state", success: true, data: { model: { provider: "p", id }, isStreaming: false } });
		const history = [
			makeItem({ id: "u1", kind: "user", text: "Explain the connection" }),
			makeItem({ id: "a1", kind: "assistant", text: "Previous reply", stopReason: "stop" }),
		];
		store.setItems(sid, history, 2);
		state("m1");
		state("m2");
		const scrollRef = createRef<HTMLDivElement>();
		const { getAllByText, getByText } = render(<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} /></div>);
		const ctl = attachScrollMetrics(scrollRef.current!, { scrollHeight: 2200, clientHeight: 600, initialScrollTop: 1600 });
		expect(getAllByText(/模型切换.*m2/)).toHaveLength(1);
		act(() => vi.advanceTimersByTime(1000));
		act(() => {
			ctl.setScrollHeight(2360);
			store.appendItems(sid, [makeItem({ id: "m2", kind: "model_change", model: "p/m2" })], 3);
		});
		expect(getAllByText(/模型切换.*m2/)).toHaveLength(1);
		expect(ctl.getScrollTop()).toBe(1760);
		act(() => {
			ctl.setScrollHeight(2600);
			frame({ type: "agent_start" });
			frame({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "Reply after switching" }] } });
		});
		expect(getAllByText(/模型切换.*m2/)[0].compareDocumentPosition(getByText("Reply after switching")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(ctl.getScrollTop()).toBe(2000);
	});

	it("keeps the center text through automatic sidebar reflow, reopening, and expiry", () => {
		vi.useFakeTimers();
		const callbacks = new Set<ResizeObserverCallback>();
		vi.stubGlobal("ResizeObserver", class {
			constructor(readonly cb: ResizeObserverCallback) {}
			observe() { callbacks.add(this.cb); }
			unobserve() {}
			disconnect() { callbacks.delete(this.cb); }
		});
		let width = 900;
		let y = 1500;
		const rightOpen = useUi.getState().rightOpen;
		const items = [
			makeItem({ id: "u", kind: "user", text: "Long question" }),
			makeItem({ id: "a", kind: "assistant", text: "Center paragraph of a long answer", stopReason: "stop" }),
		];
		const open = () => {
			useLive.setState({ sessions: { center: { ...emptySessionLive(), items } } });
			const el = document.createElement("div");
			el.dataset.testScroll = "";
			document.body.append(el);
			attachScrollMetrics(el, { scrollHeight: 4000, clientHeight: 600 });
			Object.defineProperty(el, "clientWidth", { get: () => width });
			el.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
			const view = render(<MessageList sessionId="center" scrollRef={{ current: el }} />, { container: el });
			return { el, view };
		};
		const original = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
			return this.id === "msg-a" ? new DOMRect(0, 0, width, 3000) : original.call(this);
		});
		let current = open();
		Object.defineProperty(document, "caretPositionFromPoint", {
			configurable: true, value: () => ({
				offsetNode: document.createTreeWalker(current.el.querySelector("#msg-a")!, NodeFilter.SHOW_TEXT).nextNode(), offset: 4,
			}),
		});
		Object.defineProperty(Range.prototype, "getClientRects", {
			configurable: true, value: function(this: Range) {
				return [new DOMRect(40, y - this.startContainer.parentElement!.closest("[data-test-scroll]")!.scrollTop, 8, 18)];
			},
		});
		try {
			fireEvent.wheel(current.el, { deltaY: -300 });
			current.el.scrollTop = 1200;
			fireEvent.scroll(current.el);
			act(() => { vi.advanceTimersByTime(250); });
			act(() => {
				width = 620;
				y += 170;
				useUi.setState({ rightOpen: !rightOpen });
			});
			expect(current.el.scrollTop).toBe(1370);
			act(() => {
				for (const cb of [...callbacks]) cb([], {} as ResizeObserver);
				vi.advanceTimersByTime(32);
			});
			expect(current.el.scrollTop).toBe(1370);
			current.view.unmount();
			vi.advanceTimersByTime(47 * 60 * 60_000);
			y += 230;
			current = open();
			expect(current.el.scrollTop).toBe(1600);
			current.view.unmount();
			vi.advanceTimersByTime(48 * 60 * 60_000);
			current = open();
			expect(current.el.scrollTop).toBe(3400);
		} finally {
			useUi.setState({ rightOpen });
			Reflect.deleteProperty(document, "caretPositionFromPoint");
			Reflect.deleteProperty(Range.prototype, "getClientRects");
		}
	});

	it("restores a live first reply before history arrives without a late jump to the beginning", () => {
		vi.useFakeTimers();
		const sid = "live-first-reopen";
		const el = document.createElement("div");
		document.body.append(el);
		attachScrollMetrics(el, { scrollHeight: 2989, clientHeight: 600, initialScrollTop: 2389 });
		el.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
		let answerTop = 8;
		const rect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return this.id === "msg-live-answer" ? new DOMRect(0, answerTop - el.scrollTop, 800, 2900) : rect.call(this);
		});
		useLive.setState({ sessions: { [sid]: {
			...emptySessionLive(), alive: true, streaming: true,
			streamingMessage: { role: "assistant", content: [{ type: "text", text: "Active reply" }] },
			tailScrollAnchor: { atBottom: false, distanceFromBottom: 2332,
				point: { messageId: "msg-live-answer", rowKey: null, top: -49, dy: 0 } },
		} } });
		render(<MessageList sessionId={sid} scrollRef={{ current: el }} isLoadingTranscript />, { container: el });
		expect(el.querySelector("#msg-live-answer")!.getBoundingClientRect().top).toBe(-49);
		act(() => {
			answerTop += 80;
			useLive.getState().setItems(sid, [makeItem({ id: "q", kind: "user", text: "Question" })], 1);
		});
		expect(el.querySelector("#msg-live-answer")!.getBoundingClientRect().top).toBe(-49);
	});

	it("clears the previous bookmark at the actual bottom even before follow mode resumes", () => {
		vi.useFakeTimers();
		const sid = "back-at-bottom";
		useLive.setState({ sessions: { [sid]: {
			...emptySessionLive(), items: [makeItem({ id: "q", kind: "user", text: "Question" })],
		} } });
		const scrollRef = createRef<HTMLDivElement>();
		const view = render(<div ref={scrollRef}><MessageList sessionId={sid} scrollRef={scrollRef} /></div>);
		const el = scrollRef.current!;
		attachScrollMetrics(el, { scrollHeight: 3000, clientHeight: 600, initialScrollTop: 2400 });
		fireEvent.wheel(el, { deltaY: -300 });
		el.scrollTop = 1650;
		fireEvent.scroll(el);
		act(() => { vi.advanceTimersByTime(200); });
		expect(useLive.getState().sessions[sid].tailScrollAnchor?.distanceFromBottom).toBe(750);
		el.scrollTop = 2400;
		view.unmount();
		expect(useLive.getState().sessions[sid].tailScrollAnchor).toBeNull();
		expect(localStorage.getItem("vecway.readingPositions.v1")).toBeNull();
	});

	it("holds the same centered character through divider release and yields to actual scroll input", () => {
		vi.useFakeTimers();
		let width = 900;
		let textY = 1500;
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, items: [
			makeItem({ id: "u1", kind: "user", text: "Explain layout" }),
			makeItem({ id: "a1", kind: "assistant", text: "Stable character in a wrapped response", stopReason: "stop" }),
		] } } });
		const scrollRef = createRef<HTMLDivElement>();
		const view = render(<div ref={scrollRef}><MessageList sessionId="s1" scrollRef={scrollRef} /></div>);
		const el = scrollRef.current!;
		const ctl = attachScrollMetrics(el, { scrollHeight: 3000, clientHeight: 600, initialScrollTop: 1200 });
		el.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
		const root = view.container.querySelector("#msg-a1")!;
		const text = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode() as Text;
		let caretHit = true;
		const caret = () => (caretHit ? { offsetNode: text, offset: 2 } : null);
		vi.stubGlobal("CSS", { ...CSS, escape: (value: string) => value });
		Object.defineProperties(document, {
			caretPositionFromPoint: { configurable: true, value: caret },
		});
		Object.defineProperty(Range.prototype, "getClientRects", {
			configurable: true,
			value(this: Range) {
				expect(this.startOffset).toBe(2);
				return [new DOMRect(10, textY - el.scrollTop, 10, 20)];
			},
		});

		try {
			act(() => {
				fireEvent.wheel(el, { deltaY: -60 });
				el.dispatchEvent(new Event("scroll"));
				notifyPaneResize("start");
			});
			caretHit = false; // The shell's drag overlay intercepts center hit tests.
			const v = virtualizerCapture.current!;
			act(() => {
				v.scrollRect = { width: 900, height: 0 };
				v.measure();
			});
			expect(view.container.querySelector("#msg-a1")).toBe(root);
			for (const [nextWidth, nextTextY] of [[620, 1640], [920, 1520], [740, 1580]]) {
				act(() => {
					width = nextWidth;
					textY = nextTextY;
					notifyPaneResize("preview");
					vi.advanceTimersByTime(16);
				});
				expect(ctl.getScrollTop()).toBe(nextTextY - 300);
			}
			act(() => {
				width = 732;
				textY = 1600;
				notifyPaneResize("end");
				vi.advanceTimersByTime(32);
			});
			expect(ctl.getScrollTop()).toBe(1300);
			act(() => {
				// A late measurement changes the DOM scroll offset after release.
				el.scrollTop = 1000;
				el.dispatchEvent(new Event("scroll"));
			});
			expect(ctl.getScrollTop()).toBe(1300);
			act(() => {
				fireEvent.wheel(el, { deltaY: -60 });
				el.scrollTop = 1150;
				el.dispatchEvent(new Event("scroll"));
			});
			expect(ctl.getScrollTop()).toBe(1150);
		} finally {
			Reflect.deleteProperty(document, "caretPositionFromPoint");
			Reflect.deleteProperty(Range.prototype, "getClientRects");
			vi.unstubAllGlobals();
		}
	});

	it("keeps the live bottom pinned during divider previews without clearing row measurements", () => {
		vi.useFakeTimers();
		let width = 900;
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
		useLive.setState({ sessions: { s1: {
			...emptySessionLive(),
			alive: true,
			streaming: true,
			streamingMessage: { role: "assistant", content: [{ type: "text", text: "Live answer" }] } as never,
			items: [makeItem({ id: "u1", kind: "user", text: "Explain layout" })],
		} } });
		const scrollRef = createRef<HTMLDivElement>();
		render(<div ref={scrollRef}><MessageList sessionId="s1" scrollRef={scrollRef} /></div>);
		const ctl = attachScrollMetrics(scrollRef.current!, { scrollHeight: 3000, clientHeight: 600, initialScrollTop: 2400 });
		const v = virtualizerCapture.current!;
		const measure = vi.spyOn(v, "measure");
		act(() => {
			notifyPaneResize("start");
			width = 700;
			ctl.setScrollHeight(3300);
			notifyPaneResize("preview");
		});
		expect(ctl.getScrollTop()).toBe(2700);
		act(() => {
			width = 950;
			ctl.setScrollHeight(2600);
			notifyPaneResize("preview");
			notifyPaneResize("end");
			vi.advanceTimersByTime(32);
		});
		expect(ctl.getScrollTop()).toBe(2000);
		expect(measure).not.toHaveBeenCalled();
	});

	it("recovers mounted rows when a stale zero-height virtualizer rect empties the range", () => {
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, items: [
			makeItem({ id: "u1", kind: "user", text: "Recover history" }),
		] } } });
		const scrollRef = createRef<HTMLDivElement>();
		const view = render(<div ref={scrollRef}><MessageList sessionId="s1" scrollRef={scrollRef} /></div>);
		attachScrollMetrics(scrollRef.current!, { scrollHeight: 1200, clientHeight: 600, initialScrollTop: 600 });
		const v = virtualizerCapture.current!;
		act(() => {
			v.scrollRect = { width: 800, height: 0 };
			v.measure();
		});
		expect(v.scrollRect?.height).toBe(600);
		expect(view.container.querySelectorAll("[data-index]").length).toBeGreaterThan(0);
	});

	it.each([false, true])("heals mounted rows above the viewport while detached=%s", (detached) => {
		let now = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, items: [
			makeItem({ id: "u1", kind: "user", text: "Read history" }),
			makeItem({ id: "a1", kind: "assistant", text: "A completed reply", stopReason: "stop" }),
		] } } });
		const scrollRef = createRef<HTMLDivElement>();
		const onScrollState = vi.fn();
		render(<div ref={scrollRef}><MessageList sessionId="s1" scrollRef={scrollRef} onScrollState={onScrollState} /></div>);
		const el = scrollRef.current!;
		const ctl = attachScrollMetrics(el, { scrollHeight: 3000, clientHeight: 600, initialScrollTop: 2400 });
		now += 1000;
		if (detached) {
			act(() => {
				fireEvent.wheel(el, { deltaY: -100 });
				el.scrollTop = 950;
				fireEvent.scroll(el);
			});
		}
		let offscreen = true;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const top = this === el ? 100 : this.hasAttribute("data-index") ? (offscreen ? -600 : 100) : 0;
			const height = this === el ? 600 : this.hasAttribute("data-index") ? 400 : 0;
			return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON() {} };
		});
		const v = virtualizerCapture.current!;
		const originalMeasure = v.measureElement;
		vi.spyOn(v, "measureElement").mockImplementation((node) => {
			if (node) offscreen = false;
			originalMeasure(node);
		});
		// Shift the rendered padding without changing transcript rows or tail state.
		act(() => { v.resizeItem(0, 750); });
		expect(el.querySelector("[data-index]")!.getBoundingClientRect().top).toBe(100);
		expect(ctl.getScrollTop()).toBe(detached ? 950 : 2400);
		if (detached) expect(onScrollState).toHaveBeenLastCalledWith(expect.objectContaining({ nearBottom: false }));
	});

	it("keeps #msg-live flush beneath TurnBlockRow with zero paddingBottom and no false scroll-down pill when earlier turn shrinks", () => {
		let roCallbacks: Array<{ el: Element; cb: ResizeObserverCallback }> = [];
		vi.stubGlobal(
			"ResizeObserver",
			class {
				private cb: ResizeObserverCallback;
				constructor(cb: ResizeObserverCallback) {
					this.cb = cb;
				}
				observe(el: Element) {
					roCallbacks.push({ el, cb: this.cb });
				}
				unobserve() {}
				disconnect() {
					roCallbacks = roCallbacks.filter((item) => item.cb !== this.cb);
				}
			},
		);
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(220);

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: [
						makeItem({ id: "u1", kind: "user", text: "第一轮长对话" }),
						makeItem({ id: "a1", kind: "assistant", text: "第一轮长回复结果。", stopReason: "stop" }),
						makeItem({ id: "u2", kind: "user", text: "WLFI" }),
						makeItem({
							id: "a2-step1",
							kind: "assistant",
							toolCalls: [{ id: "c-grep", name: "grep", args: { pattern: "WLFI" }, intent: null }],
							stopReason: "toolUse",
						}),
						makeItem({
							id: "r2-step1",
							kind: "tool_result",
							toolResult: { toolCallId: "c-grep", toolName: "grep", text: "matched", isError: false, details: null },
						}),
					],
					streamingMessage: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "正在继续联网检索 WLFI" },
							{ type: "toolCall", id: "c-web-1", name: "web_search", arguments: { query: "WLFI" } },
						],
					} as never,
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		const onScrollState = vi.fn();
		const view = render(
			<div ref={scrollRef}>
				<MessageList sessionId="s1" scrollRef={scrollRef} onScrollState={onScrollState} />
			</div>,
		);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: 1600,
			clientHeight: 600,
			initialScrollTop: 1000,
		});

		// Inflate Turn 1 cached height far above its real DOM height (simulating collapsed long Turn 1)
		const v = virtualizerCapture.current!;
		act(() => {
			v.resizeItem(0, 2400);
		});

		const firstRow = view.container.querySelector<HTMLElement>("[data-index]");
		const listBox = firstRow?.parentElement as HTMLElement;
		const liveRow = view.container.querySelector<HTMLElement>("#msg-live");
		expect(listBox).toBeTruthy();
		expect(liveRow).toBeTruthy();
		// Natural flow height: no fixed height and zero bottom spacer when tail row is mounted
		expect(listBox.style.height).toBe("");
		expect(listBox.style.minHeight).toBe("");
		expect(listBox.style.paddingBottom).toBe("0px");
		expect(listBox.nextElementSibling).toBe(liveRow);
		const vItems = v.getVirtualItems();
		expect(vItems[vItems.length - 1]?.index).toBe(1);

		// As #msg-live grows, ResizeObserver pins to bottom and never falsely flips nearBottom=false
		act(() => {
			ctl.setScrollHeight(1950);
			for (const { el, cb } of [...roCallbacks]) {
				cb([{ target: el } as ResizeObserverEntry], {} as ResizeObserver);
			}
		});
		expect(ctl.getScrollTop()).toBe(1350);
		expect(onScrollState).not.toHaveBeenCalledWith(expect.objectContaining({ nearBottom: false }));
	});

	it("applies a temporary minHeight floor on detached handoff and clears it once a new streaming turn starts or user scrolls", () => {
		let nowMs = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => nowMs);
		const longReply = Array.from(
			{ length: 40 },
			(_, i) => `第 ${i + 1} 段流式正文，脱离阅读后交接。`,
		).join("\n\n");

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: [makeItem({ id: "u1", kind: "user", text: "第一轮问题" })],
					streamingMessage: {
						role: "assistant",
						content: [{ type: "text", text: longReply }],
					} as never,
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		const view = render(
			<div ref={scrollRef}>
				<MessageList sessionId="s1" scrollRef={scrollRef} />
			</div>,
		);
		const scroller = scrollRef.current!;
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: 3000,
			clientHeight: 600,
			initialScrollTop: 2400,
		});

		// User detaches mid-stream at scrollTop = 1800
		nowMs += 500;
		act(() => {
			fireEvent.wheel(scroller, { deltaY: -180 });
			scroller.scrollTop = 1800;
			fireEvent.scroll(scroller);
		});
		expect(ctl.getScrollTop()).toBe(1800);

		// Turn 1 finishes while natural scrollHeight temporarily drops below targetTop + clientHeight (2400)
		act(() => {
			ctl.setScrollHeight(1500);
			useLive.setState((state) => ({
				sessions: {
					...state.sessions,
					s1: {
						...state.sessions.s1,
						streaming: false,
						streamingMessage: null,
						items: [
							makeItem({ id: "u1", kind: "user", text: "第一轮问题" }),
							makeItem({ id: "a1", kind: "assistant", text: longReply, stopReason: "stop" }),
						],
					},
				},
			}));
		});

		const listBox = view.container.querySelector<HTMLElement>("[data-index]")!.parentElement as HTMLElement;
		expect(listBox.style.height).toBe("");
		expect(Number.parseFloat(listBox.style.minHeight)).toBeGreaterThanOrEqual(2400);

		// Turn 2 begins streaming -> temporary minHeight floor must be cleared immediately
		nowMs += 500;
		act(() => {
			useLive.setState((state) => ({
				sessions: {
					...state.sessions,
					s1: {
						...state.sessions.s1,
						streaming: true,
						items: [
							...state.sessions.s1.items,
							makeItem({ id: "u2", kind: "user", text: "第二轮追问" }),
						],
						streamingMessage: {
							role: "assistant",
							content: [{ type: "thinking", thinking: "思考第二轮" }],
						} as never,
					},
				},
			}));
		});

		expect(listBox.style.minHeight).toBe("");
		expect(listBox.style.height).toBe("");

		// Also verify user-driven scroll clears a detached handoff floor without starting a new turn
		nowMs += 500;
		act(() => {
			ctl.setScrollHeight(3000);
			fireEvent.wheel(scroller, { deltaY: -180 });
			scroller.scrollTop = 1700;
			fireEvent.scroll(scroller);
		});
		act(() => {
			ctl.setScrollHeight(1400);
			useLive.setState((state) => ({
				sessions: {
					...state.sessions,
					s1: {
						...state.sessions.s1,
						streaming: false,
						streamingMessage: null,
						items: [
							...state.sessions.s1.items,
							makeItem({ id: "a2", kind: "assistant", text: "第二轮完成", stopReason: "stop" }),
						],
					},
				},
			}));
		});
		expect(Number.parseFloat(listBox.style.minHeight)).toBeGreaterThanOrEqual(2300);

		nowMs += 500;
		act(() => {
			fireEvent.wheel(scroller, { deltaY: -60 });
			scroller.scrollTop = 800;
			fireEvent.scroll(scroller);
		});
		expect(listBox.style.minHeight).toBe("");
	});

	it("preserves scrollbar total height with paddingTop + paddingBottom in mid-history and settles cleanly on return to bottom", () => {
		let nowMs = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => nowMs);
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(240);

		const items: TranscriptItem[] = [];
		for (let i = 0; i < 30; i++) {
			items.push(makeItem({ id: `u-${i}`, kind: "user", text: `历史提问 ${i + 1}` }));
			items.push(
				makeItem({
					id: `a-${i}`,
					kind: "assistant",
					text: `历史回复 ${i + 1}：` + "详细分析内容。".repeat(12),
					stopReason: "stop",
				}),
			);
		}

		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: false,
					items,
				},
			},
		});

		const scrollRef = createRef<HTMLDivElement>();
		const onScrollState = vi.fn();
		const view = render(
			<div ref={scrollRef}>
				<MessageList sessionId="s1" scrollRef={scrollRef} onScrollState={onScrollState} />
			</div>,
		);
		const scroller = scrollRef.current!;
		const v = virtualizerCapture.current!;
		const totalBefore = v.getTotalSize();
		const ctl = attachScrollMetrics(scroller, {
			scrollHeight: totalBefore,
			clientHeight: 600,
			initialScrollTop: Math.max(0, totalBefore - 600),
		});

		// Advance past settle window, then scroll up into the middle of the long transcript
		nowMs += 1500;
		const midOffset = Math.round(totalBefore * 0.45);
		act(() => {
			fireEvent.wheel(scroller, { deltaY: -400 });
			scroller.scrollTop = midOffset;
			v.scrollRect = { width: 800, height: 600 };
			v.scrollOffset = midOffset;
			fireEvent.scroll(scroller);
			v.measure();
		});

		const midRows = v.getVirtualItems();
		const first = midRows[0];
		const last = midRows[midRows.length - 1];
		expect(first.index).toBeGreaterThan(0);
		expect(last.index).toBeLessThan(29);

		const listBox = view.container.querySelector<HTMLElement>("[data-index]")!.parentElement as HTMLElement;
		const padTop = Number.parseFloat(listBox.style.paddingTop || "0");
		const padBottom = Number.parseFloat(listBox.style.paddingBottom || "0");
		expect(listBox.style.height).toBe("");
		expect(padTop).toBeCloseTo(first.start, 1);
		expect(padBottom).toBeCloseTo(Math.max(0, v.getTotalSize() - last.end), 1);
		expect(padBottom).toBeGreaterThan(0);
		expect(padTop + (last.end - first.start) + padBottom).toBeCloseTo(v.getTotalSize(), 1);
		expect(onScrollState).toHaveBeenLastCalledWith(expect.objectContaining({ nearBottom: false }));

		// Simulate clicking the scroll-to-bottom pill (programmatic jump to bottom)
		nowMs += 500;
		const bottomTop = Math.max(0, v.getTotalSize() - 600);
		act(() => {
			ctl.setScrollHeight(v.getTotalSize());
			scroller.scrollTop = bottomTop;
			v.scrollOffset = bottomTop;
			fireEvent.scroll(scroller);
			v.measure();
		});

		expect(onScrollState).toHaveBeenLastCalledWith(expect.objectContaining({ nearBottom: true, hasNewMessages: false }));
		const tailItems = v.getVirtualItems();
		expect(tailItems[tailItems.length - 1]?.index).toBe(29);
		expect(listBox.style.paddingBottom).toBe("0px");
		expect(ctl.getScrollTop()).toBe(bottomTop);
	});

	it.each([
		{ cached: false, delta: -130 },
		{ cached: false, delta: 1454 },
		{ cached: true, delta: 4752 },
		{ cached: true, delta: 0 },
	])("keeps the next turn in place when scrolling up reveals a table (cached=$cached, delta=$delta)", ({ cached, delta }) => {
		const table = ["| Module | Status |", "| --- | --- |",
			...Array.from({ length: 72 }, (_, i) => `| Module ${i} | Verified |`)].join("\n");
		const items = Array.from({ length: 7 }, (_, i) => [
			makeItem({ id: `u${i}`, kind: "user", text: `Check ${i}` }),
			makeItem({ id: `a${i}`, kind: "assistant", text: i === 0 ? table : `Result ${i}`, stopReason: "stop" }),
		]).flat();
		useLive.getState().setItems("upward", items, 100);
		const el = document.createElement("div");
		const ctl = attachScrollMetrics(el, { scrollHeight: 12000, clientHeight: 600 });
		Object.defineProperty(el, "scrollTo", { value: ({ top }: { top: number }) => { el.scrollTop = top; } });
		const view = render(<MessageList sessionId="upward" scrollRef={{ current: el }} />);
		const v = virtualizerCapture.current!;
		// An offscreen table measured before a width change can have a stale height.
		if (cached) act(() => v.resizeItem(0, 2700));
		const { end, size } = v.measurementsCache[0];
		const scroll = (top: number) => {
			fireEvent.wheel(el, { deltaY: -48 });
			el.scrollTop = top;
			fireEvent.scroll(el);
		};
		scroll(end + 30);
		expect(view.queryByRole("table")).toBeNull();
		scroll(end - 18);
		expect(view.getByRole("table")).toBeTruthy();
		act(() => {
			const node = view.getByRole("table").closest<HTMLElement>("[data-index]")!;
			const entry = { borderBoxSize: [{ inlineSize: 800, blockSize: size + delta }] } as unknown as ResizeObserverEntry;
			v.resizeItem(0, v.options.measureElement(node, entry, v));
		});
		expect(end + delta - ctl.getScrollTop()).toBe(18);
		act(() => v.resizeItem(0, size + delta + 40));
		expect(end + delta - ctl.getScrollTop()).toBe(18);
	});

	it("keeps a table's reading position through consecutive scrolls and its first height measurement", () => {
		const table = ["| Item | Result |", "| --- | --- |",
			...Array.from({ length: 30 }, (_, index) => `| Row ${index} | Stable result |`)].join("\n");
		const items = [
			makeItem({ id: "earlier", kind: "user", text: "Earlier turn" }),
			makeItem({ id: "request", kind: "user", text: "Show the results" }),
			makeItem({ id: "table", kind: "assistant", text: table, stopReason: "stop" }),
		];
		useLive.getState().setItems("table", items, 1);
		const el = document.createElement("div");
		const scrollRef = { current: el };
		const ctl = attachScrollMetrics(el, { scrollHeight: 3600, clientHeight: 600 });
		const writes: number[] = [];
		Object.defineProperty(el, "scrollTo", {
			value: ({ top }: { top: number }) => {
				writes.push(top);
				el.scrollTop = top;
			},
		});
		const view = render(<MessageList sessionId="table" scrollRef={scrollRef} />);
		const v = virtualizerCapture.current!;
		const tableIndex = Number(view.getByRole("table").closest<HTMLElement>("[data-index]")!.dataset.index);
		// Rebuild the range from estimates, as after a virtualizer layout invalidation.
		act(() => {
			fireEvent.wheel(el, { deltaY: -100 });
			v.measure();
		});
		const estimated = v.measurementsCache[tableIndex];
		const measuredHeight = estimated.size - 380;
		const positions: number[] = [];
		writes.length = 0;
		for (let i = 0; i < 5; i++) {
			act(() => {
				fireEvent.wheel(el, { deltaY: 35 });
				el.scrollTop = estimated.start + 120 + i * 35;
				fireEvent.scroll(el);
			});
			if (i === 1) {
				// Layout resolves the actual row height below the reading position;
				// the table content and its origin haven't moved.
				act(() => v.resizeItem(tableIndex, measuredHeight));
				fireEvent.scroll(el);
			}
			positions.push(ctl.getScrollTop() - estimated.start);
		}
		expect({ positions, writes }).toEqual({ positions: [120, 155, 190, 225, 260], writes: [] });
	});

	function mountReadingGrowth(sid: string, firstAnswer?: TranscriptItem, precedingHeight = 600) {
		vi.useFakeTimers();
		const observers = new Set<TestResizeObserver>();
		class TestResizeObserver {
			private targets = new Set<Element>();
			constructor(private callback: ResizeObserverCallback) { observers.add(this); }
			observe(target: Element) { this.targets.add(target); }
			unobserve(target: Element) { this.targets.delete(target); }
			disconnect() { this.targets.clear(); observers.delete(this); }
			deliver(entry: ResizeObserverEntry) {
				if (this.targets.has(entry.target)) this.callback([entry], this);
			}
		}
		vi.stubGlobal("ResizeObserver", TestResizeObserver);
		const rowHeight = 800;
		const viewportHeight = 600;
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.dataset.index === "0" ? precedingHeight : this.dataset.index !== undefined ? rowHeight : 600;
		});
		const items = Array.from({ length: 5 }, (_, index) =>
			makeItem({ id: `question-${index}`, kind: "user", text: `Question ${index}` }),
		);
		if (firstAnswer) items.splice(1, 0, firstAnswer);
		useLive.getState().setItems(sid, items, 1);
		const el = document.body.appendChild(document.createElement("div"));
		const initialHeight = precedingHeight + 4 * rowHeight;
		const ctl = attachScrollMetrics(el, { scrollHeight: initialHeight, clientHeight: viewportHeight });
		el.getBoundingClientRect = () => new DOMRect(0, 0, 800, viewportHeight);
		const scrollTop = Object.getOwnPropertyDescriptor(el, "scrollTop")!;
		const writes: number[] = [];
		Object.defineProperties(el, {
			scrollTop: { ...scrollTop, set: (top: number) => {
				scrollTop.set!.call(el, top);
				writes.push(el.scrollTop);
			} },
			scrollTo: { value: ({ top }: ScrollToOptions) => { if (top !== undefined) el.scrollTop = top; } },
		});
		const rect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.dataset.index === undefined || !el.contains(this)) return rect.call(this);
			const index = Number(this.dataset.index);
			const prefix = el.querySelector('[data-index="0"]') ? precedingHeight : parseFloat(this.parentElement!.style.paddingTop);
			return new DOMRect(0, (index === 0 ? 0 : prefix + (index - 1) * rowHeight) - el.scrollTop, 800, this.offsetHeight);
		});
		const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
		Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (_x: number, y: number) =>
			Array.from(el.querySelectorAll("[data-index]")).find((row) => {
				const { top, bottom } = row.getBoundingClientRect();
				return top <= y && y < bottom;
			}) ?? null,
		});
		const view = render(<MessageList sessionId={sid} scrollRef={{ current: el }} />, { container: el });
		act(() => { vi.advanceTimersByTime(1000); });
		const list = el.querySelector(`[data-reading-session="${sid}"]`)!;
		const row = (index: number) => el.querySelector<HTMLElement>(`[data-index="${index}"]`)!;
		const deliver = (target: Element, blockSize: number) => {
			const size = [{ inlineSize: 800, blockSize }];
			const entry: ResizeObserverEntry = {
				target, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
				contentRect: new DOMRect(0, 0, 800, blockSize),
			};
			for (const observer of [...observers]) observer.deliver(entry);
		};
		return {
			el, row, writes,
			scrollUpTo(top: number) {
				act(() => {
					fireEvent.wheel(el, { deltaY: top - el.scrollTop });
					el.scrollTop = top;
					fireEvent.scroll(el);
				});
			},
			measureList() { deliver(list, el.scrollHeight); },
			measurePreceding() { deliver(row(0), precedingHeight); },
			resizePreceding(delta: number) {
				precedingHeight += delta;
				ctl.setScrollHeight(el.scrollHeight + delta);
				deliver(list, el.scrollHeight);
				deliver(row(0), precedingHeight);
			},
			cleanup() {
				view.unmount();
				if (originalHitTest) Object.defineProperty(document, "elementFromPoint", originalHitTest);
				else Reflect.deleteProperty(document, "elementFromPoint");
			},
		};
	}

	it("keeps scrolling into a tall row when the next wheel frame beats its first measurement", () => {
		const table = ["| Item | Result |", "| --- | --- |",
			...Array.from({ length: 72 }, (_, i) => `| Row ${i} | Verified |`)].join("\n");
		const fixture = mountReadingGrowth("continuous-scroll", makeItem({
			id: "results", kind: "assistant", text: table, stopReason: "stop",
		}), 3117);
		try {
			act(() => virtualizerCapture.current!.resizeItem(0, 2700));
			fixture.scrollUpTo(2730);
			expect(fixture.row(0)).toBeNull();
			fixture.scrollUpTo(2682);
			act(() => fixture.measureList());
			expect(fixture.row(1).getBoundingClientRect().top).toBe(18);
			fixture.scrollUpTo(fixture.el.scrollTop - 48);
			expect(fixture.row(1).getBoundingClientRect().top).toBe(66);
			act(() => fixture.measurePreceding());
			act(() => vi.advanceTimersToNextFrame());
			expect(fixture.row(1).getBoundingClientRect().top).toBe(66);
		} finally { fixture.cleanup(); }
	});

	it("does not compensate twice when an idle reader's preceding row grows", () => {
		const sid = "idle-reading-growth";
		const fixture = mountReadingGrowth(sid);
		try {
			const readAt = 950;
			const growth = 333;
			fixture.scrollUpTo(readAt);
			act(() => { vi.advanceTimersByTime(200); });
			const anchor = fixture.row(1);
			const anchorTop = anchor.getBoundingClientRect().top;
			expect(useLive.getState().sessions[sid].tailScrollAnchor?.point?.rowKey).toBe(anchor.dataset.rowKey);
			fixture.writes.length = 0;
			act(() => fixture.resizePreceding(growth));
			expect(fixture.row(0).getBoundingClientRect().bottom).toBeLessThan(0);
			expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
			act(() => { vi.advanceTimersToNextFrame(); });
			expect({ anchorTop: anchor.getBoundingClientRect().top, writes: fixture.writes }).toEqual({
				anchorTop, writes: [readAt + growth],
			});
			fixture.writes.length = 0;
			act(() => fixture.resizePreceding(-growth));
			act(() => { vi.advanceTimersToNextFrame(); });
			expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
			expect(fixture.writes).toEqual([readAt]);
		} finally { fixture.cleanup(); }
	});

	it("keeps the visible successor steady through successive image measurements while scrolling up", () => {
		const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
		const images = [1, 2, 3].map((index) => `![Diagram ${index}](${pixel})`).join("\n\n");
		const fixture = mountReadingGrowth("active-image-growth", makeItem({
			id: "diagrams", kind: "assistant", text: images, stopReason: "stop",
		}));
		try {
			fixture.scrollUpTo(582);
			expect(fixture.row(0).querySelectorAll('img[alt^="Diagram"]')).toHaveLength(3);
			const successorTop = () => fixture.row(1).getBoundingClientRect().top;
			expect(successorTop()).toBe(18);
			act(() => fixture.measurePreceding());
			act(() => { vi.advanceTimersToNextFrame(); });
			const positions = [successorTop()];
			for (const growth of [333, 666]) {
				act(() => fixture.resizePreceding(growth));
				act(() => { vi.advanceTimersToNextFrame(); });
				positions.push(successorTop());
				fireEvent.scroll(fixture.el);
			}
			fixture.scrollUpTo(fixture.el.scrollTop - 48);
			act(() => fixture.resizePreceding(-333));
			act(() => { vi.advanceTimersToNextFrame(); });
			expect(successorTop()).toBe(66);
			fixture.scrollUpTo(250);
			expect(fixture.row(0).getBoundingClientRect().bottom).toBeGreaterThan(fixture.el.clientHeight);
			fixture.writes.length = 0;
			act(() => fixture.resizePreceding(333));
			act(() => { vi.advanceTimersToNextFrame(); });
			expect({ positions, deepScrollTop: fixture.el.scrollTop, deepWrites: fixture.writes }).toEqual({
				positions: [18, 18, 18], deepScrollTop: 250, deepWrites: [],
			});
		} finally { fixture.cleanup(); }
	});

	it("does not replay the saved anchor while the user scrolls a still-loading preview", () => {
		const items = [
			makeItem({ id: "preview-u", kind: "user", text: "Question" }),
			makeItem({ id: "preview-a", kind: "assistant", text: "Previous result", stopReason: "stop" }),
		];
		useLive.setState({ sessions: { preview: {
			...emptySessionLive(),
			tailPreviewItems: items,
			tailScrollAnchor: { atBottom: false, distanceFromBottom: 700 },
		} } });
		const el = document.createElement("div");
		const scrollRef = { current: el };
		const ctl = attachScrollMetrics(el, { scrollHeight: 1600, clientHeight: 600 });
		render(<MessageList sessionId="preview" scrollRef={scrollRef} isLoadingTranscript />);
		const v = virtualizerCapture.current!;
		expect(el.scrollTop).toBe(300);
		const positions: number[] = [];
		for (let i = 1; i <= 5; i++) {
			act(() => {
				fireEvent.wheel(el, { deltaY: 35 });
				el.scrollTop = 300 + 35 * i;
				fireEvent.scroll(el);
			});
			// Measurement updates the virtual layout while the real transcript is still loading.
			act(() => v.resizeItem(0, 600 + 20 * i));
			positions.push(el.scrollTop);
		}
		ctl.setScrollHeight(2600);
		act(() => useLive.getState().setItems("preview", items, 1));
		expect({ positions, hydrated: el.scrollTop }).toEqual({
			positions: [335, 370, 405, 440, 475],
			hydrated: 1475,
		});
	});

	it("retains measured heights only for rows still in the transcript window", () => {
		const common = makeItem({ id: "common", kind: "user", text: "Still in the window" });
		const setWindow = (index: number) => useLive.getState().setItems("window", [
			makeItem({ id: `window-${index}`, kind: "user", text: `Window ${index}` }),
			common,
		], index + 1);
		setWindow(0);
		const scrollRef = createRef<HTMLDivElement>();
		render(<div ref={scrollRef}><MessageList sessionId="window" scrollRef={scrollRef} /></div>);
		const v = virtualizerCapture.current!;
		const commonKey = v.measurementsCache[1].key;
		act(() => v.resizeItem(1, 660));
		for (let i = 1; i <= 5; i++) {
			act(() => v.resizeItem(0, 610 + i));
			act(() => setWindow(i));
		}
		const currentKeys = new Set(v.measurementsCache.map((row) => row.key));
		expect([...v.itemSizeCache.keys()].filter((key) => !currentKeys.has(key))).toEqual([]);
		expect(v.itemSizeCache.get(commonKey)).toBe(660);
	});
});
