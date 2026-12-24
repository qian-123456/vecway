import { beforeEach, describe, expect, it, vi } from "vitest";
import { collectUserImages, isFlowBusy, makeUserEcho, normalizedStreamingContent, pruneRemovedSessions, queuedEchoIds, useLive } from "./live";
import { useComposer } from "./composer";
import { useHeldQueue } from "../features/chat/heldQueue";
import { useSideChatView } from "../features/sidechat/viewStore";
import { useSessions } from "./sessions";

const SID = "s1";

const frame = (f: Record<string, unknown>) =>
	useLive.getState().reduceFrame({ sessionId: SID, frame: f });

const live = () => useLive.getState().sessions[SID];

beforeEach(() => {
	useLive.setState({ sessions: {} });
});

describe("live reducer — streaming lifecycle", () => {
	it("revises tool details for every update and completion even with equal output sizes", () => {
		frame({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
		frame({ type: "tool_execution_update", toolCallId: "c1", partialResult: { bodyOmitted: true, textChars: 4, imageCount: 0, details: { phase: "one" } } });
		expect(live().tools.c1.detailRevision).toBe(1);
		frame({ type: "tool_execution_update", toolCallId: "c1", partialResult: { bodyOmitted: true, textChars: 4, imageCount: 0, details: { phase: "two" } } });
		expect(live().tools.c1.detailRevision).toBe(2);
		frame({ type: "tool_execution_end", toolCallId: "c1", result: { bodyOmitted: true, textChars: 4, imageCount: 0 } });
		expect(live().tools.c1.detailRevision).toBe(3);
	});
	it.each([
		{ type: "agent_end", isTerminal: true },
		{ type: "agent_end", isTerminal: false, awaitingAsyncWork: true },
	])("settling $type clears dialog cards", (end) => {
		frame({ type: "agent_start" });
		frame({ type: "extension_ui_request", id: "dialog", method: "confirm" });
		expect(live().pendingUi).toHaveLength(1);
		frame(end);
		expect(live().pendingUi).toEqual([]);
		expect(live().streaming).toBe(false);
	});

	it.each(["completed", "failed", "aborted"])("late subagent progress cannot reverse %s", (status) => {
		frame({ type: "subagent_lifecycle", payload: { id: "child", status } });
		frame({ type: "subagent_progress", payload: { progress: { id: "child", status: "running", recentOutput: ["late"] } } });
		frame({ type: "subagent_lifecycle", payload: { id: "child", status: "started" } });
		frame({ type: "response", command: "get_subagents", success: true, data: { subagents: [{ id: "child", status: "running" }] } });
		expect(live().subagents.child.progress?.status).toBe(status);
		expect(live().subagents.child.status).toBe(status);
	});
	it("agent_start / turn_start set streaming", () => {
		frame({ type: "agent_start" });
		expect(live().streaming).toBe(true);
		frame({ type: "agent_end", isTerminal: true });
		expect(live().streaming).toBe(false);
		frame({ type: "turn_start" });
		expect(live().streaming).toBe(true);
	});

	it("non-terminal agent_end keeps streaming", () => {
		frame({ type: "agent_start" });
		frame({ type: "agent_end", isTerminal: false });
		expect(live().streaming).toBe(true);
		frame({ type: "agent_end", isTerminal: true });
		expect(live().streaming).toBe(false);
	});

	it("awaitingAsyncWork agent_end idles the turn and clears its live rows but keeps running children; turn_end never settles", () => {
		frame({ type: "agent_start" });
		frame({ type: "subagent_lifecycle", payload: { id: "a1", status: "started", index: 0 } });
		frame({ type: "tool_execution_start", toolCallId: "c1", toolName: "task", args: {} });
		frame({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "old" }] },
		});
		frame({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "old" }], responseId: "r1", usage: null },
		});
		frame({ type: "turn_end", isTerminal: true });
		expect(live().streaming).toBe(true);
		frame({ type: "agent_end", isTerminal: false, yielded: false });
		expect(live().streaming).toBe(true);
		expect(Object.keys(live().tools)).toEqual(["c1"]);
		expect(live().liveRequests).toHaveLength(1);
		// omp ends every tool call before the idle agent_end (detached task included).
		frame({ type: "tool_execution_end", toolCallId: "c1", result: {} });
		frame({ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true });
		expect(live().streaming).toBe(false);
		expect(live().tools).toEqual({});
		expect(live().liveRequests).toEqual([]);
		expect(live().streamingMessage).toBeNull();
		expect(live().subagents.a1.status).toBe("running");
		// Wake-up: nothing of the old turn replays.
		frame({ type: "agent_start" });
		expect(live().streaming).toBe(true);
		expect(live().tools).toEqual({});
		expect(live().liveRequests).toEqual([]);
		expect(live().subagents.a1.status).toBe("running");
	});

	it("reattach sync with isStreaming=false clears the missed turn's live rows; the next start replays nothing", () => {
		frame({ type: "agent_start" });
		frame({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
		frame({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
		});
		// The agent_end is missed (disconnect): the reattach learns omp is idle.
		frame({ type: "response", command: "get_state", success: true, data: { isStreaming: false } });
		expect(live().streaming).toBe(false);
		expect(live().streamingMessage).toBeNull();
		expect(live().tools).toEqual({});
		expect(live().liveRequests).toEqual([]);
		// The next user turn must not wake up under the stale rows.
		frame({ type: "agent_start" });
		expect(live().streaming).toBe(true);
		expect(live().streamingMessage).toBeNull();
		expect(live().tools).toEqual({});
		expect(live().liveRequests).toEqual([]);
	});

	it("late activity frames after the awaitingAsyncWork end open no new live rows", () => {
		frame({ type: "agent_start" });
		frame({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} });
		// omp ends every tool call before the idle agent_end.
		frame({ type: "tool_execution_end", toolCallId: "c1", result: {} });
		frame({ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true });
		// Out-of-order frames from the settled turn arrive while idle.
		frame({
			type: "message_update",
			message: { role: "assistant", content: [{ type: "text", text: "late" }] },
		});
		frame({ type: "tool_execution_start", toolCallId: "c2", toolName: "grep", args: {} });
		frame({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "late" }], responseId: "r9", usage: null },
		});
		expect(live().streaming).toBe(false);
		expect(live().streamingMessage).toBeNull();
		expect(live().tools).toEqual({});
		expect(live().liveRequests).toEqual([]);
		// The wake-up shows none of them.
		frame({ type: "agent_start" });
		expect(live().streaming).toBe(true);
		expect(live().tools).toEqual({});
		expect(live().liveRequests).toEqual([]);
	});

	it("turnStartedAt: one clock per turn, kept across requests and the turn's end", () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1_000);
			frame({ type: "agent_start" });
			expect(live().turnStartedAt).toBe(1_000);
			// Later requests and tool rounds of the same turn keep the start.
			vi.setSystemTime(6_000);
			frame({ type: "turn_start" });
			frame({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} });
			frame({ type: "turn_end", isTerminal: false });
			const steer = { role: "user", timestamp: 6_000, content: [{ type: "text", text: "also check logs" }] };
			frame({ type: "message_start", message: steer });
			frame({ type: "message_end", message: steer });
			frame({ type: "agent_end", isTerminal: false, yielded: false });
			vi.setSystemTime(7_000);
			frame({ type: "agent_start", resumedToolCallIds: ["c1"] });
			frame({ type: "turn_start" });
			expect(live().turnStartedAt).toBe(1_000);
			// Kept after the end: subagents the turn dispatched still tick on it.
			frame({ type: "agent_end", isTerminal: true });
			expect(live().turnStartedAt).toBe(1_000);
			// The next turn restarts the clock.
			vi.setSystemTime(9_000);
			frame({ type: "agent_start" });
			expect(live().turnStartedAt).toBe(9_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("get_state on attach approximates a missed start instead of using a settled run's clock", () => {
		frame({ type: "agent_start", timestamp: 1_000 });
		frame({ type: "agent_end", isTerminal: true, timestamp: 2_000 });
		frame({
			type: "response", command: "get_state", success: true, timestamp: 8_000,
			data: { isStreaming: true },
		});
		expect(live()).toMatchObject({ streaming: true, turnStartedAt: 8_000 });
	});

	it("a running get_state keeps an existing turnStartedAt instead of restamping", () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1_000);
			frame({ type: "agent_start" });
			frame({ type: "turn_start" });
			vi.setSystemTime(6_000);
			frame({ type: "response", command: "get_state", success: true, data: { isStreaming: true } });
			expect(live().turnStartedAt).toBe(1_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["late get_state", { type: "response", command: "get_state", success: true, data: { isStreaming: true } }],
		["already-processing reply", { type: "response", command: "prompt", success: false, error: "Agent is already processing" }],
		["already-processing result", { type: "prompt_result", status: "error", error: "Agent is already processing" }],
	] as const)("starts the delivered run at agent_start after compaction and a %s", (_name, early) => {
		const store = useLive.getState();
		frame({ type: "agent_start", timestamp: 1_000 });
		frame({ type: "agent_end", isTerminal: true, timestamp: 61_000 });
		const compact = store.beginFlowNotice(SID, "compaction", { manual: true });
		// The prompt and get_state invokes timed out. Their later RPC frames
		// can still reach the reducer independently of the invoke result.
		store.finishFlowNotice(SID, compact, { status: "done" });
		frame({ ...early, timestamp: 649_000 });
		expect(live()).toMatchObject({ streaming: true, turnStartedAt: 649_000 });
		frame({ type: "agent_start", timestamp: 651_000 });
		frame({ type: "turn_start", timestamp: 651_001 });
		const user = { role: "user", timestamp: 650_950, content: [{ type: "text", text: "new input" }] };
		frame({ type: "message_start", message: user });
		frame({ type: "message_end", message: user });
		frame({ type: "tool_execution_start", toolCallId: "fresh", toolName: "read", timestamp: 662_000 });
		expect(live()).toMatchObject({ streaming: true, turnStartedAt: 651_000 });
	});

	it("starts a new run when the previous agent_end was missed", () => {
		frame({ type: "agent_start", timestamp: 1_000 });
		frame({ type: "agent_start", timestamp: 650_000 });
		expect(live()).toMatchObject({ streaming: true, turnStartedAt: 650_000 });
	});

	it("message_update stores the in-flight snapshot; message_end clears it", () => {
		const msg = { role: "assistant", content: [{ type: "text", text: "hi" }] };
		frame({ type: "message_update", message: msg });
		expect(live().streamingMessage).toEqual(msg);
		frame({ type: "message_end", message: msg });
		expect(live().streamingMessage).toBeNull();
	});

	it.each(["error", "idle", "exit"])("retires request timings when a turn settles via %s", (reason) => {
		frame({ type: "agent_start" });
		frame({ type: "message_update", timestamp: 1000, message: {
			role: "assistant", content: [{ type: "thinking", thinking: "analyzing..." }],
		} });
		frame({ type: "message_end", messageId: "m1", timestamp: 2000 });
		expect(live().thinkingDurations?.m1).toEqual({ startedAt: 1000, endedAt: 2000 });
		if (reason === "exit") useLive.getState().reduceProcess({ sessionId: SID, running: false, exitCode: 1 });
		else if (reason === "idle") frame({ type: "response", command: "get_state", success: true, data: { isStreaming: false } });
		else frame({ type: "error" });
		expect(live().thinkingDurations).toEqual({});
	});

	it("records thinking start and end timestamps", () => {
		frame({
			type: "message_update",
			timestamp: 1000,
			message: {
				id: "m1",
				role: "assistant",
				content: [{ type: "thinking", thinking: "analyzing..." }],
			},
		});
		expect(live().thinkingStartedAt).toBe(1000);
		expect(live().thinkingEndedAt).toBeNull();

		frame({
			type: "message_update",
			timestamp: 2500,
			message: {
				id: "m1",
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "analyzing..." },
					{ type: "text", text: "Here is the answer" },
				],
			},
		});
		expect(live().thinkingEndedAt).toBe(2500);

		frame({
			type: "message_end",
			messageId: "m1",
			timestamp: 2600,
		});
		expect(live().thinkingDurations?.m1).toEqual({
			startedAt: 1000,
			endedAt: 2500,
		});
	});
});

