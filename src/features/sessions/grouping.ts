import type { SessionMeta, SpaceMode, WorktreeInfo, Workspace } from "../../lib/contracts";
import { basename, isInside } from "../../lib/paths";

export interface BranchSubgroup {
	key: string;
	kind: "worktree" | "branch" | "default";
	label: string;
	/** True when the group was inferred from cwd because the worktree is gone. */
	deleted: boolean;
	/** True for the repo's main checkout (first entry of git_list_worktrees). */
	isMain: boolean;
	/** Filesystem path of the worktree/checkout this subgroup represents. */
	path?: string;
	/**
	 * Real directory sessions in this group run in — used for "new session in
	 * this worktree/branch checkout". Undefined when it cannot be determined.
	 */
	createCwd?: string;
	sessions: SessionMeta[];
	totalCount: number;
}

export interface WorkspaceGroup {
	workspace: Workspace;
	isGlobal: boolean;
	subgroups: BranchSubgroup[];
	/** Subgroups whose worktree dir was deleted — rendered in a dimmed folder
	 *  at the bottom of the project group instead of inline. */
	deletedSubgroups: BranchSubgroup[];
	hasMultipleSubgroups: boolean;
	totalCount: number;
	pinnedCount: number;
}

export interface GroupedSessionsResult {
	/** Dedicated pinned sessions list displayed at the very top of the sidebar. */
	pinnedSessions: SessionMeta[];
	/** 🌐 Global workspace pinned on top; null when the DB has no global row. */
	globalGroup: WorkspaceGroup | null;
	/** Sessions belonging to no project workspace (newest first). */
	unassigned: SessionMeta[];
	/** Unassigned sessions grouped by repoRoot ?? cwd, newest group first. */
	unassignedGroups: {
		key: string;
		cwd: string;
		label: string;
		sessions: SessionMeta[];
	}[];
	/** Unassigned sessions whose worktree was deleted (dimmed bucket). */
	deletedSessions: SessionMeta[];
	workspaceGroups: WorkspaceGroup[];
	totalVisible: number;
}

export interface GroupingOptions {
	showArchived?: boolean;
	/**
	 * Live git worktrees per workspace id (`stores/worktrees.ts`). When a
	 * workspace has a list, every entry becomes a subgroup — including empty
	 * ones — and sessions attach by deepest cwd containment.
	 */
	worktrees?: Record<string, WorktreeInfo[]>;
	/**
	 * Space mode filter: only sessions recorded in this space are grouped;
	 * other modes' sessions are invisible to every bucket.
	 */
	mode?: SpaceMode;
	/**
	 * When set, inside every list keep pinned-first, then ids present in the map
	 * by rank asc, ids absent (new) first by updatedAt desc.
	 */
	frozenOrder?: ReadonlyMap<string, number>;
	/**
	 * When set (pointer over list), freeze project & unassigned-group order
	 * by rank asc; ids absent (new) fall back to normal sort.
	 */
	frozenProjectOrder?: ReadonlyMap<string, number>;
	frozenUnassignedGroupOrder?: ReadonlyMap<string, number>;
	/**
	 * Previous render's order used to apply `reorderThresholdMs` when sorting
	 * by `updatedAt`, preventing active sessions/projects from leapfrogging.
	 */
	previousOrder?: PreviousSidebarOrder;
	/**
	 * Minimum timestamp lead (ms) required for an existing item to overtake a
	 * higher-ranked item when sorting by `updatedAt`. Defaults to
	 * `DEFAULT_REORDER_THRESHOLD_MS` when `previousOrder` is provided; 0 disables.
	 */
	reorderThresholdMs?: number;
	/**
	 * Run-start timestamps (ms) for active (`needsAttention`) sessions so
	 * multiple simultaneously running sessions stay ordered by start time.
	 */
	runStartedAt?: ReadonlyMap<string, number>;
	/**
	 * Default true. When false, every workspace collapses to ONE flat
	 * `default`/`isMain` subgroup (no worktree/branch split, no deleted-worktree
	 * folder) and deleted-worktree unassigned sessions join the normal list.
	 */
	groupByWorktree?: boolean;
	/** When true, show ONLY archived sessions regardless of showArchived. */
	archivedOnly?: boolean;
	/** Default true. Hide external sessions without losing their children's archive ancestry. */
	showExternalSessions?: boolean;
	/** Conversation sort order within groups. Default "updated". */
	sessionSort?: "updated" | "created" | "title";
	/** Project workspace sort order. Default "custom". */
	projectSort?: "custom" | "updated" | "name";
}

/**
 * Default timestamp lead (ms) required for an existing session or project to
 * overtake a higher-ranked item when sorting by `updatedAt`.
 */
