// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TranscriptItem } from "../../../lib/contracts";
import { holdTranscript, resetTranscriptRetentionForTest, useLive } from "../../../stores/live";
import { trimTranscriptWindow } from "../../../stores/transcript";
import { useTree } from "../../../stores/tree";
import { useUi } from "../../../stores/ui";
import { useSessionPlan } from "./useSessionPlan";

const sid = "plan-parent";
const phases = (content: string, status = "pending") => [{ name: "Build", tasks: [{ content, status }] }];
const resultRow = (id: string, status = "pending"): TranscriptItem => ({
	id, parentId: null, ts: "2026-01-01T00:00:00Z", kind: "tool_result", text: null,
	thinking: null, toolCalls: [], usage: null, model: null, stopReason: null, hidden: false,
	toolResult: { toolCallId: id, toolName: "todo", isError: false, text: "", details: { phases: phases(id, status) } },
});
const frame = (value: Record<string, unknown>, sessionId = sid) => {
	act(() => useLive.getState().reduceFrame({ sessionId, frame: value }));
};
const originalSession = useUi.getState().selectedSessionId;
const previousSessions = useLive.getState().sessions;
const previousLeaf = useTree.getState().leaf;
let release: () => void;

beforeEach(() => {
	useUi.setState({ selectedSessionId: sid });
	useLive.setState({ sessions: {} });
	useTree.setState({ leaf: {} });
	release = holdTranscript(sid);
});
afterEach(() => {
	release();
	resetTranscriptRetentionForTest();
	useLive.setState({ sessions: previousSessions });
	useTree.setState({ leaf: previousLeaf });
	useUi.setState({ selectedSessionId: originalSession });
});

describe("selected session's OMP plan", () => {
	it("updates a get_state snapshot from committed todo results and preserves it past agent_end", () => {
		useLive.getState().setItems(sid, [resultRow("older")], 10);
		frame({ type: "response", command: "get_state", success: true, data: {
			isStreaming: true, todoPhases: phases("test", "in_progress"),
		} });
		const { result, unmount } = renderHook(useSessionPlan);
		expect(result.current).toEqual([{ name: "Build", items: [{ text: "test", status: "in_progress" }] }]);
		const initial = result.current;
		frame({ type: "tool_execution_start", toolCallId: "t", toolName: "todo" });
		frame({ type: "tool_execution_update", toolCallId: "t", partialResult: { details: { phases: [] } } });
		expect(result.current).toBe(initial);
		frame({ type: "tool_execution_end", toolCallId: "t", result: { details: { phases: phases("test", "completed") } } });
		frame({ type: "agent_end", isTerminal: true });
		expect(result.current[0].items).toEqual([{ text: "test", status: "completed" }]);
		frame({ type: "todo_updated", phases: phases("release", "abandoned") });
		expect(result.current[0].items).toEqual([{ text: "release", status: "cancelled" }]);
		frame({ type: "response", command: "get_state", success: true, data: { todoPhases: [] } });
		expect(result.current).toEqual([]);
		unmount();
	});

	it("handles mid-turn reattachment without accepting child, failed, read-only or stale updates", () => {
		const { result, unmount } = renderHook(useSessionPlan);
		const end = { type: "tool_execution_end", toolCallId: "t", toolName: "todo" };
		frame({ ...end, result: { details: { phases: phases("parent") } } });
		frame({ ...end, isError: true, result: { details: { phases: [] } } });
		frame({ ...end, result: { details: { op: "view", phases: [] } } });
		frame({ ...end, result: { details: { uncommitted: "stale", phases: [] } } });
		frame({ ...end, toolName: "task", result: { details: { phases: phases("child") } } });
		frame({ type: "todo_updated", phases: [{ name: "bad", tasks: [null] }] });
		frame({ type: "todo_updated", phases: phases("child") }, "child");
		expect(result.current[0].items[0].text).toBe("parent");
		act(() => useUi.setState({ selectedSessionId: "unloaded" }));
		expect(result.current).toEqual([]);
		frame({ type: "todo_updated", phases: phases("late") });
		expect(result.current).toEqual([]);
		act(() => useUi.setState({ selectedSessionId: "child" }));
		expect(result.current[0].items[0].text).toBe("child");
		act(() => useUi.setState({ selectedSessionId: null }));
		expect(result.current).toEqual([]);
		unmount();
	});

	it("restores only the selected branch's latest snapshot, including a durable clear", () => {
		const ignored = resultRow("failed");
		ignored.parentId = "chosen";
		ignored.toolResult!.isError = true;
		const rows = [resultRow("chosen", "blocked"), ignored, resultRow("sibling")];
		useLive.getState().setItems(sid, rows, 100);
		useTree.setState({ leaf: { [sid]: "failed" } });
		const { result, unmount } = renderHook(useSessionPlan);
		expect(result.current[0].items).toEqual([{ text: "chosen", status: "pending" }]);
		act(() => useTree.setState({ leaf: { [sid]: null } }));
		expect(result.current[0].items[0].text).toBe("sibling");
		act(() => useLive.getState().appendItems(sid, [{
			...resultRow("clear"), kind: "custom", hidden: true, toolResult: null, todoPhases: [],
		}], 120));
		expect(result.current).toEqual([]);
		unmount();
	});

	it("keeps a trimmed snapshot and switches from RPC back to newer indexed disk state on exit", () => {
		const tail: TranscriptItem = { ...resultRow("tail"), kind: "assistant", toolResult: null };
		const history = { olderCursor: null, snapshot: null, statsItems: [], prependVersion: 0 };
		useLive.getState().setItems(sid, [resultRow("old"), resultRow("new"), tail], 100, "tail", history);
		const { result, unmount } = renderHook(useSessionPlan);
		act(() => {
			expect(trimTranscriptWindow(sid, { side: "top", keepItemStart: 2, firstKeptItemId: "tail", trimmedPx: 200 })).toBe(true);
		});
		expect(result.current[0].items[0].text).toBe("new");
		frame({ type: "todo_updated", phases: phases("live") });
		act(() => useLive.getState().setItems(sid, [tail], 140, "tail", {
			...history,
			olderCursor: { beforeOffset: 100, snapshotOffset: 140, stamp: "updated" },
			statsItems: [{ id: "persisted", kind: "tool_result", ts: tail.ts, todoPhases: phases("disk") }],
		}));
		expect(result.current[0].items[0].text).toBe("live");
		act(() => useLive.getState().reduceProcess({ sessionId: sid, running: false, exitCode: 0 }));
		expect(result.current[0].items[0].text).toBe("disk");
		unmount();
	});
});
