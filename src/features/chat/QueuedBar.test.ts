import { beforeEach, describe, expect, it, vi } from "vitest";

const mem = new Map<string, string>();
globalThis.localStorage = {
	getItem: (k: string) => mem.get(k) ?? null,
	setItem: (k: string, v: string) => void mem.set(k, String(v)),
	removeItem: (k: string) => void mem.delete(k),
	clear: () => mem.clear(),
	key: () => null,
	get length() {
		return mem.size;
	},
} as Storage;

const sendPrompt = vi.fn();
vi.mock("./send", () => ({ sendPrompt: (...a: unknown[]) => sendPrompt(...a) }));
vi.mock("../../lib/ipc", () => ({ rpcSend: vi.fn() }));
vi.mock("../settings/store", () => ({
	useSettings: Object.assign(() => undefined, { getState: () => ({ settings: null }) }),
}));

import { emptySessionLive, useLive } from "../../stores/live";
import { useHeldQueue } from "./heldQueue";
import { sendQueuedNow } from "./QueuedBar";

const SID = "q1";

beforeEach(() => {
	sendPrompt.mockReset().mockResolvedValue(undefined);
	mem.clear();
	useHeldQueue.setState({ queues: {}, dismissed: {} });
	useLive.setState({ sessions: {} });
});

describe("held queue drain", () => {
	it("leaves inactive queues alone across long streams and honors a persisted stop at settlement", () => {
		const sessions = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`idle-${i}`, emptySessionLive()]));
		useLive.setState({ sessions: { ...sessions, [SID]: { ...emptySessionLive(), alive: true } } });
		const { reduceFrame } = useLive.getState();
		reduceFrame({ sessionId: SID, frame: { type: "agent_start" } });
		useHeldQueue.getState().push(SID, "wait for my next prompt");
		mem.set(`ompws-held:${SID}:paused`, "1");
		const read = vi.spyOn(globalThis.localStorage, "getItem");
		try {
			for (let i = 0; i < 100; i++) {
				reduceFrame({ sessionId: SID, frame: {
					type: "message_update", message: { role: "assistant", content: [{ type: "text", text: `part ${i}` }] },
				} });
			}
			expect(read.mock.calls.filter(([key]) => key.endsWith(":paused"))).toEqual([]);
			reduceFrame({ sessionId: SID, frame: { type: "agent_end" } });
			expect(read.mock.calls.filter(([key]) => key.endsWith(":paused"))).toEqual([[`ompws-held:${SID}:paused`]]);
			expect(sendPrompt).not.toHaveBeenCalled();
			expect(useHeldQueue.getState().queues[SID][0].text).toBe("wait for my next prompt");
		} finally {
			read.mockRestore();
		}
	});

	it("drains when the session becomes alive while idle", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: false } } });
		useHeldQueue.getState().push(SID, "queued one", undefined, [{ id: "idea-one", start: 0, end: 10 }]);
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
		expect(sendPrompt.mock.calls[0][1]).toBe("queued one");
		expect(sendPrompt.mock.calls[0][2]).toMatchObject({ ideaRanges: [{ id: "idea-one", start: 0, end: 10 }] });
	});

	it("does not automatically send queued work when a working process disconnects or reconnects", async () => {
		const sid = "q-disconnect";
		useLive.getState().reduceProcess({ sessionId: sid, running: true, exitCode: null });
		useLive.getState().reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
		useHeldQueue.getState().push(sid, "held while working");
		useLive.getState().reduceProcess({ sessionId: sid, running: false, exitCode: 1 });
		useLive.getState().reduceProcess({ sessionId: sid, running: true, exitCode: null });
		await Promise.resolve();
		expect(sendPrompt).not.toHaveBeenCalled();
		expect(useHeldQueue.getState().queues[sid]).toHaveLength(1);
	});

	it("send-now twice in a row sends once", async () => {
		useHeldQueue.getState().push(SID, "now");
		const item = useHeldQueue.getState().queues[SID][0];
		await Promise.all([sendQueuedNow(SID, item, false), sendQueuedNow(SID, item, false)]);
		expect(sendPrompt).toHaveBeenCalledTimes(1);
	});
});