export const DEFAULT_REORDER_THRESHOLD_MS = 60_000;

export interface PreviousSidebarOrder {
	sessions: ReadonlyMap<string, number>;
	projects: ReadonlyMap<string, number>;
	unassignedGroups: ReadonlyMap<string, number>;
}

/** Label for the collapsed unassigned bucket (PLAN.md §66 未归档桶). */
export const UNASSIGNED_LABEL = "未归入工作区";

/** Label for the bucket holding sessions whose worktree dir was deleted. */
export const DELETED_LABEL = "已清理的工作树";

/** True when the session needs the user *now*: a turn in flight or a pending
 * question. Terminal marks (review/error/interrupted/unread) stay folded by
 * paging — unread is signalled by the blue dot + collapsed-group unread
 * bubble, and making it sticky flooded real libraries where nearly every
 * past session is interrupted-with-unread. */
export function needsAttention(s: SessionMeta): boolean {
	return (
		s.status === "working" ||
		s.status === "awaiting_approval" ||
		s.status === "awaiting_answer"
	);
}

/** Rank of every session id in the current grouped output, all lists, in render order. */
export function snapshotOrder(g: GroupedSessionsResult): Map<string, number> {
	const order = new Map<string, number>();
	let rank = 0;

	const add = (id: string) => {
		if (!order.has(id)) {
			order.set(id, rank++);
		}
	};

	for (const s of g.pinnedSessions) {
		add(s.id);
	}

	if (g.globalGroup) {
		for (const sub of g.globalGroup.subgroups) {
			for (const s of sub.sessions) add(s.id);
		}
		for (const sub of g.globalGroup.deletedSubgroups) {
			for (const s of sub.sessions) add(s.id);
		}
	}

	for (const wg of g.workspaceGroups) {
		for (const sub of wg.subgroups) {
			for (const s of sub.sessions) add(s.id);
		}
		for (const sub of wg.deletedSubgroups) {
			for (const s of sub.sessions) add(s.id);
		}
	}

	for (const s of g.unassigned) {
		add(s.id);
	}

	for (const s of g.deletedSessions) {
		add(s.id);
	}

	return order;
}

/** Rank of every project workspace and unassigned directory group in render order. */
export function snapshotProjectOrder(g: GroupedSessionsResult): {
	projects: Map<string, number>;
	unassignedGroups: Map<string, number>;
} {
	const projects = new Map<string, number>();
	g.workspaceGroups.forEach((wg, i) => projects.set(wg.workspace.id, i));
	const unassignedGroups = new Map<string, number>();
	g.unassignedGroups.forEach((ug, i) => unassignedGroups.set(ug.key, i));
	return { projects, unassignedGroups };
}

/** Full sidebar order snapshot (sessions, projects, unassigned directory groups). */
export function snapshotSidebarOrder(g: GroupedSessionsResult): PreviousSidebarOrder {
	return {
		sessions: snapshotOrder(g),
		...snapshotProjectOrder(g),
	};
}

function normalizePath(p: string): string {
	const clean = p.replace(/\/+$/, "");
	if (clean.startsWith("/private/")) {
		return clean.slice("/private".length);
	}
	return clean;
}

function isInsideCanon(child: string, parent: string): boolean {
	if (isInside(child, parent)) return true;
	return isInside(normalizePath(child), normalizePath(parent));
}

/** Matches session against a search query across title, label, branch, worktree, model, lastAssistant, and cwd relative to workspace/basename. */
export function matchesSearch(
	session: SessionMeta,
	query: string,
	workspacePath?: string,
): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;

	const tokens = q.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return true;

	// CWD: match relative to workspace path or basename — never the shared absolute prefix (G10).
	let cwdTerm = "";
	if (session.cwd) {
		if (workspacePath && isInsideCanon(session.cwd, workspacePath)) {
			const normCwd = normalizePath(session.cwd);
			const normWs = normalizePath(workspacePath);
			const rel = normCwd.startsWith(normWs)
				? normCwd.slice(normWs.length).replace(/^\/+/, "")
				: "";
			cwdTerm = rel ? `${rel} ${basename(session.cwd)}` : basename(session.cwd);
		} else {
			cwdTerm = basename(session.cwd);
		}
	}

	const title = session.title?.toLowerCase() ?? "";
	const label = session.label?.toLowerCase() ?? "";
	const branch = session.git?.branch?.toLowerCase() ?? "";
	const worktree = session.git?.worktree?.toLowerCase() ?? "";
	const model = session.model?.toLowerCase() ?? "";
	const lastAssistant = session.lastAssistant?.toLowerCase() ?? "";
	const searchableCwd = cwdTerm.toLowerCase();

	// AND matching for whitespace-separated tokens
	for (const token of tokens) {
		const matchesToken =
			title.includes(token) ||
			label.includes(token) ||
			branch.includes(token) ||
			worktree.includes(token) ||
			model.includes(token) ||
			lastAssistant.includes(token) ||
			searchableCwd.includes(token);
		if (!matchesToken) {
			return false;
		}
	}

	return true;
}

