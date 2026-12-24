import { expect, it, vi } from "vitest";
import * as events from "../lib/events";
import * as ipc from "../lib/ipc";
import { startLiveEvents, useLive } from "./live";

it("reattaches once after listeners are ready, restoring pending requests without re-sending a prompt", async () => {
	const sessionId = "survivor";
	const pending = { sessionId, request: { id: "approval" }, receivedAt: "2026-12-25T00:00:00Z" };
	let process!: (event: events.RpcProcessPayload) => void;
	let framesReady = false;
	vi.spyOn(events, "onRpcFrame").mockImplementation(async () => {
		await Promise.resolve();
		framesReady = true;
		return vi.fn();
	});
	vi.spyOn(events, "onRpcProcess").mockImplementation(async (handler) => {
		process = handler;
		return vi.fn();
	});
	vi.spyOn(events, "onSessionsRemoved").mockResolvedValue(vi.fn());
	vi.spyOn(events, "onTreeNavigated").mockResolvedValue(vi.fn());
	const send = vi.spyOn(ipc, "rpcSend").mockResolvedValue(undefined);
	vi.spyOn(ipc, "rpcPendingUi").mockResolvedValue([pending]);
	const reconnect = vi.spyOn(ipc, "appUpdateReconnect").mockImplementation(async () => {
		expect(framesReady).toBe(true);
		process({ sessionId, running: true, exitCode: null });
		return [sessionId];
	});
	startLiveEvents();
	startLiveEvents();
	await vi.waitFor(() => {
		expect(useLive.getState().sessions[sessionId]?.pendingUi).toEqual([pending]);
		expect(send).toHaveBeenCalledTimes(2);
	});
	expect(reconnect).toHaveBeenCalledOnce();
	expect(send).toHaveBeenCalledWith(sessionId, { type: "get_state", eventOnly: true });
	expect(send).toHaveBeenCalledWith(sessionId, { type: "get_subagents" });
});