describe("live reducer — liveRequests", () => {
	// Real omp assistant `message_end` payload (session #65): 306 output
	// tokens over 6967 ms with two parallel tool calls.
	const assistantMessage = {
		id: "msg_65",
		role: "assistant",
		responseId: "resp_abc",
		content: [
			{ type: "toolCall", id: "call_1", name: "grep", arguments: {} },
			{ type: "toolCall", id: "call_2", name: "read", arguments: {} },
		],
		usage: {
			input: 2,
			output: 306,
			cacheRead: 27100,
			cacheWrite: 3592,
			totalTokens: 31000,
			cost: { input: 0, output: 0.06, cacheRead: 0.009, cacheWrite: 0, total: 0.069 },
		},
		duration: 6967,
		ttft: 2400,
		completedAt: 1770000000000,
	};

	it("appends one LiveRequest per assistant message_end", () => {
		frame({
			type: "message_update",
			message: { ...assistantMessage, content: [] },
		});
		frame({
			type: "message_end",
			messageId: "msg_65",
			timestamp: assistantMessage.completedAt,
			message: assistantMessage,
		});
		const reqs = live().liveRequests;
		expect(reqs).toHaveLength(1);
		expect(reqs[0].id).toBe("resp_abc");
		expect(reqs[0].toolCallIds).toEqual(["call_1", "call_2"]);
		expect(reqs[0].hasText).toBe(false);
		expect(reqs[0].parts).toEqual([
			{ kind: "tool", id: "call_1" },
			{ kind: "tool", id: "call_2" },
		]);
		expect(reqs[0].stat.durationMs).toBe(6967);
		expect(reqs[0].stat.ttftMs).toBe(2400);
		expect(reqs[0].stat.completedAt).toBe(assistantMessage.completedAt);
		expect(reqs[0].sourceTiming).toEqual({ completedAt: assistantMessage.completedAt });
		expect(reqs[0].stat.startedAt).toBe(assistantMessage.completedAt - 6967);
		expect(reqs[0].stat.usage).toEqual({
			input: 2,
			output: 306,
			cacheRead: 27100,
			cacheWrite: 3592,
			totalTokens: 31000,
			cost: 0.069,
		});
	});

	it.each([
		{ timing: { timestamp: 1000 }, expected: { timestamp: 1000 } },
		{ timing: { timestamp: 1000, completedAt: 2000 }, expected: { timestamp: 1000, completedAt: 2000 } },
		{ timing: {}, expected: undefined },
		{ timing: { timestamp: Number.NaN, completedAt: Number.POSITIVE_INFINITY }, expected: undefined },
	])("preserves only original finite message timing: $timing", ({ timing, expected }) => {
		frame({
			type: "message_end",
			timestamp: 9000,
			message: { role: "assistant", content: [{ type: "text", text: "complete answer" }], ...timing },
		});
		const request = live().liveRequests[0];
		expect(request.stat.completedAt).toEqual(expect.any(Number));
		expect(request.sourceTiming).toEqual(expected);
	});

	it("records requests seen without a streaming snapshot, in order", () => {
		frame({ type: "agent_start" });
		frame({
			type: "message_end",
			timestamp: 1,
			message: { ...assistantMessage, content: [{ type: "text", text: "done" }] },
		});
		frame({
			type: "message_end",
			timestamp: 2,
			message: { ...assistantMessage, responseId: "resp_def", id: "msg_66" },
		});
		expect(live().liveRequests.map((r) => r.id)).toEqual(["resp_abc", "resp_def"]);
		expect(live().liveRequests[0].hasText).toBe(true);
	});

	it("ignores non-assistant message_end and falls back to messageId/index ids", () => {
		frame({ type: "message_end", message: { role: "user", content: [] } });
		expect(live().liveRequests).toHaveLength(0);
		frame({
			type: "message_end",
			message: { ...assistantMessage, responseId: undefined },
		});
		expect(live().liveRequests[0].id).toBe("msg_65");
		frame({
			type: "message_end",
			message: { role: "assistant", content: [], usage: null },
		});
		expect(live().liveRequests[1].id).toBe("req-2");
	});

	it("resets at turn start together with the tool map", () => {
		frame({ type: "agent_start" });
		frame({ type: "tool_execution_start", toolCallId: "call_1", toolName: "grep" });
		frame({ type: "message_end", message: assistantMessage });
		expect(live().liveRequests).toHaveLength(1);
		expect(Object.keys(live().tools)).toHaveLength(1);
		frame({ type: "agent_end", isTerminal: true });
		expect(live().liveRequests).toHaveLength(0);
	});

	it("resets on process exit", () => {
		frame({ type: "message_end", message: assistantMessage });
		expect(live().liveRequests).toHaveLength(1);
		useLive.getState().reduceProcess({ sessionId: SID, running: false, exitCode: 0 });
		expect(live().liveRequests).toHaveLength(0);
	});
});

