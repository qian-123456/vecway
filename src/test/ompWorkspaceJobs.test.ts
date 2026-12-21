// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import statusExtension from "../../extension/vecway-status";

// Exercise the actual private channel, including framing, auth and shutdown.
// Only the host-supplied extension context and job registry are substituted.
type Handler = Parameters<Parameters<typeof statusExtension>[0]["on"]>[1];
type Context = Parameters<Handler>[1];
const job = (id: string, type = "bash", ownerId = "Main") => ({
	id, type, ownerId, label: `run ${id}`, startTime: 100, status: "running" as const,
});

afterEach(() => { vi.unstubAllEnvs(); });

it("only exposes owned jobs, preserves output and history, and cancels exactly one live generation", async () => {
	const dir = await mkdtemp("/tmp/vecway-jobs-");
	const path = `${dir}/jobs.sock`;
	vi.stubEnv("OMPWS_DATA_DIR", dir);
	vi.stubEnv("OMPWS_JOBS_SOCKET", path);
	vi.stubEnv("OMPWS_JOBS_KEY", "test-channel");
	const handlers = new Map<string, Handler>();
	statusExtension({ on: (event, handler) => void handlers.set(event, handler) });
	const running = [job("build"), job("watch"), job("agent", "task"), job("other", "bash", "Child")];
	const recent = [{ ...job("test", "eval"), status: "failed" as const, endTime: 200 }];
	const settled: (Omit<typeof running[number], "status"> & { status: "cancelled"; endTime: number })[] = [];
	const cancel = vi.fn((id: string) => {
		const index = running.findIndex((row) => row.id === id);
		if (index < 0) return false;
		const [row] = running.splice(index, 1);
		settled.push({ ...row, status: "cancelled", endTime: 300 });
		return true;
	});
	let session = "first";
	const ctx: Context = {
		mode: "rpc", agent: { kind: "main", id: "Main" },
		sessionManager: { getSessionId: () => session },
		getAsyncJobSnapshot: () => ({ running, recent: [...recent, ...settled] }),
		cancelAsyncJob: cancel,
	};
	const fire = (event: string, value: unknown = {}) => handlers.get(event)!(value, ctx);
	const ask = async (params: Record<string, unknown> = {}) => {
		const socket = createConnection(path, () => socket.write(`${JSON.stringify({
			sessionId: "first", key: "test-channel", ...params,
		})}\n`));
		let reply = "";
		socket.setEncoding("utf8");
		for await (const chunk of socket) reply += chunk;
		return JSON.parse(reply);
	};
	try {
		fire("session_start");
		fire("tool_execution_end", { toolName: "bash", result: { details: { backgroundJobs: [{ id: "watch", observeOnly: true }] } } });
		fire("tool_execution_update", { toolName: "bash", partialResult: {
			details: { async: { jobId: "build", type: "bash" } }, content: [{ type: "text", text: "building" }],
		} });
		fire("tool_execution_end", { toolName: "wait", result: { details: { jobs: [{ id: "test", type: "eval", errorText: "bad input" }] } } });
		const { revision, jobs } = await ask();
		expect(jobs).toHaveLength(3);
		expect(jobs).toEqual(expect.arrayContaining([
			expect.objectContaining({ id: "test", output: "bad input", status: "failed" }),
			expect.objectContaining({ id: "build", output: "building", status: "running" }),
			expect.objectContaining({ id: "watch", observeOnly: true }),
		]));
		expect(await ask({ revision })).toBeNull();
		const stop = { id: "build", startedAt: 100 };
		for (const overrides of [{ key: "invalid" }, { sessionId: "second" }, { revision: "old:1" },
			{ stop: { ...stop, startedAt: 99 } }, { stop: { ...stop, id: "agent" } }, { stop: { ...stop, id: "other" } }]) {
			expect(await ask({ revision, stop, ...overrides })).toBe(false);
		}
		expect(cancel).not.toHaveBeenCalled();
		recent.length = 0;
		const stopped = await ask({ revision, stop });
		expect(cancel).toHaveBeenCalledExactlyOnceWith("build");
		expect(stopped.jobs).toContainEqual(expect.objectContaining({ id: "build", status: "cancelled", output: "building" }));
		expect(stopped.jobs).toContainEqual(expect.objectContaining({ id: "test", status: "failed" }));
		running.length = 0;
		fire("message_end", { message: {
			role: "custom", customType: "async-result",
			content: "── Job watch (watch logs) ──\nlast line\n\n── Job agent (review) ──\nnot a job",
			details: { jobs: [
				{ jobId: "watch", type: "bash", status: "completed", durationMs: 500 },
				{ jobId: "agent", type: "task", status: "completed" },
			] },
		} });
		expect((await ask()).jobs).toContainEqual(expect.objectContaining({
			id: "watch", status: "done", endedAt: 600, output: "last line\n",
		}));
		expect((await ask()).jobs).not.toContainEqual(expect.objectContaining({ status: "running" }));
		session = "second";
		fire("session_switch");
		expect(await ask()).toBe(false);
		expect((await ask({ sessionId: session })).jobs).not.toContainEqual(expect.objectContaining({ id: "test" }));
	} finally {
		fire("session_shutdown");
		await rm(dir, { recursive: true, force: true });
	}
});