/**
 * Side chats (forks with `parentId`) are real sessions only once their first
 * user message lands: `createSideChat` forks without a prompt, so a fork
 * row that is still blank in every content signal (untitled, unlabeled,
 * nothing replied, no turn in flight, no pending mark, nothing unread) is an
 * unsent stub / a fork file that never received a prompt — it must not
 * surface in the sidebar. Non-fork sessions are exempt: blank main drafts are
 * governed by the caller's `isBlankDraft` + composer-activity check, which
 * keeps a draft row while the user is typing into it (forks have no such
 * main-composer draft, so no override is needed here).
 */
export function isEmptySideChat(s: SessionMeta): boolean {
	return (
		s.kind !== "fork" &&
		s.parentId !== null &&
		s.status === "idle" &&
		!s.pending &&
		!s.unread &&
		!s.title.trim() &&
		!s.label.trim() &&
		!s.lastAssistant
	);
}

/**
 * Reorder an already sorted list so every side chat (`kind === "side"`) sits
 * right after its parent (oldest-first among siblings keeps the given order).
 * Side chats whose parent is not in the list keep their original position.
 */
export function nestSideChats(sorted: SessionMeta[]): SessionMeta[] {
	if (!sorted.some((s) => s.kind === "side")) return sorted;
	const ids = new Set(sorted.map((s) => s.id));
	const kids = new Map<string, SessionMeta[]>();
	for (const s of sorted) {
		if (s.kind === "side" && s.parentId && s.parentId !== s.id && ids.has(s.parentId)) {
			kids.set(s.parentId, [...(kids.get(s.parentId) ?? []), s]);
		}
	}
	const out: SessionMeta[] = [];
	const emitted = new Set<string>();
	const emit = (s: SessionMeta) => {
		if (emitted.has(s.id)) return;
		emitted.add(s.id);
		out.push(s);
		for (const k of kids.get(s.id) ?? []) emit(k);
	};
	for (const s of sorted) {
		const nested = s.kind === "side" && s.parentId && s.parentId !== s.id && ids.has(s.parentId);
		if (!nested) emit(s);
	}
	// Cycles of side chats (never produced by the backend) still render.
	for (const s of sorted) emit(s);
	return out;
}

export function isExternalSession(session: SessionMeta): boolean {
	return session.createdExternally ?? (session.createdByApp === false);
}

/** Filters a session list by archive status, empty side chats, and archive cascade. */
export function filterSessions(
	sessions: SessionMeta[],
	options: GroupingOptions = {},
): SessionMeta[] {
	const { showArchived = false, archivedOnly = false } = options;

	const sessionById = new Map<string, SessionMeta>();
	for (const s of sessions) {
		sessionById.set(s.id, s);
	}

	// Cascades archive state: if any ancestor is archived, children are also treated as archived.
	// Archive cascade never hides a child that is live, pinned, pending, working or awaiting (G13).
	const isArchivedCascaded = (s: SessionMeta): boolean => {
		if (s.archived) return true;
		if (
			s.live ||
			s.pinned ||
			Boolean(s.pending) ||
			s.status === "working" ||
			s.status === "awaiting_approval" ||
			s.status === "awaiting_answer" ||
			// Full forks are independent sessions: the parent's archive never hides them.
			s.kind === "fork"
		) {
			return false;
		}
		let curr = s;
		const visited = new Set<string>([s.id]);
		while (curr.parentId) {
			if (visited.has(curr.parentId)) break;
			visited.add(curr.parentId);
			const parent = sessionById.get(curr.parentId);
			if (!parent) break;
			if (parent.archived) return true;
			curr = parent;
		}
		return false;
	};

	return sessions.filter((session) => {
		if (options.showExternalSessions === false && isExternalSession(session)) return false;
		// Zero-message side chats are never listed (see isEmptySideChat).
		if (isEmptySideChat(session)) {
			return false;
		}
		if (archivedOnly) {
			return isArchivedCascaded(session);
		}
		if (!showArchived && isArchivedCascaded(session)) {
			return false;
		}

		return true;
	});
}

function parseTimestamp(ts: string | null | undefined): number {
	if (!ts) return 0;
	const n = Date.parse(ts);
	return Number.isNaN(n) ? 0 : n;
}

