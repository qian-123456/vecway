// @vitest-environment jsdom
/**
 * Live turn rendering: an in-progress turn keeps every step open under one
 * 「正在处理」 header, and a session switch never paints the previous
 * session's held live frame.
 */
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import { emptySessionLive, holdTranscript, useLive } from "../../stores/live";

import { useSessions } from "../../stores/sessions";
import { getTranscript, rpcSend, rpcUiRespond } from "../../lib/ipc";
import { tNow } from "../../stores/language";
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: vi.fn(async () => {}) }));
vi.mock("../../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/ipc")>()),
	rpcSend: vi.fn(async () => ({})),
	rpcPendingUi: vi.fn(async () => []),
	rpcUiRespond: vi.fn(async () => {}),
	getTranscript: vi.fn(),
	privacyList: vi.fn(async () => ({ entries: [], nativeStatus: "ok", nativeError: null })),
}));

vi.mock("../../lib/events", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/events")>()),
	onTreeNavigated: vi.fn(async () => () => {}),
	onPrivacyChanged: vi.fn(async () => () => {}),
}));
vi.mock("./Composer", () => ({ Composer: () => null }));

import { MessageList } from "./MessageList";
import { SessionView } from "./SessionView";

const item = (partial: Partial<TranscriptItem> & { id: string; kind: TranscriptItem["kind"] }) =>
	({
		parentId: null,
		ts: new Date().toISOString(),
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

const persisted = (): TranscriptItem[] => [
	item({ id: "u1", kind: "user", text: "do it" }),
	item({
		id: "a1",
		kind: "assistant",
		thinking: "first plan",
		toolCalls: [{ id: "c1", name: "bash", args: {}, intent: null }],
		stopReason: "toolUse",
	}),
	item({
		id: "r1",
		kind: "tool_result",
		toolResult: { toolCallId: "c1", toolName: "bash", text: "ok", isError: false, details: null },
	}),
];

const streamingMessage = (thinking: string) =>
	({
		role: "assistant",
		content: [{ type: "thinking", thinking }],
	}) as never;

const mount = (sessionId: string, props: { transcriptError?: string; onRetryTranscript?: () => void; onHoldTimeout?: () => void } = {}) => {
	const scrollRef = createRef<HTMLDivElement>();
	return render(
		<div ref={scrollRef}>
			<MessageList sessionId={sessionId} scrollRef={scrollRef} {...props} />
		</div>,
	);
};

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	// jsdom has no layout: give the virtualizer a viewport so rows render.
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
	useLive.setState({ sessions: {} });
	useSessions.setState({ sessions: {} });
});
afterEach(cleanup);

describe("live action at the tail", () => {
	it("yields the model wait to compaction until the operation ends", () => {
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, streaming: true, items: persisted() } } });
		mount("s1");
		const waiting = tNow("chat.execution.waitingResponse");
		expect(screen.getByText(waiting)).toBeTruthy();
		act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "auto_compaction_start" } }));
		expect(screen.queryByText(waiting)).toBeNull();
		expect(screen.queryByText(/正在压缩上下文/)).toBeNull();
		act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "auto_compaction_end", aborted: true } }));
		expect(screen.getByText(waiting)).toBeTruthy();
	});

	it("checks an ambiguous persisted tail once, and stops when OMP confirms idle", async () => {
		vi.useFakeTimers();
		try {
			useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, streaming: true, items: [
				item({ id: "u", kind: "user", text: "question" }),
				item({ id: "a", kind: "assistant", text: "Persisted answer", stopReason: "stop" }),
			] } } });
			const { container } = mount("s1");
			vi.mocked(rpcSend).mockClear();
			expect(container.querySelector("#msg-live [role=status]")?.textContent).toBe(tNow("chat.execution.processing"));
			await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
			expect(rpcSend).toHaveBeenCalledTimes(1);
			expect(rpcSend).toHaveBeenCalledWith("s1", { type: "get_state", eventOnly: true });
			act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: {
				type: "response", command: "get_state", success: true, data: { isStreaming: false },
			} }));
			expect(container.querySelector("#msg-live [role=status]")).toBeNull();
			expect(screen.getByText("Persisted answer")).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps a live status after assistant text until session settlement, even without a terminal agent_end", () => {
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), alive: true, streaming: true } } });
		const { container } = mount("s1");
		const emit = (frame: Record<string, unknown>) => act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame }));
		emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Progress report" }] } });
		emit({ type: "agent_end", isTerminal: false });
		const reply = screen.getByText("Progress report");
		const status = screen.getByText(tNow("chat.execution.processing"));
		expect(reply.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.queryByText(tNow("chat.execution.waitingResponse"))).toBeNull();
		emit({ type: "session_settled" });
		expect(useLive.getState().sessions.s1.streaming).toBe(false);
		expect(container.contains(status)).toBe(false);
	});
});

describe("live turn request summaries", () => {
	const usage = (input: number, output: number, cacheRead = 0) => ({
		input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: null,
	});
	const completeRequest = (sessionId: string, id: string, completedAt: number, input: number, output: number, cacheRead = 0) => {
		useLive.getState().reduceFrame({ sessionId, frame: {
			type: "message_end",
			message: {
				role: "assistant", id, completedAt, duration: 1000, stopReason: "toolUse",
				usage: usage(input, output, cacheRead),
				content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } }],
			},
		} });
	};

	it.each([false, true])("merges persisted and completed live requests without duplication (holding=%s)", (holding) => {
		const sid = "merged-turn-summary";
		const items = persisted();
		items[1] = { ...items[1], completedAt: 2000, duration: 1000, usage: usage(100, 20) };
		useLive.getState().setItems(sid, items, 3);
		useLive.getState().reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
		completeRequest(sid, "c1", 2000, 100, 20);
		// A bridge-split cache-only request must still contribute to the summary.
		completeRequest(sid, "cache-only", 3000, 0, 0, 73_000);
		const { container } = mount(sid);
		const summary = () => within(container.querySelector("dl")!);
		expect(summary().getByText(/2\s*次/)).toBeTruthy();
		expect(summary().getByText("💾73K")).toBeTruthy();
		act(() => completeRequest(sid, "c3", 4000, 200, 40));
		expect(summary().getByText(/3\s*次/)).toBeTruthy();
		expect(summary().getByText("↘300")).toBeTruthy();
		expect(summary().getByText("↗60")).toBeTruthy();
		expect(summary().getByText("💾73K")).toBeTruthy();
		expect(screen.getByRole("button", { name: /正在处理/ })).toBeTruthy();
		if (holding) {
			act(() => useLive.getState().reduceFrame({ sessionId: sid, frame: { type: "agent_end" } }));
			expect(useLive.getState().sessions[sid].liveRequests).toHaveLength(0);
			expect(container.querySelector("#msg-live")).not.toBeNull();
			expect(summary().getByText(/3\s*次/)).toBeTruthy();
			expect(summary().getByText("↘300")).toBeTruthy();
			expect(summary().getByText("↗60")).toBeTruthy();
			expect(summary().getByText("💾73K")).toBeTruthy();
		}
	});

	it("starts a pure-live summary only after completion and updates it with later requests", () => {
		const sid = "pure-live-summary";
		useLive.getState().reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: sid, frame: {
			type: "message_update", message: streamingMessage("Planning the request"),
		} });
		const { container } = mount(sid);
		expect(container.querySelector("dl")).toBeNull();
		act(() => completeRequest(sid, "first", 2000, 0, 0, 73_000));
		const summary = () => within(container.querySelector("dl")!);
		expect(summary().getByText(/1\s*次/)).toBeTruthy();
		expect(summary().getByText("↘0")).toBeTruthy();
		expect(summary().getByText("↗0")).toBeTruthy();
		expect(summary().getByText("💾73K")).toBeTruthy();
		act(() => completeRequest(sid, "second", 3000, 200, 40));
		expect(summary().getByText(/2\s*次/)).toBeTruthy();
		expect(summary().getByText("↘200")).toBeTruthy();
		expect(summary().getByText("↗40")).toBeTruthy();
		expect(summary().getByText("💾73K")).toBeTruthy();
	});

	it("counts a settled final answer with thinking only once in the turn summary", () => {
		const sid = "settled-answer-with-thinking";
		const u = item({ id: "u1", kind: "user", text: "Run commands" });
		const a1 = item({
			id: "a1",
			kind: "assistant",
			text: null,
			completedAt: 2000,
			duration: 1000,
			usage: usage(100, 20, 0),
			toolCalls: [{ id: "c1", name: "bash", args: { command: "pwd" }, intent: null }],
		});
		const r1 = item({
			id: "r1",
			kind: "tool_result",
			toolResult: { toolCallId: "c1", toolName: "bash", text: "/tmp", isError: false, details: null },
		});
		const a2 = item({
			id: "a2",
			kind: "assistant",
			text: "All done.",
			assistantParts: [
				{ kind: "thinking", text: "Summarizing result" },
				{ kind: "text", text: "All done." },
			],
			completedAt: 4000,
			duration: 1000,
			usage: usage(50, 30, 1000),
			stopReason: "stop",
		});
		useLive.getState().setItems(sid, [u, a1, r1, a2], 4);
		const { container } = mount(sid);
		fireEvent.click(screen.getByRole("button", { name: /已处理/ }));
		const summary = within(container.querySelector("dl")!);
		expect(summary.getByText(/2\s*次/)).toBeTruthy();
		expect(summary.getByText("↘150")).toBeTruthy();
		expect(summary.getByText("↗50")).toBeTruthy();
		expect(summary.getByText("💾1.0K")).toBeTruthy();
	});
});

