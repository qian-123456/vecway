// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as ipc from "../../../lib/ipc";
import { emptySessionLive, useLive } from "../../../stores/live";
import { useUi } from "../../../stores/ui";
import { DEFAULT_SETTINGS, useSettings } from "../../settings/store";
import { useSessionJobs, type SessionJob } from "./useSessionJobs";

const oldSessions = useLive.getState().sessions;
const oldSelection = useUi.getState().selectedSessionId;
const running: SessionJob = { id: "compile", title: "Build", startedAt: 100, status: "running" };
const done: SessionJob = { ...running, id: "install", title: "Install", status: "done" };

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
	useLive.setState({ sessions: oldSessions });
	useUi.setState({ selectedSessionId: oldSelection });
});

it("polls only the selected live session and discards out-of-order replies on switch and exit", async () => {
	vi.useFakeTimers();
	const a = "jobs-alpha";
	const b = "jobs-beta";
	const live = { ...emptySessionLive(), alive: true };
	useLive.setState({ sessions: { [a]: live, [b]: live } });
	useUi.setState({ selectedSessionId: a });
	let resolveLate!: (value: { revision: string; jobs: SessionJob[] }) => void;
	const rpc = vi.spyOn(ipc, "rpcSessionJobs")
		.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }))
		.mockResolvedValue({ revision: "b:1", jobs: [running, done] });
	const { result } = renderHook(useSessionJobs);
	await act(async () => { useUi.setState({ selectedSessionId: b }); });
	expect(result.current.jobs).toMatchObject([running, done]);
	await act(async () => resolveLate({ revision: "a:1", jobs: [{ ...running, title: "Old" }] }));
	expect(result.current.jobs).toMatchObject([running, done]);
	const stale = result.current.jobs[0]!;
	const staleStop = result.current.stop;
	act(() => { useLive.setState({ sessions: { [a]: live } }); });
	expect(result.current.jobs).toMatchObject([done]);
	await expect(staleStop(stale)).rejects.toThrow();
	await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
	expect(rpc.mock.calls.map(([id]) => id)).toEqual([a, b]);
});

it("binds stop to the displayed job generation and clears stale running rows on a failed refresh", async () => {
	vi.useFakeTimers();
	const id = "jobs-gamma";
	useLive.setState({ sessions: { [id]: { ...emptySessionLive(), alive: true } } });
	useUi.setState({ selectedSessionId: id });
	const rpc = vi.spyOn(ipc, "rpcSessionJobs")
		.mockResolvedValueOnce({ revision: "c:1", jobs: [running, done] })
		.mockResolvedValueOnce({ revision: "c:2", jobs: [{ ...running, status: "cancelled" }, done] })
		.mockResolvedValueOnce({ revision: "c:3", jobs: [{ ...running, startedAt: 101 }, done] })
		.mockRejectedValue(new Error("disconnected"));
	const { result } = renderHook(useSessionJobs);
	await act(async () => {});
	await expect(result.current.stop(result.current.jobs[1]!)).rejects.toThrow();
	await act(async () => result.current.stop(result.current.jobs[0]!));
	expect(rpc).toHaveBeenLastCalledWith(id, "c:1", { id: "compile", startedAt: 100 });
	expect(result.current.jobs[0]?.status).toBe("cancelled");
	await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
	expect(result.current.jobs[0]?.status).toBe("running");
	const settled = result.current.jobs.filter((job) => job.status !== "running");
	expect(settled).toHaveLength(2);
	expect(settled).toEqual(expect.arrayContaining([
		expect.objectContaining({ ...running, status: "cancelled" }), expect.objectContaining(done),
	]));
	await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
	expect(result.current.jobs).toEqual(settled);
});

it("retains unique settlements across same-session replacement, empty and failed snapshots", async () => {
	vi.useFakeTimers();
	const id = "jobs-same-session";
	const old = { ...running, title: "Old build", status: "failed" } as const;
	const oldLive = { ...running, id: "stale" };
	useLive.setState({ sessions: { [id]: { ...emptySessionLive(), alive: true } } });
	useUi.setState({ selectedSessionId: id });
	const rpc = vi.spyOn(ipc, "rpcSessionJobs")
		.mockResolvedValueOnce({ revision: "old:1", jobs: [old, oldLive] })
		.mockResolvedValueOnce({ revision: "old:2", jobs: [old, oldLive] })
		.mockResolvedValueOnce({ revision: "new:0", jobs: [] })
		.mockResolvedValueOnce({ revision: "new:1", jobs: [running] })
		.mockRejectedValueOnce(new Error("Could not stop build"))
		.mockResolvedValueOnce({ revision: "new:2", jobs: [{ ...running, status: "done" }] })
		.mockRejectedValue(new Error("Refresh failed"));
	const { result } = renderHook(useSessionJobs);
	await act(async () => {});
	const stale = result.current.jobs[1]!;
	const staleStop = result.current.stop;
	const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1200); });
	await tick();
	await act(async () => useLive.getState().reduceProcess({ sessionId: id, running: true, exitCode: null }));
	expect(result.current.jobs).toMatchObject([old]);
	await expect(staleStop(stale)).rejects.toThrow();
	expect(rpc).toHaveBeenLastCalledWith(id, undefined, undefined);
	await tick();
	expect(result.current.jobs).toMatchObject([running, old]);
	await expect(result.current.stop(result.current.jobs[1]!)).rejects.toThrow("Job no longer available");
	await expect(result.current.stop(result.current.jobs[0]!)).rejects.toThrow("Could not stop build");
	expect(rpc).toHaveBeenLastCalledWith(id, "new:1", { id: "compile", startedAt: 100 });
	await tick();
	await tick();
	expect(result.current.jobs).toMatchObject([{ ...running, status: "done" }, old]);
});