function buildSessionTimeMap(
	sessions: readonly SessionMeta[],
	sessionSort: GroupingOptions["sessionSort"] = "updated",
	runStartedAt?: ReadonlyMap<string, number>,
): Map<string, number> {
	const map = new Map<string, number>();
	for (const s of sessions) {
		if (sessionSort === "updated" && runStartedAt && needsAttention(s)) {
			const started = runStartedAt.get(s.id);
			if (started !== undefined) {
				map.set(s.id, started);
				continue;
			}
		}
		const ts =
			sessionSort === "created"
				? s.createdAt || s.updatedAt
				: s.updatedAt || s.createdAt;
		map.set(s.id, parseTimestamp(ts));
	}
	return map;
}

/**
 * Sort `items` newest-first by `getSortTime`, while preserving `prevRank` order
 * for existing items unless `canOvertake(curr, prev)` holds (by default,
 * `curr` leads `prev` by at least `thresholdMs`). Fresh items not in `prevRank`
 * are merged at their `getSortTime` position.
 */
export function sortWithThreshold<T>(
	items: readonly T[],
	getId: (item: T) => string,
	getSortTime: (item: T) => number,
	prevRank: ReadonlyMap<string, number> | undefined,
	thresholdMs: number,
	tieBreak?: (a: T, b: T) => number,
	canOvertake?: (curr: T, prev: T) => boolean,
): T[] {
	if (items.length <= 1) return [...items];

	const compareFresh = (a: T, b: T): number => {
		const diff = getSortTime(b) - getSortTime(a);
		if (diff !== 0) return diff;
		return tieBreak ? tieBreak(a, b) : 0;
	};

	if (!prevRank || prevRank.size === 0 || thresholdMs <= 0) {
		return [...items].sort(compareFresh);
	}

	const existing: T[] = [];
	const fresh: T[] = [];
	for (const item of items) {
		if (prevRank.has(getId(item))) {
			existing.push(item);
		} else {
			fresh.push(item);
		}
	}

	existing.sort((a, b) => prevRank.get(getId(a))! - prevRank.get(getId(b))!);

	const overtakes =
		canOvertake ??
		((curr: T, prev: T) => getSortTime(curr) - getSortTime(prev) >= thresholdMs);

	for (let i = 1; i < existing.length; i++) {
		const curr = existing[i];
		let target = i;
		while (target > 0 && overtakes(curr, existing[target - 1])) {
			target--;
		}
		if (target !== i) {
			existing.splice(i, 1);
			existing.splice(target, 0, curr);
		}
	}

	if (fresh.length === 0) return existing;

	fresh.sort(compareFresh);
	const merged: T[] = [];
	let fi = 0;
	let ei = 0;
	while (fi < fresh.length && ei < existing.length) {
		if (getSortTime(fresh[fi]) >= getSortTime(existing[ei])) {
			merged.push(fresh[fi++]);
		} else {
			merged.push(existing[ei++]);
		}
	}
	while (fi < fresh.length) merged.push(fresh[fi++]);
	while (ei < existing.length) merged.push(existing[ei++]);
	return merged;
}

function createSessionComparator(
	timeMap: ReadonlyMap<string, number>,
	frozenOrder?: ReadonlyMap<string, number>,
	sessionSort: GroupingOptions["sessionSort"] = "updated",
): (a: SessionMeta, b: SessionMeta) => number {
	return (a: SessionMeta, b: SessionMeta): number => {
		if (a.pinned !== b.pinned) {
			return a.pinned ? -1 : 1;
		}

		if (frozenOrder) {
			const rankA = frozenOrder.get(a.id);
			const rankB = frozenOrder.get(b.id);

			if (rankA !== undefined && rankB !== undefined) {
				if (rankA !== rankB) return rankA - rankB;
				return a.id.localeCompare(b.id);
			}

			if (rankA === undefined && rankB !== undefined) {
				return -1; // absent (new) first
			}
			if (rankA !== undefined && rankB === undefined) {
				return 1;
			}
		}

		if (sessionSort === "title") {
			const nameA = (a.title || a.label || "").trim();
			const nameB = (b.title || b.label || "").trim();
			const cmp = nameA.localeCompare(nameB);
			if (cmp !== 0) return cmp;
		}

		const timeA = timeMap.get(a.id) ?? 0;
		const timeB = timeMap.get(b.id) ?? 0;
		return timeB - timeA;
	};
}

/**
 * Recover a worktree name from a cwd path when live git metadata is gone
 * (worktree deleted after merge). Matches `<repo>/.worktrees/<name>` and
 * `<repo>/.cache/wt-<name>` layouts; returns null for anything else.
 */
export function inferWorktreeName(cwd: string): string | null {
	const m =
		cwd.match(/[/\\]\.worktrees[/\\]([^/\\]+)/) ??
		cwd.match(/[/\\]\.cache[/\\](wt-[^/\\]+)/);
	return m ? m[1] : null;
}

