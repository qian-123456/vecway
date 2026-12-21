import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta, Workspace } from "../lib/contracts";
import { onSessionsRemoved, onSessionsUpdated } from "../lib/events";
import {
	getSessionMeta,
	getSessionSummary,
	listSessions,
	listSessionsBootstrap,
	listSessionsPage,
	listWorkspaces,
} from "../lib/ipc";
import {
	startSessionEvents,
	stopSessionEvents,
	useSessions,
} from "./sessions";

vi.mock("../lib/events", () => ({
	onSessionsUpdated: vi.fn(),
	onSessionsRemoved: vi.fn(),
}));

vi.mock("../lib/ipc", () => ({
	listSessions: vi.fn(),
	listSessionsBootstrap: vi.fn(),
	listSessionsPage: vi.fn(),
	getSessionSummary: vi.fn(),
	getSessionMeta: vi.fn(),
	listWorkspaces: vi.fn(),
}));

function createSession(
	id: string,
	overrides: Partial<SessionMeta> = {},
): SessionMeta {
	return {
		id,
		tool: "omp",
		file: `/tmp/session-${id}.jsonl`,
		cwd: "/test",
		title: `Session ${id}`,
		label: `#${id}`,
		createdAt: "2026-09-24T00:00:00.000Z",
		updatedAt: "2026-09-24T00:00:00.000Z",
		parentId: null,
		forkDepth: 0,
		status: "idle",
		unread: false,
		pending: null,
		live: false,
		externalPid: null,
		pinned: false,
		archived: false,
		workspaceId: null,
		repoRoot: null,
		git: null,
		result: null,
		lastAssistant: null,
		model: null,
		attention: null,
		mode: "code",
		groupId: null,
		...overrides,
	};
}

function createWorkspace(
	id: string,
	overrides: Partial<Workspace> = {},
): Workspace {
	return {
		id,
		path: `/workspaces/${id}`,
		name: `Workspace ${id}`,
		kind: "project",
		sort: 0,
		mode: "code",
		...overrides,
	};
}

function createDeferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("useSessions store", () => {
	let updateCallback: ((sessions: SessionMeta[]) => void) | null = null;
	let removeCallback: ((ids: string[]) => void) | null = null;
	let unlistenUpdated: Mock;
	let unlistenRemoved: Mock;

	beforeEach(async () => {
		vi.clearAllMocks();
		await stopSessionEvents();
		useSessions.setState({ sessions: {}, workspaces: [] });

		unlistenUpdated = vi.fn();
		unlistenRemoved = vi.fn();
		updateCallback = null;
		removeCallback = null;

		vi.mocked(onSessionsUpdated).mockImplementation(async (cb) => {
			updateCallback = cb;
			return unlistenUpdated;
		});

		vi.mocked(onSessionsRemoved).mockImplementation(async (cb) => {
			removeCallback = cb;
			return unlistenRemoved;
		});

		vi.mocked(listSessions).mockResolvedValue([]);
		vi.mocked(listSessionsBootstrap).mockResolvedValue(null as never);
		vi.mocked(listSessionsPage).mockResolvedValue({ sessions: [], total: 0, hasMore: false });
		vi.mocked(getSessionSummary).mockResolvedValue({
			totalSessions: 0,
			byWorkspace: {},
			byCwd: {},
			byGroup: {},
			modeActivity: {},
			inboxSessionBadge: 0,
		});
		vi.mocked(getSessionMeta).mockResolvedValue(null);
		vi.mocked(listWorkspaces).mockResolvedValue([]);
	});

	afterEach(async () => {
		await stopSessionEvents();
		useSessions.setState({ sessions: {}, workspaces: [] });
	});

	it("loads sessions and workspaces into the store", async () => {
		const s1 = createSession("s1", { title: "Session 1" });
		const s2 = createSession("s2", { title: "Session 2" });
		const w1 = createWorkspace("w1");

		vi.mocked(listSessions).mockResolvedValue([s1, s2]);
		vi.mocked(listWorkspaces).mockResolvedValue([w1]);

		await useSessions.getState().load();

		const state = useSessions.getState();
		expect(state.sessions).toEqual({ s1, s2 });
		expect(state.workspaces).toEqual([w1]);
		expect(onSessionsUpdated).toHaveBeenCalledTimes(1);
		expect(onSessionsRemoved).toHaveBeenCalledTimes(1);
	});

	it("reconciles in-flight update events and does not overwrite with older snapshot", async () => {
		const deferred = createDeferred<SessionMeta[]>();
		vi.mocked(listSessions).mockImplementation(() => deferred.promise);

		const initialOld = createSession("s1", { title: "Old Title" });
		const inFlightNew = createSession("s1", { title: "New In-Flight Title" });

		const loadPromise = useSessions.getState().load();

		expect(onSessionsUpdated).toHaveBeenCalled();
		expect(updateCallback).toBeDefined();

		// Fire in-flight event while snapshot is still pending
		updateCallback!([inFlightNew]);
		expect(useSessions.getState().sessions.s1?.title).toBe(
			"New In-Flight Title",
		);

		// Now snapshot resolves with the older data
		deferred.resolve([initialOld]);
		await loadPromise;

		// In-flight update should win over older snapshot
		expect(useSessions.getState().sessions.s1?.title).toBe(
			"New In-Flight Title",
		);
	});

	it("journals events arriving while listener registration is in flight", async () => {
		const updateListenerDeferred = createDeferred<() => void>();
		vi.mocked(onSessionsUpdated).mockImplementation(async (cb) => {
			updateCallback = cb;
			return updateListenerDeferred.promise;
		});

		const deferred = createDeferred<SessionMeta[]>();
		vi.mocked(listSessions).mockImplementation(() => deferred.promise);

		const inFlightSession = createSession("s1", {
			title: "Event during startup",
		});
		const snapshotSession = createSession("s1", {
			title: "Old snapshot",
		});

		const loadPromise = useSessions.getState().load();

		// Event arrives before onSessionsUpdated finishes registering
		expect(updateCallback).toBeDefined();
		updateCallback!([inFlightSession]);

		// Now let listener registration complete
		updateListenerDeferred.resolve(unlistenUpdated);

		// Now resolve snapshot
		deferred.resolve([snapshotSession]);
		await loadPromise;

		expect(useSessions.getState().sessions.s1?.title).toBe(
			"Event during startup",
		);
	});

	it("preserves newly added sessions received via event during snapshot fetch", async () => {
		const deferred = createDeferred<SessionMeta[]>();
		vi.mocked(listSessions).mockImplementation(() => deferred.promise);

		const s1 = createSession("s1");
		const sNew = createSession("s-new", { title: "Created In-Flight" });

		const loadPromise = useSessions.getState().load();

		expect(updateCallback).toBeDefined();
		updateCallback!([sNew]);

		// Snapshot only knows about s1
		deferred.resolve([s1]);
		await loadPromise;

		const sessions = useSessions.getState().sessions;
		expect(sessions.s1).toEqual(s1);
		expect(sessions["s-new"]?.title).toBe("Created In-Flight");
	});

	it("does not resurrect sessions removed in flight", async () => {
		const deferred = createDeferred<SessionMeta[]>();
		vi.mocked(listSessions).mockImplementation(() => deferred.promise);

		const s1 = createSession("s1");
		const s2 = createSession("s2");

		const loadPromise = useSessions.getState().load();

		expect(removeCallback).toBeDefined();
		// Event removes s1 while snapshot is in flight
		removeCallback!(["s1"]);

		// Backend snapshot returns both s1 and s2
		deferred.resolve([s1, s2]);
		await loadPromise;

		const sessions = useSessions.getState().sessions;
		expect(sessions.s1).toBeUndefined();
		expect(sessions.s2).toEqual(s2);
	});

	it("removes stale sessions that are not in the new snapshot and not updated in flight", async () => {
		useSessions.getState().upsert([createSession("s-stale")]);
		expect(useSessions.getState().sessions["s-stale"]).toBeDefined();

		const sActive = createSession("s-active");
		vi.mocked(listSessions).mockResolvedValue([sActive]);

		await useSessions.getState().load();

		const sessions = useSessions.getState().sessions;
		expect(sessions["s-stale"]).toBeUndefined();
		expect(sessions["s-active"]).toEqual(sActive);
	});

	it("prevents older overlapping load from overwriting newer successful load", async () => {
		const load1Deferred = createDeferred<SessionMeta[]>();
		const load2Deferred = createDeferred<SessionMeta[]>();

		let callCount = 0;
		vi.mocked(listSessions).mockImplementation(() => {
			callCount++;
			return callCount === 1 ? load1Deferred.promise : load2Deferred.promise;
		});

		const p1 = useSessions.getState().load();
		const p2 = useSessions.getState().load();

		const sV1 = createSession("s1", { title: "Version 1 (old)" });
		const sV2 = createSession("s1", { title: "Version 2 (new)" });

		// Load 2 resolves first with newer state
		load2Deferred.resolve([sV2]);
		await p2;

		expect(useSessions.getState().sessions.s1?.title).toBe("Version 2 (new)");

		// Load 1 finishes later with older state
		load1Deferred.resolve([sV1]);
		await p1;

		// The newer state must not have been overwritten by Load 1
		expect(useSessions.getState().sessions.s1?.title).toBe("Version 2 (new)");
	});

	it("deduplicates concurrent listener registration", async () => {
		const [p1, p2, p3] = [
			startSessionEvents(),
			startSessionEvents(),
			startSessionEvents(),
		];
		await Promise.all([p1, p2, p3]);

		expect(onSessionsUpdated).toHaveBeenCalledTimes(1);
		expect(onSessionsRemoved).toHaveBeenCalledTimes(1);
	});

	it("cleans up on partial listener failure and allows retry", async () => {
		const unlistenUpdatedMock = vi.fn();
		vi.mocked(onSessionsUpdated).mockResolvedValueOnce(unlistenUpdatedMock);
		vi.mocked(onSessionsRemoved).mockRejectedValueOnce(
			new Error("Tauri event registration failure"),
		);

		// First attempt fails partially
		await expect(startSessionEvents()).rejects.toThrow(
			"Tauri event registration failure",
		);

		// The listener that succeeded should be cleaned up immediately
		expect(unlistenUpdatedMock).toHaveBeenCalledTimes(1);

		// Subsequent attempt (retry) should work if both succeed
		const unlistenUpdatedRetry = vi.fn();
		const unlistenRemovedRetry = vi.fn();
		vi.mocked(onSessionsUpdated).mockResolvedValueOnce(unlistenUpdatedRetry);
		vi.mocked(onSessionsRemoved).mockResolvedValueOnce(unlistenRemovedRetry);

		await expect(startSessionEvents()).resolves.toBeUndefined();
		expect(onSessionsUpdated).toHaveBeenCalledTimes(2);
		expect(onSessionsRemoved).toHaveBeenCalledTimes(2);
	});

	it("load() propagates listener failure without corrupting store", async () => {
		vi.mocked(onSessionsUpdated).mockRejectedValueOnce(
			new Error("listener failed"),
		);

		await expect(useSessions.getState().load()).rejects.toThrow(
			"listener failed",
		);

		expect(useSessions.getState().sessions).toEqual({});
		expect(listSessions).not.toHaveBeenCalled();
	});

	it("direct upsert and remove update store", () => {
		const s1 = createSession("s1");
		const s2 = createSession("s2");

		useSessions.getState().upsert([s1, s2]);
		expect(useSessions.getState().sessions).toEqual({ s1, s2 });

		useSessions.getState().remove(["s1"]);
		expect(useSessions.getState().sessions).toEqual({ s2 });
	});

	it("applies origin-only changes and retains external origin across takeover", () => {
		const session = { ...createSession("terminal"), createdByApp: false };
		const { upsert } = useSessions.getState();
		upsert([session]);
		upsert([{ ...session, createdExternally: true }]);
		expect(useSessions.getState().sessions.terminal.createdExternally).toBe(true);
		upsert([{ ...session, createdExternally: true, createdByApp: true }]);
		expect(useSessions.getState().sessions.terminal).toMatchObject({ createdExternally: true, createdByApp: true });
	});

	it("preserves structural sharing: unchanged sessions keep identity and identical upsert does not mutate map", () => {
		const s1 = createSession("s1");
		const s2 = createSession("s2");
		useSessions.getState().upsert([s1, s2]);

		const initialMap = useSessions.getState().sessions;
		const initialS1 = initialMap.s1;

		// 1. Identical upsert: map reference does NOT change
		useSessions.getState().upsert([s1, s2]);
		expect(useSessions.getState().sessions).toBe(initialMap);

		// 2. Partial update to s2: s1 keeps exact reference identity, only s2 updates
		const s2Updated = { ...s2, title: "New Title" };
		useSessions.getState().upsert([s2Updated]);

		const nextMap = useSessions.getState().sessions;
		expect(nextMap).not.toBe(initialMap);
		expect(nextMap.s1).toBe(initialS1);
		expect(nextMap.s2).toBe(s2Updated);
	});

	it("coalesces high-frequency updates from onSessionsUpdated", async () => {
		vi.useFakeTimers();
		try {
			let updateCallback: ((sessions: SessionMeta[]) => void) | undefined;
			vi.mocked(onSessionsUpdated).mockImplementation(async (cb) => {
				updateCallback = cb;
				return vi.fn();
			});
			vi.mocked(onSessionsRemoved).mockResolvedValue(vi.fn());

			await startSessionEvents();
			expect(updateCallback).toBeDefined();

			const s1 = createSession("s1");
			// First event fires leading-edge immediately
			updateCallback!([{ ...s1, title: "Title 1" }]);
			expect(useSessions.getState().sessions.s1?.title).toBe("Title 1");

			// Rapid follow-up events within 250ms are throttled
			updateCallback!([{ ...s1, title: "Title 2" }]);
			updateCallback!([{ ...s1, title: "Title 3" }]);
			expect(useSessions.getState().sessions.s1?.title).toBe("Title 1");

			// Advance past coalesce window
			vi.advanceTimersByTime(250);

			// Settled with latest state
			expect(useSessions.getState().sessions.s1?.title).toBe("Title 3");
		} finally {
			vi.useRealTimers();
		}
	});

	it("bootstraps bounded sessions with summary, expands scopes on demand, and fetches single session meta", async () => {
		const s1 = createSession("s1", { workspaceId: "w1", title: "Recent 1" });
		const sOlder = createSession("s-old", { workspaceId: "w1", title: "Older 1" });
		const sRestored = createSession("s-last", { workspaceId: "w1", title: "Last Opened" });
		const w1 = createWorkspace("w1");

		vi.mocked(listWorkspaces).mockResolvedValue([w1]);
		vi.mocked(listSessionsBootstrap).mockResolvedValueOnce({
			sessions: [s1],
			summary: {
				totalSessions: 25,
				byWorkspace: { "code|w1": 25 },
				byCwd: { "code|w1|/test": 25 },
				byGroup: {},
				modeActivity: { code: { badge: 2, running: 1 } },
				inboxSessionBadge: 2,
			},
			hasMore: true,
			windowHours: 24,
		});

		await useSessions.getState().load();
		expect(listSessions).not.toHaveBeenCalled();
		expect(useSessions.getState().hasMore).toBe(true);
		expect(useSessions.getState().summary?.byWorkspace["code|w1"]).toBe(25);
		expect(useSessions.getState().sessions).toEqual({ s1 });

		vi.mocked(listSessionsPage).mockResolvedValueOnce({
			sessions: [sOlder],
			total: 25,
			hasMore: true,
		});
		await useSessions.getState().loadMoreForScope("w1|default", {
			mode: "code",
			workspaceId: "w1",
			excludePinned: true,
			offset: 1,
			limit: 25,
		});
		expect(useSessions.getState().sessions["s-old"]).toEqual(sOlder);

		vi.mocked(getSessionMeta).mockResolvedValueOnce(sRestored);
		const fetched = await useSessions.getState().fetchSessionMeta("s-last");
		expect(fetched).toEqual(sRestored);
		expect(useSessions.getState().sessions["s-last"]).toEqual(sRestored);
	});

	it("tracks contiguous scopeCursors from offset 0 so Pass-1 non-contiguous attention rows never skip intermediate sessions", async () => {
		// Bootstrap loaded recent s00..s01 + old awaiting s05 (3 loaded, but s02..s04 are unloaded between them).
		const s00 = createSession("s00", { workspaceId: "w1" });
		const s01 = createSession("s01", { workspaceId: "w1" });
		const s02 = createSession("s02", { workspaceId: "w1" });
		const s03 = createSession("s03", { workspaceId: "w1" });
		const s04 = createSession("s04", { workspaceId: "w1" });
		const s05 = createSession("s05", { workspaceId: "w1", attention: "awaiting" });

		vi.mocked(listSessionsBootstrap).mockResolvedValueOnce({
			sessions: [s00, s01, s05],
			summary: {
				totalSessions: 6,
				byWorkspace: { "code|w1": 6 },
				byCwd: {},
				byGroup: {},
				modeActivity: { code: { badge: 1, running: 0 } },
				inboxSessionBadge: 1,
			},
			hasMore: true,
			windowHours: 24,
		});
		await useSessions.getState().load();

		// First expand omits offset -> starts at 0 so s02/s03 are NEVER skipped!
		vi.mocked(listSessionsPage).mockResolvedValueOnce({
			sessions: [s00, s01, s02, s03],
			total: 6,
			hasMore: true,
		});
		await useSessions.getState().loadMoreForScope("w1|default", {
			mode: "code",
			workspaceId: "w1",
			excludePinned: true,
			limit: 4,
		});
		expect(listSessionsPage).toHaveBeenLastCalledWith({
			mode: "code",
			workspaceId: "w1",
			excludePinned: true,
			offset: 0,
			limit: 4,
		});
		expect(useSessions.getState().scopeCursors["w1|default"]).toEqual({
			nextOffset: 4,
			exhausted: false,
		});
		expect(useSessions.getState().sessions.s02).toEqual(s02);
		expect(useSessions.getState().sessions.s03).toEqual(s03);

		// Second expand continues contiguously from offset 4 and marks exhausted when hasMore=false.
		vi.mocked(listSessionsPage).mockResolvedValueOnce({
			sessions: [s04, s05],
			total: 6,
			hasMore: false,
		});
		await useSessions.getState().loadMoreForScope("w1|default", {
			mode: "code",
			workspaceId: "w1",
			excludePinned: true,
			limit: 4,
		});
		expect(listSessionsPage).toHaveBeenLastCalledWith({
			mode: "code",
			workspaceId: "w1",
			excludePinned: true,
			offset: 4,
			limit: 4,
		});
		expect(useSessions.getState().scopeCursors["w1|default"]).toEqual({
			nextOffset: 6,
			exhausted: true,
		});
		expect(useSessions.getState().sessions.s04).toEqual(s04);

		// Further un-offset calls on an exhausted scope are no-ops.
		const callsBefore = vi.mocked(listSessionsPage).mock.calls.length;
		await useSessions.getState().loadMoreForScope("w1|default", {
			mode: "code",
			workspaceId: "w1",
			excludePinned: true,
			limit: 4,
		});
		expect(vi.mocked(listSessionsPage).mock.calls.length).toBe(callsBefore);
	});

});
