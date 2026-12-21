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
	expect(result.current.jobs).toEqual([running, done]);
	await act(async () => resolveLate({ revision: "a:1", jobs: [{ ...running, title: "Old" }] }));
	expect(result.current.jobs).toEqual([running, done]);
	const staleStop = result.current.stop;
	act(() => { useLive.setState({ sessions: { [a]: live } }); });
	expect(result.current.jobs).toEqual([done]);
	await expect(staleStop("compile")).rejects.toThrow();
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
		.mockResolvedValueOnce({ revision: "c:3", jobs: [running, done] })
		.mockRejectedValue(new Error("disconnected"));
	const { result } = renderHook(useSessionJobs);
	await act(async () => {});
	await expect(result.current.stop("install")).rejects.toThrow();
	await act(async () => result.current.stop("compile"));
	expect(rpc).toHaveBeenLastCalledWith(id, "c:1", { id: "compile", startedAt: 100 });
	expect(result.current.jobs[0]?.status).toBe("cancelled");
	await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
	expect(result.current.jobs[0]?.status).toBe("running");
	await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
	expect(result.current.jobs).toEqual([done]);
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