describe("final reply privacy receipt", () => {
	const receipt = () => tNow("tools.privacyRestored");
	const marked = { vecwayPrivacyRestored: true };
	const toolResult = (callId: string, details: unknown, isError = false) => item({
		id: `result-${callId}`, kind: "tool_result",
		toolResult: { toolCallId: callId, toolName: "bash", text: JSON.stringify(marked), details, isError },
	});
	const calls = (...ids: string[]) => ids.map((id) => ({ id, name: "bash", args: {}, intent: null }));

	it("shows one receipt below the last slice even with two restorations, and only copies the prose", async () => {
		const sid = "privacy-split-answer";
		vi.mocked(writeText).mockClear();
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(1600);
		const paragraphs = Array.from({ length: 36 }, (_, i) => `Summary paragraph ${i + 1}.`);
		const prose = paragraphs.join("\n\n");
		useLive.getState().setItems(sid, [
			item({ id: "question", kind: "user", text: "Summarize the files" }),
			item({ id: "tools", kind: "assistant", toolCalls: calls("one", "two"), stopReason: "toolUse" }),
			toolResult("one", marked), toolResult("two", marked),
			item({ id: "reply", kind: "assistant", text: prose, stopReason: "stop" }),
		], 5);
		const { container } = mount(sid);
		expect(container.querySelectorAll('[data-message-item-id="reply"]').length).toBeGreaterThan(1);
		const lastProse = screen.getByText(paragraphs[paragraphs.length - 1]);
		const lastPart = lastProse.closest<HTMLElement>('[data-message-item-id="reply"]')!;
		const confirmed = screen.getByText(receipt());
		expect(confirmed.closest('[data-message-item-id="reply"]')).toBe(lastPart);
		expect(lastProse.closest("[data-md-root]")?.parentElement?.nextElementSibling?.textContent).toBe(receipt());
		const copy = within(lastPart).getByRole("button", { name: tNow("chat.undo.copyReply") });
		await act(async () => fireEvent.click(copy));
		expect(writeText).toHaveBeenCalledExactlyOnceWith(prose);
	});

	it("ignores a previous turn, failed results, string flags, and a model echo", () => {
		const sid = "privacy-unconfirmed-answer";
		useLive.getState().setItems(sid, [
			...persisted().slice(0, 2),
			toolResult("c1", marked),
			item({ id: "confirmed", kind: "assistant", text: "First answer", stopReason: "stop" }),
			item({ id: "follow-up", kind: "user", text: "What about the other files?" }),
			item({ id: "more-tools", kind: "assistant", toolCalls: calls("failed", "unmarked"), stopReason: "toolUse" }),
			toolResult("failed", marked, true), toolResult("unmarked", { vecwayPrivacyRestored: "true" }),
			item({ id: "unconfirmed", kind: "assistant", text: receipt(), stopReason: "stop" }),
		], 9);
		const { container } = mount(sid);
		const confirmed = container.querySelector<HTMLElement>('[data-message-item-id="confirmed"]')!;
		const unconfirmed = container.querySelector<HTMLElement>('[data-message-item-id="unconfirmed"]')!;
		expect(within(confirmed).getByText(receipt())).toBeTruthy();
		const echo = within(unconfirmed).getByText(receipt());
		expect(echo.tagName).toBe("P");
	});

	it.each(["live", "persisted call", "failed live", "failed persisted"] as const)("uses the held result through handoff (%s)", (source) => {
		const sid = "privacy-live-handoff";
		const store = useLive.getState();
		const frame = (f: Record<string, unknown>) => store.reduceFrame({ sessionId: sid, frame: f });
		const steps = persisted().slice(0, 2);
		const liveFailed = source === "failed live";
		const recordedFailure = source === "failed persisted";
		const isError = liveFailed || recordedFailure;
		const result = toolResult("c1", marked, isError);
		store.setItems(sid, recordedFailure ? [...steps, result] : source === "persisted call" ? steps : steps.slice(0, 1), 3);
		frame({ type: "agent_start" });
		frame({ type: "message_end", message: {
			role: "assistant", id: "tool-request", completedAt: 1000, stopReason: "toolUse",
			content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
		} });
		frame({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash" });
		frame({ type: "tool_execution_end", toolCallId: "c1", result: { details: marked }, isError: liveFailed });
		const { container } = mount(sid);
		const prose = "The final answer is ready.";
		act(() => frame({ type: "message_end", message: {
			role: "assistant", id: "answer-request", completedAt: 2000, stopReason: "stop",
			content: [{ type: "text", text: prose }],
		} }));
		const liveAnswer = container.querySelector<HTMLElement>("#msg-live-answer")!;
		expect(within(liveAnswer).queryByText(receipt())).toBeNull();
		act(() => frame({ type: "agent_end" }));
		expect(within(liveAnswer).queryAllByText(receipt())).toHaveLength(isError ? 0 : 1);
		act(() => store.setItems(sid, [
			...steps, result,
			item({ id: "reply", kind: "assistant", text: prose, completedAt: 2000, stopReason: "stop" }),
		], 4));
		expect(container.querySelector("#msg-live-answer")).toBeNull();
		const committed = screen.getByText(prose).closest<HTMLElement>('[data-message-item-id="reply"]')!;
		expect(within(committed).queryAllByText(receipt())).toHaveLength(isError ? 0 : 1);
	});
});

it("keeps the session transcript visible after submitting an Ask and finishing the turn", async () => {
	const sid = "ask-completion";
	const prompt = item({ id: "prompt", kind: "user", text: "Prepare the report" });
	const answer = item({ id: "answer", parentId: prompt.id, kind: "assistant", text: "The PDF is ready.", stopReason: "stop" });
	vi.mocked(getTranscript)
		.mockResolvedValueOnce({ sessionId: sid, items: [prompt], nextOffset: 10, tailId: prompt.id, reset: false })
		.mockResolvedValueOnce({ sessionId: sid, items: [answer], nextOffset: 20, tailId: answer.id, reset: false });
	const frame = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId: sid, frame });
	frame({ type: "agent_start" });
	frame({ type: "extension_ui_request", id: "choose-format", method: "form", html:
		'<form><fieldset><legend>Report format?</legend><label><input type="radio" name="format" value="pdf"> PDF</label></fieldset></form>',
	});
	const { container } = render(<SessionView sessionId={sid} compact />);
	await screen.findByText("Prepare the report");
	fireEvent.click(screen.getByText("PDF"));
	fireEvent.click(screen.getByRole("button", { name: tNow("ask.submit") }));
	await waitFor(() => expect(screen.queryByText("Report format?")).toBeNull());
	expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "choose-format", data: { format: "pdf" } });
	act(() => frame({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: answer.text }] } }));
	expect(screen.getByText("The PDF is ready.")).toBeTruthy();
	act(() => frame({ type: "agent_end" }));
	await waitFor(() => expect(container.querySelector("#msg-live")).toBeNull());
	expect(screen.getAllByText("The PDF is ready.")).toHaveLength(1);
	expect(screen.getByText("Prepare the report")).toBeTruthy();
});