describe("live reducer — pending UI", () => {
	it("tracks select/confirm/input/editor/form, ignores setWidget", () => {
		frame({
			type: "extension_ui_request",
			id: "w1",
			method: "setWidget",
			widgetKey: "autoresearch",
		});
		expect(live().pendingUi).toHaveLength(0);
		frame({
			type: "extension_ui_request",
			id: "u1",
			method: "select",
			title: "Allow tool: bash",
			options: ["Approve", "Deny"],
		});
		frame({ type: "extension_ui_request", id: "u2", method: "confirm" });
		frame({ type: "extension_ui_request", id: "u3", method: "form", html: "<form><input name='v'></form>" });
		expect(live().pendingUi).toHaveLength(3);
		expect(live().pendingUi[0].sessionId).toBe(SID);
		expect(live().pendingUi[2].request).toMatchObject({ id: "u3", method: "form" });
	});

	it("cancel removes the matching request; dismissUi removes after respond", () => {
		frame({ type: "extension_ui_request", id: "u1", method: "input" });
		frame({ type: "extension_ui_request", id: "u2", method: "confirm" });
		frame({ type: "extension_ui_request", id: "u1", method: "cancel" });
		expect(live().pendingUi).toHaveLength(1);
		useLive.getState().dismissUi(SID, "u2");
		expect(live().pendingUi).toHaveLength(0);
	});
});

describe("live reducer — subagents + commands + tools", () => {
	it("subagent_lifecycle/progress populate subagents from payload frames", () => {
		// Real omp frames: {type, payload:{...}}; lifecycle "started" => running.
		frame({
			type: "subagent_lifecycle",
			payload: {
				id: "sa1",
				agent: "task",
				agentSource: "user",
				description: "Explorer agent",
				status: "started",
				sessionFile: "/tmp/x/sa1.jsonl",
				parentToolCallId: "call_1",
				index: 0,
			},
		});
		expect(live().subagents.sa1.status).toBe("running");
		expect(live().subagents.sa1.label).toBe("Explorer agent");
		expect(live().subagents.sa1.parentToolCallId).toBe("call_1");
		expect(live().subagents.sa1.sessionFile).toBe("/tmp/x/sa1.jsonl");

		frame({
			type: "subagent_progress",
			payload: {
				index: 0,
				agent: "task",
				agentSource: "user",
				task: "Sweep the codebase",
				assignment: "Read everything",
				parentToolCallId: "call_1",
				sessionFile: "/tmp/x/sa1.jsonl",
				progress: {
					index: 0,
					id: "sa1",
					agent: "task",
					agentSource: "user",
					status: "running",
					task: "Sweep the codebase",
					assignment: "Read everything",
					currentTool: "read",
					currentToolIntent: "Reading live.ts",
					recentTools: [],
					recentOutput: [],
					toolCount: 7,
					requests: 3,
					tokens: 1200,
					cost: 0.04,
					durationMs: 9000,
					resolvedModel: "prov/mid:high",
					resolvedModelIdentity: "prov/mid",
					resolvedThinkingLevel: "high",
				},
			},
		});
		const sa = live().subagents.sa1;
		expect(sa.status).toBe("running");
		expect(sa.progress?.toolCount).toBe(7);
		expect(sa.progress?.currentTool).toBe("read");
		expect(sa.progress?.resolvedModelIdentity).toBe("prov/mid");
		expect(sa.task).toBe("Sweep the codebase");
		expect(sa.assignment).toBe("Read everything");

		// Terminal lifecycle maps status but keeps the agent (client-side).
		frame({
			type: "subagent_lifecycle",
			payload: {
				id: "sa1",
				agent: "task",
				agentSource: "user",
				status: "completed",
				sessionFile: "/tmp/x/sa1.jsonl",
				parentToolCallId: "call_1",
				index: 0,
			},
		});
		expect(live().subagents.sa1.status).toBe("completed");
		expect(live().subagents.sa1.progress?.toolCount).toBe(7);
	});

	it("uses the resumed Materials completion receipt after an interruption", () => {
		const lifecycle = (status: string, timestamp: number) => frame({
			type: "subagent_lifecycle", timestamp, payload: { id: "Materials", status },
		});
		const receipt = (status: string, timestamp: number) => frame({
			type: "message_end", message: { role: "custom", customType: "async-result", timestamp,
				details: { jobs: [
					{ type: "task", agentId: "Materials", jobId: "Materials-2", status },
					{ type: "bash", jobId: "other", status: "failed" },
				] },
			},
		});
		lifecycle("started", 100);
		lifecycle("failed", 200);
		receipt("failed", 210);
		expect(live().subagents.Materials.status).toBe("failed");
		lifecycle("started", 300);
		expect(live().subagents.Materials.status).toBe("running");
		receipt("completed", 400);
		receipt("failed", 210);
		lifecycle("failed", 200);
		expect(live().subagents.Materials.status).toBe("completed");
		expect(live().subagents.other).toBeUndefined();
		lifecycle("started", 500);
		receipt("failed", 600);
		expect(live().subagents.Materials.status).toBe("failed");
	});

	it("get_subagents response seeds running agents", () => {
		frame({
			type: "response",
			command: "get_subagents",
			success: true,
			data: {
				subagents: [
					{
						id: "sa2",
						index: 1,
						agent: "scout",
						agentSource: "user",
						description: "Scout",
						status: "running",
						task: "Map code",
						sessionFile: "/tmp/x/sa2.jsonl",
						parentToolCallId: "call_9",
						lastUpdate: 5,
					},
				],
			},
		});
		const sa = live().subagents.sa2;
		expect(sa.status).toBe("running");
		expect(sa.agent).toBe("scout");
		expect(sa.parentToolCallId).toBe("call_9");
	});

	it("tool_execution_update keeps partialResult.details", () => {
		frame({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "task",
			args: { context: "", tasks: [] },
		});
		frame({
			type: "tool_execution_update",
			toolCallId: "t1",
			partialResult: {
				content: [{ type: "text", text: "Spawned 2 agents" }],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 1,
					progress: [
						{
							index: 0,
							id: "A",
							agent: "task",
							status: "pending",
							task: "x",
							recentTools: [],
							recentOutput: [],
							toolCount: 0,
							requests: 0,
							tokens: 0,
							cost: 0,
							durationMs: 0,
						},
					],
				},
			},
		});
		expect(live().tools.t1.text).toBe("Spawned 2 agents");
		const details = live().tools.t1.details as { progress: { id: string }[] };
		expect(details.progress[0].id).toBe("A");
	});

	it("available_commands_update fills commands", () => {
		frame({
			type: "available_commands_update",
			commands: [{ name: "compact", description: "Compact" }],
		});
		expect(live().commands.map((c) => c.name)).toContain("compact");
	});

	it("tool execution lifecycle tracks status and result text", () => {
		frame({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "echo hi" },
			intent: "Run echo",
		});
		expect(live().tools.t1.status).toBe("running");
		frame({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			isError: false,
			result: { content: [{ type: "text", text: "hi\n" }], details: {} },
		});
		expect(live().tools.t1.status).toBe("done");
		expect(live().tools.t1).toMatchObject({ bodyOmitted: true, textChars: 3, imageCount: 0, text: "", images: undefined });
		expect(live().tools.t1.startedAt).toBeDefined();
		expect(live().tools.t1.endedAt).toBeDefined();
		expect(live().tools.t1.endedAt!).toBeGreaterThanOrEqual(
			live().tools.t1.startedAt!,
		);
	});

	it("keeps a streamed command image when the final frame carries only text", () => {
		const image = { mimeType: "image/png", data: "cG5n" };
		frame({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
		frame({
			type: "tool_execution_update",
			toolCallId: "t1",
			partialResult: {
				content: [
					{ type: "text", text: "https://example.test/image.png" },
					{ type: "image", ...image },
					{ type: "image", mimeType: "image/svg+xml", data: "PHN2Zz4=" },
				],
			},
		});
		frame({
			type: "tool_execution_end",
			toolCallId: "t1",
			result: { content: [{ type: "text", text: "Complete" }] },
		});
		expect(live().tools.t1).toMatchObject({ bodyOmitted: true, textChars: 8, imageCount: 1, text: "", images: undefined });
	});
	it("keeps empty ordinary results non-expandable and consumes filtered progress metadata", () => {
		frame({ type: "tool_execution_start", toolCallId: "empty", toolName: "bash" });
		frame({ type: "tool_execution_end", toolCallId: "empty", result: { content: [] } });
		expect(live().tools.empty.bodyOmitted).toBe(false);
		frame({ type: "tool_execution_start", toolCallId: "filtered", toolName: "read" });
		frame({ type: "tool_execution_update", toolCallId: "filtered", partialResult: { bodyOmitted: true, argsOmitted: true, textChars: 200, imageCount: 2, diffAdds: 3, diffDels: 1 } });
		expect(live().tools.filtered).toMatchObject({ bodyOmitted: true, argsOmitted: true, textChars: 200, imageCount: 2, diffAdds: 3, diffDels: 1 });
		frame({ type: "tool_execution_end", toolCallId: "filtered", result: { bodyOmitted: true, textChars: 300, imageCount: 3, diffAdds: 4, diffDels: 2 } });
		expect(live().tools.filtered).toMatchObject({ bodyOmitted: true, textChars: 300, imageCount: 3, diffAdds: 4, diffDels: 2, text: "", images: undefined });
	});
	it("get_state response fills state", () => {
		frame({
			type: "response",
			command: "get_state",
			success: true,
			data: { sessionId: SID, isStreaming: true, contextUsage: { percent: 0.5 } },
		});
		expect(live().state?.contextUsage).toEqual({ percent: 0.5 });
		expect(live().streaming).toBe(true);
	});
});