/**
 * Creates subgroups by worktree/branch.
 * If sessions belong to more than 1 worktree/branch, hasMultipleSubgroups = true.
 *
 * When `worktrees` (a live `git_list_worktrees` result; first entry = main
 * checkout) is given, every listed worktree yields a subgroup — including
 * ones with zero sessions — keyed `wtp:<path>`, labeled by branch name
 * (falling back to the dir basename). Sessions attach by sessionIds first,
 * then deepest cwd containment; sessions matching no listed worktree fall back to the
 * badge/inferred bucketing below.
 */
export function createSubgroups(
	sessions: SessionMeta[],
	worktrees?: WorktreeInfo[],
	customCompare?: (a: SessionMeta, b: SessionMeta) => number,
	sortSessions?: (items: SessionMeta[]) => SessionMeta[],
): { subgroups: BranchSubgroup[]; hasMultipleSubgroups: boolean } {
	if (sessions.length === 0 && (!worktrees || worktrees.length === 0)) {
		return { subgroups: [], hasMultipleSubgroups: false };
	}

	const timeMap = customCompare || sortSessions ? null : buildSessionTimeMap(sessions);
	const compare = customCompare ?? (timeMap ? createSessionComparator(timeMap) : undefined);
	const sortList = sortSessions ?? ((items: SessionMeta[]) => [...items].sort(compare!));
	const bucketMap = new Map<
		string,
		{
			kind: "worktree" | "branch" | "default";
			label: string;
			deleted: boolean;
			isMain: boolean;
			items: SessionMeta[];
		}
	>();

	// G8: Precompute WorktreeInfo.sessionIds lookup
	const wtBySessionId = new Map<string, WorktreeInfo>();
	if (worktrees) {
		for (const w of worktrees) {
			if (w.sessionIds) {
				for (const sid of w.sessionIds) {
					wtBySessionId.set(sid, w);
				}
			}
		}
	}

	// G20: Precompute path length sort, normalized path, and isWtDir once
	const liveWorktrees = worktrees
		? worktrees
				.map((w) => ({
					wt: w,
					normPath: normalizePath(w.path),
					isWtDir: inferWorktreeName(w.path) !== null,
				}))
				.sort((a, b) => b.wt.path.length - a.wt.path.length)
		: null;

	const worktreeItems = new Map<string, SessionMeta[]>();
	const hasLiveList = Boolean(liveWorktrees && liveWorktrees.length > 0);

	for (const s of sessions) {
		// 1. Direct sessionIds attachment (G8)
		const directWt = wtBySessionId.get(s.id);
		if (directWt) {
			const items = worktreeItems.get(directWt.path) ?? [];
			items.push(s);
			worktreeItems.set(directWt.path, items);
			continue;
		}

		// 2. Canonical-aware deepest cwd containment (G8)
		if (liveWorktrees && liveWorktrees.length > 0) {
			const inWtDir = inferWorktreeName(s.cwd) !== null;
			const normCwd = normalizePath(s.cwd);
			const matched = liveWorktrees.find(
				(w) =>
					(isInside(s.cwd, w.wt.path) || isInside(normCwd, w.normPath)) &&
					(!inWtDir || w.isWtDir),
			);
			if (matched) {
				const items = worktreeItems.get(matched.wt.path) ?? [];
				items.push(s);
				worktreeItems.set(matched.wt.path, items);
				continue;
			}
		}

		let key = "default";
		let kind: "worktree" | "branch" | "default" = "default";
		let label = "其他";
		let deleted = false;
		let isMain = false;

		// G9: A cwd inside a `.worktrees/<n>` / `.cache/wt-<n>` dir that matches no
		// entry of a non-empty live list is deleted, even with a stale git badge.
		const inferred = inferWorktreeName(s.cwd);
		if (hasLiveList && inferred !== null) {
			key = `wt:${inferred}`;
			kind = "worktree";
			label = inferred;
			deleted = true;
		} else if (s.git?.worktree) {
			key = `wt:${s.git.worktree}`;
			kind = "worktree";
			const parts = s.git.worktree.split(/[/\\]/);
			label = parts[parts.length - 1] || s.git.worktree;
		} else if (s.git?.branch) {
			key = `br:${s.git.branch}`;
			kind = "branch";
			label = s.git.branch;
			// G18: before the worktree list loads (worktrees === undefined),
			// main-checkout badge buckets are treated as main so there's no layout jump.
			if (worktrees === undefined) {
				isMain = true;
			}
		} else {
			if (inferred) {
				key = `wt:${inferred}`;
				kind = "worktree";
				label = inferred;
				deleted = true;
			}
		}

		let bucket = bucketMap.get(key);
		if (!bucket) {
			bucket = { kind, label, deleted, isMain, items: [] };
			bucketMap.set(key, bucket);
		}
		bucket.items.push(s);
	}

	const subgroups: BranchSubgroup[] = [];

	// Live worktree subgroups first: main checkout, then the rest alphabetical
	// by label (the list order itself is path-length sorted, so reorder here).
	if (worktrees) {
		const wtSubs = worktrees.map((wt, index) => ({
			wt,
			sub: {
				key: `wtp:${wt.path}`,
				kind: "worktree" as const,
				label: wt.branch ?? basename(wt.path),
				deleted: false,
				isMain: index === 0,
				path: wt.path,
				createCwd: wt.path,
				sessions: nestSideChats(sortList(worktreeItems.get(wt.path) ?? [])),
				totalCount: worktreeItems.get(wt.path)?.length ?? 0,
			},
		}));
		wtSubs.sort((a, b) => {
			if (a.sub.isMain !== b.sub.isMain) return a.sub.isMain ? -1 : 1;
			return a.sub.label.localeCompare(b.sub.label);
		});
		for (const { sub } of wtSubs) subgroups.push(sub);
	}

	subgroups.push(
		...Array.from(bucketMap.entries()).map(([key, bucket]) => ({
			key,
			kind: bucket.kind,
			label: bucket.label,
			deleted: bucket.deleted,
			isMain: bucket.isMain,
			createCwd: bucket.items[0]?.cwd,
			sessions: nestSideChats(sortList(bucket.items)),
			totalCount: bucket.items.length,
		})),
	);

	// Live groups first (main/default before other worktrees/branches), deleted last.
	subgroups.sort((a, b) => {
		if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
		if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
		if (a.kind === "default" && b.kind !== "default") return -1;
		if (b.kind === "default" && a.kind !== "default") return 1;
		return a.label.localeCompare(b.label);
	});

	// Multiple live buckets means real worktree/branch spread; deleted groups
	// render in a separate folder and don't count.
	const hasMultipleSubgroups = subgroups.filter((s) => !s.deleted).length > 1;

	return { subgroups, hasMultipleSubgroups };
}

