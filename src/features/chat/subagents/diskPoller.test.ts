// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentSummary } from "../../../lib/contracts";

const subagentList = vi.fn<(file: string) => Promise<SubagentSummary[]>>();
vi.mock("../../../lib/ipc", () => ({
	subagentList: (file: string) => subagentList(file),
}));

import {
	clearDiskSubagentCache,
	DISK_POLL_MS,
	diskSubagentCacheSize,
	MAX_DISK_POLLER_ENTRIES,
	refreshDiskSubagents,
	subscribeDiskSubagents,
} from "./diskPoller";

const agent = (status: SubagentSummary["status"]): SubagentSummary =>
	({ id: "A", status }) as SubagentSummary;

/** Flush promise callbacks without advancing timers. */
const flush = () => vi.advanceTimersByTimeAsync(0);
const tick = () => vi.advanceTimersByTimeAsync(DISK_POLL_MS);

function setVisibility(state: DocumentVisibilityState) {
	vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
	document.dispatchEvent(new Event("visibilitychange"));
}

describe("subscribeDiskSubagents", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		subagentList.mockReset();
	});
	afterEach(() => {
		clearDiskSubagentCache();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("two consumers share one subagentList call per tick", async () => {
		subagentList.mockResolvedValue([agent("running")]);
		const a = vi.fn();
		const b = vi.fn();
		const s1 = subscribeDiskSubagents("/p1.jsonl", a, true);
		const s2 = subscribeDiskSubagents("/p1.jsonl", b, true);
		await flush();
		expect(subagentList).toHaveBeenCalledTimes(1);
		// The late consumer still receives the shared result.
		expect(a).toHaveBeenCalledTimes(1);
		expect(b).toHaveBeenCalledWith([agent("running")]);
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(2);
		expect(a).toHaveBeenCalledTimes(2);
		expect(b).toHaveBeenCalledTimes(2);
		s1.unsubscribe();
		s2.unsubscribe();
	});

	it("keeps polling while a subagent runs after the parent turn ended", async () => {
		subagentList.mockResolvedValue([agent("running")]);
		const s = subscribeDiskSubagents("/p2.jsonl", vi.fn(), false);
		await flush();
		await tick();
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(3);
		s.unsubscribe();
	});

	it("stops when nothing runs and the parent is idle", async () => {
		subagentList.mockResolvedValue([agent("completed")]);
		const s = subscribeDiskSubagents("/p3.jsonl", vi.fn(), false);
		await flush();
		await tick();
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
		s.unsubscribe();
	});

	it("updates both idle list consumers when detail sees another completed segment", async () => {
		const failed = { ...agent("failed"), endedAt: "2026-12-22T14:20:46Z" };
		const completed = { ...agent("completed"), endedAt: "2026-12-22T14:39:10Z" };
		subagentList.mockResolvedValueOnce([failed]).mockResolvedValue([completed]);
		const parentFile = "/materials.jsonl";
		const list = vi.fn();
		const dispatch = vi.fn();
		subscribeDiskSubagents(parentFile, list, false);
		subscribeDiskSubagents(parentFile, dispatch, false);
		await flush();
		expect(list).toHaveBeenLastCalledWith([failed]);

		refreshDiskSubagents(parentFile, completed);
		await flush();
		expect(list).toHaveBeenLastCalledWith([completed]);
		expect(dispatch).toHaveBeenLastCalledWith([completed]);
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(2);
	});

	it("polls while the parent is working, then stops once it ends and subagents finish", async () => {
		subagentList.mockResolvedValue([agent("completed")]);
		const s = subscribeDiskSubagents("/p4.jsonl", vi.fn(), true);
		await flush();
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(2);
		s.setParentActive(false); // one final refresh, then no more timers
		await flush();
		expect(subagentList).toHaveBeenCalledTimes(3);
		await tick();
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);
		s.unsubscribe();
	});

	it("coalesces hidden parent and child completion into one prompt disk refresh", async () => {
		subagentList.mockResolvedValue([agent("running")]);
		const a = vi.fn();
		const b = vi.fn();
		const parent = subscribeDiskSubagents("/hidden.jsonl", a, true);
		const child = subscribeDiskSubagents("/hidden.jsonl", b, false);
		await flush();
		expect(a).toHaveBeenLastCalledWith([agent("running")]);
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(2);

		setVisibility("hidden");
		parent.setParentActive(false);
		subagentList.mockResolvedValue([agent("completed")]);
		await vi.advanceTimersByTimeAsync(60 * DISK_POLL_MS);
		expect(subagentList).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);

		setVisibility("visible");
		await flush();
		expect(subagentList).toHaveBeenCalledTimes(3);
		expect(a).toHaveBeenLastCalledWith([agent("completed")]);
		expect(b).toHaveBeenLastCalledWith([agent("completed")]);
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(3);
		parent.unsubscribe();
		child.unsubscribe();
	});

	it("retains completed rows after a failed refresh and retries when shown again", async () => {
		subagentList.mockResolvedValueOnce([agent("completed")])
			.mockRejectedValueOnce(new Error("permission denied"))
			.mockResolvedValueOnce([agent("failed")]);
		const listener = vi.fn();
		const sub = subscribeDiskSubagents("/retry.jsonl", listener, true);
		await flush();

		sub.setParentActive(false);
		await flush();
		await tick();
		expect(subagentList).toHaveBeenCalledTimes(2);
		expect(listener).toHaveBeenCalledExactlyOnceWith([agent("completed")]);

		setVisibility("hidden");
		setVisibility("visible");
		await flush();
		expect(listener).toHaveBeenLastCalledWith([agent("failed")]);
		sub.unsubscribe();
	});

	it("waits for an obsolete read to settle before catching up and drops its result", async () => {
		let resolveOld!: (list: SubagentSummary[]) => void;
		// The ES2021 lib target does not provide Promise.withResolvers.
		const oldRead = new Promise<SubagentSummary[]>((resolve) => { resolveOld = resolve; });
		subagentList.mockReturnValueOnce(oldRead).mockResolvedValue([agent("completed")]);
		const listener = vi.fn();
		const sub = subscribeDiskSubagents("/overlap.jsonl", listener, false);

		setVisibility("hidden");
		setVisibility("visible");
		expect(subagentList).toHaveBeenCalledTimes(1);
		resolveOld([agent("running")]);
		await flush();
		expect(subagentList).toHaveBeenCalledTimes(2);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveBeenLastCalledWith([agent("completed")]);
		sub.unsubscribe();
	});

	it("defers the initial read when hidden and does not resume an unsubscribed parent", async () => {
		setVisibility("hidden");
		subagentList.mockResolvedValue([agent("completed")]);
		const listener = vi.fn();
		subscribeDiskSubagents("/gone.jsonl", vi.fn(), true).unsubscribe();
		const sub = subscribeDiskSubagents("/kept.jsonl", listener, false);
		await tick();
		expect(subagentList).not.toHaveBeenCalled();

		setVisibility("visible");
		await flush();
		expect(subagentList).toHaveBeenCalledTimes(1);
		expect(subagentList).toHaveBeenCalledWith("/kept.jsonl");
		expect(listener).toHaveBeenLastCalledWith([agent("completed")]);
		sub.unsubscribe();
	});

	it("clears the timer when the last consumer leaves", async () => {
		subagentList.mockResolvedValue([agent("running")]);
		const s1 = subscribeDiskSubagents("/p5.jsonl", vi.fn(), true);
		const s2 = subscribeDiskSubagents("/p5.jsonl", vi.fn(), true);
		await flush();
		s1.unsubscribe();
		expect(vi.getTimerCount()).toBe(1);
		s2.unsubscribe();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("bounds the module cache to MAX_DISK_POLLER_ENTRIES and clears timers on clearDiskSubagentCache", async () => {
		subagentList.mockResolvedValue([agent("completed")]);
		const subs = [];
		for (let i = 0; i < MAX_DISK_POLLER_ENTRIES + 6; i++) {
			subs.push(subscribeDiskSubagents(`/bounded-${i}.jsonl`, vi.fn(), false));
		}
		await flush();
		expect(diskSubagentCacheSize()).toBeLessThanOrEqual(MAX_DISK_POLLER_ENTRIES);

		subagentList.mockResolvedValue([agent("running")]);
		const liveSub = subscribeDiskSubagents("/live-cleanup.jsonl", vi.fn(), true);
		await flush();
		expect(vi.getTimerCount()).toBeGreaterThan(0);

		clearDiskSubagentCache();
		expect(diskSubagentCacheSize()).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		for (const s of subs) s.unsubscribe();
		liveSub.unsubscribe();
	});
});