describe("live reducer — process events", () => {
	it("exit rejects late start, UI request and pending snapshots until explicit process restart", () => {
		frame({ type: "agent_start" });
		useLive.getState().reduceProcess({ sessionId: SID, running: false, exitCode: 0 });
		for (const late of [
			{ type: "agent_start" }, { type: "turn_start" },
			{ type: "extension_ui_request", id: "late", method: "confirm" },
			{ type: "response", command: "get_state", success: true, data: { isStreaming: true } },
		]) frame(late);
		useLive.getState().setPendingUi(SID, [{ sessionId: SID, request: { id: "snapshot", method: "confirm" }, receivedAt: "now" }]);
		expect(live().alive).toBe(false);
		expect(live().streaming).toBe(false);
		expect(live().pendingUi).toEqual([]);
		useLive.getState().reduceProcess({ sessionId: SID, running: true, exitCode: null });
		frame({ type: "agent_start" });
		expect(live().alive).toBe(true);
		expect(live().streaming).toBe(true);
	});
	it("rpc:process running=false clears streaming + pending", () => {
		frame({ type: "agent_start" });
		frame({ type: "extension_ui_request", id: "u1", method: "confirm" });
		useLive.getState().reduceProcess({
			sessionId: SID,
			running: false,
			exitCode: 0,
		});
		expect(live().alive).toBe(false);
		expect(live().streaming).toBe(false);
		expect(live().pendingUi).toHaveLength(0);
	});
});

describe("live reducer — scrollToItem and scrollRequest", () => {
	it("scrollToItem sets scrollRequest with itemId and timestamp, clearScrollRequest resets it", () => {
		useLive.getState().scrollToItem(SID, "item-42");
		expect(live().scrollRequest).toBeTruthy();
		expect(live().scrollRequest?.itemId).toBe("item-42");
		expect(typeof live().scrollRequest?.timestamp).toBe("number");

		useLive.getState().clearScrollRequest(SID);
		expect(live().scrollRequest).toBeNull();
	});
});

describe("live reducer — pending user echoes", () => {
	const userItem = (id: string, text: string) => ({
		id,
		parentId: null,
		ts: "t",
		kind: "user" as const,
		text,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
	});

	it("addUserEcho appends a user bubble; non-user items don't consume it", () => {
		useLive.getState().addUserEcho(SID, "hello there");
		expect(live().pendingUserEchoes).toHaveLength(1);
		expect(live().pendingUserEchoes[0].kind).toBe("user");
		expect(live().pendingUserEchoes[0].text).toBe("hello there");

		useLive.getState().appendItems(SID, [], 10);
		expect(live().pendingUserEchoes).toHaveLength(1);
	});

	it("appendItems drops the echo once its user message lands", () => {
		useLive.getState().addUserEcho(SID, "hello there");
		useLive.getState().appendItems(SID, [userItem("u1", "hello there")], 20);
		expect(live().pendingUserEchoes).toHaveLength(0);
		expect(live().items).toHaveLength(1);
	});

	it("setItems reconciles echoes and tolerates [Image #N] prefixes", () => {
		useLive.getState().addUserEcho(SID, "看看这张图");
		useLive
			.getState()
			.setItems(SID, [userItem("u1", "[Image #1, 1568x984] 看看这张图")], 30);
		expect(live().pendingUserEchoes).toHaveLength(0);
	});
	it("reconciles pure image echoes with no prose text", () => {
		useLive.getState().addUserEcho(SID, "[Image #1: /tmp/a.png]");
		useLive
			.getState()
			.setItems(SID, [userItem("u1", "[Image #1, 800x600: /tmp/a.png]")], 30);
		expect(live().pendingUserEchoes).toHaveLength(0);
	});

	it("keeps echo when the arriving user item is a different text", () => {
		useLive.getState().addUserEcho(SID, "mine");
		useLive.getState().appendItems(SID, [userItem("u1", "someone else")], 20);
		expect(live().pendingUserEchoes).toHaveLength(1);
	});

	it("an older user item containing the echo text does not consume the echo on reload", () => {
		useLive.getState().appendItems(SID, [userItem("u0", "请继续完成这个任务")], 10);
		useLive.getState().addUserEcho(SID, "继续", undefined, true);
		// Full reload mid-turn: the new message is not persisted yet.
		useLive.getState().setItems(SID, [userItem("u0", "请继续完成这个任务")], 10);
		expect(live().pendingUserEchoes).toHaveLength(1);
		useLive.getState().appendItems(SID, [userItem("u0", "请继续完成这个任务")], 10);
		expect(live().pendingUserEchoes).toHaveLength(1);
		useLive.getState().appendItems(SID, [userItem("u1", "继续")], 20);
		expect(live().pendingUserEchoes).toHaveLength(0);
	});

	it("keeps an identical new send when an older input is first loaded after the echo", () => {
		useLive.getState().addUserEcho(SID, "run checks");
		const [echo] = live().pendingUserEchoes;
		const submittedAt = Date.parse(echo.ts);
		const old = {
			...userItem("earlier-user", "run checks"),
			userSubmittedAt: submittedAt - 1000,
			ts: new Date(submittedAt + 1000).toISOString(), // added late after a queue drain
		};
		useLive.getState().setItems(SID, [old], 10);
		expect(live().pendingUserEchoes.map((e) => e.id)).toEqual([echo.id]);
		useLive.getState().appendItems(SID, [{ ...old, id: "new-user", userSubmittedAt: submittedAt }], 20);
		expect(live().pendingUserEchoes).toEqual([]);
		expect(live().items.map((e) => e.id)).toEqual(["earlier-user", "new-user"]);
	});

	it("does not consume a pending image steer just because a later input quotes its caption", () => {
		frame({ type: "agent_start" });
		const prompt = "[Image #1, 120x80: /tmp/input.png] inspect the first page";
		const sent = useLive.getState().addUserEcho(SID, prompt, undefined, true);
		const submittedAt = Date.parse(live().pendingUserEchoes[0].ts);
		const annotation = "[1]\n> inspect the first page\n\nWas the image visible?";
		frame({ type: "message_start", messageId: "quote", message: { role: "user", content: annotation, timestamp: submittedAt + 1 } });
		frame({ type: "message_end", messageId: "quote", message: { role: "user", content: annotation, timestamp: submittedAt + 1 } });
		useLive.getState().appendItems(SID, [{ ...userItem("quote", annotation), userSubmittedAt: submittedAt + 1 }], 10);
		expect(live().pendingUserEchoes).toMatchObject([{ id: sent, held: true }]);
		expect(live().pendingUserEchoes[0].delivered).toBeUndefined();

		useLive.getState().appendItems(SID, [{ ...userItem("image", prompt), userSubmittedAt: submittedAt }], 20);
		expect(live().pendingUserEchoes).toEqual([]);
	});

	it.each(["history first", "live first", "history between live boundaries"])(
		"confirms two identical sends exactly once when %s",
		(order) => {
			frame({ type: "agent_start" });
			useLive.getState().addUserEcho(SID, "run checks");
			useLive.getState().addUserEcho(SID, "run checks");
			const [first, second] = live().pendingUserEchoes;
			const firstAt = Date.parse(first.ts);
			const secondAt = Math.max(Date.parse(second.ts), firstAt + 1);
			const boundary = (type: string, messageId: string, timestamp: number) =>
				frame({ type, messageId, message: { role: "user", content: "run checks", timestamp } });
			const history = (id: string, userSubmittedAt: number) =>
				({ ...userItem(id, "run checks"), userSubmittedAt });
			const firstCommitted = history("first", firstAt);
			if (order === "history first") useLive.getState().appendItems(SID, [firstCommitted, firstCommitted], 10);
			boundary("message_start", "first-wire", firstAt);
			if (order === "history between live boundaries") useLive.getState().appendItems(SID, [firstCommitted], 10);
			boundary("message_end", "first-wire", firstAt);
			if (order === "live first") useLive.getState().appendItems(SID, [firstCommitted], 10);
			expect(live().pendingUserEchoes.map((e) => [e.id, !!e.delivered])).toEqual([[second.id, false]]);

			boundary("message_start", "second-wire", secondAt);
			boundary("message_end", "second-wire", secondAt);
			expect(live().pendingUserEchoes[0]).toMatchObject({ id: second.id, deliveredAt: secondAt });
			useLive.getState().setItems(SID, [firstCommitted, history("second", secondAt)], 20);
			expect(live().pendingUserEchoes).toEqual([]);
			expect(live().items.map((e) => e.id)).toEqual(["first", "second"]);
		},
	);

	it("acknowledges an identical steer before the older follow-up that remains queued", () => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "run checks");
		useLive.getState().addUserEcho(SID, "run checks", undefined, true);
		const [followUp, steer] = live().pendingUserEchoes;
		const submittedAt = Date.parse(steer.ts);
		frame({ type: "queue_update", steering: [], followUp: ["run checks"] });
		frame({ type: "message_start", messageId: "steer-wire", message: { role: "user", content: "run checks", timestamp: submittedAt } });
		expect(live().pendingUserEchoes.map((e) => [e.id, !!e.delivered])).toEqual([[followUp.id, false], [steer.id, true]]);
		useLive.getState().appendItems(SID, [{ ...userItem("steer", "run checks"), userSubmittedAt: submittedAt }], 20);
		expect(live().pendingUserEchoes.map((e) => e.id)).toEqual([followUp.id]);
	});

	it("message_update for a user role never lands in streamingMessage", () => {
		frame({
			type: "message_update",
			message: {
				role: "user",
				content: [{ type: "text", text: "hi" }],
			},
		});
		expect(live().streamingMessage).toBeNull();
		frame({
			type: "message_update",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
			},
		});
		expect(live().streamingMessage?.role).toBe("assistant");
	});

	it("message_end without a tracked stream is a no-op", () => {
		frame({ type: "message_end" });
		expect(live().streamingMessage).toBeNull();
	});
});

