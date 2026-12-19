// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as IpcModule from "../../lib/ipc";
import type { TranscriptItem, TranscriptPage } from "../../lib/contracts";
import { getTranscript, sessionPromptComposition } from "../../lib/ipc";
import { tNow, useLanguageStore } from "../../stores/language";
import { useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { ContextRing } from "./ContextRing";

vi.mock("../../lib/ipc", async (importOriginal) => {
	const orig = await importOriginal<typeof IpcModule>();
	return {
		...orig,
		getTranscript: vi.fn(),
		sessionPromptComposition: vi.fn(async () => ({
			categories: [],
			totalTokens: 0,
		})),
	};
});

beforeAll(() => {
	class RO {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", RO);
});

const initialLanguage = useLanguageStore.getState();

const assistantWithThinking = (id: string, thinking: string): TranscriptItem => ({
	id, parentId: null, ts: "", kind: "assistant", text: null, thinking, toolCalls: [],
	toolResult: null, usage: null, model: null, stopReason: null, hidden: false,
});
const transcriptPage = (...items: TranscriptItem[]): TranscriptPage => ({
	sessionId: "", items, nextOffset: 100, reset: false,
});

beforeEach(() => {
	useLanguageStore.setState({ locale: "zh-CN" });
	useLive.setState({ sessions: {} });
	useSessions.setState({ sessions: {} } as never);
	useUi.setState({ selectedSessionId: null } as never);
	vi.mocked(getTranscript).mockReset();
	vi.mocked(sessionPromptComposition).mockClear();
});

afterEach(() => {
	cleanup();
	document.body.innerHTML = "";
	useLanguageStore.setState(initialLanguage);
});

describe("ContextRing", () => {
	it("shows localized unknown label instead of raw 'undefined' when contextWindow is unknown", () => {
		render(<ContextRing usageObj={{ tokens: 50_000, contextWindow: undefined, percent: undefined }} />);
		fireEvent.click(screen.getByRole("button"));
		expect(document.body.textContent).not.toContain("undefined");
		expect(document.body.textContent).not.toContain("contextWindow");
		expect(screen.getByText(/50k\s*\/\s*未知/)).toBeTruthy();
		expect(screen.getByText("已用")).toBeTruthy();
		expect(screen.getByText("50k")).toBeTruthy();
		expect(screen.getByText("未知")).toBeTruthy();
	});

	it("shows localized unknown label when contextWindow is absent or non-positive", () => {
		render(<ContextRing usageObj={{ tokens: 12_300 }} />);
		fireEvent.click(screen.getByRole("button"));
		expect(document.body.textContent).not.toContain("undefined");
		expect(screen.getByText(/12\.3k\s*\/\s*未知/)).toBeTruthy();
		expect(screen.getByText("未知")).toBeTruthy();
	});

	it("renders token usage and context window when both are known", () => {
		render(<ContextRing usageObj={{ tokens: 50_000, contextWindow: 1_000_000, percent: 5 }} />);
		fireEvent.click(screen.getByRole("button"));

		expect(screen.getAllByText("5%").length).toBeGreaterThanOrEqual(1);
		expect(screen.getByText(/50k\s*\/\s*1M/)).toBeTruthy();
		expect(document.body.textContent).not.toContain("undefined");
	});

	it("toggles popover on click", () => {
		render(<ContextRing usageObj={{ tokens: 50_000 }} />);
		fireEvent.click(screen.getByRole("button"));
		expect(screen.getByText("未知")).toBeTruthy();
	});

	it("never renders raw unknown backend keys in the context usage popover", () => {
		render(<ContextRing usageObj={{ tokens: 50_000, internalDebugFlag: "xyz123", trailingTokens: 42 } as never} />);
		fireEvent.click(screen.getByRole("button"));
		expect(document.body.textContent).not.toContain("internalDebugFlag");
		expect(document.body.textContent).not.toContain("trailingTokens");
		expect(document.body.textContent).not.toContain("xyz123");
	});

	it("does not keep probing unrelated sessions after hovering a closed meter", async () => {
		useSessions.setState({ sessions: { a: { cwd: "/a" }, b: { cwd: "/b" } } as never });
		useUi.setState({ selectedSessionId: "a" });
		render(<ContextRing />);
		await act(async () => { fireEvent.pointerEnter(screen.getByRole("button")); });
		expect(sessionPromptComposition).toHaveBeenCalledExactlyOnceWith("a", "/a");
		await act(async () => { useUi.setState({ selectedSessionId: "b" }); });
		expect(sessionPromptComposition).toHaveBeenCalledTimes(1);
		await act(async () => { fireEvent.click(screen.getByRole("button")); });
		expect(sessionPromptComposition).toHaveBeenLastCalledWith("b", "/b");
	});

	it("loads the full transcript only when the paginated context details open", async () => {
		const thought = assistantWithThinking("old", "Earlier conversation reasoning goes here.");
		vi.mocked(getTranscript).mockResolvedValue(transcriptPage(thought));
		useUi.setState({ selectedSessionId: "paged" });
		useLive.setState({ sessions: {
			paged: {
				items: [], pendingUserEchoes: [], streamingMessage: null,
				historyWindow: { olderCursor: {} }, nextOffset: 100, tailId: "tail",
			} as never,
		} });
		const usageObj = { tokens: 50_000, contextWindow: 1_000_000 };
		const view = render(<ContextRing usageObj={usageObj} open={false} />);
		fireEvent.pointerEnter(screen.getByRole("button"));
		expect(getTranscript).not.toHaveBeenCalled();

		view.rerender(<ContextRing usageObj={usageObj} open />);
		expect(await screen.findByText(tNow("chat.context.thinking"))).toBeTruthy();
		expect(getTranscript).toHaveBeenCalledExactlyOnceWith("paged");
		expect(useLive.getState().sessions.paged.items).toEqual([]);
	});

	it("does not show a previous session's late conversation estimate", async () => {
		let finishOld!: (page: TranscriptPage) => void;
		vi.mocked(getTranscript)
			.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
			.mockResolvedValueOnce(transcriptPage());
		const live = {
			items: [], pendingUserEchoes: [], streamingMessage: null,
			historyWindow: { olderCursor: {} }, nextOffset: 100, tailId: "tail",
		};
		useUi.setState({ selectedSessionId: "paged-a" });
		useLive.setState({ sessions: { "paged-a": live, "paged-b": live } as never });
		render(<ContextRing usageObj={{ tokens: 50_000, contextWindow: 1_000_000 }} open />);
		await act(async () => { useUi.setState({ selectedSessionId: "paged-b" }); });
		await act(async () => {
			finishOld(transcriptPage(assistantWithThinking("a", "Old session content.")));
		});
		expect(vi.mocked(getTranscript).mock.calls).toEqual([["paged-a"], ["paged-b"]]);
		expect(screen.queryByText(tNow("chat.context.thinking"))).toBeNull();
	});
});
