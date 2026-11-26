/** Plan extension lifecycle: persisted versions, approved states, direct model specs. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import planMode from "../../../../extension/vecway-plan";

type PlanApi = Parameters<typeof planMode>[0];
type PlanHandler = Parameters<PlanApi["on"]>[1];
type PlanCommand = Parameters<PlanApi["registerCommand"]>[1]["handler"];
type Entry = { type: string; customType: string; data: unknown };

const asst = (stopReason: string, timestamp?: number) => ({ role: "assistant", stopReason, timestamp });
const TARGET = { provider: "p", id: "m" };

describe("plan extension lifecycle", () => {
	let originalArgv: string[];
	const roots: string[] = [];

	beforeEach(() => {
		originalArgv = process.argv;
		process.argv = [...originalArgv, "--mode", "rpc-ui"];
	});
	afterEach(() => {
		process.argv = originalArgv;
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	/** One extension instance; `saved` replays persisted state entries like a session resume. */
	async function boot(root: string, saved: Entry[] = []) {
		const handlers = new Map<string, PlanHandler>();
		const commands = new Map<string, PlanCommand>();
		const pi = {
			on: (event, handler) => { handlers.set(event, handler); },
			registerCommand: (name, command) => { commands.set(name, command.handler); },
			getActiveTools: () => ["read"],
			getAllTools: () => [{ name: "read" }],
			setActiveTools: vi.fn(async () => {}),
			setModel: vi.fn(async () => true),
			getThinkingLevel: () => undefined,
			setThinkingLevel: vi.fn(),
			sendMessage: vi.fn<PlanApi["sendMessage"]>(),
			sendUserMessage: vi.fn<PlanApi["sendUserMessage"]>(),
			appendEntry: vi.fn(),
			pi: { Settings: { instance: { get: () => undefined, getModelRole: () => undefined } } },
		} satisfies PlanApi;
		const ctx = {
			cwd: root,
			model: { provider: "q", id: "n" },
			models: { resolve: (spec: string) => (spec === "p/m" ? TARGET : undefined) },
			ui: { setStatus: vi.fn(), notify: vi.fn() },
			isIdle: vi.fn(() => false),
			compact: vi.fn(async (_instructions?: string) => {}),
			sessionManager: { getEntries: () => saved, getArtifactsDir: () => root },
		} satisfies Parameters<PlanHandler>[1];
		planMode(pi);
		await handlers.get("session_start")!({ type: "session_start" } as never, ctx);
		const action = (args: string) => commands.get("plan-action")!(args, ctx);
		const fire = (event: string, payload: object) => handlers.get(event)!({ type: event, ...payload } as never, ctx);
		const executionMessage = (rewrite: (text: string) => string = (text) => text) => ({
			role: "user", content: [{ type: "text", text: rewrite(pi.sendUserMessage.mock.lastCall![0]) }],
		});
		const startExecution = (rewrite?: (text: string) => string) =>
			fire("message_start", { message: executionMessage(rewrite) });
		const endExecution = (reason?: string, willContinue?: boolean) =>
			fire("agent_end", { messages: [asst("stop"), executionMessage(), ...(reason ? [asst(reason)] : [])], willContinue });
		const status = () => {
			const calls = ctx.ui.setStatus.mock.calls;
			return JSON.parse(calls[calls.length - 1][1] as string);
		};
		const lastState = (): Entry => {
			const calls = pi.appendEntry.mock.calls as unknown as [string, unknown][];
			const last = calls[calls.length - 1];
			return { type: "custom", customType: last[0], data: JSON.parse(JSON.stringify(last[1])) };
		};
		return {
			pi,
			ctx,
			action,
			status,
			lastState,
			fire,
			startExecution,
			endExecution,
		};
	}

	function newRoot() {
		const root = mkdtempSync(join(tmpdir(), "ompws-plan-life-"));
		roots.push(root);
		mkdirSync(join(root, "local"));
		return root;
	}
	const writePlan = (root: string, text: string) => writeFileSync(join(root, "local", "a-plan.md"), text);

	it.each([
		["--mode", "rpc-ui"],
		["--mode=rpc-ui"],
		["--mode", "rpc"],
		["--mode=rpc"],
	])("can enter and leave plan mode with transport arguments %j", async (...args) => {
		process.argv = [...originalArgv, ...args];
		const t = await boot(newRoot());
		await t.action("enable");
		expect(t.status()).toMatchObject({ enabled: true });
		await t.action("disable");
		expect(t.status()).toMatchObject({ enabled: false });
	});

	/** A reviewed plan ready to approve. */
	async function reviewed(root: string) {
		const t = await boot(root);
		await t.action("enable");
		writePlan(root, "# A\n\nbody one\n");
		await t.fire("agent_end", { messages: [asst("stop")] });
		return t;
	}

	it("persists each changed plan file as a version via tool_result and restores it after reload", async () => {
		const root = newRoot();
		const t = await boot(root);
		await t.action("enable");
		writePlan(root, "# A\n\nv1\n");
		await t.fire("tool_result", { toolName: "write" });
		expect(t.lastState().data).toMatchObject({ version: 1, lastContent: "# A\n\nv1\n" });
		writePlan(root, "# A\n\nv2\n");
		await t.fire("tool_result", { toolName: "edit" });
		expect(t.lastState().data).toMatchObject({ version: 2, lastContent: "# A\n\nv2\n", prevContent: "# A\n\nv1\n" });

		const reloaded = await boot(root, [t.lastState()]);
		expect(reloaded.status()).toMatchObject({ enabled: true, version: 2, content: "# A\n\nv2\n", prevContent: "# A\n\nv1\n" });
	});

	it("bumps the version when status finds an edited file (user editor) and persists it", async () => {
		const root = newRoot();
		const t = await reviewed(root);
		writePlan(root, "# A\n\nedited\n");
		await t.action("status");
		expect(t.status()).toMatchObject({ version: 2, content: "# A\n\nedited\n", prevContent: "# A\n\nbody one\n" });
		expect(t.lastState().data).toMatchObject({ version: 2 });
	});

	it.each(["keep", "compact"])("approve %s applies a direct model spec and reports executing then completed", async (how) => {
		const root = newRoot();
		const t = await reviewed(root);
		await t.action(`approve ${how} p/m:high`);
		expect(t.pi.setModel).toHaveBeenCalledWith(TARGET);
		expect(t.pi.setModel).toHaveBeenCalledTimes(1);
		expect(t.pi.setThinkingLevel).toHaveBeenCalledWith("high");
		expect(t.pi.sendUserMessage).toHaveBeenCalledTimes(1);
		if (how === "compact") {
			expect(t.ctx.compact).toHaveBeenCalledWith(expect.stringContaining("distill plan-mode discussion"));
			expect(t.ctx.compact.mock.invocationCallOrder[0]).toBeLessThan(t.pi.sendUserMessage.mock.invocationCallOrder[0]);
		} else expect(t.ctx.compact).not.toHaveBeenCalled();
		expect(t.status()).toMatchObject({ enabled: false, approved: { status: "executing", content: "# A\n\nbody one\n", version: 1 } });
		expect(t.status().approved.started).toBe(false);
		await t.startExecution();
		expect(t.status().approved.started).toBe(true);
		await t.endExecution("stop");
		expect(t.status().approved).toMatchObject({ status: "completed", error: null });
	});

	it("never reports non-success or missing terminal evidence as completed", async () => {
		for (const reason of ["aborted", "error", "length", "toolUse", undefined]) {
			const t = await reviewed(newRoot());
			await t.action("approve keep");
			await t.startExecution();
			await t.endExecution(reason);
			expect(t.status().approved).toMatchObject({ status: "failed", error: reason ?? "unconfirmed" });
		}
	});

	it.each([
		["stop", "completed", null],
		["aborted", "failed", "aborted"],
		["error", "failed", "error"],
	] as const)("keeps continuing execution persisted until terminal %s", async (reason, status, error) => {
		for (const willContinue of [undefined, false]) {
			const root = newRoot();
			const t = await reviewed(root);
			await t.action("approve keep");
			await t.startExecution();
			const executing = t.lastState();
			const persistedCount = t.pi.appendEntry.mock.calls.length;

			for (const intermediateReason of ["stop", "error"]) {
				await t.endExecution(intermediateReason, true);
				expect(t.status().approved).toMatchObject({ status: "executing", error: null });
				expect(t.pi.appendEntry).toHaveBeenCalledTimes(persistedCount);
				expect(t.lastState()).toEqual(executing);
			}

			await t.endExecution(reason, willContinue);
			expect(t.status().approved).toMatchObject({ status, error });
			expect(t.lastState().data).toMatchObject({ approved: { status, ...(error === null ? {} : { error }) } });
		}
	});

	it.each([undefined, false])("defers planning reminders until a terminal boundary (%s)", async (willContinue) => {
		const t = await boot(newRoot());
		await t.action("enable");
		for (const reason of ["stop", "error"]) {
			await t.fire("agent_end", { messages: [asst(reason)], willContinue: true });
			expect(t.pi.sendMessage).not.toHaveBeenCalled();
		}

		const terminal = { messages: [asst("stop")], ...(willContinue === undefined ? {} : { willContinue }) };
		await t.fire("agent_end", terminal);
		expect(t.pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(t.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ customType: "ompws-plan-reminder", display: false }),
			{ triggerTurn: true },
		);
		await t.fire("agent_end", terminal);
		expect(t.pi.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("preserves approved content after a process restart without adopting a later unrelated run", async () => {
		const root = newRoot();
		const t = await reviewed(root);
		await t.action("approve compact");
		await t.startExecution();
		const reloaded = await boot(root, [t.lastState()]);
		expect(reloaded.status()).toMatchObject({ enabled: false, approved: { status: "failed", error: "interrupted", content: "# A\n\nbody one\n" } });
		await reloaded.fire("agent_end", { messages: [asst("stop")] });
		expect(reloaded.status().approved).toMatchObject({ status: "failed", error: "interrupted" });
	});

	it("ignores an unrelated turn before the approved prompt reaches the model", async () => {
		const t = await reviewed(newRoot());
		await t.action("approve keep");
		t.ctx.isIdle.mockReturnValueOnce(true);
		await t.startExecution(); // OMP can record withdrawn input without starting a turn.
		expect(t.status().approved.started).toBe(false);
		await t.fire("message_start", { message: { role: "user", content: "Plan approved.\nUnrelated message" } });
		await t.fire("agent_end", { messages: [asst("stop")] });
		expect(t.status().approved).toMatchObject({ started: false, status: "executing" });
		await t.startExecution((text) => text.replace("body one", "resolved model mention"));
		await t.fire("agent_end", { messages: [asst("stop", Date.now() + 1)] });
		expect(t.status().approved.status).toBe("completed");
	});

	it("settles asynchronous prompt rejection even when OMP emitted no agent_end", async () => {
		const t = await reviewed(newRoot());
		t.pi.sendUserMessage.mockRejectedValueOnce(new Error("no credentials"));
		await t.action("approve keep");
		expect(t.status().approved).toMatchObject({ started: false, status: "failed", error: "dispatch-failed" });
		expect(t.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("no credentials"), "error");
	});

	it("does not attribute an old reply to a run whose prompt is missing from terminal history", async () => {
		const t = await reviewed(newRoot());
		await t.action("approve keep");
		await t.startExecution();
		await t.fire("agent_end", { messages: [asst("stop", 1)] });
		expect(t.status().approved).toMatchObject({ status: "failed", error: "unconfirmed" });
	});

	it("an unavailable explicit model blocks approval: nothing dispatched, plan mode stays on, retry works", async () => {
		const t = await reviewed(newRoot());
		await t.action("approve keep nope/missing");
		expect(t.pi.setModel).not.toHaveBeenCalled();
		expect(t.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(t.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not approved"), "error");
		expect(t.status()).toMatchObject({ enabled: true, phase: "review" });
		await t.action("approve keep p/m:low");
		expect(t.pi.setModel).toHaveBeenCalledWith(TARGET);
		expect(t.pi.sendUserMessage).toHaveBeenCalledTimes(1);
		expect(t.status().approved).toMatchObject({ status: "executing" });
	});

	it("an explicit model whose setModel is refused also blocks approval", async () => {
		const t = await reviewed(newRoot());
		t.pi.setModel.mockResolvedValueOnce(false);
		await t.action("approve compact p/m");
		expect(t.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(t.status()).toMatchObject({ enabled: true });
	});

	it("run with an unavailable explicit model reports failed and never sends the prompt", async () => {
		const root = newRoot();
		writePlan(root, "# A\n\nbody one\n");
		const t = await boot(root);
		await t.action(`run @nope/missing ${join(root, "local", "a-plan.md")}`);
		expect(t.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(t.status().approved).toMatchObject({ status: "failed", error: "model-unavailable" });
		expect(t.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not executed"), "error");
	});

	it("fresh-session approve hands off without an execution turn in the source", async () => {
		const root = newRoot();
		const t = await reviewed(root);
		await t.action("approve execute execution-123");
		expect(t.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(t.status().approved).toMatchObject({ status: "handoff", targetSessionId: "execution-123" });
		const reloaded = await boot(root, [t.lastState()]);
		expect(reloaded.status().approved).toMatchObject({ status: "handoff", targetSessionId: "execution-123" });
		await t.fire("agent_end", { messages: [asst("stop")] });
		expect(t.status().approved.status).toBe("handoff");
	});

	it("rejects a malformed handoff target without exiting review", async () => {
		const t = await reviewed(newRoot());
		await expect(t.action("approve execute not/a/session")).rejects.toThrow("Invalid plan execution session ID");
		expect(t.status()).toMatchObject({ enabled: true, phase: "review" });
	});

	it("run publishes the approved plan before switching model or sending the prompt", async () => {
		const root = newRoot();
		writePlan(root, "# A\n\nbody one\n");
		const t = await boot(root);
		await t.action(`run @p/m:low ${join(root, "local", "a-plan.md")}`);
		const statusOrder = t.ctx.ui.setStatus.mock.invocationCallOrder;
		const approvedAt = statusOrder[statusOrder.length - 1];
		expect(approvedAt).toBeLessThan(t.pi.setModel.mock.invocationCallOrder[0]);
		expect(approvedAt).toBeLessThan(t.pi.sendUserMessage.mock.invocationCallOrder[0]);
		expect(t.status()).toMatchObject({ enabled: false, approved: { status: "executing", title: "A" } });
		await t.startExecution();
		await t.endExecution("stop");
		expect(t.status().approved.status).toBe("completed");
	});

	it("leaves no stale approved state after disable or when a new plan starts", async () => {
		const t = await reviewed(newRoot());
		await t.action("approve keep");
		expect(t.status().approved).not.toBeNull();
		await t.action("enable");
		expect(t.status()).toMatchObject({ enabled: true, content: null });
		expect(t.status().approved).toBeUndefined();
		await t.action("disable");
		expect(t.status()).toEqual({ v: 1, enabled: false, approved: null });
	});

	it("a late agent_end of the old run does not complete a newly started plan", async () => {
		const t = await reviewed(newRoot());
		await t.action("approve keep");
		await t.startExecution();
		await t.action("enable");
		await t.fire("agent_end", { messages: [asst("stop")] });
		expect(t.status()).toMatchObject({ enabled: true });
		expect(t.status().approved).toBeUndefined();
	});
});