describe("live reducer — command_output / config_update / session_info_update", () => {
	it("command_output becomes an ephemeral entry tagged with the sent command", () => {
		useLive.getState().noteCommandSent(SID, "context");
		frame({ type: "command_output", text: "上下文占用 42%" });
		expect(live().commandOutputs).toHaveLength(1);
		expect(live().commandOutputs[0].command).toBe("context");
		expect(live().commandOutputs[0].kind).toBe("omp");
		expect(live().commandOutputs[0].text).toContain("42%");
	});

	it("command_output without a known command stays anonymous; blank is dropped", () => {
		frame({ type: "command_output", text: "   " });
		frame({ type: "command_output", text: "plain" });
		expect(live().commandOutputs).toHaveLength(1);
		expect(live().commandOutputs[0].command).toBeUndefined();
	});

	it("config_update refreshes model and thinkingLevel on state", () => {
		frame({
			type: "response",
			command: "get_state",
			success: true,
			data: { sessionId: SID, model: "a/one", thinkingLevel: "low" },
		});
		frame({
			type: "config_update",
			model: "b/two",
			thinkingLevel: "high",
		});
		expect(live().state?.model).toBe("b/two");
		expect(live().state?.thinkingLevel).toBe("high");
	});

	it("session_info_update refreshes sessionName on state", () => {
		frame({
			type: "response",
			command: "get_state",
			success: true,
			data: { sessionId: SID, sessionName: "old" },
		});
		frame({ type: "session_info_update", title: "新名字", sessionId: SID });
		expect(live().state?.sessionName).toBe("新名字");
	});

	it("prompt_result error is surfaced as an output for a pending command", () => {
		useLive.getState().noteCommandSent(SID, "compact");
		frame({
			type: "prompt_result",
			agentInvoked: false,
			status: "error",
			error: "压缩失败",
		});
		expect(live().pendingCommand).toBeNull();
		expect(live().commandOutputs).toHaveLength(1);
		expect(live().commandOutputs[0].text).toBe("压缩失败");
	});

	it("prompt_result clears the pending command on success", () => {
		useLive.getState().noteCommandSent(SID, "retry");
		frame({ type: "prompt_result", agentInvoked: true, status: "completed" });
		expect(live().pendingCommand).toBeNull();
		expect(live().commandOutputs).toHaveLength(0);
	});

	it("prompt response clears pending command for handled slash commands (agentInvoked: false)", () => {
		useLive.getState().noteCommandSent(SID, "context");
		frame({
			type: "response",
			command: "prompt",
			success: true,
			data: { agentInvoked: false },
		});
		expect(live().pendingCommand).toBeNull();
	});

	it("prompt response surfaces error and clears pending command on failure", () => {
		useLive.getState().noteCommandSent(SID, "model");
		frame({
			type: "response",
			command: "prompt",
			success: false,
			error: "未知模型",
		});
		expect(live().pendingCommand).toBeNull();
		expect(live().commandOutputs).toHaveLength(1);
		expect(live().commandOutputs[0].command).toBe("model");
		expect(live().commandOutputs[0].text).toBe("未知模型");
	});

	it("addCommandOutput appends app entries; dismissCommandOutput removes", () => {
		useLive.getState().addCommandOutput(SID, "status", "模型: x");
		const id = live().commandOutputs[0].id;
		expect(live().commandOutputs[0].kind).toBe("app");
		expect(live().commandOutputs[0].command).toBe("status");
		useLive.getState().dismissCommandOutput(SID, id);
		expect(live().commandOutputs).toHaveLength(0);
	});

	it("commands normalize input.hint into hint", () => {
		frame({
			type: "available_commands_update",
			commands: [
				{
					name: "translator",
					description: "翻译",
					input: { hint: "<文本>" },
					source: "file",
				},
			],
		});
		const c = live().commands[0];
		expect(c.hint).toBe("<文本>");
		expect(c.input?.hint).toBe("<文本>");
		expect(c.source).toBe("file");
	});

	it("shares repeated catalogs without leaking project-specific commands into other sessions", () => {
		const commands = Array.from({ length: 100 }, (_, i) => ({
			name: `skill:${i}`, aliases: [`alias-${i}`], input: { hint: "args" },
			subcommands: [{ name: "go", usage: "global" }],
		}));
		frame({ type: "available_commands_update", commands });
		const original = live().commands;
		for (let i = 0; i < 100; i++) {
			useLive.getState().reduceFrame({ sessionId: `project-${i}`, frame: {
				type: "response", command: "get_available_commands", success: true, data: { commands: structuredClone(commands) },
			} });
		}
		const catalogs = new Set(Object.values(useLive.getState().sessions).map((session) => session.commands));
		expect(catalogs.size).toBe(1);
		commands[10].subcommands[0].usage = "local";
		commands[20].aliases[0] = "local-alias";
		commands[30].input.hint = "other args";
		frame({ type: "available_commands_update", commands });
		expect(live().commands[10].subcommands?.[0].usage).toBe("local");
		expect(live().commands[20].aliases).toEqual(["local-alias"]);
		expect(live().commands[30].hint).toBe("other args");
		expect(original[10].subcommands?.[0].usage).toBe("global");
		expect(original[20].aliases).toEqual(["alias-20"]);
		expect(original[30].hint).toBe("args");
	});

	it("get_available_commands response normalizes and keeps old list when empty", () => {
		frame({
			type: "available_commands_update",
			commands: [{ name: "compact" }],
		});
		frame({
			type: "response",
			command: "get_available_commands",
			success: true,
			data: { commands: [] },
		});
		expect(live().commands.map((c) => c.name)).toEqual(["compact"]);
	});
});

describe("makeUserEcho images", () => {
	it("parses image paths from text and keeps passed attachments without duplicates", () => {
		const item = makeUserEcho(
			"look [图片: /tmp/a.png] and ![x](/tmp/b.jpg) [Image #3]",
			[{ id: "given", path: "/tmp/a.png", marker: "[图片: /tmp/a.png]" }],
		);
		expect(item.images?.map((i) => i.path)).toEqual(["/tmp/a.png", "/tmp/b.jpg", null]);
		expect(item.images?.[0].id).toBe("given");
		expect(item.images?.[2].marker).toBe("[Image #3]");
	});

	it("omits images when the text has none", () => {
		expect(makeUserEcho("plain").images).toBeUndefined();
	});

	it("addUserEcho forwards attachments to the pending echo", () => {
		useLive.getState().addUserEcho("img-s", "hi", [{ id: "p", path: "/tmp/c.png" }]);
		const echoes = useLive.getState().sessions["img-s"].pendingUserEchoes;
		expect(echoes[echoes.length - 1]?.images).toEqual([{ id: "p", path: "/tmp/c.png" }]);
	});
});