/**
 * Main grouping function (PLAN.md §66-67):
 * 1. Filters sessions by query and archive status.
 * 2. 🌐 Global workspace pinned on top (sessions under globalDir, not the
 *    unassigned bucket).
 * 3. Project workspaces follow in sort order, subgroups by live worktree
 *    (`GroupingOptions.worktrees`) or worktree/branch badge; sessions whose
 *    worktree dir is gone land in `deletedSubgroups` per workspace.
 * 4. Unassigned ("未归入工作区") bucket + "已清理的工作树" bucket for unassigned
 *    sessions whose worktree directory is gone — kept visible (dimmed)
 *    instead of silently evaporating.
 */
export function groupSessions(
	allSessions: SessionMeta[] | Record<string, SessionMeta>,
	workspaces: Workspace[],
	options: GroupingOptions = {},
): GroupedSessionsResult {
	const sessionList = Array.isArray(allSessions)
		? allSessions
		: Object.values(allSessions);

	// Space filter first: sessions of other modes never enter any bucket,
	// and workspaces of other modes never claim a session.
	const mode = options.mode ?? "code";
	const modeSessions = sessionList.filter((s) => s.mode === mode);
	const modeWorkspaces = workspaces.filter((w) => w.mode === mode);
	const visibleSessions = filterSessions(modeSessions, options);

	const sessionSort = options.sessionSort ?? "updated";
	const projectSort = options.projectSort ?? "custom";
	const thresholdMs =
		options.reorderThresholdMs ??
		(options.previousOrder ? DEFAULT_REORDER_THRESHOLD_MS : 0);
	const actualTimeMap = buildSessionTimeMap(visibleSessions, sessionSort);
	const timeMap =
		sessionSort === "updated" && options.runStartedAt
			? buildSessionTimeMap(visibleSessions, sessionSort, options.runStartedAt)
			: actualTimeMap;
	const compare = createSessionComparator(timeMap, options.frozenOrder, sessionSort);
	const sortSessionList = (items: SessionMeta[]): SessionMeta[] => {
		if (
			options.frozenOrder ||
			sessionSort !== "updated" ||
			!options.previousOrder?.sessions ||
			thresholdMs <= 0
		) {
			return [...items].sort(compare);
		}
		const prevSessions = options.previousOrder.sessions;
		const canOvertake = (curr: SessionMeta, prev: SessionMeta): boolean => {
			if (needsAttention(curr) && needsAttention(prev)) {
				return (timeMap.get(curr.id) ?? 0) - (timeMap.get(prev.id) ?? 0) >= thresholdMs;
			}
			const currTs = actualTimeMap.get(curr.id) ?? 0;
			const prevTs = Math.max(actualTimeMap.get(prev.id) ?? 0, timeMap.get(prev.id) ?? 0);
			return currTs - prevTs >= thresholdMs;
		};
		return sortWithThreshold(
			items,
			(s) => s.id,
			(s) => timeMap.get(s.id) ?? 0,
			prevSessions,
			thresholdMs,
			undefined,
			canOvertake,
		);
	};

	const globalWs = modeWorkspaces.find((w) => w.kind === "global") ?? null;
	const unsortedProjectWorkspaces = modeWorkspaces.filter((w) => w.kind !== "global");
	// Bucket sessions by resolved workspace membership.
	const sessionMap = new Map<string, SessionMeta[]>();
	for (const ws of unsortedProjectWorkspaces) {
		sessionMap.set(ws.id, []);
	}
	const globalSessions: SessionMeta[] = [];
	const unassignedSessions: SessionMeta[] = [];

	for (const s of visibleSessions) {
		if (s.workspaceId && sessionMap.has(s.workspaceId)) {
			sessionMap.get(s.workspaceId)!.push(s);
		} else if (globalWs && s.workspaceId === globalWs.id) {
			globalSessions.push(s);
		} else {
			unassignedSessions.push(s);
		}
	}

	const projectLatestTime = new Map<string, number>();
	if (projectSort === "updated") {
		for (const ws of unsortedProjectWorkspaces) {
			let newest = 0;
			for (const s of sessionMap.get(ws.id) ?? []) {
				const ts = actualTimeMap.get(s.id) ?? 0;
				if (ts > newest) newest = ts;
			}
			projectLatestTime.set(ws.id, newest);
		}
	}
	const projectTieBreak = (a: Workspace, b: Workspace) =>
		(a.sort - b.sort) || a.name.localeCompare(b.name);
	const projectWorkspaces = (() => {
		if (options.frozenProjectOrder) {
			const frozen = options.frozenProjectOrder;
			return [...unsortedProjectWorkspaces].sort((a, b) => {
				const rA = frozen.get(a.id);
				const rB = frozen.get(b.id);
				if (rA !== undefined && rB !== undefined) {
					return rA !== rB ? rA - rB : projectTieBreak(a, b);
				}
				if (rA === undefined && rB !== undefined) return -1;
				if (rA !== undefined && rB === undefined) return 1;
				if (projectSort === "name") {
					return a.name.localeCompare(b.name) || (a.sort - b.sort);
				}
				if (projectSort === "updated") {
					const diff = (projectLatestTime.get(b.id) ?? 0) - (projectLatestTime.get(a.id) ?? 0);
					if (diff !== 0) return diff;
				}
				return projectTieBreak(a, b);
			});
		}
		if (projectSort === "updated" && options.previousOrder?.projects && thresholdMs > 0) {
			return sortWithThreshold(
				unsortedProjectWorkspaces,
				(ws) => ws.id,
				(ws) => projectLatestTime.get(ws.id) ?? 0,
				options.previousOrder.projects,
				thresholdMs,
				projectTieBreak,
			);
		}
		return [...unsortedProjectWorkspaces].sort((a, b) => {
			if (projectSort === "name") {
				return a.name.localeCompare(b.name) || (a.sort - b.sort);
			}
			if (projectSort === "updated") {
				const diff = (projectLatestTime.get(b.id) ?? 0) - (projectLatestTime.get(a.id) ?? 0);
				if (diff !== 0) return diff;
			}
			return projectTieBreak(a, b);
		});
	})();

	// Split unassigned: sessions on deleted worktrees go to a dedicated dimmed
	// bucket instead of vanishing (or polluting the live list).
	const groupByWorktree = options.groupByWorktree ?? true;
	const isDeletedWt = (s: SessionMeta) =>
		groupByWorktree && !s.git?.worktree && !s.git?.branch && inferWorktreeName(s.cwd) !== null;
	const unassignedLive = unassignedSessions.filter((s) => !s.pinned && !isDeletedWt(s));
	const unassignedDeleted = unassignedSessions.filter((s) => !s.pinned && isDeletedWt(s));

	const pinnedSessions = sortSessionList(visibleSessions.filter((s) => s.pinned));
	const unassigned = nestSideChats(sortSessionList(unassignedLive));
	const deletedSessions = nestSideChats(sortSessionList(unassignedDeleted));

	// Group unassigned live sessions by repoRoot ?? cwd (Contract 5 / G15)
	const unassignedGroupMap = new Map<string, SessionMeta[]>();
	for (const s of unassignedLive) {
		const root = s.repoRoot ?? s.cwd;
		let arr = unassignedGroupMap.get(root);
		if (!arr) {
			arr = [];
			unassignedGroupMap.set(root, arr);
		}
		arr.push(s);
	}

	const rawUnassignedGroups: {
		key: string;
		cwd: string;
		label: string;
		sessions: SessionMeta[];
		newestTime: number;
	}[] = [];

	for (const [cwd, items] of unassignedGroupMap.entries()) {
		const sorted = nestSideChats(sortSessionList(items));
		let newest = 0;
		for (const item of items) {
			const t = actualTimeMap.get(item.id) ?? 0;
			if (t > newest) newest = t;
		}
		rawUnassignedGroups.push({
			key: cwd,
			cwd,
			label: basename(cwd) || cwd,
			sessions: sorted,
			newestTime: newest,
		});
	}

	// Newest group first
	const orderedUnassignedGroups = (() => {
		if (options.frozenUnassignedGroupOrder) {
			const frozen = options.frozenUnassignedGroupOrder;
			return [...rawUnassignedGroups].sort((a, b) => {
				const rA = frozen.get(a.key);
				const rB = frozen.get(b.key);
				if (rA !== undefined && rB !== undefined) return rA - rB;
				if (rA === undefined && rB !== undefined) return -1;
				if (rA !== undefined && rB === undefined) return 1;
				return b.newestTime - a.newestTime;
			});
		}
		if (options.previousOrder?.unassignedGroups && thresholdMs > 0) {
			return sortWithThreshold(
				rawUnassignedGroups,
				(g) => g.key,
				(g) => g.newestTime,
				options.previousOrder.unassignedGroups,
				thresholdMs,
			);
		}
		return [...rawUnassignedGroups].sort((a, b) => b.newestTime - a.newestTime);
	})();
	const unassignedGroups = orderedUnassignedGroups.map(({ key, cwd, label, sessions }) => ({
		key,
		cwd,
		label,
		sessions,
	}));

	const splitSubgroups = (
		all: BranchSubgroup[],
	): { live: BranchSubgroup[]; deleted: BranchSubgroup[] } => {
		const live: BranchSubgroup[] = [];
		const deleted: BranchSubgroup[] = [];
		for (const sg of all) {
			if (sg.deleted) {
				deleted.push(sg);
			} else {
				live.push(sg);
			}
		}
		return { live, deleted };
	};

	const buildSubgroups = (
		items: SessionMeta[],
		wts: WorktreeInfo[] | undefined,
		ws: Workspace,
	): { live: BranchSubgroup[]; deleted: BranchSubgroup[] } => {
		if (!groupByWorktree) {
			if (items.length === 0) return { live: [], deleted: [] };
			return {
				live: [
					{
						key: "default",
						kind: "default",
						label: "其他",
						deleted: false,
						isMain: true,
						createCwd: ws.path,
						sessions: nestSideChats(sortSessionList(items)),
						totalCount: items.length,
					},
				],
				deleted: [],
			};
		}
		return splitSubgroups(createSubgroups(items, wts, compare, sortSessionList).subgroups);
	};

	const workspaceGroups: WorkspaceGroup[] = projectWorkspaces.map((ws) => {
		const allWsSessions = sessionMap.get(ws.id) ?? [];
		const pinnedCount = allWsSessions.filter((s) => s.pinned).length;
		const items = allWsSessions.filter((s) => !s.pinned);
		const { live, deleted } = buildSubgroups(items, options.worktrees?.[ws.id], ws);
		return {
			workspace: ws,
			isGlobal: false,
			subgroups: live,
			deletedSubgroups: deleted,
			hasMultipleSubgroups: live.length > 1,
			totalCount: items.length,
			pinnedCount,
		};
	});

	const globalGroup: WorkspaceGroup | null = globalWs
		? (() => {
				const pinnedCount = globalSessions.filter((s) => s.pinned).length;
				const items = globalSessions.filter((s) => !s.pinned);
				const { live, deleted } = buildSubgroups(items, undefined, globalWs);
				return {
					workspace: globalWs,
					isGlobal: true,
					subgroups: live,
					deletedSubgroups: deleted,
					hasMultipleSubgroups: live.length > 1,
					totalCount: items.length,
					pinnedCount,
				};
			})()
		: null;

	const totalVisible =
		pinnedSessions.length +
		(globalGroup?.totalCount ?? 0) +
		workspaceGroups.reduce((acc, g) => acc + g.totalCount, 0) +
		unassigned.length +
		deletedSessions.length;

	return {
		pinnedSessions,
		globalGroup,
		unassigned,
		unassignedGroups,
		deletedSessions,
		workspaceGroups,
		totalVisible,
	};
}