describe("MessageList live turn", () => {
	it("keeps persisted + live steps of an in-progress turn open under one header", () => {
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: persisted(),
					streamingMessage: streamingMessage("third plan"),
				},
			},
		});
		mount("s1");
		const headers = screen.getAllByRole("button", { name: /正在处理|已处理/ });
		expect(headers).toHaveLength(1);
		expect(headers[0].textContent).toMatch(/正在处理/);
		expect(headers[0].getAttribute("aria-expanded")).toBe("true");
		expect(screen.queryByText(/已处理/)).toBeNull();
		const thinkingRows = () => screen.queryAllByRole("button", { name: /思考/ });
		expect(thinkingRows()).toHaveLength(2);
		fireEvent.click(headers[0]);
		expect(thinkingRows()).toHaveLength(0);
		expect(screen.getByText("do it")).toBeTruthy();
		fireEvent.click(headers[0]);
		expect(thinkingRows()).toHaveLength(2);
	});

	it("starts a new clock only on steer delivery and preserves it as history catches up", () => {
		vi.useFakeTimers();
		try {
			const sid = "steered-processing-clock";
			const startedAt = Date.now();
			const store = useLive.getState();
			const frame = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: sid, frame });
			const history = persisted();
			store.setItems(sid, history, 10);
			frame({ type: "agent_start", timestamp: startedAt });
			mount(sid);
			const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
			const clocks = () => screen.queryAllByRole("button", { name: /^正在处理|^已处理/ })
				.map((button) => button.textContent);

			tick(2_000);
			const submittedAt = Date.now();
			act(() => { store.addUserEcho(sid, "change direction", undefined, true); });
			tick(3_000);
			expect(clocks()).toEqual(["正在处理 5秒…"]);

			// The next assistant frame can arrive in the same React batch as delivery.
			const steer = item({
				id: "clock-steer", kind: "user", text: "change direction",
				ts: new Date().toISOString(), userSubmittedAt: submittedAt,
			});
			const call = { id: "after-steer", name: "bash", args: {}, intent: null };
			act(() => {
				frame({
					type: "message_start", messageId: steer.id,
					message: { role: "user", content: steer.text, timestamp: submittedAt },
				});
				frame({
					type: "message_end",
					message: {
						id: "next-request", role: "assistant", stopReason: "toolUse", completedAt: Date.now(),
						content: [{ type: "toolCall", id: call.id, name: call.name, arguments: {} }],
					},
				});
			});
			tick(2_000);
			expect(clocks()).toEqual(["已处理 5秒", "正在处理 2秒…"]);

			// The user row may be committed before any of the work after it.
			act(() => store.appendItems(sid, [steer], 20));
			tick(1_000);
			expect(clocks()).toEqual(["已处理 5秒", "正在处理 3秒…"]);

			act(() => store.appendItems(sid, [item({
				id: "next-request", kind: "assistant", toolCalls: [call], stopReason: "toolUse",
			})], 30));
			tick(2_000);
			expect(clocks()).toEqual(["已处理 5秒", "正在处理 5秒…"]);

			act(() => frame({ type: "agent_end" }));
			expect(clocks()).toEqual(["已处理 5秒", "已处理 5秒"]);
			tick(1_000);
			expect(clocks()).toEqual(["已处理 5秒", "已处理 5秒"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps one confirmed input above the newer live answer during history handoff", () => {
		const sid = "input-handoff";
		const store = useLive.getState();
		store.reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
		const echoId = store.addUserEcho(sid, "run checks");
		const timestamp = Date.now();
		const { container } = mount(sid);
		expect(screen.getAllByText("run checks")).toHaveLength(1);

		act(() => {
			store.reduceFrame({
				sessionId: sid,
				frame: { type: "message_start", messageId: "input", message: { role: "user", content: "run checks", timestamp } },
			});
			store.appendItems(sid, [item({ id: "committed-input", kind: "user", text: "run checks", userSubmittedAt: timestamp })], 10);
			store.reduceFrame({
				sessionId: sid,
				frame: { type: "message_end", messageId: "input", message: { role: "user", content: "run checks", timestamp } },
			});
			store.reduceFrame({
				sessionId: sid,
				frame: {
					type: "message_update",
					message: { role: "assistant", content: [{ type: "text", text: "Newer live answer" }] },
				},
			});
		});
		expect(screen.getAllByText("run checks")).toHaveLength(1);
		expect(container.querySelector(`#msg-${echoId}`)).toBeNull();
		expect(screen.getByText("run checks").compareDocumentPosition(screen.getByText("Newer live answer")) &
			Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("replaces a delayed steer with its history row before the next request finishes", async () => {
		const sid = "delayed-steer";
		const release = holdTranscript(sid);
		try {
			const store = useLive.getState();
			const prior = item({ id: "prior", kind: "user", text: "start verification" });
			store.setItems(sid, [prior], 10, prior.id);
			store.reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
			const echoId = store.addUserEcho(sid, "finish verification", undefined, true);
			const timestamp = Date.now();
			const steer = item({
				id: "persisted-steer", parentId: prior.id, kind: "user", text: "finish verification",
				ts: new Date(timestamp + 44_609).toISOString(), userSubmittedAt: timestamp,
			});
			const { container } = mount(sid);
			vi.mocked(getTranscript).mockResolvedValueOnce({
				sessionId: sid, items: [steer], nextOffset: 20, tailId: steer.id, reset: false,
			});
			act(() => {
				store.reduceFrame({ sessionId: sid, frame: {
					type: "message_end", messageId: "steer-wire",
					message: { role: "user", content: "finish verification", timestamp },
				} });
			});
			expect(screen.getAllByText("finish verification")).toHaveLength(1);
			act(() => {
				store.reduceFrame({ sessionId: sid, frame: {
					type: "message_start", message: { role: "assistant", content: [] },
				} });
				store.reduceFrame({ sessionId: sid, frame: {
					type: "message_update", message: {
						role: "assistant", content: [{ type: "text", text: "verification is in progress" }],
					},
				} });
			});
			await waitFor(() => expect(container.querySelector(`#msg-steer-${steer.id}`)).not.toBeNull());
			expect(container.querySelector(`#msg-steer-${echoId}`)).toBeNull();
			expect(screen.getAllByText("finish verification")).toHaveLength(1);
			expect(screen.getByText("finish verification").compareDocumentPosition(screen.getByText("verification is in progress")) &
				Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		} finally {
			release();
		}
	});

	it("keeps a failed request in its original step through window growth, history catch-up and settlement", () => {
		const sid = "windowed-failure";
		const start = new Date(2026, 11, 23, 16, 13, 31).getTime();
		const failure = "400 unsupported tool calls";
		const early = { completedAt: start + 28_164, duration: 28_164, stopReason: "error", errorMessage: failure };
		const store = useLive.getState();
		const frame = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: sid, frame });
		const user = item({ id: "u", kind: "user", text: "Run the checks", ts: new Date(start - 1).toISOString() });
		store.setItems(sid, [user], 1);
		frame({ type: "agent_start" });
		frame({ type: "message_end", message: { role: "assistant", content: [], ...early } });
		const { container } = mount(sid);
		expect(screen.getByText(failure)).toBeTruthy();
		const history = [item({ id: "old", kind: "assistant", text: failure, ...early })];
		act(() => {
			// 94 steps including the failure, ending with a newer request at 16:27:41.
			for (let i = 0; i < 22; i++) {
				const id = `later-${i}`;
				const metrics = { completedAt: start + 850_000 - (21 - i) * 38_000 + 1000, duration: 1000, stopReason: "toolUse" };
				const thinking = Array.from({ length: i === 21 ? 2 : 4 }, (_, j) => `${id}-plan-${j}`);
				const toolCalls = Array.from({ length: i === 21 ? 7 : 0 }, (_, j) => ({
					id: `read-${j}`, name: "read", args: { path: `source-${j}.ts` }, intent: null,
				}));
				const content = [
					...thinking.map((text) => ({ type: "thinking", thinking: text })),
					...toolCalls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.args })),
				];
				frame({ type: "message_end", message: { role: "assistant", id, content, ...metrics } });
				history.push(item({ id, kind: "assistant", ...metrics, toolCalls, assistantParts: [
					...thinking.map((text) => ({ kind: "thinking" as const, text })),
					...toolCalls.map((call) => ({ kind: "tool" as const, id: call.id })),
				] }));
				for (const call of toolCalls) {
					frame({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.args });
					frame({ type: "tool_execution_end", toolCallId: call.id, result: { content: [] }, isError: false });
					history.push(item({ id: `result-${call.id}`, kind: "tool_result", toolResult: {
						toolCallId: call.id, toolName: call.name, text: "ok", isError: false, details: null,
					} }));
				}
			}
		});
		const checkWindow = () => {
			const group = screen.getByRole("button", { name: /已浏览 7 个文件/ });
			if (group.getAttribute("aria-expanded") !== "true") fireEvent.click(group);
			expect(screen.getByText("16:27:41")).toBeTruthy();
			expect(screen.queryByText(failure)).toBeNull();
			expect(screen.queryByText("16:14:23")).toBeNull();
			fireEvent.click(screen.getByText("展开更早 69 步"));
			expect(screen.queryByText(failure)).toBeNull();
			fireEvent.click(screen.getByText("展开更早 19 步"));
			const earlier = screen.getByText(failure);
			expect(screen.getByText("16:13:31")).toBeTruthy();
			expect(screen.getByText("16:14:23")).toBeTruthy();
			expect(earlier.compareDocumentPosition(screen.getByText("16:27:41")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		};
		checkWindow();
		act(() => store.appendItems(sid, history, 95));
		expect(container.querySelector("#msg-live")?.textContent ?? "").not.toContain(failure);
		checkWindow();
		act(() => {
			frame({ type: "agent_end" });
			store.appendItems(sid, [item({ id: "answer", kind: "assistant", text: "Checks complete", stopReason: "stop" })], 96);
		});
		expect(screen.getByText("Checks complete")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /已处理/ }));
		checkWindow();
	});

	it("never replays a failure in a later disclosure separated by interim prose", () => {
		const sid = "split-failure";
		const errorMessage = "rejected before interim update";
		useLive.getState().setItems(sid, [
			item({ id: "u", kind: "user", text: "go" }),
			item({ id: "old", kind: "assistant", stopReason: "error", errorMessage }),
			item({ id: "update", kind: "assistant", text: "Resuming work" }),
			...persisted().slice(1),
			item({ id: "done", kind: "assistant", text: "Completed" }),
		], 6);
		mount(sid);
		const groups = screen.getAllByRole("button", { name: /已处理/ });
		fireEvent.click(groups[1]);
		expect(screen.queryByText(errorMessage)).toBeNull();
		fireEvent.click(groups[0]);
		expect(screen.getByText(errorMessage).compareDocumentPosition(screen.getByText("Resuming work")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("does not replay committed prose or request errors below newer tool activity", () => {
		const SID = "committed-live-requests";
		const reduce = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId: SID, frame });
		reduce({ type: "agent_start" });
		reduce({
			type: "message_end",
			message: { role: "assistant", id: "old-prose", completedAt: 1000, content: [{ type: "text", text: "Earlier completed prose" }] },
		});
		reduce({
			type: "message_end",
			message: { role: "assistant", id: "old-error", completedAt: 2000, content: [], stopReason: "error", errorMessage: "Old 429 request failure" },
		});
		const history = [
			item({ id: "user", kind: "user", text: "continue", ts: new Date(0).toISOString() }),
			item({ id: "committed-prose", kind: "assistant", text: "Earlier completed prose", completedAt: 1000 }),
			item({ id: "committed-error", kind: "assistant", text: "Old 429 request failure", stopReason: "error", completedAt: 2000 }),
			...persisted().slice(1),
		];
		useLive.getState().setItems(SID, history, 50);
		reduce({ type: "tool_execution_start", toolCallId: "new-call", toolName: "read", args: {}, intent: "Current tool activity" });
		const { container } = mount(SID);
		expect(screen.getAllByText("Earlier completed prose")).toHaveLength(1);
		expect(container.querySelector("#msg-live")?.textContent).not.toContain("Old 429 request failure");
		expect(container.querySelector("#msg-live")?.textContent).not.toContain("Earlier completed prose");
		act(() => {
			reduce({
				type: "message_end",
				message: { role: "assistant", id: "new-error", completedAt: 3000, content: [], stopReason: "error", errorMessage: "Current request failure" },
			});
		});
		expect(container.querySelector("#msg-live")?.textContent).toContain("Current request failure");
	});

	it("drops the previous session's live frame on switch", () => {
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: persisted(),
					streamingMessage: streamingMessage("third plan"),
				},
				s2: { ...emptySessionLive(), alive: true, items: [] },
			},
		});
		const scrollRef = createRef<HTMLDivElement>();
		const ui = (sid: string) => (
			<div ref={scrollRef}>
				<MessageList sessionId={sid} scrollRef={scrollRef} />
			</div>
		);
		const { rerender, container } = render(ui("s1"));
		expect(container.querySelector("#msg-live")).not.toBeNull();
		act(() => {
			rerender(ui("s2"));
		});
		expect(container.querySelector("#msg-live")).toBeNull();
		expect(screen.queryByText(/已处理|正在处理/)).toBeNull();
	});

	it("drops the held live row when the answer lands in an already-committed turn", () => {
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: persisted(),
					streamingMessage: {
						role: "assistant",
						content: [{ type: "text", text: "最终答案" }],
					} as never,
				},
			},
		});
		const { container } = mount("s1");
		expect(container.querySelector("#msg-live")).not.toBeNull();
		// Stream ends: the live row is held until the transcript catches up.
		act(() => {
			useLive.setState((s) => ({
				sessions: { s1: { ...s.sessions.s1, streaming: false, streamingMessage: null } },
			}));
		});
		expect(container.querySelector("#msg-live")).not.toBeNull();
		// The answer joins the same turn block (same block count and first id).
		act(() => {
			useLive
				.getState()
				.appendItems("s1", [item({ id: "a2", kind: "assistant", text: "最终答案" })], 20);
		});
		expect(container.querySelector("#msg-live")).toBeNull();
		expect(screen.getAllByText("最终答案")).toHaveLength(1);
	});

	it("keeps the finished answer across empty pages until its full text is committed", () => {
		vi.useFakeTimers();
		try {
			useLive.setState({
				sessions: {
					s1: {
						...emptySessionLive(),
						alive: true,
						streaming: true,
						items: persisted(),
						streamingMessage: { role: "assistant", content: [{ type: "text", text: "最终答案" }] } as never,
					},
				},
			});
			const { container } = mount("s1");
			act(() => {
				useLive.setState((s) => ({
					sessions: { s1: { ...s.sessions.s1, streaming: false, streamingMessage: null } },
				}));
			});
			// The refresh is slow: the answer must not vanish (leaving the previous reply at the bottom).
			act(() => {
				vi.advanceTimersByTime(5000);
			});
			expect(container.querySelector("#msg-live")).not.toBeNull();
			// A successful but empty read cannot replace text already shown to the user.
			act(() => {
				useLive.getState().appendItems("s1", [], 20);
			});
			expect(container.querySelector("#msg-live")).not.toBeNull();
			expect(screen.getByText("最终答案")).toBeTruthy();
			act(() => useLive.getState().appendItems("s1", [item({ id: "a2", kind: "assistant", text: "最终答案" })], 30));
			expect(container.querySelector("#msg-live")).toBeNull();
			expect(screen.getAllByText("最终答案")).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("held row after agent_end repeats neither committed steps nor delivered steers", () => {
		const req = {
			id: "a1",
			toolCallIds: ["c1"],
			parts: [{ kind: "tool", id: "c1" }],
			stat: { error: null, startedAt: 1, completedAt: 2, durationMs: 1000 },
		};
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: persisted(),
					streamingMessage: streamingMessage("third plan"),
					liveRequests: [req] as never,
					tools: {
						c1: { toolCallId: "c1", toolName: "bash", args: {}, intent: "DUP-STEP", status: "done", text: "", details: null, startedAt: 1 },
					} as never,
					pendingUserEchoes: [
						{ ...item({ id: "e1", kind: "user", text: "STEER-TXT" }), steer: true, delivered: true },
					] as never,
				},
			},
		});
		mount("s1");
		act(() => {
			useLive.setState((s) => ({
				sessions: {
					s1: {
						...s.sessions.s1,
						streaming: false,
						streamingMessage: null,
						liveRequests: [],
						tools: {},
					},
				},
			}));
		});
		// Held: still one disclosure header (the committed turn's), one steer copy.
		expect(screen.getAllByRole("button", { name: /正在处理|已处理/ })).toHaveLength(1);
		expect(screen.getAllByText("STEER-TXT")).toHaveLength(1);
	});

	it("keeps retry rows at the point they happened, not pinned under newer steps", () => {
		const stat = (error: string | null) => ({ error, startedAt: 1, completedAt: 2, durationMs: 1000 });
		const req = (id: string, error: string | null, toolCallIds: string[] = []) => ({
			id,
			toolCallIds,
			parts: toolCallIds.map((tid) => ({ kind: "tool", id: tid })),
			stat: stat(error),
		});
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: true,
					items: [item({ id: "u1", kind: "user", text: "go" })],
					streamingMessage: streamingMessage("later work"),
					liveRequests: [req("q1", "socket closed"), req("q2", null, ["c9"])] as never,
					tools: {
						c9: { toolCallId: "c9", toolName: "bash", args: { command: "echo hi" }, intent: "Later step", status: "done", text: "", details: null, startedAt: 1 },
					} as never,
					// Raised after q1 failed; the turn then kept working (q2).
					retryNotices: [
						{ id: 1, kind: "retry", tone: "warn", text: "RETRY-ROW", ts: 1, anchor: 1 },
					],
				},
			},
		});
		const { container } = mount("s1");
		const retry = container.querySelector("[data-retry-notices]");
		const later = screen.getByText(/Later step/);
		expect(retry).not.toBeNull();
		// The retry row precedes the step that ran after the retry succeeded.
		expect(
			retry!.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		// ...and is rendered once, inside the live row (no tail copy).
		expect(container.querySelectorAll("[data-retry-notices]")).toHaveLength(1);
		expect(container.querySelector("#msg-live")?.contains(retry)).toBe(true);
	});

	describe("turn with still-running subagents", () => {
		const subTurn = (): TranscriptItem[] => [
			item({ id: "u1", kind: "user", text: "scout it", ts: "2026-10-21T23:04:00.000Z" }),
			item({
				id: "a1",
				kind: "assistant",
				toolCalls: [{ id: "task1", name: "task", args: {}, intent: null }],
				stopReason: "toolUse",
				ts: "2026-10-21T23:04:30.000Z",
			}),
			item({
				id: "r1",
				kind: "tool_result",
				toolResult: { toolCallId: "task1", toolName: "task", text: "ok", isError: false, details: null },
				ts: "2026-10-21T23:04:46.000Z",
			}),
			item({ id: "a2", kind: "assistant", text: "waiting", stopReason: "stop", ts: "2026-10-21T23:04:46.000Z" }),
		];

		const setSubagents = (subagents: Record<string, unknown>) =>
			useLive.setState({
				sessions: {
					s1: { ...emptySessionLive(), alive: true, items: subTurn(), subagents: subagents as never },
				},
			});

		it("stays 正在处理 while a dispatched subagent runs, never a short 已处理", () => {
			setSubagents({ sa1: { status: "running", label: "scout", parentToolCallId: "task1" } });
			mount("s1");
			const header = screen.getByRole("button", { name: /正在处理|已处理/ });
			expect(header.textContent).toMatch(/正在处理/);
			expect(header.textContent).not.toMatch(/已处理/);
		});

		it("does not add an empty tail disclosure when the bridge still reports streaming with only a child running", () => {
			setSubagents({ sa1: { status: "running", label: "scout", parentToolCallId: "task1" } });
			useLive.setState(({ sessions }) => ({ sessions: { s1: { ...sessions.s1, streaming: true } } }));
			const { container } = mount("s1");
			const reply = screen.getByText("waiting");
			const headers = screen.getAllByRole("button", { name: /正在处理|已处理/ });
			expect(headers).toHaveLength(1);
			expect(headers[0].compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
			const status = container.querySelector("#msg-live [role=status]")!;
			expect(reply.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
			expect(status.textContent).toBe(tNow("chat.execution.waitingSubagents"));
		});

		it("settles on a duration covering the subagents once they finish", () => {
			setSubagents({
				sa1: {
					status: "completed",
					label: "scout",
					parentToolCallId: "task1",
					lastUpdate: Date.parse("2026-10-21T23:16:46.000Z"),
				},
			});
			mount("s1");
			const header = screen.getByRole("button", { name: /正在处理|已处理/ });
			// 46s of parent work + 12min of subagent tail = 12分46秒.
			expect(header.textContent).toMatch(/已处理 12分46秒/);
		});

		it("keeps the parent-only duration for a turn without subagents", () => {
			setSubagents({});
			mount("s1");
			expect(screen.getByRole("button", { name: /已处理/ }).textContent).toMatch(/已处理 46秒/);
		});
	});
});