describe("live reducer — queued messages", () => {
	const queued = () => queuedEchoIds(live());

	it("an echo sent while a turn streams is queued until omp delivers it", () => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "follow up", undefined, true);
		const id = live().pendingUserEchoes[0].id;
		expect(queued().has(id)).toBe(true);
		// The user message entering the conversation = sent.
		frame({ type: "message_start", message: { role: "user", content: "follow up" } });
		expect(queued().has(id)).toBe(false);
		expect(live().pendingUserEchoes).toHaveLength(1); // still awaiting transcript confirmation
	});

	it("queue_update keeps an echo queued while omp lists it, array content delivers too", () => {
		useLive.getState().addUserEcho(SID, "later");
		const id = live().pendingUserEchoes[0].id;
		expect(queued().has(id)).toBe(false); // idle send: not queued
		frame({ type: "queue_update", steering: [], followUp: ["later"], liveSteered: 0 });
		expect(queued().has(id)).toBe(true);
		frame({ type: "queue_update", steering: [], followUp: [], liveSteered: 0 });
		expect(queued().has(id)).toBe(false);
	});

	it("get_state.queuedMessages seeds the omp queue", () => {
		frame({
			type: "response",
			command: "get_state",
			success: true,
			data: { isStreaming: true, queuedMessages: { steering: ["a"], followUp: ["b"], liveSteered: 0 } },
		});
		expect(live().ompQueue).toEqual({ steering: ["a"], followUp: ["b"] });
	});

	it("a message sent during compaction is queued until delivered, in send order", () => {
		frame({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		expect(isFlowBusy(live())).toBe(true);
		useLive.getState().addUserEcho(SID, "one");
		useLive.getState().addUserEcho(SID, "two");
		const [a, b] = live().pendingUserEchoes.map((e) => e.id);
		expect([...queued()]).toEqual([a, b]);
		frame({ type: "auto_compaction_end", action: "context-full", result: { tokensBefore: 9000 } });
		expect(isFlowBusy(live())).toBe(false);
		// Still undelivered → still queued; delivery flips them one at a time.
		expect(queued().size).toBe(2);
		frame({
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "one" }] },
		});
		expect([...queued()]).toEqual([b]);
	});

	it("a confirmed transcript item removes the echo entirely", () => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "x y", undefined, true);
		useLive.getState().appendItems(
			SID,
			[
				{
					id: "u9",
					parentId: null,
					ts: "t",
					kind: "user",
					text: "x y",
					thinking: null,
					toolCalls: [],
					toolResult: null,
					usage: null,
					model: null,
					stopReason: null,
					hidden: false,
				},
			],
			5,
		);
		expect(live().pendingUserEchoes).toHaveLength(0);
		expect(queued().size).toBe(0);
	});
});

describe("live reducer — compaction / handoff dividers", () => {
	it.each([false, true])("releases automatic compaction after the host leaves (direct replacement=%s)", (replace) => {
		const process = (running: boolean) => useLive.getState().reduceProcess({ sessionId: SID, running, exitCode: null });
		process(true);
		frame({ type: "auto_compaction_start" });
		frame({ type: "response", command: "get_state", success: true, data: { isCompacting: true } });
		expect(isFlowBusy(live())).toBe(true);
		process(replace);
		expect(isFlowBusy(live())).toBe(false);
		expect(live().flowNotices).toMatchObject([{ status: "error", detail: expect.any(String) }]);
		if (!replace) process(true);
		frame({ type: "auto_compaction_start" });
		expect(live().flowNotices.map((n) => n.status)).toEqual(["error", "running"]);
	});

	it("auto compaction runs then settles in place with tokens", () => {
		frame({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		expect(live().flowNotices).toMatchObject([{ kind: "compaction", status: "running" }]);
		frame({ type: "auto_compaction_end", action: "context-full", result: { tokensBefore: 123_000 } });
		expect(live().flowNotices).toMatchObject([
			{ kind: "compaction", status: "done", tokensBefore: 123_000 },
		]);
		expect(live().flowNotices[0].endedAt).toBeTypeOf("number");
	});

	it("invalidates pre-compaction usage until omp reports the new active context", () => {
		const getState = (tokens: number) => frame({
			type: "response", command: "get_state", success: true,
			data: { model: { provider: "p", id: "wide", contextWindow: 4_000_000 }, contextUsage: { tokens, contextWindow: 4_000_000 } },
		});
		getState(127_096);
		frame({ type: "auto_compaction_end", aborted: true });
		expect(live().state?.contextUsage).toMatchObject({ tokens: 127_096 });
		// Attaching mid-run may miss the start event entirely.
		frame({ type: "auto_compaction_end", result: { tokensBefore: 127_096 } });
		expect(live().state?.contextUsage).toBeUndefined();
		getState(35_000);
		expect(live().state?.contextUsage).toMatchObject({ tokens: 35_000, contextWindow: 4_000_000 });
	});

	it("drops aborted auto-compactions but keeps actual failures", () => {
		frame({ type: "auto_compaction_start" });
		frame({ type: "response", command: "get_state", success: true, data: { isCompacting: true } });
		frame({ type: "auto_compaction_end", aborted: true });
		expect(live().flowNotices).toEqual([]);
		expect(isFlowBusy(live())).toBe(false);
		frame({ type: "auto_compaction_start" });
		frame({ type: "auto_compaction_end", errorMessage: "provider unavailable" });
		expect(live().flowNotices).toMatchObject([{ status: "error", detail: "provider unavailable" }]);
	});

	it("handoff action, abort, error and skipped end", () => {
		frame({ type: "auto_compaction_start", reason: "x", action: "handoff" });
		frame({ type: "auto_compaction_end", action: "handoff", aborted: true });
		expect(live().flowNotices).toMatchObject([{ kind: "handoff", status: "error" }]);
		frame({ type: "auto_compaction_start", reason: "x", action: "context-full" });
		frame({ type: "auto_compaction_end", action: "context-full", skipped: true });
		expect(live().flowNotices).toHaveLength(1);
	});

	it("is anchored after the last transcript item and a second start while running is ignored", () => {
		useLive.getState().appendItems(
			SID,
			[
				{
					id: "i1",
					parentId: null,
					ts: "t",
					kind: "assistant",
					text: "a",
					thinking: null,
					toolCalls: [],
					toolResult: null,
					usage: null,
					model: null,
					stopReason: null,
					hidden: false,
				},
			],
			1,
		);
		const id = useLive.getState().beginFlowNotice(SID, "compaction");
		frame({ type: "auto_compaction_start", reason: "x", action: "context-full" });
		expect(live().flowNotices).toHaveLength(1);
		expect(live().flowNotices[0]).toMatchObject({ id, anchorId: "i1" });
	});
});

describe("live retention", () => {
	it("finished subagents shed bulky task, assignment, output, recentTools and nested payloads while preserving DI-12 summary fields", () => {
		const progress = {
			index: 0,
			id: "sa1",
			agent: "explore",
			status: "running",
			task: "Inspect the entire repository in detail\n" + "x".repeat(4000),
			assignment: "huge assignment body " + "y".repeat(4000),
			recentTools: Array.from({ length: 20 }, (_, i) => ({ tool: `t${i}`, args: { big: "x" } })),
			recentOutput: ["a", "b"],
			toolCount: 20,
			requests: 3,
			tokens: 1500,
			cost: 0.04,
			durationMs: 4200,
			resolvedModel: "anthropic/claude-sonnet-4",
			currentTool: "bash",
			currentToolArgs: { big: "y" },
			inflightTaskDetails: { projectAgentsDir: null, results: [], totalDurationMs: 10 },
			output: "huge final output that should not stay in live store",
		};
		frame({
			type: "subagent_progress",
			payload: {
				index: 0,
				agent: "explore",
				task: progress.task,
				assignment: progress.assignment,
				sessionFile: "/tmp/sub/sa1.jsonl",
				parentToolCallId: "call_1",
				progress,
			},
		});
		expect(live().subagents.sa1.progress?.recentOutput).toEqual(["a", "b"]);
		frame({
			type: "subagent_lifecycle",
			payload: { id: "sa1", agent: "explore", status: "completed", index: 0 },
		});
		const sa = live().subagents.sa1;
		const p = sa.progress;
		expect(sa.status).toBe("completed");
		expect(sa.label).toBe("Inspect the entire repository in detail");
		expect(sa.sessionFile).toBe("/tmp/sub/sa1.jsonl");
		expect(sa.parentToolCallId).toBe("call_1");
		expect(sa.task).toBeUndefined();
		expect(sa.assignment).toBeUndefined();
		expect(p?.toolCount).toBe(20);
		expect(p?.requests).toBe(3);
		expect(p?.tokens).toBe(1500);
		expect(p?.cost).toBe(0.04);
		expect(p?.durationMs).toBe(4200);
		expect(p?.resolvedModel).toBe("anthropic/claude-sonnet-4");
		expect(p?.task).toBe("");
		expect(p?.recentOutput).toEqual([]);
		expect(p?.recentTools).toEqual([]);
		expect(p?.currentTool).toBeUndefined();
		expect(p?.currentToolArgs).toBeUndefined();
		expect(p?.inflightTaskDetails).toBeUndefined();
		expect((p as unknown as Record<string, unknown>)?.output).toBeUndefined();
	});

	it("pruneRemovedSessions drops only the removed sessions", () => {
		useLive.getState().reduceFrame({ sessionId: "a", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: "b", frame: { type: "agent_start" } });
		useLive.getState().reduceFrame({ sessionId: "c", frame: { type: "agent_start" } });
		pruneRemovedSessions(["a", "c", "unknown"]);
		expect(Object.keys(useLive.getState().sessions)).toEqual(["b"]);
	});

	it("prunes queued and side-chat drafts only for sessions still missing after the catalog grace period", () => {
		vi.useFakeTimers();
		const before = useSessions.getState().sessions;
		const store = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k),
		});
		try {
			const view = useSideChatView.getState();
			const composer = useComposer.getState();
			const gone = view.openBlankTab("gone");
			const kept = view.openBlankTab("kept");
			composer.setSideChatDraft(gone, "discard with parent");
			composer.addImage(gone, "/tmp/test.png");
			composer.setSideChatDraft(kept, "survive catalog rebuild");
			for (const id of ["gone", "kept"]) {
				const closed = view.openBlankTab(id);
				composer.addFile(closed, `/tmp/${id}.txt`);
				view.closeTab(id, closed);
				useHeldQueue.getState().push(id, `queued ${id}`);
			}
			useSessions.setState({ sessions: {} });
			pruneRemovedSessions(["gone", "kept"]);
			vi.advanceTimersByTime(29_999);
			expect(useSideChatView.getState().openTabs.gone).toEqual([gone]);
			expect(store.has("ompws-held:gone")).toBe(true);
			useSessions.setState({ sessions: { kept: { sessionId: "kept" } as never } });
			vi.advanceTimersByTime(1);
			expect(useHeldQueue.getState().queues.gone).toBeUndefined();
			expect(store.has("ompws-held:gone")).toBe(false);
			expect(useHeldQueue.getState().queues.kept[0].text).toBe("queued kept");
			expect(store.has("ompws-held:kept")).toBe(true);
			expect(useSideChatView.getState().openTabs.gone).toBeUndefined();
			expect(useSideChatView.getState().openTabs.kept).toEqual([kept]);
			expect(useSideChatView.getState().closedDrafts.gone).toBeUndefined();
			expect(useSideChatView.getState().closedDrafts.kept[0].files[0].path).toBe("/tmp/kept.txt");
			expect(useComposer.getState().sideChatDrafts[gone]).toBeUndefined();
			expect(useComposer.getState().images[gone]).toBeUndefined();
			expect(useComposer.getState().sideChatDrafts[kept]).toBe("survive catalog rebuild");
		} finally {
			useSessions.setState({ sessions: before });
			useHeldQueue.getState().pruneSessions(["gone", "kept"]);
			useSideChatView.getState().pruneSessions(["gone", "kept"]);
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});

describe("live reducer — echo reconcile, stop and skill prompts", () => {
	const userItem = (id: string, text: string) =>
		({
			id,
			parentId: null,
			ts: "t",
			kind: "user",
			text,
			thinking: null,
			toolCalls: [],
			toolResult: null,
			usage: null,
			model: null,
			stopReason: null,
			hidden: false,
		}) as never;

	it("reconcile prefers the exact echo over an earlier substring echo", () => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "通过", undefined, true);
		useLive.getState().addUserEcho(SID, "我们要核对一下事实信息: 通过", undefined, true);
		const [stale, full] = live().pendingUserEchoes.map((e) => e.id);
		useLive.getState().appendItems(SID, [userItem("u1", "我们要核对一下事实信息: 通过")], 1);
		expect(live().pendingUserEchoes.map((e) => e.id)).toEqual([stale]);
		expect(live().pendingUserEchoes.map((e) => e.id)).not.toContain(full);
	});

	it("a held echo omp no longer lists is dropped and restored to the draft on aborted agent_end", () => {
		useComposer.setState({ drafts: {} });
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "steer me", undefined, true);
		useLive.getState().addUserEcho(SID, "still queued", undefined, true);
		frame({ type: "queue_update", steering: ["still queued"], followUp: [], liveSteered: 0 });
		frame({
			type: "agent_end",
			isTerminal: true,
			messages: [{ role: "assistant", stopReason: "aborted" }],
		});
		expect(live().pendingUserEchoes.map((e) => e.text)).toEqual(["still queued"]);
		expect(useComposer.getState().drafts[SID]).toBe("steer me");
	});

	it("a normal agent_end keeps held echoes", () => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "later", undefined, true);
		frame({
			type: "agent_end",
			isTerminal: true,
			messages: [{ role: "assistant", stopReason: "stop" }],
		});
		expect(live().pendingUserEchoes).toHaveLength(1);
	});

	it("a custom skill-prompt message marks the held echo delivered", () => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "/skill:grill-me check facts", undefined, true);
		const id = live().pendingUserEchoes[0].id;
		expect(queuedEchoIds(live()).has(id)).toBe(true);
		frame({
			type: "message_start",
			message: {
				role: "custom",
				customType: "skill-prompt",
				content: "skill body",
				details: { prompt: "/skill:grill-me check facts" },
			},
		});
		expect(queuedEchoIds(live()).has(id)).toBe(false);
	});
});