it("quiesces after the backend detaches, before the live store sees an exit", async () => {
	vi.useFakeTimers();
	const id = "jobs-detached";
	useLive.setState({ sessions: { [id]: { ...emptySessionLive(), alive: true } } });
	useUi.setState({ selectedSessionId: id });
	const rpc = vi.spyOn(ipc, "rpcSessionJobs")
		.mockResolvedValueOnce({ revision: "old:1", jobs: [running, done] })
		.mockResolvedValueOnce(false)
		.mockResolvedValue({ revision: "wake:0", jobs: [] });
	const { result } = renderHook(useSessionJobs);
	await act(async () => {});
	await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
	expect(rpc).toHaveBeenCalledTimes(2);
	expect(result.current.jobs).toMatchObject([done]);
	await act(async () => {
		useLive.getState().reduceProcess({ sessionId: id, running: false, exitCode: 0 });
		useLive.getState().reduceProcess({ sessionId: id, running: true, exitCode: null });
	});
	expect(rpc).toHaveBeenCalledTimes(3);
	expect(result.current.jobs).toMatchObject([done]);
});

it("keeps a stop RPC error even if the host is replaced before it returns", async () => {
	vi.useFakeTimers();
	const id = "jobs-stop-race";
	useLive.setState({ sessions: { [id]: { ...emptySessionLive(), alive: true } } });
	useUi.setState({ selectedSessionId: id });
	// ES2021 does not provide Promise.withResolvers.
	let failStop!: (reason: Error) => void;
	const deferred = new Promise<never>((_resolve, reject) => { failStop = reject; });
	vi.spyOn(ipc, "rpcSessionJobs")
		.mockResolvedValueOnce({ revision: "old:1", jobs: [running] })
		.mockReturnValueOnce(deferred)
		.mockResolvedValue({ revision: "new:1", jobs: [running] });
	const { result } = renderHook(useSessionJobs);
	await act(async () => {});
	const stale = result.current.jobs[0]!;
	const stop = result.current.stop;
	const pending = expect(stop(stale)).rejects.toThrow("Old host went away");
	await act(async () => useLive.getState().reduceProcess({ sessionId: id, running: true, exitCode: null }));
	failStop(new Error("Old host went away"));
	await pending;
	await expect(stop(stale)).rejects.toThrow("Job no longer available");
});

it("keeps recent settlements without growing history across hosts indefinitely", async () => {
	vi.useFakeTimers();
	const id = "jobs-history-limit";
	useLive.setState({ sessions: { [id]: { ...emptySessionLive(), alive: true } } });
	useUi.setState({ selectedSessionId: id });
	const older = Array.from({ length: 32 }, (_, i) => ({ ...done, id: `old-${i}` }));
	const newer = { ...done, id: "new" };
	vi.spyOn(ipc, "rpcSessionJobs")
		.mockResolvedValueOnce({ revision: "old:1", jobs: older })
		.mockResolvedValueOnce({ revision: "new:1", jobs: [newer] })
		.mockRejectedValue(new Error("Refresh failed"));
	const { result } = renderHook(useSessionJobs);
	await act(async () => {});
	await act(async () => useLive.getState().reduceProcess({ sessionId: id, running: true, exitCode: null }));
	await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
	expect(result.current.jobs).toMatchObject([newer, ...older.slice(0, -1)]);
});

it("does not poll when disabled or when a live host lacks the jobs API", async () => {
	vi.useFakeTimers();
	const original = useSettings.getState().settings;
	const id = "jobs-disabled";
	const rpc = vi.spyOn(ipc, "rpcSessionJobs").mockResolvedValue(false);
	try {
		useLive.setState({ sessions: { [id]: { ...emptySessionLive(), alive: true } } });
		useUi.setState({ selectedSessionId: id });
		useSettings.setState({ settings: { ...DEFAULT_SETTINGS, capsuleVisible: false } });
		const { unmount } = renderHook(useSessionJobs);
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		expect(rpc).not.toHaveBeenCalled();
		await act(async () => { useSettings.setState({ settings: DEFAULT_SETTINGS }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
		expect(rpc).toHaveBeenCalledTimes(1);
		unmount();
	} finally {
		useSettings.setState({ settings: original });
	}
});
