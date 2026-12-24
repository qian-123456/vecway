// @vitest-environment jsdom
/**
 * Opening a session must not clear its live items first: with a pending echo
 * for a just-sent message, an older history page must not consume that echo.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as IpcModule from "../../lib/ipc";
import type * as SendModule from "./send";
import { emptySessionLive, useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { trimTranscriptWindow } from "../../stores/transcript";
import { useTree } from "../../stores/tree";

const SID = "s1";

const h = vi.hoisted(() => ({
	getTranscript: vi.fn(),
	getSessionMeta: vi.fn(),
	gitSessionTurns: vi.fn(),
	getTranscriptWindow: vi.fn(),
	getEntryIds: vi.fn(),
	rpcPendingUi: vi.fn(),
	abortTurn: vi.fn(async () => {}),
}));

vi.mock("../../lib/ipc", async (importOriginal) => {
	const orig = await importOriginal<typeof IpcModule>();
	return {
		...orig,
		getTranscript: h.getTranscript,
		getTranscriptWindow: h.getTranscriptWindow,
		getSessionMeta: h.getSessionMeta,
		gitSessionTurns: h.gitSessionTurns,
		rpcPendingUi: h.rpcPendingUi,
		rpcSend: vi.fn(async (_sessionId: string, command: { type: string }) =>
			command.type === "get_entry_ids" ? { data: await h.getEntryIds() } : ({})),
	};
});
vi.mock("../../lib/events", () => ({
	onTreeNavigated: async () => () => {},
}));
vi.mock("./ChatTrace", () => ({ ChatTrace: () => null }));
vi.mock("./AnnotationMarkers", () => ({ AnnotationMarkers: () => null }));
vi.mock("./Composer", () => ({ Composer: ({ sessionId }: { sessionId: string }) => <textarea data-testid={`composer-${sessionId}`} data-composer={sessionId} /> }));
vi.mock("./HeldQueueBar", () => ({ HeldQueueBar: () => null }));
vi.mock("./MessageList", () => ({
	MessageList: ({ transcriptError, onRetryTranscript }: { transcriptError?: string; onRetryTranscript: () => void }) =>
		transcriptError ? <button type="button" onClick={onRetryTranscript}>{transcriptError}</button> : null,
}));
vi.mock("./PendingUiCard", () => ({ PendingUiCard: ({ req }: { req: { request?: { id?: string } } }) => <div>{req.request?.id}</div> }));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));
vi.mock("./share/ShareSelectionBar", () => ({ ShareSelectionBar: () => null }));
vi.mock("./subagents/TopCapsule", () => ({ TopCapsule: () => null }));
vi.mock("./ask/AskPanel", () => ({
	AskPanel: () => null,
	useAskRouting: () => ({ route: null, awaiting: false, submit: () => {}, cancel: () => {} }),
	useCanDockAskAside: () => false,
	useAskPanelLifecycle: () => {},
}));

vi.mock("./send", async (importOriginal) => ({ ...(await importOriginal<typeof SendModule>()), abortTurn: h.abortTurn }));
import { SessionView } from "./SessionView";

const userItem = (id: string, text: string, parentId: string | null = null) =>
	({
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00Z",
		kind: "user",
		text,
	}) as never;

beforeEach(() => {
	h.getTranscript.mockReset();
	h.getTranscriptWindow.mockReset();
	h.getSessionMeta.mockReset();
	h.gitSessionTurns.mockReset().mockResolvedValue([]);
	h.getEntryIds.mockReset();
	h.rpcPendingUi.mockReset().mockResolvedValue([]);
	h.abortTurn.mockClear();
	useLive.setState({ sessions: {} });
	useSessions.setState({ sessions: {} });
	useTree.setState({ leaf: {} });
});

afterEach(cleanup);

describe("SessionView open", () => {
	it.each(["catalog", "settlement"])("opens new history only after %s confirms the file", async (source) => {
		const meta = { id: SID, file: "/tmp/new-conversation.jsonl", status: "working", live: true } as const;
		useSessions.setState({ sessions: { [SID]: { ...meta, historyPending: true } as never } });
		const first = userItem("first", "the first prompt");
		h.getTranscriptWindow.mockResolvedValue({ items: [first], nextOffset: 40, tailId: "first" });
		h.getSessionMeta.mockResolvedValue(meta);

		render(<SessionView sessionId={SID} />);
		expect(h.getTranscriptWindow).not.toHaveBeenCalled();
		expect(h.getTranscript).not.toHaveBeenCalled();
		expect(h.gitSessionTurns).not.toHaveBeenCalled();

		act(() => {
			if (source === "catalog") {
				useSessions.getState().upsert([meta as never]);
			} else {
				// The complete first turn crosses the store in a single React batch.
				useLive.getState().reduceFrame({ sessionId: SID, frame: { type: "agent_start" } });
				useLive.getState().reduceFrame({ sessionId: SID, frame: { type: "agent_end" } });
			}
		});

		await waitFor(() => expect(useLive.getState().sessions[SID]?.items).toEqual([first]));
		expect(h.getTranscriptWindow).toHaveBeenCalledTimes(1);
		expect(h.gitSessionTurns).toHaveBeenCalledExactlyOnceWith(meta.file);
	});

	it("shows a history read error without dropping cached rows and retries the window", async () => {
		const old = userItem("cached", "already readable");
		const fresh = userItem("fresh", "after retry");
		useSessions.setState({ sessions: { [SID]: { id: SID, file: "/tmp/existing.jsonl", status: "idle" } as never } });
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), items: [old], nextOffset: 10 } } });
		h.getTranscriptWindow.mockRejectedValueOnce("session not found: s1")
			.mockResolvedValueOnce({ items: [old, fresh], nextOffset: 20, tailId: "fresh" });

		render(<SessionView sessionId={SID} />);
		const retry = await screen.findByRole("button", { name: "session not found: s1" });
		expect(useLive.getState().sessions[SID].items).toEqual([old]);
		expect(useSessions.getState().sessions[SID]).toBeDefined();
		fireEvent.click(retry);
		await waitFor(() => expect(useLive.getState().sessions[SID].items).toEqual([old, fresh]));
		expect(screen.queryByRole("button", { name: "session not found: s1" })).toBeNull();
	});

	it("uses the latest history window for a persisted regular desktop conversation", async () => {
		useSessions.setState({ sessions: { [SID]: { id: SID, file: "/tmp/conversation.jsonl", status: "idle" } as never } });
		const recent = userItem("recent", "latest visible message");
		const olderCursor = { beforeOffset: 20, snapshotOffset: 40, stamp: "hash" };
		h.getTranscriptWindow.mockResolvedValue({
			items: [recent], nextOffset: 40, tailId: "recent", olderCursor, snapshot: { offset: 40, stamp: "hash" },
			reset: false, requiresFull: false, statsItems: [],
		});
		render(<SessionView sessionId={SID} />);
		await waitFor(() => expect(useLive.getState().sessions[SID]?.items).toEqual([recent]));
		expect(h.getTranscriptWindow).toHaveBeenCalledWith(SID, null, null, null, { fastTail: true });
		expect(h.getTranscript).not.toHaveBeenCalled();
		expect(useLive.getState().sessions[SID]?.historyWindow?.olderCursor).toEqual(olderCursor);
	});

	it("keeps an expanded history through reopen, wake and streaming settlement", async () => {
		useSessions.setState({ sessions: { [SID]: { id: SID, file: "/tmp/reopened.jsonl", status: "idle" } as never } });
		const first = userItem("first", "Keep this visible");
		const recent = userItem("recent", "Last question", "first");
		const next = userItem("next", "Follow-up", "recent");
		useLive.getState().setItems(SID, [first, recent], 100, "recent");
		h.getTranscriptWindow.mockResolvedValue({ items: [recent], nextOffset: 100, tailId: "recent" });
		h.getTranscript.mockResolvedValueOnce({ items: [], nextOffset: 100, tailId: "recent" })
			.mockResolvedValueOnce({ items: [next], nextOffset: 140, tailId: "next" });
		h.getEntryIds.mockResolvedValue({ entries: [first, recent, next], leafId: "next" });
		render(<SessionView sessionId={SID} />);
		await waitFor(() => expect(h.getTranscript).toHaveBeenCalledWith(SID, 100, "recent"));
		act(() => {
			const store = useLive.getState();
			store.reduceProcess({ sessionId: SID, running: true, exitCode: null });
			store.reduceFrame({ sessionId: SID, frame: { type: "agent_start" } });
			store.reduceFrame({ sessionId: SID, frame: { type: "agent_end" } });
		});
		await waitFor(() => expect(useLive.getState().sessions[SID].items).toEqual([first, recent, next]));
		expect(h.getTranscriptWindow).not.toHaveBeenCalled();
	});

	it.each(["follow-up", "steer", "no local echo"] as const)("loads the previous reply at queued delivery before settlement (%s)", async (delivery) => {
		const first = userItem("first", "Initial question");
		const answer = { ...first as object, id: "answer", kind: "assistant", text: "Completed report" } as never;
		const followUp = { ...userItem("follow-up", "Next question") as object, userSubmittedAt: Date.now() } as never;
		h.getTranscript.mockResolvedValueOnce({ items: [first], nextOffset: 32, tailId: "first" })
			.mockResolvedValueOnce({ items: [answer, followUp], nextOffset: 128, tailId: "follow-up" });
		render(<SessionView sessionId={SID} />);
		await waitFor(() => expect(useLive.getState().sessions[SID]?.items).toEqual([first]));
		const store = useLive.getState();
		act(() => {
			store.reduceFrame({ sessionId: SID, frame: { type: "agent_start" } });
			if (delivery !== "no local echo") store.addUserEcho(SID, "Next question", undefined, delivery === "steer");
			else store.reduceFrame({ sessionId: SID, frame: { type: "message_end", message: {
				role: "assistant", id: "answer", stopReason: "stop", content: [{ type: "text", text: "Completed report" }],
			} } });
			store.reduceFrame({ sessionId: SID, frame: { type: "message_start", message: {
				role: "user", content: "Next question", timestamp: Date.now(),
			} } });
		});
		await waitFor(() => expect(useLive.getState().sessions[SID]?.items).toEqual([first, answer, followUp]));
		expect(useLive.getState().sessions[SID]?.streaming).toBe(true);
	});

	it.each(["latest", "oldest"])("handles live leaf %s after trimming the journal tail", async (leafId) => {
		const oldest = userItem("oldest", "older than the resident window");
		const recent = userItem("recent", "still in the resident window", "oldest");
		const latest = userItem("latest", "trimmed from the bottom", "recent");
		const entries = [oldest, recent, latest];
		useSessions.setState({ sessions: { [SID]: { id: SID, file: "/tmp/conversation.jsonl", status: "idle" } as never } });
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		h.getTranscriptWindow.mockResolvedValue({
			items: [recent, latest], nextOffset: 40, tailId: "latest",
			olderCursor: { beforeOffset: 20, snapshotOffset: 40, stamp: "hash" },
			snapshot: { offset: 40, stamp: "hash" }, reset: false, requiresFull: false,
			statsItems: [{ id: "oldest", kind: "user", ts: "2026-01-01T00:00:00Z" }],
		});
		h.getTranscript.mockResolvedValue({ items: entries, nextOffset: 40, tailId: "latest", reset: false });
		let resolveLeaf!: (data: { entries: typeof entries; leafId: string }) => void;
		h.getEntryIds.mockReturnValue(new Promise((resolve) => { resolveLeaf = resolve; }));

		render(<SessionView sessionId={SID} />);
		await waitFor(() => expect(useLive.getState().sessions[SID]?.items).toEqual([recent, latest]));
		act(() => {
			expect(trimTranscriptWindow(SID, { side: "bottom", keepItemEnd: 1, lastKeptItemId: "recent", trimmedPx: 0 })).toBe(true);
		});
		await act(async () => { resolveLeaf({ entries, leafId }); });

		expect(useTree.getState().leaf[SID]).toBe(leafId);
		const live = useLive.getState().sessions[SID];
		if (leafId === "latest") {
			expect(h.getTranscript).not.toHaveBeenCalled();
			expect(live.items).toEqual([recent]);
			expect(live.historyWindow?.newerCursor?.afterId).toBe("recent");
		} else {
			expect(h.getTranscript).toHaveBeenCalledTimes(1);
			expect(live.items).toEqual(entries);
		}
	});

	it("keeps existing items and a pending echo when stale history arrives", async () => {
		const old = userItem("u0", "请继续完成这个任务");
		useLive.setState({
			sessions: { [SID]: { ...emptySessionLive(), alive: true, items: [old], nextOffset: 10 } },
		});
		useLive.getState().addUserEcho(SID, "继续", undefined, true);
		h.getTranscript.mockResolvedValue({ items: [old], nextOffset: 10, reset: false });

		render(<SessionView sessionId={SID} />);
		// Items are never emptied while the transcript is loading.
		expect(useLive.getState().sessions[SID].items).toHaveLength(1);
		await waitFor(() => expect(h.getTranscript).toHaveBeenCalled());
		await waitFor(() => expect(useLive.getState().sessions[SID].items).toHaveLength(1));
		// The older history item does not consume the echo.
		expect(useLive.getState().sessions[SID].pendingUserEchoes).toHaveLength(1);
	});

	it("a slow pending-dialog snapshot cannot resurrect an answered dialog", async () => {
		let finish!: (list: unknown[]) => void;
		h.getTranscript.mockResolvedValue({ items: [], nextOffset: 0, reset: false });
		h.rpcPendingUi.mockReturnValueOnce(new Promise<unknown[]>((resolve) => { finish = resolve; }));
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		render(<SessionView sessionId={SID} />);
		act(() => {
			useLive.getState().reduceFrame({ sessionId: SID, frame: { type: "extension_ui_request", id: "old-dialog", method: "confirm" } });
			useLive.getState().dismissUi(SID, "old-dialog");
		});
		await act(async () => { finish([{ sessionId: SID, request: { id: "old-dialog", method: "confirm" }, receivedAt: "t" }]); });
		expect(useLive.getState().sessions[SID].pendingUi).toEqual([]);
		expect(screen.queryByText("old-dialog")).toBeNull();
	});

	it("Escape in a side composer never interrupts the main session", async () => {
		h.getTranscript.mockResolvedValue({ items: [], nextOffset: 0, reset: false });
		useLive.setState({ sessions: {
			main: { ...emptySessionLive(), alive: true, streaming: true },
			side: { ...emptySessionLive(), alive: true, streaming: true },
		} });
		render(<><SessionView sessionId="main" /><SessionView sessionId="side" compact /></>);
		const side = screen.getByTestId("composer-side");
		side.focus();
		fireEvent.keyDown(side, { key: "Escape" });
		expect(h.abortTurn).not.toHaveBeenCalled();
		const main = screen.getByTestId("composer-main");
		main.focus();
		fireEvent.keyDown(main, { key: "Escape" });
		await waitFor(() => expect(h.abortTurn).toHaveBeenCalledExactlyOnceWith("main"));
	});
});
