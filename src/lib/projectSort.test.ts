// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionMeta, Workspace } from "./contracts";
import {
	PROJECT_PICKER_SORT_STORAGE_KEY,
	computeProjectActivityMap,
	readProjectSortMode,
	sortProjects,
	writeProjectSortMode,
} from "./projectSort";

function makeWorkspace(overrides: Partial<Workspace> & Pick<Workspace, "id" | "name" | "path">): Workspace {
	return {
		kind: "project",
		sort: 0,
		mode: "code",
		...overrides,
	};
}

function makeSession(overrides: Partial<SessionMeta> & Pick<SessionMeta, "id" | "cwd">): SessionMeta {
	return {
		tool: "omp",
		file: `/tmp/${overrides.id}.jsonl`,
		title: overrides.id,
		label: "#1",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		parentId: null,
		groupId: null,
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
		...overrides,
	};
}

describe("projectSort storage", () => {
	beforeEach(() => {
		localStorage.clear();
	});
	afterEach(() => {
		localStorage.clear();
	});

	it("defaults to recent and persists changes under ompws.projectPickerSort.v1", () => {
		expect(readProjectSortMode()).toBe("recent");
		writeProjectSortMode("name");
		expect(localStorage.getItem(PROJECT_PICKER_SORT_STORAGE_KEY)).toBe("name");
		expect(readProjectSortMode()).toBe("name");
		writeProjectSortMode("recent");
		expect(readProjectSortMode()).toBe("recent");
	});

	it("falls back to recent when localStorage holds an invalid value", () => {
		localStorage.setItem(PROJECT_PICKER_SORT_STORAGE_KEY, "invalid-mode");
		expect(readProjectSortMode()).toBe("recent");
	});
});

describe("computeProjectActivityMap", () => {
	it("computes newest unarchived activity keyed by workspace id and path", () => {
		const workspaces: Workspace[] = [
			makeWorkspace({ id: "ws-a", name: "Alpha", path: "/repos/alpha" }),
			makeWorkspace({ id: "ws-b", name: "Beta", path: "/repos/beta" }),
			makeWorkspace({ id: "ws-c", name: "Gamma", path: "/repos/gamma" }),
		];
		const sessions: Record<string, SessionMeta> = {
			s1: makeSession({
				id: "s1",
				workspaceId: "ws-a",
				cwd: "/repos/alpha",
				updatedAt: "2026-04-01T10:00:00Z",
			}),
			s2: makeSession({
				id: "s2",
				workspaceId: "ws-a",
				cwd: "/repos/alpha/.worktrees/feat",
				updatedAt: "2026-04-05T10:00:00Z",
			}),
			// Archived session must be ignored even if newer.
			s3: makeSession({
				id: "s3",
				workspaceId: "ws-b",
				cwd: "/repos/beta",
				updatedAt: "2026-04-10T10:00:00Z",
				archived: true,
			}),
			// Falls back to createdAt when updatedAt is empty.
			s4: makeSession({
				id: "s4",
				workspaceId: "ws-b",
				cwd: "/repos/beta",
				createdAt: "2026-04-03T12:00:00Z",
				updatedAt: "",
			}),
		};

		const map = computeProjectActivityMap(sessions, workspaces);
		const tA = Date.parse("2026-04-05T10:00:00Z");
		const tB = Date.parse("2026-04-03T12:00:00Z");

		expect(map.get("ws-a")).toBe(tA);
		expect(map.get("/repos/alpha")).toBe(tA);
		expect(map.get("ws-b")).toBe(tB);
		expect(map.get("/repos/beta")).toBe(tB);
		expect(map.get("ws-c")).toBe(0);
		expect(map.get("/repos/gamma")).toBe(0);
	});

	it("falls back to deepest path match when workspaceId is missing, without letting global swallow children", () => {
		const workspaces: Workspace[] = [
			makeWorkspace({ id: "global", name: "全局", path: "/Users/dev", kind: "global" }),
			makeWorkspace({ id: "ws-parent", name: "Mono", path: "/Users/dev/mono" }),
			makeWorkspace({ id: "ws-child", name: "App", path: "/Users/dev/mono/packages/app" }),
		];
		const sessions: Record<string, SessionMeta> = {
			// Nested subdir matches deepest workspace (ws-child), not parent or global.
			s1: makeSession({
				id: "s1",
				workspaceId: null,
				cwd: "/private/Users/dev/mono/packages/app/src",
				updatedAt: "2026-05-02T00:00:00Z",
			}),
			// Session with explicit unknown workspaceId must NOT fall back to path matching.
			s2: makeSession({
				id: "s2",
				workspaceId: "other-mode-ws",
				cwd: "/Users/dev/mono",
				updatedAt: "2026-05-09T00:00:00Z",
			}),
		};

		const map = computeProjectActivityMap(sessions, workspaces);
		expect(map.get("ws-child")).toBe(Date.parse("2026-05-02T00:00:00Z"));
		expect(map.get("/Users/dev/mono/packages/app")).toBe(Date.parse("2026-05-02T00:00:00Z"));
		expect(map.get("ws-parent")).toBe(0);
		expect(map.get("global")).toBe(0);
	});
});

describe("sortProjects", () => {
	const items = [
		{ id: "c", name: "Charlie", path: "/p/c", activity: 100 },
		{ id: "a", name: "Alpha", path: "/p/a", activity: 300 },
		{ id: "b", name: "Beta", path: "/p/b", activity: 300 },
		{ id: "d", name: "Delta", path: "/p/d", activity: 500 },
	];

	it("sorts by recent activity descending with name tie-break, pinning current first", () => {
		const sorted = sortProjects(items, {
			sort: "recent",
			currentKey: "c",
			keyOf: (i) => i.id,
			activityMs: (i) => i.activity,
		});
		expect(sorted.map((i) => i.id)).toEqual(["c", "d", "a", "b"]);
		// Does not mutate input
		expect(items.map((i) => i.id)).toEqual(["c", "a", "b", "d"]);
	});

	it("sorts alphabetically by name while still pinning current first", () => {
		const sorted = sortProjects(items, {
			sort: "name",
			currentKey: "d",
			keyOf: (i) => i.id,
			activityMs: (i) => i.activity,
		});
		expect(sorted.map((i) => i.id)).toEqual(["d", "a", "b", "c"]);
	});

	it("handles missing or unmatched currentKey cleanly", () => {
		const sorted = sortProjects(items, {
			sort: "recent",
			currentKey: null,
			keyOf: (i) => i.id,
			activityMs: (i) => i.activity,
		});
		expect(sorted.map((i) => i.id)).toEqual(["d", "a", "b", "c"]);
	});
});