describe("live reducer — retry event sequence", () => {
	it("tracks failed request and retry notices across auto-retry cycle", () => {
		frame({ type: "turn_start" });
		frame({
			type: "message_update",
			message: {
				role: "assistant",
				id: "msg-err",
				content: [{ type: "thinking", text: "connecting..." }],
			},
		});
		frame({
			type: "message_end",
			message: {
				role: "assistant",
				id: "msg-err",
				stopReason: "error",
				errorMessage: "ECONNRESET",
				content: [{ type: "thinking", text: "connecting..." }],
			},
		});
		expect(live().liveRequests).toHaveLength(1);
		expect(live().liveRequests[0].stat.error).toBe("ECONNRESET");
		expect(live().liveRequests[0].parts).toHaveLength(1);
		expect(live().liveRequests[0].parts[0].kind).toBe("thinking");

		frame({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 1000,
			errorMessage: "ECONNRESET",
		});
		expect(live().retryNotices).toHaveLength(1);
		expect(live().retryNotices?.[0].text).toContain("自动重试");

		frame({
			type: "auto_retry_end",
			attempt: 1,
			success: true,
		});
		expect(live().retryNotices).toEqual([]);
		expect(live().retryHistory?.[0].notices.some((notice) => notice.tone === "ok")).toBe(true);

		frame({
			type: "message_end",
			message: {
				role: "assistant",
				id: "msg-ok",
				stopReason: "stop",
				content: [{ type: "text", text: "success" }],
			},
		});
		expect(live().liveRequests).toHaveLength(2);
		expect(live().liveRequests[1].stat.error).toBeNull();

		// Finishing the turn must not archive the recovered episode a second time.
		frame({ type: "agent_end", isTerminal: true });
		expect(live().retryNotices).toEqual([]);
		expect(live().retryHistory).toHaveLength(1);
	});

	it("keeps a later retry failure visible in its own finished episode", () => {
		frame({ type: "turn_start" });
		frame({ type: "auto_retry_start", attempt: 1, errorMessage: "old network failure" });
		frame({ type: "auto_retry_end", attempt: 1, success: true });
		frame({ type: "auto_retry_start", attempt: 1, errorMessage: "new network failure" });
		frame({ type: "auto_retry_end", attempt: 1, success: false, finalError: "new network failure" });
		expect(live().retryNotices).toEqual([]);
		expect(live().retryHistory).toHaveLength(2);
		expect(live().retryHistory?.[0].notices.some((notice) => notice.text.includes("old network failure"))).toBe(true);
		expect(live().retryHistory?.[1].notices.some((notice) => notice.tone === "error" && notice.text.includes("new network failure"))).toBe(true);
		expect(live().retryHistory?.[1].notices.some((notice) => notice.text.includes("old network failure"))).toBe(false);
	});
});

describe("structured narration", () => {
	it("keeps completed content in order without counting narration as reasoning", () => {
		frame({ type: "agent_start" });
		const content = [
			{ type: "thinking", thinking: "spoken update", narration: true },
			{ type: "toolCall", id: "c", name: "read", arguments: {} },
			{ type: "text", text: "another update", narration: true },
			{ type: "thinking", thinking: "private reasoning" },
			{ type: "text", text: "answer" },
		];
		frame({ type: "message_update", timestamp: 100, message: { role: "assistant", content: content.slice(0, 1) } });
		expect(live().thinkingStartedAt).toBeNull();
		frame({ type: "message_end", message: { role: "assistant", content } });
		expect(live().liveRequests[0].parts).toEqual([
			{ kind: "narration", text: "spoken update" },
			{ kind: "tool", id: "c" },
			{ kind: "narration", text: "another update" },
			{ kind: "thinking", text: "private reasoning", durationMs: undefined },
			{ kind: "text", text: "answer" },
		]);
	});
});

