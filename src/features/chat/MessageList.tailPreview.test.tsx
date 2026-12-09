// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta, TranscriptItem } from "../../lib/contracts";
import { emptySessionLive, resetTranscriptRetentionForTest, useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { SessionList } from "../sessions/SessionSidebar";
import { MessageList } from "./MessageList";

vi.mock("@tauri-apps/api/event", () => ({
	listen: vi.fn(async () => () => {}),
	emit: vi.fn(async () => {}),
}));

vi.mock("../../lib/ipc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/ipc")>();
	return {
		...actual,
		localRowsGet: vi.fn(async () => []),
		localRowsSet: vi.fn(async () => {}),
		subagentList: vi.fn(async () => []),
		privacyList: vi.fn(async () => ({ entries: [], rules: [] })),
	};
});

function mkItem(id: string, kind: "user" | "assistant", text: string): TranscriptItem {
	return {
		id,
		parentId: null,
		ts: "2026-01-01T00:00:00Z",
		kind,
		text,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
	};
}

function mkSession(id: string): SessionMeta {
	return {
		id,
		tool: "omp",
		file: `/tmp/${id}.jsonl`,
		cwd: "/repo",
		title: `Session ${id}`,
		label: "",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		parentId: null,
		forkDepth: 0,
		status: "idle",
		unread: false,
		pending: null,
		live: false,
		externalPid: null,
		pinned: false,
		archived: false,
		workspaceId: "w1",
		repoRoot: null,
		git: null,
		result: null,
		lastAssistant: null,
		model: null,
		attention: null,
		mode: "code",
		groupId: null,
		createdByApp: true,
	};
}

describe("D3 tailPreviewItems zero-flash render and D5-2 SessionList on-demand expand", () => {
	beforeEach(() => {
		if (typeof globalThis.ResizeObserver === "undefined") {
			globalThis.ResizeObserver = class {
				observe() {}
				unobserve() {}
				disconnect() {}
			} as unknown as typeof ResizeObserver;
		}
		resetTranscriptRetentionForTest();
		useLive.setState({ sessions: {} });
		useSessions.setState({ sessions: {}, workspaces: [] });
		useUi.setState({ selectedSessionId: null, highlightId: null });
	});

	afterEach(cleanup);

	it("renders tailPreviewItems while full transcript is loading (zero white flash) and atomically swaps when full items arrive", () => {
		const sid = "preview-session";
		const previewItems = [
			mkItem("u-last", "user", "Cached tail question"),
			mkItem("a-last", "assistant", "Cached tail answer"),
		];
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: [],
					tailPreviewItems: previewItems,
				},
			},
		});

		const scrollEl = document.createElement("div");
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "clientWidth", { value: 800, configurable: true });
		Object.defineProperty(scrollEl, "scrollHeight", { value: 1200, configurable: true });
		const scrollRef = { current: scrollEl };

		const { rerender } = render(
			<MessageList
				sessionId={sid}
				scrollRef={scrollRef}
				isLoadingTranscript={true}
			/>,
		);

		// Preview text is visible immediately while full transcript is still loading.
		expect(screen.getByText("Cached tail question")).toBeTruthy();
		expect(screen.getByText("Cached tail answer")).toBeTruthy();

		// Full transcript arrives via setItems -> tailPreviewItems clears atomically and full items render.
		act(() => {
			useLive.getState().setItems(
				sid,
				[
					mkItem("u-old", "user", "Older question"),
					mkItem("a-old", "assistant", "Older answer"),
					mkItem("u-last", "user", "Cached tail question"),
					mkItem("a-last", "assistant", "Fresh full answer"),
				],
				512,
				"a-last",
			);
		});
		rerender(
			<MessageList
				sessionId={sid}
				scrollRef={scrollRef}
				isLoadingTranscript={false}
			/>,
		);

		expect(useLive.getState().sessions[sid].tailPreviewItems).toBeUndefined();
		expect(screen.getByText("Fresh full answer")).toBeTruthy();
	});

	it("restores a detached tailScrollAnchor on revisit and preserves it across preview -> full swap without jumping to bottom", () => {
		const sid = "detached-revisit";
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					items: [],
					tailPreviewItems: [
						mkItem("u-last", "user", "Detached preview question"),
						mkItem("a-last", "assistant", "Detached preview answer"),
					],
					tailScrollAnchor: {
						atBottom: false,
						distanceFromBottom: 300,
						anchorItemId: null,
					},
				},
			},
		});

		const scrollEl = document.createElement("div");
		let scrollHeight = 1200;
		let scrollTop = 0;
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "clientWidth", { value: 800, configurable: true });
		Object.defineProperty(scrollEl, "scrollHeight", {
			get: () => scrollHeight,
			configurable: true,
		});
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => scrollTop,
			set: (v: number) => {
				scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - 600)));
			},
			configurable: true,
		});
		const scrollRef = { current: scrollEl };
		const onScrollState = vi.fn();

		const { rerender } = render(
			<MessageList
				sessionId={sid}
				scrollRef={scrollRef}
				isLoadingTranscript={true}
				onScrollState={onScrollState}
			/>,
		);

		// During tail preview: restored to detached position (1200 - 600 - 300 = 300), NOT bottom (600).
		expect(scrollTop).toBe(300);
		expect(onScrollState).toHaveBeenCalledWith(expect.objectContaining({ nearBottom: false }));

		// Full transcript loads and expands total scrollHeight from 1200 -> 2400.
		scrollHeight = 2400;
		act(() => {
			useLive.getState().setItems(
				sid,
				[
					mkItem("u-old", "user", "Old question"),
					mkItem("a-old", "assistant", "Old answer"),
					mkItem("u-last", "user", "Detached preview question"),
					mkItem("a-last", "assistant", "Detached full answer"),
				],
				512,
				"a-last",
			);
		});
		rerender(
			<MessageList
				sessionId={sid}
				scrollRef={scrollRef}
				isLoadingTranscript={false}
				onScrollState={onScrollState}
			/>,
		);

		// Across swap: stays 300px from bottom (2400 - 600 - 300 = 1500), never snapped to bottom (1800).
		expect(scrollTop).toBe(1500);
	});

	it("SessionList computes exact expand count from totalCount and invokes onExpandMore when expanding past loaded rows", () => {
		const loaded = [mkSession("s1"), mkSession("s2"), mkSession("s3")];
		const onSetCount = vi.fn();
		const onExpandMore = vi.fn();
		render(
			<SessionList
				sessions={loaded}
				scopeKey="w1|default"
				totalCount={12}
				recentLimit={3}
				expanded={{}}
				onSetCount={onSetCount}
				onExpandMore={onExpandMore}
				workspaces={[]}
				onBatchAction={vi.fn()}
			/>,
		);

		// 12 total - 3 shown = 9 hidden, step = 5 -> "+ 展开 5 条"
		const expandBtn = screen.getByRole("button", { name: /5/ });
		expect(expandBtn).toBeTruthy();
		fireEvent.click(expandBtn);
		expect(onSetCount).toHaveBeenCalledWith("w1|default|more", 8);
		expect(onExpandMore).toHaveBeenCalledWith(8);
	});
});