describe("live narration visibility", () => {
	it.each(["message_update", "message_end"])("renders narration in source order for %s", (type) => {
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: "s1", frame: {
			type,
			message: { role: "assistant", content: [
				{ type: "thinking", thinking: "first spoken update", narration: true },
				{ type: "toolCall", id: "read-call", name: "read", arguments: { path: "/example.txt" } },
				{ type: "text", text: "second spoken update", narration: true },
			] },
		} });
		mount("s1");
		const first = screen.getByText("first spoken update");
		const second = screen.getByText("second spoken update");
		expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.queryByRole("button", { name: /正在思考|已思考/ })).toBeNull();
	});
});

describe("committed stopped answers", () => {
	it("keeps a nonempty aborted answer readable beside its stopped indicator", () => {
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), items: [
			item({ id: "u1", kind: "user", text: "Explain", ts: "2026-11-01T12:00:00.000Z" }),
			item({ id: "a1", kind: "assistant", text: "Partial generated answer remains readable", stopReason: "aborted", ts: "2026-11-01T12:00:03.000Z" }),
		] } } });
		mount("s1");
		expect(screen.getByText("Partial generated answer remains readable")).toBeTruthy();
		expect(screen.getByText(/^已停止|^Stopped/)).toBeTruthy();
		expect(screen.queryByText(/空回复|Empty reply/)).toBeNull();
	});

	it("shows the stopped indicator rather than an empty reply for a blank aborted answer", () => {
		useLive.setState({ sessions: { s1: { ...emptySessionLive(), items: [
			item({ id: "u1", kind: "user", text: "Explain", ts: "2026-11-01T12:00:00.000Z" }),
			item({ id: "a1", kind: "assistant", text: "", stopReason: "aborted", ts: "2026-11-01T12:00:03.000Z" }),
		] } } });
		mount("s1");
		expect(screen.getByText(/^已停止|^Stopped/)).toBeTruthy();
		expect(screen.queryByText(/空回复|Empty reply/)).toBeNull();
	});
});

