import { describe, expect, it, vi } from "vitest";
import { isFlowBusy, useLive } from "../../../stores/live";
import { toast } from "../../../lib/toast";
import {
	cancelCompaction,
	DEFAULT_COMPACTION_TIMEOUT_MS,
	deferred,
	isCompacting,
	isNothingToCompact,
	runCompaction,
} from "./compaction";

const rows = (sid: string) => useLive.getState().sessions[sid]?.flowNotices ?? [];

describe("compaction", () => {
	it("recognises the nothing-to-compact errors", () => {
		expect(isNothingToCompact("Already compacted")).toBe(true);
		expect(isNothingToCompact("Nothing to compact")).toBe(true);
		expect(isNothingToCompact("network error")).toBe(false);
	});

	it("tracks in-flight state, rejects a concurrent run and refreshes state afterwards", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const sent: string[] = [];
		const rpcSend = vi.fn(async (c: Record<string, unknown>) => {
			sent.push(String(c.type));
			if (c.type === "compact") await gate;
			return {};
		});
		const deps = { sessionId: "s1", rpcSend, errorText: (e: unknown) => String(e) };
		const first = runCompaction(deps);
		await Promise.resolve();
		expect(isCompacting("s1")).toBe(true);
		expect(await runCompaction(deps)).toBe("busy");
		// One running divider; the busy second call adds none.
		expect(rows("s1").map((r) => r.status)).toEqual(["running"]);
		release();
		expect(await first).toBe("done");
		expect(rows("s1").map((r) => r.status)).toEqual(["done"]);
		expect(isCompacting("s1")).toBe(false);
		expect(sent).toEqual(["compact", "get_state"]);
	});

	it("maps already-compacted errors to 'nothing' and still resyncs", async () => {
		const sent: string[] = [];
		const rpcSend = async (c: Record<string, unknown>) => {
			sent.push(String(c.type));
			if (c.type === "compact") throw new Error("Already compacted");
			return {};
		};
		const out = await runCompaction({
			sessionId: "s2",
			rpcSend,
			errorText: (e) => (e as Error).message,
		});
		expect(out).toBe("nothing");
		expect(rows("s2")[0]).toMatchObject({ status: "done", detail: "当前上下文无需再压缩" });
		expect(sent).toEqual(["compact", "get_state"]);
	});

	it("turns a failure into one error divider", async () => {
		const out = await runCompaction({
			sessionId: "s3",
			rpcSend: async (c) => {
				if (c.type === "compact") throw new Error("boom");
				return {};
			},
			errorText: (e) => (e as Error).message,
		});
		expect(out).toBe("failed");
		expect(rows("s3")).toHaveLength(1);
		expect(rows("s3")[0]).toMatchObject({ status: "error", detail: "boom" });
	});

	it("drops the divider silently on a cancelled resume", async () => {
		await runCompaction({
			sessionId: "s4",
			rpcSend: async () => ({}),
			ensureAlive: async () => {
				throw new Error("cancel");
			},
			errorText: () => null,
		});
		expect(rows("s4")).toHaveLength(0);
	});

	it("records token numbers when they changed", async () => {
		const reads = [200_000, 40_000];
		await runCompaction({
			sessionId: "s5",
			rpcSend: async () => ({}),
			errorText: String,
			tokens: () => reads.shift() ?? null,
		});
		expect(rows("s5")[0]).toMatchObject({ status: "done", tokensBefore: 200_000, tokensAfter: 40_000 });
	});

	it("can be cancelled from UI via cancelCompaction and resets state", async () => {
		const sent: string[] = [];
		const gate = deferred<void>();
		const rpcSend = vi.fn(async (c: Record<string, unknown>) => {
			sent.push(String(c.type));
			if (c.type === "compact") await gate.promise;
			return {};
		});
		const deps = { sessionId: "s6", rpcSend, errorText: String };
		const task = runCompaction(deps);
		await Promise.resolve();
		expect(isCompacting("s6")).toBe(true);

		const abort = cancelCompaction("s6", { rpcSend });
		expect(rows("s6")[0].status).toBe("running");
		await abort;
		gate.resolve();
		const result = await task;
		expect(result).toBe("failed");
		expect(isCompacting("s6")).toBe(false);
		expect(sent).toContain("abort");
		expect(rows("s6")).toEqual([]);
	});

	it("keeps a running compaction and its real failure when the abort is rejected", async () => {
		const sessionId = "abort-rejected";
		const failed = vi.spyOn(toast, "error").mockImplementation(() => {});
		const gate = deferred<void>();
		const task = runCompaction({ sessionId, rpcSend: (cmd) => cmd.type === "compact" ? gate.promise : Promise.resolve(), errorText: String });
		try {
			await cancelCompaction(sessionId, { rpcSend: async () => { throw new Error("abort denied"); } });
			expect(failed).toHaveBeenCalledWith(expect.stringContaining("abort denied"));
			expect(isCompacting(sessionId)).toBe(true);
			expect(rows(sessionId)[0].status).toBe("running");
		} finally {
			failed.mockRestore();
			gate.reject("provider rejected compaction");
			await task;
		}
		expect(rows(sessionId)).toMatchObject([{ status: "error", detail: "provider rejected compaction" }]);
	});

	it.each([false, true])("releases send after an acknowledged automatic abort (saw start=%s)", async (sawStart) => {
		const sessionId = `automatic-abort-${sawStart}`;
		const frame = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId, frame });
		if (sawStart) frame({ type: "auto_compaction_start" });
		frame({ type: "response", command: "get_state", success: true, data: { isCompacting: true } });
		expect(isFlowBusy(useLive.getState().sessions[sessionId])).toBe(true);
		await cancelCompaction(sessionId, { rpcSend: async () => ({}) });
		expect(isFlowBusy(useLive.getState().sessions[sessionId])).toBe(false);
		expect(rows(sessionId)).toEqual([]);
	});

	it("does not erase an automatic failure or its successor when a late abort succeeds", async () => {
		const sessionId = "auto-abort";
		const frame = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId, frame });
		frame({ type: "auto_compaction_start" });
		const gate = deferred<void>();
		const abort = cancelCompaction(sessionId, { rpcSend: () => gate.promise });
		frame({ type: "auto_compaction_end", errorMessage: "provider refused" });
		frame({ type: "auto_compaction_start" });
		gate.resolve();
		await abort;
		expect(rows(sessionId)).toMatchObject([{ status: "error", detail: "provider refused" }, { status: "running" }]);
		frame({ type: "auto_compaction_end", aborted: true });
	});

	it("cancels before startup without dispatching a late compact or clearing a new run", async () => {
		const sessionId = "cancel-startup";
		const ready = deferred<void>();
		const gate = deferred<void>();
		const send = vi.fn(async () => ({}));
		const first = runCompaction({ sessionId, ensureAlive: () => ready.promise, rpcSend: send, errorText: String });
		const abort = cancelCompaction(sessionId, { rpcSend: async () => ({}) });
		const second = runCompaction({ sessionId, rpcSend: () => gate.promise, errorText: String });
		await abort;
		ready.resolve();
		await first;
		expect(send).not.toHaveBeenCalled();
		expect(isCompacting(sessionId)).toBe(true);
		expect(rows(sessionId).map((r) => r.status)).toEqual(["running"]);
		gate.resolve();
		expect(await second).toBe("done");
	});

	it("successful retry removes only its source failure", async () => {
		const sessionId = "retry";
		const store = useLive.getState();
		const id = store.beginFlowNotice(sessionId, "compaction");
		store.finishFlowNotice(sessionId, id, { status: "error", detail: "rate limit" });
		const other = store.beginFlowNotice(sessionId, "handoff");
		store.finishFlowNotice(sessionId, other, { status: "error", detail: "handoff error" });
		await runCompaction({ sessionId, retryOf: id, rpcSend: async () => ({}), errorText: String });
		expect(rows(sessionId)).toMatchObject([{ id: other, status: "error" }, { kind: "compaction", status: "done" }]);
	});

	it("defaults timeoutMs to 15 minutes (aligned with backend LONG_CMD_TIMEOUT)", () => {
		expect(DEFAULT_COMPACTION_TIMEOUT_MS).toBe(900_000);
	});

	it("passes instructions, modelLabel, and tokensBefore to the running notice immediately", async () => {
		const gate = deferred<void>();
		const sent: Record<string, unknown>[] = [];
		const rpcSend = vi.fn(async (c: Record<string, unknown>) => {
			sent.push(c);
			if (c.type === "compact") await gate.promise;
			return {};
		});
		const reads = [195_000, 28_000];
		const task = runCompaction({
			sessionId: "s-meta",
			instructions: "  保留 API 变更与待办  ",
			modelLabel: "Claude Sonnet 4",
			rpcSend,
			errorText: String,
			tokens: () => reads.shift() ?? null,
		});
		await Promise.resolve();
		expect(rows("s-meta")[0]).toMatchObject({
			status: "running",
			instructions: "保留 API 变更与待办",
			modelLabel: "Claude Sonnet 4",
			tokensBefore: 195_000,
		});
		gate.resolve();
		expect(await task).toBe("done");
		expect(sent[0]).toEqual({
			type: "compact",
			customInstructions: "保留 API 变更与待办",
		});
		expect(rows("s-meta")[0]).toMatchObject({
			status: "done",
			instructions: "保留 API 变更与待办",
			modelLabel: "Claude Sonnet 4",
			tokensBefore: 195_000,
			tokensAfter: 28_000,
		});
		expect(rows("s-meta")[0].elapsedMs).toBeTypeOf("number");
	});

	it("times out after timeoutMs, aborts backend before get_state, and records rich diagnostics", async () => {
		vi.useFakeTimers();
		try {
			const sent: string[] = [];
			const rpcSend = vi.fn(async (c: Record<string, unknown>) => {
				sent.push(String(c.type));
				if (c.type === "compact") {
					await deferred<void>().promise;
				}
				return {};
			});
			const deps = {
				sessionId: "s7",
				instructions: "保留错误栈",
				modelLabel: "Claude Opus",
				tokens: () => 180_000,
				rpcSend,
				errorText: String,
				timeoutMs: 65_000,
			};
			const task = runCompaction(deps);
			expect(isCompacting("s7")).toBe(true);
			await vi.advanceTimersByTimeAsync(66_000);
			const result = await task;
			expect(result).toBe("failed");
			expect(isCompacting("s7")).toBe(false);
			expect(sent).toEqual(["compact", "abort", "get_state"]);
			const notice = rows("s7")[0];
			expect(notice).toMatchObject({
				status: "error",
				timedOut: true,
				instructions: "保留错误栈",
				modelLabel: "Claude Opus",
				tokensBefore: 180_000,
			});
			expect(notice.elapsedMs).toBeGreaterThanOrEqual(65_000);
			expect(notice.detail).toContain("上下文压缩超时");
			expect(notice.detail).toContain("180.0k tok");
			expect(notice.detail).toContain("Claude Opus");
			expect(notice.detail).toContain("中止");
		} finally {
			vi.useRealTimers();
		}
	});
});
