import { useCallback, useSyncExternalStore } from "react";
import type { SessionMeta, Workspace } from "./contracts";
import { isInside } from "./paths";

export type ProjectSortMode = "recent" | "name";

export const PROJECT_PICKER_SORT_STORAGE_KEY = "ompws.projectPickerSort.v1";

const listeners = new Set<() => void>();

function isProjectSortMode(value: unknown): value is ProjectSortMode {
	return value === "recent" || value === "name";
}

export function readProjectSortMode(): ProjectSortMode {
	if (typeof localStorage === "undefined") return "recent";
	try {
		const raw = localStorage.getItem(PROJECT_PICKER_SORT_STORAGE_KEY);
		return isProjectSortMode(raw) ? raw : "recent";
	} catch {
		return "recent";
	}
}

export function writeProjectSortMode(mode: ProjectSortMode): void {
	if (typeof localStorage !== "undefined") {
		try {
			localStorage.setItem(PROJECT_PICKER_SORT_STORAGE_KEY, mode);
		} catch {
			// Ignore storage quota or private-mode errors.
		}
	}
	for (const listener of listeners) {
		listener();
	}
}

export function subscribeProjectSortMode(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key === PROJECT_PICKER_SORT_STORAGE_KEY) {
			listener();
		}
	};
	if (typeof window !== "undefined") {
		window.addEventListener("storage", onStorage);
	}
	return () => {
		listeners.delete(listener);
		if (typeof window !== "undefined") {
			window.removeEventListener("storage", onStorage);
		}
	};
}

export function useProjectSortMode(): [ProjectSortMode, (mode: ProjectSortMode) => void] {
	const mode = useSyncExternalStore<ProjectSortMode>(
		subscribeProjectSortMode,
		readProjectSortMode,
		() => "recent",
	);
	const setMode = useCallback((next: ProjectSortMode) => {
		writeProjectSortMode(next);
	}, []);
	return [mode, setMode];
}

function normalizePath(p: string): string {
	const clean = p.replace(/[\\/]+$/, "");
	if (clean.startsWith("/private/")) {
		return clean.slice("/private".length) || "/";
	}
	return clean || p;
}

function isInsideCanon(child: string, parent: string): boolean {
	if (!child || !parent) return false;
	if (isInside(child, parent)) return true;
	return isInside(normalizePath(child), normalizePath(parent));
}

function parseTimestamp(ts: string | null | undefined): number {
	if (!ts) return 0;
	const n = Date.parse(ts);
	return Number.isNaN(n) ? 0 : n;
}

/**
 * Compute newest unarchived session activity timestamp (ms) per workspace,
 * keyed by both `ws.id` and `ws.path` (plus normalized path when different).
 * Matches `src/features/sessions/grouping.ts` timestamp & path semantics.
 */
export function computeProjectActivityMap(
	sessions: Record<string, SessionMeta>,
	workspaces: readonly Workspace[],
): Map<string, number> {
	const activity = new Map<string, number>();
	const wsById = new Map<string, Workspace>();
	const nonGlobalWorkspaces: Workspace[] = [];
	const globalWorkspaces: Workspace[] = [];

	const initKey = (key: string) => {
		if (key && !activity.has(key)) activity.set(key, 0);
	};

	const bumpKey = (key: string, ts: number) => {
		if (!key) return;
		const prev = activity.get(key) ?? 0;
		if (ts > prev) activity.set(key, ts);
	};

	const bumpWorkspace = (ws: Workspace, ts: number) => {
		bumpKey(ws.id, ts);
		bumpKey(ws.path, ts);
		const norm = normalizePath(ws.path);
		if (norm !== ws.path) bumpKey(norm, ts);
	};

	for (const ws of workspaces) {
		wsById.set(ws.id, ws);
		initKey(ws.id);
		initKey(ws.path);
		const norm = normalizePath(ws.path);
		if (norm !== ws.path) initKey(norm);
		if (ws.kind === "global") globalWorkspaces.push(ws);
		else nonGlobalWorkspaces.push(ws);
	}

	for (const s of Object.values(sessions)) {
		if (s.archived) continue;
		const ts = parseTimestamp(s.updatedAt || s.createdAt);

		if (s.workspaceId) {
			const ws = wsById.get(s.workspaceId);
			if (ws) bumpWorkspace(ws, ts);
			continue;
		}

		if (!s.cwd) continue;

		// Fallback when workspaceId is missing: deepest non-global workspace containing s.cwd.
		let bestLen = -1;
		const matched: Workspace[] = [];
		for (const ws of nonGlobalWorkspaces) {
			if (!isInsideCanon(s.cwd, ws.path)) continue;
			const len = normalizePath(ws.path).length;
			if (len > bestLen) {
				bestLen = len;
				matched.length = 0;
				matched.push(ws);
			} else if (len === bestLen) {
				matched.push(ws);
			}
		}

		if (matched.length === 0) {
			const normCwd = normalizePath(s.cwd);
			for (const ws of globalWorkspaces) {
				if (normalizePath(ws.path) === normCwd) {
					matched.push(ws);
				}
			}
		}

		if (matched.length > 0) {
			for (const ws of matched) bumpWorkspace(ws, ts);
		} else {
			bumpKey(s.cwd, ts);
			const normCwd = normalizePath(s.cwd);
			if (normCwd !== s.cwd) bumpKey(normCwd, ts);
			if (s.repoRoot) {
				bumpKey(s.repoRoot, ts);
				const normRoot = normalizePath(s.repoRoot);
				if (normRoot !== s.repoRoot) bumpKey(normRoot, ts);
			}
		}
	}

	return activity;
}

export function sortProjects<T extends { name: string; path?: string; id?: string }>(
	items: readonly T[],
	opts: {
		sort: ProjectSortMode;
		currentKey?: string | null;
		keyOf: (item: T) => string;
		activityMs: (item: T) => number;
	},
): T[] {
	const { sort, currentKey, keyOf, activityMs } = opts;
	let pinned: T | undefined;
	const rest: T[] = [];

	for (const item of items) {
		if (pinned === undefined && currentKey != null && keyOf(item) === currentKey) {
			pinned = item;
		} else {
			rest.push(item);
		}
	}

	rest.sort((a, b) => {
		if (sort === "recent") {
			const diff = activityMs(b) - activityMs(a);
			if (diff !== 0) return diff;
		}
		const nameCmp = a.name.localeCompare(b.name);
		if (nameCmp !== 0) return nameCmp;
		return keyOf(a).localeCompare(keyOf(b));
	});

	return pinned !== undefined ? [pinned, ...rest] : rest;
}