describe("history read failure with retained content", () => {
	it.each(["cached", "pending"] as const)("keeps %s content visible with the full error and an operable retry", (source) => {
		if (source === "cached") {
			useLive.setState({ sessions: { s1: { ...emptySessionLive(), items: [item({ id: "u1", kind: "user", text: "Retained cached question" })] } } });
		} else {
			useLive.getState().addUserEcho("s1", "Retained pending question");
		}
		const retry = vi.fn();
		const error = "History unavailable: permission denied\nThe cached messages are still available.";
		mount("s1", { transcriptError: error, onRetryTranscript: retry });
		expect(screen.getByText(`Retained ${source} question`)).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toContain(error);
		fireEvent.click(screen.getByRole("button", { name: /重试加载|Retry loading/ }));
		expect(retry).toHaveBeenCalledOnce();
		expect(screen.getByText(`Retained ${source} question`)).toBeTruthy();
	});
});

describe("new side chat inherited history boundary", () => {
	it.each([false, true])("keeps pending and live content while waiting for its own boundary (nested=%s)", (nested) => {
		const inherited = nested ? [
			item({ id: "parent-boundary", kind: "user", text: "Side chat forked from main session\n## User question\nInherited parent question" }),
			item({ id: "parent-answer", kind: "assistant", text: "Inherited parent answer" }),
		] : [];
		useSessions.setState({ sessions: { child: { id: "child", forkDepth: 2 } as never } });
		useLive.setState({ sessions: { child: {
			...emptySessionLive(), alive: true, streaming: true, items: inherited,
			sideChatInheritedIds: inherited.map((row) => row.id),
			streamingMessage: { role: "assistant", content: [{ type: "text", text: "Current committed child answer" }] } as never,
		} } });
		useLive.getState().addUserEcho("child", "Current child question");
		mount("child");
		expect(screen.getByText("Current child question")).toBeTruthy();
		expect(screen.getByText("Current committed child answer")).toBeTruthy();
		expect(screen.queryByText("Inherited parent question")).toBeNull();
		expect(screen.queryByText("Inherited parent answer")).toBeNull();
		act(() => {
			useLive.getState().reduceFrame({ sessionId: "child", frame: { type: "agent_end" } });
			useLive.getState().appendItems("child", [
				item({ id: "own-boundary", kind: "user", hidden: true, text: "Side chat forked from main session\n## User question\nCurrent child question" }),
				item({ id: "own-answer", kind: "assistant", text: "Current committed child answer" }),
			], 20);
		});
		expect(useLive.getState().sessions.child.sideChatInheritedIds).toBeUndefined();
		expect(screen.getAllByText("Current child question")).toHaveLength(1);
		expect(screen.getByText("Current committed child answer")).toBeTruthy();
		expect(screen.queryByText("Inherited parent question")).toBeNull();
		expect(screen.queryByText("Inherited parent answer")).toBeNull();
	});
});