describe("live reducer — independent message and prompt boundaries", () => {
	it.each(["custom", "toolResult", "system"])("an injected %s end does not erase the surrounding reply", (role) => {
		const reply = { role: "assistant", content: [{ type: "text", text: "still answering" }] };
		frame({ type: "agent_start" });
		frame({ type: "message_update", messageId: "reply", message: reply });
		frame({ type: "message_end", messageId: "injected", message: { role, content: "notification" } });
		expect(live().streamingMessage).toEqual(reply);
		expect(live().liveRequests).toEqual([]);
		frame({ type: "message_end", messageId: "reply", message: reply });
		expect(live().liveRequests[0].parts).toContainEqual({ kind: "text", text: "still answering" });
	});

	it.each([
		{ type: "prompt_result", agentInvoked: false, status: "completed", sessionSettled: false },
		{ type: "prompt_result", agentInvoked: false, status: "error", error: "command failed" },
		{ type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: false },
		{ type: "response", command: "prompt", success: false, error: "input hook rejected" },
	])("a separate prompt outcome preserves the current run: $type $status", (outcome) => {
		frame({ type: "agent_start" });
		const reply = { role: "assistant", content: [{ type: "text", text: "current answer" }] };
		frame({ type: "message_update", message: reply });
		frame({ type: "tool_execution_start", toolCallId: "active", toolName: "read" });
		useLive.getState().noteCommandSent(SID, "custom");
		frame(outcome);
		expect(live().streaming).toBe(true);
		expect(live().streamingMessage).toEqual(reply);
		expect(live().tools.active.status).toBe("running");
		frame({ type: "agent_end", isTerminal: true });
		expect(live().streaming).toBe(false);
	});

	it.each([true, false])("one input start/end delivers one of two equal queued messages (id=%s)", (withId) => {
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "continue", undefined, true);
		useLive.getState().addUserEcho(SID, "continue", undefined, true);
		const [first, second] = live().pendingUserEchoes.map((echo) => echo.id);
		const input = { ...(withId ? { messageId: "input-1" } : {}), message: { role: "user", content: "continue" } };
		frame({ type: "message_start", ...input });
		frame({ type: "message_end", ...input });
		expect([...queuedEchoIds(live())]).toEqual([second]);
		frame({ type: "queue_update", steering: [], followUp: ["continue"] });
		expect([...queuedEchoIds(live())]).toEqual([second]);
		frame({ type: "queue_update", steering: [], followUp: [] });
		expect(live().pendingUserEchoes.find((echo) => echo.id === first)?.delivered).toBe(true);
		// The next input can still deliver the other copy when its start was missed.
		frame({ type: "message_end", messageId: "input-2", message: input.message });
		expect([...queuedEchoIds(live())]).toEqual([]);
	});

	it("a completed local-only command retains its bubble without waiting for a transcript row", () => {
		useLive.getState().addUserEcho(SID, "/custom hello");
		useLive.getState().noteCommandSent(SID, "custom");
		frame({ type: "prompt_result", agentInvoked: false, status: "completed" });
		expect(live().pendingUserEchoes).toEqual([]);
		expect(live().localEchoes?.map((echo) => echo.text)).toEqual(["/custom hello"]);
	});

	it("an already-delivered duplicate cannot steal the queued copy's slot during abort", () => {
		useComposer.setState({ drafts: {} });
		frame({ type: "agent_start" });
		useLive.getState().addUserEcho(SID, "repeat", undefined, true);
		useLive.getState().addUserEcho(SID, "repeat", undefined, true);
		const ids = live().pendingUserEchoes.map((echo) => echo.id);
		frame({ type: "message_start", messageId: "input-a", message: { role: "user", content: "repeat" } });
		frame({ type: "message_end", messageId: "input-a", message: { role: "user", content: "repeat" } });
		frame({ type: "queue_update", steering: [], followUp: ["repeat"] });
		frame({ type: "agent_end", isTerminal: true, aborted: true });
		expect(live().pendingUserEchoes.map((echo) => echo.id)).toEqual(ids);
		expect(useComposer.getState().drafts[SID]).toBeUndefined();
	});

	it("an idle prompt already delivered cannot be requeued by a later equal follow-up", () => {
		const sent = useLive.getState().addUserEcho(SID, "repeat");
		frame({ type: "agent_start" });
		frame({ type: "message_start", messageId: "ordinary", message: { role: "user", content: "repeat" } });
		frame({ type: "message_end", messageId: "ordinary", message: { role: "user", content: "repeat" } });
		const queued = useLive.getState().addUserEcho(SID, "repeat");
		frame({ type: "queue_update", steering: [], followUp: ["repeat"] });
		expect([...queuedEchoIds(live())]).toEqual([queued]);
		expect(queuedEchoIds(live()).has(sent!)).toBe(false);
	});
});

describe("live reducer — no-op identity preservation and normalized streaming cache", () => {
	it("returns the exact same sessions map and notifies zero subscribers on no-op frames", () => {
		frame({ type: "agent_start" });
		const sessionsBefore = useLive.getState().sessions;
		const listener = vi.fn();
		const unsub = useLive.subscribe(listener);
		try {
			// Unrecognized frame type
			frame({ type: "noop_heartbeat" });
			// Ignored user-role message_update
			frame({ type: "message_update", message: { role: "user", content: [{ type: "text", text: "ignored" }] } });
			expect(useLive.getState().sessions).toBe(sessionsBefore);
			expect(listener).not.toHaveBeenCalled();

			// Settled turn ignores late frames without cloning the sessions map.
			frame({ type: "agent_end", isTerminal: true });
			const settledSessions = useLive.getState().sessions;
			listener.mockClear();
			frame({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "late" }] } });
			expect(useLive.getState().sessions).toBe(settledSessions);
			expect(listener).not.toHaveBeenCalled();
		} finally {
			unsub();
		}
	});

	it("caches normalized think content per streamingMessage snapshot", () => {
		frame({ type: "agent_start" });
		const msg = {
			role: "assistant",
			content: [{ type: "text", text: "<think>plan</think>answer" }],
		};
		frame({ type: "message_update", message: msg });
		const stored = live().streamingMessage;
		const first = normalizedStreamingContent(stored);
		const second = normalizedStreamingContent(stored);
		expect(first).toBe(second);
		expect(first).toEqual([
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "answer" },
		]);
	});

	it("updates fastModeEnabled and fastModeActive on set_fast_mode response", () => {
		frame({ type: "response", command: "get_state", success: true, data: { fastModeEnabled: false, fastModeActive: false } });
		frame({ type: "response", command: "set_fast_mode", success: true, data: { enabled: true, active: true } });
		expect(live().state?.fastModeEnabled).toBe(true);
		expect(live().state?.fastModeActive).toBe(true);

		const sessionsBefore = useLive.getState().sessions;
		frame({ type: "response", command: "set_fast_mode", success: true, data: { enabled: true, active: true } });
		expect(useLive.getState().sessions).toBe(sessionsBefore);
	});
});

describe("collectUserImages", () => {
	it("binds legacy unnumbered annotation markers to unclaimed persisted blob slots without duplicating", () => {
		const images = [
			{ id: "img-1", path: "/blobs/one.webp", marker: "[图片 #1]" },
			{ id: "img-2", path: "/blobs/two.webp", marker: "[图片 #2]" },
		];
		const text = "[1]\n> q\n批注：[图片: /vecway/images/a.png] [图片: /vecway/images/b.png]";
		const collected = collectUserImages(text, images);
		expect(collected).toHaveLength(2);
		expect(collected[0]).toMatchObject({ path: "/blobs/one.webp", marker: "[图片: /vecway/images/a.png]" });
		expect(collected[1]).toMatchObject({ path: "/blobs/two.webp", marker: "[图片: /vecway/images/b.png]" });
	});

	it("keeps reserved numbered slots intact when mixed with legacy unnumbered markers", () => {
		const images = [
			{ id: "img-1", path: "/blobs/main.webp", marker: "[图片 #1]" },
			{ id: "img-2", path: "/blobs/ann.webp", marker: "[图片 #2]" },
		];
		const text = "[1]\n> q\n批注：[Image: /vecway/images/ann.png]\n\n[Image #1: /vecway/images/main.png]";
		const collected = collectUserImages(text, images);
		expect(collected).toHaveLength(2);
		expect(collected[0]).toMatchObject({ path: "/blobs/main.webp", marker: "[图片 #1]" });
		expect(collected[1]).toMatchObject({ path: "/blobs/ann.webp", marker: "[Image: /vecway/images/ann.png]" });
	});
});
