// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const subagentTranscript = vi.fn();
const subagentToolDetail = vi.fn();
vi.mock("../../../lib/ipc", async (orig) => ({
	...(await orig<object>()),
	subagentTranscript: (...a: unknown[]) => subagentTranscript(...a),
	subagentToolDetail: (...a: unknown[]) => subagentToolDetail(...a),
}));

import { SubagentSheet } from "./SubagentSheet";
import type { AgentRow } from "./merge";

const row = (id: string): AgentRow =>
	({
		id,
		status: "completed",
		label: id,
		filePath: `/s/parent/${id}.jsonl`,
	}) as unknown as AgentRow;

const transcript = (output: string) => ({
	systemPrompt: null,
	prompt: "p",
	output,
	outputPath: null,
	items: [],
	nextByte: 1,
	reset: false,
});

const advance = (ms: number) => act(async () => {
	await vi.advanceTimersByTimeAsync(ms);
});

function setVisibility(state: DocumentVisibilityState) {
	vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
	act(() => document.dispatchEvent(new Event("visibilitychange")));
}

beforeEach(() => {
	subagentTranscript.mockReset();
	subagentToolDetail.mockReset();
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("SubagentSheet", () => {
	it("explains a quota fallback without confusing the source with the active model", async () => {
		subagentTranscript.mockResolvedValue({
			...transcript(""),
			summary: {
				model: "other/backup", fallbackFrom: "original/primary:high",
				fallbackTrigger: "usage-preflight", status: "completed",
			},
		});
		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("fallback")} onClose={() => {}} />);
		expect(await screen.findByText("额度预检未通过，已从 original/primary:high 切换到备用模型")).toBeTruthy();
		expect(screen.getByText("other/backup")).toBeTruthy();
	});

	it("shows real per-request statistics in the process pane", async () => {
		subagentTranscript.mockResolvedValue({
			...transcript(""),
			items: [{
				id: "request", kind: "assistant", ts: "2026-10-26T22:16:54.000Z",
				text: "answer", toolCalls: [], stopReason: "stop", duration: 4000, ttft: 1000,
				usage: { input: 1200, output: 400, cacheRead: 2400, cacheWrite: 0, totalTokens: 4000, cost: 0 },
			}],
		});
		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("stats")} onClose={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));
		expect(await screen.findByText(/↘1.2K/)).toBeTruthy();
		expect(screen.getByText(/↗400/)).toBeTruthy();
		expect(screen.getByText(/💾2.4K/)).toBeTruthy();
		expect(screen.getByText(/⏱1.0s/)).toBeTruthy();
		expect(screen.getByText(/⚡100.0\/s/)).toBeTruthy();
	});

	it("shows known zero output and missing partial usage independently", async () => {
		subagentTranscript.mockResolvedValue({
			...transcript(""),
			items: [{
				id: "partial", kind: "assistant", ts: "2026-10-26T22:16:54.000Z",
				text: "partial", toolCalls: [], stopReason: "stop", duration: 1000, ttft: null,
				usage: { input: null, output: 0, cacheRead: null, cacheWrite: null, totalTokens: null, cost: null },
			}],
		});
		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("partial")} onClose={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));
		expect(await screen.findByText("↗0")).toBeTruthy();
		expect(screen.getByText("↘—")).toBeTruthy();
		expect(screen.getByText("💾—")).toBeTruthy();
		expect(screen.getByText("⚡0.0/s")).toBeTruthy();
	});

	it("drops the previous subagent's output when stepping to one that fails to load", async () => {
		subagentTranscript.mockResolvedValue(transcript("OUTPUT-A"));
		const props = { parentFile: "/s/parent.jsonl", onClose: () => {} };
		const { rerender } = render(<SubagentSheet {...props} row={row("a")} />);
		fireEvent.click(screen.getByRole("button", { name: "输出" }));
		expect(await screen.findByText(/OUTPUT-A/)).toBeTruthy();

		subagentTranscript.mockRejectedValue(new Error("no file yet"));
		rerender(<SubagentSheet {...props} row={row("b")} />);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));
		expect(await screen.findByText(/no file yet/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "输出" }));
		expect(screen.queryByText(/OUTPUT-A/)).toBeNull();
	});

	it("updates stale running row to completed using transcript summary, showing duration and completion time", async () => {
		const runningRow = {
			...row("ios-draft"),
			status: "running" as const,
			durationMs: 22000, // Stale 22s
			cost: 0, // Zero cost placeholder
		};
		subagentTranscript.mockResolvedValueOnce({
			...transcript("DONE"),
			summary: {
				id: "ios-draft",
				status: "completed",
				startedAt: "2026-10-26T22:15:34.000Z",
				endedAt: "2026-10-26T22:16:54.000Z", // 80s later
				toolCallCount: 42,
				requestCount: 5,
				tokens: 252000,
				cost: 0.045,
				filePath: "/s/parent/ios-draft.jsonl",
			},
		});
		render(<SubagentSheet parentFile="/s/parent.jsonl" row={runningRow} onClose={() => {}} />);

		// Should reflect completed status and 80s (1分20秒) in header chip and overview card
		const durationEls = await screen.findAllByText(/1分20秒/);
		expect(durationEls.length).toBeGreaterThanOrEqual(1);
		expect(screen.getAllByText(/已完成/).length).toBeGreaterThanOrEqual(1);
		expect(screen.queryByText(/22秒/)).toBeNull();
		// Should show timing card and "工具调用" label in execution stats card
		expect(screen.getByText("运行时间")).toBeTruthy();
		expect(screen.getByText("工具调用")).toBeTruthy();
		expect(screen.getByText("42")).toBeTruthy();
		// Should show non-zero cost formatted, not $0.00
		expect(screen.getByText("$0.045")).toBeTruthy();
	});

	it("shows a recorded zero cost without inventing a duration", async () => {
		const pendingRow = {
			...row("zero-cost"),
			status: "pending" as const,
			durationMs: 0,
			cost: 0,
		};
		subagentTranscript.mockResolvedValueOnce({
			...transcript(""),
			summary: {
				id: "zero-cost",
				status: "pending",
				cost: 0,
				filePath: "/s/parent/zero-cost.jsonl",
			},
		});
		render(<SubagentSheet parentFile="/s/parent.jsonl" row={pendingRow} onClose={() => {}} />);

		expect(await screen.findByText("$0.000")).toBeTruthy();
		expect(screen.queryByText("0秒")).toBeNull();
		expect(screen.queryByText("运行时间")).toBeNull();
	});

	it("overview shows failure reason, solution space and shared context from the row alone", async () => {
		subagentTranscript.mockRejectedValueOnce(new Error("n/a"));
		const r = {
			...row("x"),
			status: "failed" as const,
			error: "sourceSession: must NOT have additional properties",
			solutionSpace: "SOLSPACE-TEXT",
			sharedContext: "CTX-TEXT",
		};
		render(<SubagentSheet parentFile="/s/parent.jsonl" onClose={() => {}} row={r} />);
		expect(screen.getByText(/must NOT have additional properties/)).toBeTruthy();
		expect(screen.getByText("SOLSPACE-TEXT")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /共享上下文/ }));
		expect(screen.getByText("CTX-TEXT")).toBeTruthy();
	});

	it("loads a disk-only failure using the matched transcript id, without discarding partial output", async () => {
		const reason = "400 invalid_prompt";
		subagentTranscript.mockResolvedValue({
			...transcript("partial output"), summary: { status: "failed" }, failureReason: reason,
			items: [{
				kind: "assistant", id: "a", text: "partial reply", stopReason: "error",
				errorMessage: `${reason}\nraw-http-request=/private/logs/request.json`,
			}],
		});
		render(<SubagentSheet row={{ ...row("Explore"), transcriptId: "0-Explore" }} onClose={() => {}} />);
		expect((await screen.findByRole("alert")).textContent).toContain(reason);
		expect(subagentTranscript).toHaveBeenCalledWith("/s/parent.jsonl", "0-Explore", 0, {
			includeItems: false, includeOutput: false, includeSystemPrompt: false,
		});
		fireEvent.click(screen.getByRole("button", { name: "过程" }));
		expect(await screen.findByText("partial reply")).toBeTruthy();
		expect(screen.getByText(reason)).toBeTruthy();
		expect(screen.queryByText(/private\/logs/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "输出" }));
		expect(await screen.findByText("partial output")).toBeTruthy();
	});

	it("reopens a failed run in an already open sheet and drops the stale error", async () => {
		vi.useFakeTimers();
		const endedAt = "2026-01-01T00:00:05Z";
		const failed = { ...row("retry"), status: "failed" as const, endedAt };
		const first = { ...transcript(""), summary: { status: "failed", endedAt }, failureReason: "bad prompt" };
		subagentTranscript.mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockResolvedValue({
			...transcript("ok"), summary: { status: "completed", endedAt: "2026-01-01T00:01:05Z" },
		});
		const { rerender } = render(<SubagentSheet row={failed} onClose={() => {}} />);
		await advance(0);
		expect(screen.getByText("bad prompt")).toBeTruthy();
		const running = { ...failed, status: "running" as const, lastUpdate: Date.parse(endedAt) + 1000 };
		rerender(<SubagentSheet row={running} onClose={() => {}} />);
		await advance(0);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getAllByText(/运行中/).length).toBeGreaterThan(0);
		await advance(1500);
		expect(screen.getAllByText(/已完成/).length).toBeGreaterThan(0);
	});

	it("explicit context prop is used when passed (stream entry point)", async () => {
		subagentTranscript.mockRejectedValueOnce(new Error("n/a"));
		render(<SubagentSheet parentFile="/s/parent.jsonl" onClose={() => {}} row={row("y")} context="PROP-CTX" />);
		fireEvent.click(screen.getByRole("button", { name: /共享上下文/ }));
		expect(screen.getByText("PROP-CTX")).toBeTruthy();
	});

	it("shows active multi-segment total duration and individual run segments in overview", async () => {
		const s1 = new Date(2026, 10, 19, 20, 16, 12);
		const e1 = new Date(2026, 10, 19, 20, 31, 32); // 15m20s
		const s2 = new Date(2026, 10, 19, 20, 34, 22);
		const e2 = new Date(2026, 10, 19, 20, 38, 37); // 4m15s
		const segs = [
			{ startedAt: s1.toISOString(), endedAt: e1.toISOString() },
			{ startedAt: s2.toISOString(), endedAt: e2.toISOString() },
		];
		subagentTranscript.mockResolvedValueOnce({
			...transcript("DONE"),
			summary: {
				id: "multi",
				status: "completed",
				startedAt: segs[0].startedAt,
				endedAt: segs[1].endedAt,
				runSegments: segs,
				toolCallCount: 5,
				requestCount: 2,
				tokens: 1000,
				cost: 0.01,
				filePath: "/s/parent/multi.jsonl",
			},
		});
		render(
			<SubagentSheet
				parentFile="/s/parent.jsonl"
				row={{ ...row("multi"), runSegments: segs, startedAt: segs[0].startedAt, endedAt: segs[1].endedAt }}
				onClose={() => {}}
			/>,
		);

		expect((await screen.findAllByText(/19分35秒/)).length).toBeGreaterThanOrEqual(1);
		expect(screen.getByText("运行时间")).toBeTruthy();
		expect(screen.getByText("共 2 段")).toBeTruthy();
		expect(screen.getByText("第 1 段")).toBeTruthy();
		expect(screen.getByText("20:16:12 - 20:31:32 · 15分20秒")).toBeTruthy();
		expect(screen.getByText("第 2 段")).toBeTruthy();
		expect(screen.getByText("20:34:22 - 20:38:37 · 4分15秒")).toBeTruthy();
	});

	it("merges model with thinking level, omits source, and shows ongoing segment when resumed", async () => {
		const s1 = new Date(2026, 10, 19, 20, 16, 12);
		const e1 = new Date(2026, 10, 19, 20, 18, 12);
		const s2 = new Date(2026, 10, 19, 20, 20, 0);
		const segs = [
			{ startedAt: s1.toISOString(), endedAt: e1.toISOString() },
			{ startedAt: s2.toISOString(), endedAt: "" },
		];
		subagentTranscript.mockResolvedValueOnce({
			...transcript(""),
			summary: {
				id: "resumed",
				status: "running",
				model: "openai-codex/gpt-6.2-sol",
				thinkingLevel: "medium",
				startedAt: segs[0].startedAt,
				runSegments: segs,
				toolCallCount: 10,
				requestCount: 2,
				tokens: 1200,
				cost: 0.02,
				filePath: "/s/parent/resumed.jsonl",
			},
		});
		render(
			<SubagentSheet
				parentFile="/s/parent.jsonl"
				row={{
					...row("resumed"),
					status: "running",
					agent: "scout",
					agentSource: "user",
					modelRole: "scout",
					runSegments: segs,
					startedAt: segs[0].startedAt,
				}}
				onClose={() => {}}
			/>,
		);

		expect(await screen.findByText("gpt-6.2-sol (medium)")).toBeTruthy();
		expect(screen.getByText("openai-codex/gpt-6.2-sol · medium")).toBeTruthy();
		expect(screen.getByText("角色: scout")).toBeTruthy();
		expect(screen.queryByText("来源")).toBeNull();
		expect(screen.getByText("工具调用")).toBeTruthy();
		expect(screen.getByText("20:16:12 - 20:18:12 · 2分")).toBeTruthy();
		expect(screen.getByText("20:20:00 - 进行中")).toBeTruthy();
	});

	it("prefers full transcript prompt over truncated row summary and folds systemPrompt into overview", async () => {
		subagentTranscript.mockResolvedValueOnce({
			systemPrompt: "SYS-PROMPT-BODY",
			prompt: "Complete assignment thoroughly: FULL-VERBATIM-PROMPT-TEXT",
			output: "DONE",
			outputPath: null,
			items: [],
			nextByte: 1,
			reset: false,
		});
		render(
			<SubagentSheet
				parentFile="/s/parent.jsonl"
				row={{
					...row("full-prompt"),
					assignment: "TRUNCATED-SUMMARY...",
					task: "TRUNCATED-TASK...",
				}}
				onClose={() => {}}
			/>,
		);

		expect(await screen.findByText("FULL-VERBATIM-PROMPT-TEXT")).toBeTruthy();
		expect(screen.queryByText("TRUNCATED-SUMMARY...")).toBeNull();
		expect(screen.queryByRole("button", { name: "提示词" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /系统提示词/ }));
		expect(screen.getByText("SYS-PROMPT-BODY")).toBeTruthy();
	});

	it("lazily fetches overview, systemPrompt, process, and output without advancing process cursor off-tab", async () => {
		subagentTranscript.mockImplementation(
			async (
				_file: string,
				_id: string,
				fromByte: number,
				opts?: { includeItems?: boolean; includeOutput?: boolean; includeSystemPrompt?: boolean },
			) => ({
				agentId: "lazy-1",
				file: "/s/parent/lazy-1.jsonl",
				summary: {
					id: "lazy-1",
					status: "completed",
					toolCallCount: 1,
					requestCount: 1,
					tokens: 50,
					cost: 0.001,
					filePath: "/s/parent/lazy-1.jsonl",
				},
				prompt: "TASK-PROMPT",
				systemPrompt: opts?.includeSystemPrompt ? "LAZY-SYSTEM-PROMPT" : null,
				output: opts?.includeOutput ? "LAZY-FINAL-OUTPUT" : null,
				outputPath: null,
				items: opts?.includeItems
					? [
						{
							id: "a1",
							kind: "assistant",
							ts: "2026-10-26T22:16:54.000Z",
							text: "PROCESS-BODY",
							toolCalls: [],
						},
					]
					: [],
				nextByte: opts?.includeItems ? 420 : fromByte,
				reset: false,
			}),
		);

		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("lazy-1")} onClose={() => {}} />);

		// 1. Overview tab requests metadata/prompt only (no items, output, or systemPrompt).
		expect(await screen.findByText("TASK-PROMPT")).toBeTruthy();
		expect(subagentTranscript).toHaveBeenCalledTimes(1);
		expect(subagentTranscript).toHaveBeenLastCalledWith("/s/parent.jsonl", "lazy-1", 0, {
			includeItems: false,
			includeOutput: false,
			includeSystemPrompt: false,
		});

		// 2. Expanding system prompt lazily requests `includeSystemPrompt: true` only.
		fireEvent.click(screen.getByRole("button", { name: /系统提示词/ }));
		expect(await screen.findByText("LAZY-SYSTEM-PROMPT")).toBeTruthy();
		expect(subagentTranscript).toHaveBeenLastCalledWith("/s/parent.jsonl", "lazy-1", 0, {
			includeItems: false,
			includeOutput: false,
			includeSystemPrompt: true,
		});

		// 3. Opening output tab lazily requests `includeOutput: true` without advancing process cursor.
		fireEvent.click(screen.getByRole("button", { name: "输出" }));
		expect(await screen.findByText("LAZY-FINAL-OUTPUT")).toBeTruthy();
		expect(subagentTranscript).toHaveBeenLastCalledWith("/s/parent.jsonl", "lazy-1", 0, {
			includeItems: false,
			includeOutput: true,
			includeSystemPrompt: false,
		});

		// 4. Opening process tab requests `includeItems: true` starting from byte 0 (never skipped!).
		fireEvent.click(screen.getByRole("button", { name: "过程" }));
		expect(await screen.findByText("PROCESS-BODY")).toBeTruthy();
		expect(subagentTranscript).toHaveBeenLastCalledWith("/s/parent.jsonl", "lazy-1", 0, {
			includeItems: true,
			includeOutput: false,
			includeSystemPrompt: false,
		});
	});

	it("resumes the process tail at the same byte and still applies a terminal reset after a long hide", async () => {
		vi.useFakeTimers();
		const agent = row("paused-process");
		const live = { ...agent, status: "running" } as const;
		const props = { parentFile: "/s/parent.jsonl", onClose: () => {} };
		const running = { ...transcript(""), summary: { status: "running" }, nextByte: 42 };
		const oldItem = { id: "old", text: "Pre-hide transcript", kind: "assistant", ts: "2026-10-26T22:16:54.000Z" };
		subagentTranscript
			.mockResolvedValueOnce(running)
			.mockResolvedValueOnce({ ...running, items: [oldItem] })
			.mockResolvedValueOnce(running)
			.mockResolvedValueOnce({
				...running,
				summary: { status: "completed" },
				reset: true,
				items: [{ ...oldItem, id: "new", text: "Final replacement transcript" }],
				nextByte: 16,
			});
		const { rerender } = render(<SubagentSheet {...props} row={live} />);
		await advance(0);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));
		await advance(0);
		expect(screen.getByText("Pre-hide transcript")).toBeTruthy();
		expect(subagentTranscript).toHaveBeenCalledTimes(2);

		setVisibility("hidden");
		rerender(<SubagentSheet {...props} row={agent} />);
		await advance(180_000);
		expect(subagentTranscript).toHaveBeenCalledTimes(2);

		setVisibility("visible");
		await advance(0);
		expect(subagentTranscript).toHaveBeenCalledTimes(3);
		const processOptions = { includeItems: true, includeOutput: false, includeSystemPrompt: false };
		expect(subagentTranscript).toHaveBeenLastCalledWith("/s/parent.jsonl", agent.id, 42, processOptions);
		expect(screen.getByText("Pre-hide transcript")).toBeTruthy();

		// The live row has already finished, but the first resumed read was still running.
		await advance(1500);
		expect(subagentTranscript).toHaveBeenCalledTimes(4);
		expect(subagentTranscript).toHaveBeenLastCalledWith("/s/parent.jsonl", agent.id, 42, processOptions);
		expect(screen.getByText("Final replacement transcript")).toBeTruthy();
		expect(screen.queryByText("Pre-hide transcript")).toBeNull();
		setVisibility("hidden");
		setVisibility("visible");
		await advance(3000);
		expect(subagentTranscript).toHaveBeenCalledTimes(4);
	});

	it("replaces a visibility-interrupted request without publishing a stale result", async () => {
		vi.useFakeTimers();
		const stale = { ...transcript("Old output"), prompt: "Stale prompt" };
		let resolveOld!: (value: typeof stale) => void;
		// The ES2021 lib target does not provide Promise.withResolvers.
		const oldRead = new Promise<typeof stale>((resolve) => { resolveOld = resolve; });
		subagentTranscript
			.mockReturnValueOnce(oldRead)
			.mockResolvedValueOnce({ ...transcript(""), prompt: "Current prompt" });
		render(<SubagentSheet row={row("overlap")} onClose={() => {}} />);

		setVisibility("hidden");
		setVisibility("visible");
		expect(subagentTranscript).toHaveBeenCalledTimes(1);
		resolveOld(stale);
		await advance(0);
		expect(subagentTranscript).toHaveBeenCalledTimes(2);
		expect(screen.getByText("Current prompt")).toBeTruthy();
		expect(screen.queryByText("Stale prompt")).toBeNull();
	});

	it("virtualizes the process tab so only visible rows mount for long transcripts", async () => {
		const manyItems = Array.from({ length: 180 }, (_, idx) => ({
			id: `step-${idx}`,
			kind: "assistant" as const,
			ts: "2026-10-26T22:16:54.000Z",
			text: null,
			toolCalls: [
				{
					id: `tc-${idx}`,
					name: "read",
					args: { path: `src/file_${idx}.ts` },
					intent: `Inspect file ${idx}`,
				},
			],
		}));
		subagentTranscript.mockImplementation(
			async (_file: string, _id: string, _fromByte: number, opts?: { includeItems?: boolean }) => ({
				...transcript(""),
				items: opts?.includeItems ? manyItems : [],
				nextByte: opts?.includeItems ? 9000 : 0,
			}),
		);

		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("virt")} onClose={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));

		const container = await screen.findByTestId("subagent-process-virtual-list");
		const renderedRows = container.querySelectorAll("[data-index]");
		expect(renderedRows.length).toBeGreaterThan(0);
		expect(renderedRows.length).toBeLessThan(60);
		expect(container.style.height).toBe("");
		expect(Number.parseFloat(container.style.paddingBottom || "0")).toBeGreaterThan(0);
		expect(screen.getByText("Inspect file 0")).toBeTruthy();
		expect(screen.queryByText("Inspect file 179")).toBeNull();
	});

	it("uses natural flow height with zero paddingBottom when the tail process row is mounted", async () => {
		const shortItems = Array.from({ length: 3 }, (_, idx) => ({
			id: `short-${idx}`,
			kind: "assistant" as const,
			ts: "2026-10-26T22:16:54.000Z",
			text: null,
			toolCalls: [
				{
					id: `tc-short-${idx}`,
					name: "read",
					args: { path: `src/short_${idx}.ts` },
					intent: `Inspect short ${idx}`,
				},
			],
		}));
		subagentTranscript.mockImplementation(
			async (_file: string, _id: string, _fromByte: number, opts?: { includeItems?: boolean }) => ({
				...transcript(""),
				items: opts?.includeItems ? shortItems : [],
				nextByte: opts?.includeItems ? 300 : 0,
			}),
		);

		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("short-virt")} onClose={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));

		const container = await screen.findByTestId("subagent-process-virtual-list");
		expect(screen.getByText("Inspect short 0")).toBeTruthy();
		expect(screen.getByText("Inspect short 2")).toBeTruthy();
		expect(container.style.height).toBe("");
		expect(container.style.paddingBottom).toBe("0px");
	});

	it("hydrates omitted tool row details on demand via subagentToolDetail with error retry", async () => {
		subagentTranscript.mockImplementation(
			async (_file: string, _id: string, _fromByte: number, opts?: { includeItems?: boolean }) => ({
				...transcript(""),
				items: opts?.includeItems
					? [
						{
							id: "a1",
							kind: "assistant",
							ts: "2026-10-26T22:16:54.000Z",
							text: null,
							toolCalls: [
								{
									id: "call_edit_1",
									name: "edit",
									args: { path: "src/app.ts" },
									intent: null,
									argsOmitted: true,
								},
							],
						},
						{
							id: "r1",
							kind: "tool_result",
							ts: "2026-10-26T22:16:55.000Z",
							toolResult: {
								toolCallId: "call_edit_1",
								toolName: "edit",
								text: "",
								isError: false,
								details: { vecwayPrivacyRestored: true },
								images: [],
								bodyOmitted: true,
								textChars: 120,
								diffAdds: 2,
								diffDels: 1,
							},
						},
					]
					: [],
				nextByte: opts?.includeItems ? 500 : 0,
			}),
		);

		subagentToolDetail
			.mockRejectedValueOnce(new Error("disk read temporary error"))
			.mockResolvedValueOnce({
				toolCallId: "call_edit_1",
				toolName: "edit",
				args: { path: "src/app.ts", newText: "hydrated" },
				text: "HYDRATED-TOOL-OUTPUT",
				isError: false,
				details: { diff: "@@ -1 +1 @@\n-oldLine\n+newLine" },
				images: [],
			});

		render(<SubagentSheet parentFile="/s/parent.jsonl" row={row("hyd")} onClose={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "过程" }));

		const toolButton = await screen.findByRole("button", { name: /edit.*src\/app\.ts/ });
		const notice = "隐私占位符已在本地还原";
		expect(within(toolButton).getByText(notice)).toBeTruthy();
		// Collapsed header still surfaces diff stats without hydrating.
		expect(screen.getByText("+2")).toBeTruthy();
		expect(subagentToolDetail).not.toHaveBeenCalled();

		// Expanding triggers on-demand hydration; first call fails and shows full error + retry.
		fireEvent.click(toolButton);
		expect(await screen.findByText("disk read temporary error")).toBeTruthy();
		expect(subagentToolDetail).toHaveBeenCalledWith("/s/parent.jsonl", "hyd", "call_edit_1");

		// Clicking retry re-fetches and renders full output text + diff.
		fireEvent.click(screen.getByRole("button", { name: "重试" }));
		expect(await screen.findByText("HYDRATED-TOOL-OUTPUT")).toBeTruthy();
		await waitFor(() => {
			expect(screen.getByText(/newLine/)).toBeTruthy();
		});
		expect(within(toolButton).getByText(notice)).toBeTruthy();
		expect(subagentToolDetail).toHaveBeenCalledTimes(2);
	});
});