describe("agent_end answer handoff", () => {
	const editedSteps = () => {
		const steps = persisted();
		steps[1] = { ...steps[1], toolCalls: [{ id: "c1", name: "edit", args: { path: "src/app.ts" }, intent: null }] };
		steps[2] = { ...steps[2], toolResult: { toolCallId: "c1", toolName: "edit", text: "edited", isError: false, details: null } };
		return steps;
	};

	it.each(["aborted", "error"] as const)("keeps actual changes after %s, including during the next turn", (stopReason) => {
		const store = useLive.getState();
		store.setItems("s1", [
			...editedSteps(),
			item({ id: "ended", kind: "assistant", stopReason, errorMessage: stopReason === "error" ? "Connection lost" : null }),
		], 4);
		const { container } = mount("s1");
		expect(container.querySelectorAll("[data-turn-diff-card]")).toHaveLength(1);
		act(() => {
			store.appendItems("s1", [item({ id: "u2", kind: "user", text: "Continue" })], 5);
			store.reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
		});
		expect(container.querySelectorAll("[data-turn-diff-card]")).toHaveLength(1);
	});

	it("folds activity on the first answer frame but waits for agent_end to show file changes", () => {
		const steps = editedSteps();
		const store = useLive.getState();
		store.setItems("s1", steps, 3);
		const frame = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: "s1", frame });
		frame({ type: "agent_start" });
		const { container } = mount("s1");
		expect(screen.getByRole("button", { name: /正在处理/ }).getAttribute("aria-expanded")).toBe("true");
		act(() => frame({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "Updated the app." }] } }));
		const liveAnswer = container.querySelector("#msg-live-answer")!;
		expect(within(liveAnswer as HTMLElement).getByText("Updated the app.")).toBeTruthy();
		expect(screen.getByRole("button", { name: /正在处理/ }).getAttribute("aria-expanded")).toBe("false");
		expect(container.querySelector("[data-turn-diff-card]")).toBeNull();
		act(() => frame({ type: "agent_end" }));
		expect(container.querySelector("#msg-live-answer")).toBe(liveAnswer);
		expect(screen.getByRole("button", { name: /已处理/ }).getAttribute("aria-expanded")).toBe("false");
		expect(liveAnswer.querySelector("[data-turn-diff-card]")).not.toBeNull();
		act(() => store.appendItems("s1", [item({ id: "answer", kind: "assistant", text: "Updated the app.", stopReason: "stop" })], 4));
		expect(container.querySelector("#msg-live")).toBeNull();
		expect(screen.getAllByText("Updated the app.")).toHaveLength(1);
		expect(container.querySelectorAll("[data-turn-diff-card]")).toHaveLength(1);
	});

	it("keeps the selected live reply in place until the annotation toolbar closes", async () => {
		const sid = "annotated-live-answer";
		const store = useLive.getState();
		const frame = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: sid, frame });
		store.setItems(sid, [item({ id: "u1", kind: "user", text: "Explain the result" })], 1);
		frame({ type: "agent_start" });
		frame({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "Text being annotated." }] } });
		const onHoldTimeout = vi.fn();
		const { container } = mount(sid, { onHoldTimeout });
		const selected = screen.getByText("Text being annotated.");
		const toolbar = document.createElement("div");
		toolbar.dataset.selectionToolbarActive = "true";
		document.body.appendChild(toolbar);
		vi.useFakeTimers();
		try {
			act(() => {
				frame({ type: "agent_end" });
				store.appendItems(sid, [item({ id: "a1", kind: "assistant", text: "Text being annotated.", stopReason: "stop" })], 2);
			});
			expect(screen.getByText("Text being annotated.")).toBe(selected);
			expect(container.querySelector("#msg-live-answer")?.getAttribute("data-annotation-turn-id")).toBe("u1");
			act(() => { vi.advanceTimersByTime(4600); });
			expect(onHoldTimeout).not.toHaveBeenCalled();
		} finally {
			toolbar.remove();
			act(() => { vi.advanceTimersByTime(250); });
			vi.useRealTimers();
		}
		await waitFor(() => expect(container.querySelector("#msg-live-answer")).toBeNull());
		expect(screen.getByText("Text being annotated.").closest('[data-message-item-id="a1"]')?.getAttribute("data-annotation-turn-id")).toBe("u1");
	});

	it.each(["message_update", "message_end"] as const)("keeps %s prose readable after real agent_end until delayed history arrives", (frameType) => {
		vi.useFakeTimers();
		try {
			useLive.getState().setItems("s1", [item({ id: "u1", kind: "user", text: "Explain the result" })], 1);
			useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
			useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: frameType, message: { role: "assistant", id: "answer-request", completedAt: 2000, stopReason: "stop", content: [{ type: "text", text: "The final visible answer" }] } } });
			const { container } = mount("s1");
			expect(screen.getByText("The final visible answer")).toBeTruthy();
			expect(container.querySelector("#msg-live-answer")?.textContent).toContain("The final visible answer");
			expect(screen.queryByRole("button", { name: /正在处理|已处理/ })).toBeNull();
			const reserve = "[data-answer-footer-placeholder]";
			const statReserve = "[data-answer-stats-placeholder]";
			const copy = { name: tNow("chat.undo.copyReply") };
			expect(container.querySelectorAll(reserve)).toHaveLength(1);
			expect(container.querySelector(reserve)?.getAttribute("aria-hidden")).toBe("true");
			expect(screen.queryByRole("button", copy)).toBeNull();
			expect(container.querySelectorAll(statReserve)).toHaveLength(frameType === "message_update" ? 1 : 0);
			act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_end" } }));
			act(() => vi.advanceTimersByTime(30_000));
				expect(screen.getAllByText("The final visible answer")).toHaveLength(1);
				expect(container.querySelector("#msg-live")).not.toBeNull();
				act(() => useLive.getState().appendItems("s1", [], 2));
				expect(screen.getAllByText("The final visible answer")).toHaveLength(1);
				act(() => useLive.getState().setItems("s1", [
					item({ id: "u1", kind: "user", text: "Explain the result" }),
					item({ id: "persisted-answer", kind: "assistant", text: "The final visible", completedAt: 2000 }),
				], 2));
				expect(screen.getAllByText("The final visible answer")).toHaveLength(1);
				expect(screen.queryByText("The final visible")).toBeNull();
				expect(container.querySelector("#msg-live")).not.toBeNull();
				expect(container.querySelectorAll(reserve)).toHaveLength(1);
				expect(container.querySelectorAll(statReserve)).toHaveLength(frameType === "message_update" ? 1 : 0);
				expect(screen.queryByRole("button", copy)).toBeNull();
				act(() => useLive.getState().setItems("s1", [
					item({ id: "u1", kind: "user", text: "Explain the result" }),
					item({ id: "persisted-answer", kind: "assistant", text: "The final visible answer", completedAt: 2000 }),
				], 3));
				expect(screen.getAllByText("The final visible answer")).toHaveLength(1);
				expect(container.querySelector("#msg-live")).toBeNull();
				expect(container.querySelector(reserve)).toBeNull();
				expect(container.querySelector(statReserve)).toBeNull();
				expect(screen.getByRole("button", copy)).toBeTruthy();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps completed request prose beside a failed history read and retries without blanking it", () => {
		vi.useFakeTimers();
		try {
			useLive.getState().setItems("s1", [item({ id: "u1", kind: "user", text: "Explain the result" })], 1);
			useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
			useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "message_end", message: { role: "assistant", id: "answer-request", completedAt: 2000, stopReason: "stop", content: [{ type: "text", text: "Answer waiting for history" }] } } });
			const scrollRef = createRef<HTMLDivElement>();
			const retry = vi.fn(() => {
				useLive.getState().appendItems("s1", [item({ id: "persisted-answer", kind: "assistant", text: "Answer waiting for history", completedAt: 2000 })], 2);
			});
			const view = (error: string | null) => (
				<div ref={scrollRef}><MessageList sessionId="s1" scrollRef={scrollRef} transcriptError={error} onRetryTranscript={retry} /></div>
			);
			const { rerender, container } = render(view(null));
			expect(screen.getByText("Answer waiting for history")).toBeTruthy();
			act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_end" } }));
			rerender(view("History read failed: disk is unavailable"));
			act(() => vi.advanceTimersByTime(30_000));
			expect(screen.getByText("Answer waiting for history")).toBeTruthy();
			expect(screen.getByRole("alert").textContent).toContain("History read failed: disk is unavailable");
			fireEvent.click(screen.getByRole("button", { name: /重试加载|Retry loading/ }));
			expect(retry).toHaveBeenCalledOnce();
			rerender(view(null));
			expect(screen.getAllByText("Answer waiting for history")).toHaveLength(1);
			expect(screen.queryByRole("alert")).toBeNull();
			expect(container.querySelector("#msg-live")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("waits for every completed request's full multipart prose, not only the final answer", () => {
		const question = item({ id: "u1", kind: "user", text: "Explain the result" });
		useLive.getState().setItems("s1", [question], 1);
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "message_end", message: { role: "assistant", id: "earlier-request", completedAt: 1000, content: [
			{ type: "text", text: "Earlier first part" }, { type: "text", text: "Earlier second part" },
		] } } });
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "message_end", message: { role: "assistant", id: "final-request", completedAt: 2000, content: [{ type: "text", text: "Final complete answer" }] } } });
		const { container } = mount("s1");
		expect(screen.getByText("Final complete answer")).toBeTruthy();
		act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_end" } }));
		const answer = item({ id: "persisted-answer", kind: "assistant", text: "Final complete answer", completedAt: 2000 });
		act(() => useLive.getState().setItems("s1", [question, answer], 2));
		expect(container.querySelector("#msg-live")).not.toBeNull();
		expect(screen.getByText("Earlier first part")).toBeTruthy();
		expect(screen.getByText("Earlier second part")).toBeTruthy();
		expect(screen.getAllByText("Final complete answer")).toHaveLength(1);
		act(() => useLive.getState().setItems("s1", [question,
			item({ id: "earlier-prose", kind: "assistant", text: "Earlier first part\n\nEarlier second part", completedAt: 1000 }), answer,
		], 3));
		expect(container.querySelector("#msg-live")).toBeNull();
		expect(screen.getAllByText("Earlier first part")).toHaveLength(1);
		expect(screen.getAllByText("Earlier second part")).toHaveLength(1);
		expect(screen.getAllByText("Final complete answer")).toHaveLength(1);
	});

	it("hands off once when agent_end and the complete transcript page arrive in the same React batch", () => {
		const question = item({ id: "u1", kind: "user", text: "Explain the result" });
		useLive.getState().setItems("s1", [question], 1);
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "message_end", message: { role: "assistant", id: "request", completedAt: 2000, content: [{ type: "text", text: "Answer committed in the same batch" }] } } });
		const { container } = mount("s1");
		expect(screen.getAllByText("Answer committed in the same batch")).toHaveLength(1);
		act(() => {
			useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_end" } });
			useLive.getState().appendItems("s1", [item({ id: "answer", kind: "assistant", text: "Answer committed in the same batch", completedAt: 2000 })], 2);
		});
		expect(screen.getAllByText("Answer committed in the same batch")).toHaveLength(1);
		expect(container.querySelector("#msg-live")).toBeNull();
	});

	it.each([undefined, 1000])("does not treat display-stat fallback timing as a completedAt identity (timestamp=%s)", (timestamp) => {
		const question = item({ id: "u1", kind: "user", text: "Explain the result" });
		useLive.getState().setItems("s1", [question], 1);
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "message_end", message: { role: "assistant", id: "request", ...(timestamp === undefined ? {} : { timestamp }), content: [{ type: "text", text: "Full answer without completion metadata" }] } } });
		const { container } = mount("s1");
		act(() => useLive.getState().reduceFrame({ sessionId: "s1", frame: { type: "agent_end" } }));
		act(() => useLive.getState().setItems("s1", [question, item({ id: "answer", kind: "assistant", text: "without completion metadata", completedAt: null, ts: new Date(2000).toISOString() })], 2));
		expect(screen.getAllByText("Full answer without completion metadata")).toHaveLength(1);
		expect(container.querySelector("#msg-live")).not.toBeNull();
		act(() => useLive.getState().setItems("s1", [question, item({ id: "answer", kind: "assistant", text: "Full answer without completion metadata", completedAt: null, ts: new Date(2000).toISOString() })], 3));
		expect(screen.getAllByText("Full answer without completion metadata")).toHaveLength(1);
		expect(container.querySelector("#msg-live")).toBeNull();
	});

	it("does not prematurely drop a side-chat live answer when inherited parent history contains the same text", () => {
		useSessions.setState({
			sessions: {
				side: { id: "side", parentId: "main", forkDepth: 1, status: "idle" } as never,
			},
		});
		const inherited = [
			item({ id: "parent-u", kind: "user", text: "Parent question" }),
			item({ id: "parent-a", kind: "assistant", text: "Shared conclusion text", completedAt: 2000 }),
			item({
				id: "side-q",
				kind: "user",
				text: "Side chat forked from main session\n## User question\nConfirm conclusion",
				hidden: true,
			}),
		];
		useLive.getState().setItems("side", inherited, 10);
		useLive.getState().reduceFrame({ sessionId: "side", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({
			sessionId: "side",
			frame: {
				type: "message_end",
				message: {
					role: "assistant",
					id: "side-live",
					completedAt: 2000,
					content: [{ type: "text", text: "Shared conclusion text" }],
				},
			},
		});
		const { container } = mount("side");
		expect(screen.getAllByText("Shared conclusion text")).toHaveLength(1);
		act(() => {
			useLive.getState().reduceFrame({ sessionId: "side", frame: { type: "agent_end" } });
			// Partial page update where side-chat answer hasn't landed yet, only inherited parent has it!
			useLive.getState().setItems("side", [...inherited], 11);
		});
		// Must keep holding #msg-live so the side-chat reply never vanishes!
		expect(container.querySelector("#msg-live")).not.toBeNull();
		expect(screen.getAllByText("Shared conclusion text")).toHaveLength(1);

		// Once the side chat's own persisted answer arrives after side-q, hold releases cleanly.
		act(() => {
			useLive.getState().setItems(
				"side",
				[
					...inherited,
					item({ id: "side-a", kind: "assistant", text: "Shared conclusion text", completedAt: 2000 }),
				],
				20,
			);
		});
		expect(container.querySelector("#msg-live")).toBeNull();
		expect(screen.getAllByText("Shared conclusion text")).toHaveLength(1);
	});

	it("keeps partial prose and continues the interrupted answer without sending another user message", async () => {
		vi.mocked(rpcSend).mockClear();
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					items: [
						item({ id: "u1", kind: "user", text: "Generate report" }),
						item({
							id: "a1",
							kind: "assistant",
							text: "Halfway streamed paragraph before disconnect",
							errorMessage: "502 Bad Gateway: upstream stream terminated unexpectedly",
							stopReason: "error",
						}),
					],
				},
			},
		});
		mount("s1");
		expect(screen.getByText("Halfway streamed paragraph before disconnect")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toContain(
			"502 Bad Gateway: upstream stream terminated unexpectedly",
		);
		expect(screen.getByText(/回答中断|Answer interrupted/)).toBeTruthy();
		await act(async () => fireEvent.click(screen.getByRole("button", { name: /继续回答|Continue Answer/ })));
		expect(rpcSend).toHaveBeenCalledExactlyOnceWith("s1", { type: "resume" });
		expect(screen.getAllByText("Generate report")).toHaveLength(1);
		expect(screen.getByRole("button", { name: /换成别的模型|Switch Model/ })).toBeTruthy();
	});

	it("offers continuation after completed steps without a final text reply", async () => {
		vi.mocked(rpcSend).mockClear();
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					items: [
						item({ id: "u1", kind: "user", text: "Check files" }),
						item({
							id: "a1",
							kind: "assistant",
							text: null,
							toolCalls: [{ id: "c1", name: "read", args: { path: "a.ts" }, intent: "Read a.ts" }],
						}),
						item({
							id: "r1",
							kind: "tool_result",
							toolResult: { toolCallId: "c1", toolName: "read", text: "ok", isError: false, details: null },
						}),
					],
				},
			},
		});
		mount("s1");
		expect(screen.getByText(/已完成上述处理步骤|Completed the steps above/)).toBeTruthy();
		expect(screen.getByRole("button", { name: /展开查看过程|View Steps/ })).toBeTruthy();
		await act(async () => fireEvent.click(screen.getByRole("button", { name: /继续回答|Continue Answer/ })));
		expect(rpcSend).toHaveBeenCalledExactlyOnceWith("s1", { type: "resume" });
		expect(screen.getAllByText("Check files")).toHaveLength(1);
	});

	it("does not offer to continue an old error after a newer turn", () => {
		useLive.setState({ sessions: { s1: {
			...emptySessionLive(),
			items: [
				item({ id: "u1", kind: "user", text: "Old question" }),
				item({ id: "a1", kind: "assistant", errorMessage: "Old request failed", stopReason: "error" }),
				item({ id: "u2", kind: "user", text: "New question" }),
				item({ id: "a2", kind: "assistant", text: "New answer" }),
			],
		} } });
		mount("s1");
		expect(screen.getByRole("alert").textContent).toContain("Old request failed");
		expect(screen.getByText("New answer")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /继续回答|Continue Answer/ })).toBeNull();
	});
});
