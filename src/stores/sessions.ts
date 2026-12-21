/**
 * SessionMeta map, loaded via list_sessions + events (§10). [LEAD]
 * Subscribes to `sessions:updated` / `sessions:removed` once at app start.
 */

import type { UnlistenFn } from "@tauri-apps/api/event";
import { create } from "zustand";
import type {
	SessionBootstrapPage,
	SessionCatalogSummary,
	SessionMeta,
	SessionPage,
	SessionPageQuery,
	Workspace,
} from "../lib/contracts";
import { onSessionsRemoved, onSessionsUpdated } from "../lib/events";
import {
	getSessionMeta,
	getSessionSummary,
	listSessions,
	listSessionsBootstrap,
	listSessionsPage,
	listWorkspaces,
	markSeen,
} from "../lib/ipc";
import { useUi } from "./ui";

const BOOTSTRAP_PER_WORKSPACE_LIMIT = 12;

export interface ScopeCursor {
	nextOffset: number;
	exhausted: boolean;
}

export interface SessionsState {
	sessions: Record<string, SessionMeta>;
	workspaces: Workspace[];
	/** Full-catalog per-bucket counts and cross-space badge summary (from Rust bootstrap/summary). */
	summary: SessionCatalogSummary | null;
	/** True when backend holds older sessions beyond the currently loaded subset. */
	hasMore: boolean;
	/** Window hours used to compute `summary` (for re-fetching when inboxWindowHours changes). */
	summaryWindowHours: number | null;
	/** Active per-scope page fetches (keyed by sidebar scopeKey). */
	loadingScopes: Record<string, boolean>;
	/** Per-scope contiguous pagination cursors (reset on `load()`/`loadAll()`). */
	scopeCursors: Record<string, ScopeCursor>;
	/** True once the first `load()` settled — used to render skeleton rows
	 * instead of flashing the empty state on cold start. */
	hasLoaded: boolean;
	/** Message of the last failed `load()`; null after a success. With
	 * `hasLoaded` it drives `deriveLoadState` (skeleton vs. error + retry). */
	loadError: string | null;
	load(): Promise<void>;
	/** Hydrate the complete session list on demand (e.g. archive/filter/flat views). */
	loadAll(): Promise<void>;
	/** Fetch an additional page of sessions for a workspace/group/worktree scope. */
	loadMoreForScope(scopeKey: string, query: SessionPageQuery): Promise<SessionPage | null>;
	/** Lookup and upsert a single session's metadata (e.g. startup `lastSessionId` restore). */
	fetchSessionMeta(sessionId: string): Promise<SessionMeta | null>;
	/** Recompute the full-catalog summary (counts + cross-space badges) from Rust. */
	refreshSummary(windowHours?: number): Promise<void>;
	/** Re-fetch just the workspace list (workspace adds/removes emit no event,
	 *  so `sessions:updated` with an unknown workspaceId triggers this). */
	refreshWorkspaces(): Promise<void>;
	upsert(list: SessionMeta[]): void;
	remove(ids: string[]): void;
}
interface InFlightLoad {
	id: number;
	updatedIds: Set<string>;
	removedIds: Set<string>;
}

export function isSessionMetaEqual(a: SessionMeta, b: SessionMeta): boolean {
	if (a === b) return true;
	const gitSame =
		a.git === b.git ||
		(a.git !== null &&
			b.git !== null &&
			a.git.branch === b.git.branch &&
			a.git.dirty === b.git.dirty &&
			a.git.worktree === b.git.worktree);
	const resultSame =
		a.result === b.result ||
		(a.result !== null &&
			b.result !== null &&
			a.result.kind === b.result.kind &&
			a.result.ok === b.result.ok &&
			a.result.at === b.result.at &&
			a.result.summary === b.result.summary);
	return (
		a.id === b.id &&
		a.tool === b.tool &&
		a.file === b.file &&
		(a.historyPending === true) === (b.historyPending === true) &&
		a.cwd === b.cwd &&
		a.title === b.title &&
		a.label === b.label &&
		a.createdAt === b.createdAt &&
		a.updatedAt === b.updatedAt &&
		a.parentId === b.parentId &&
		a.forkDepth === b.forkDepth &&
		a.status === b.status &&
		a.unread === b.unread &&
		a.pending === b.pending &&
		a.live === b.live &&
		a.externalPid === b.externalPid &&
		a.createdByApp === b.createdByApp &&
		a.createdExternally === b.createdExternally &&
		a.pinned === b.pinned &&
		a.archived === b.archived &&
		a.workspaceId === b.workspaceId &&
		a.mode === b.mode &&
		a.groupId === b.groupId &&
		a.repoRoot === b.repoRoot &&
		a.lastAssistant === b.lastAssistant &&
		a.model === b.model &&
		a.attention === b.attention &&
		gitSame &&
		resultSame
	);
}

export function isWorkspaceEqual(a: Workspace, b: Workspace): boolean {
	return (
		a.id === b.id &&
		a.path === b.path &&
		a.name === b.name &&
		a.kind === b.kind &&
		a.sort === b.sort &&
		a.mode === b.mode &&
		Boolean(a.pathMissing) === Boolean(b.pathMissing)
	);
}

export function areWorkspacesEqual(a: Workspace[], b: Workspace[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!isWorkspaceEqual(a[i], b[i])) return false;
	}
	return true;
}

const COALESCE_WINDOW_MS = 250; // ≤ ~4 flushes/sec
const pendingMetaUpdates = new Map<string, SessionMeta>();
let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
let lastFlushTime = 0;

export function flushCoalescedSessionUpdates(): void {
	if (coalesceTimer !== null) {
		clearTimeout(coalesceTimer);
		coalesceTimer = null;
	}
	if (pendingMetaUpdates.size === 0) return;
	lastFlushTime = Date.now();
	const batch = Array.from(pendingMetaUpdates.values());
	pendingMetaUpdates.clear();
	useSessions.getState().upsert(batch);

	const known = new Set(
		useSessions.getState().workspaces.map((w) => w.id),
	);
	if (batch.some((s) => s.workspaceId && !known.has(s.workspaceId))) {
		void useSessions.getState().refreshWorkspaces();
	}
}

function queueSessionUpdates(sessions: SessionMeta[]): void {
	const now = Date.now();
	const elapsed = now - lastFlushTime;

	// In-flight active load tracking is always immediate
	for (const load of activeLoads) {
		for (const meta of sessions) {
			load.updatedIds.add(meta.id);
			load.removedIds.delete(meta.id);
		}
	}

	// Leading edge: if outside the throttle window and no pending queue, apply immediately
	if (elapsed >= COALESCE_WINDOW_MS && pendingMetaUpdates.size === 0 && coalesceTimer === null) {
		lastFlushTime = now;
		useSessions.getState().upsert(sessions);
		const known = new Set(
			useSessions.getState().workspaces.map((w) => w.id),
		);
		if (sessions.some((s) => s.workspaceId && !known.has(s.workspaceId))) {
			void useSessions.getState().refreshWorkspaces();
		}
		return;
	}

	// Trailing edge: buffer high-frequency events and flush at end of window
	for (const s of sessions) {
		pendingMetaUpdates.set(s.id, s);
	}
	if (coalesceTimer === null) {
		const remaining = Math.max(0, COALESCE_WINDOW_MS - elapsed);
		coalesceTimer = setTimeout(flushCoalescedSessionUpdates, remaining);
	}
}

let workspacesRefreshInFlight: Promise<void> | null = null;
let loadAllInFlight: Promise<void> | null = null;
const inFlightMetaFetches = new Map<string, Promise<SessionMeta | null>>();
const inFlightScopeLoads = new Map<string, Promise<SessionPage | null>>();
let summaryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
const SUMMARY_REFRESH_DEBOUNCE_MS = 400;

function scheduleSummaryRefresh(): void {
	const state = useSessions.getState();
	if (!state.hasMore || typeof getSessionSummary !== "function") return;
	if (summaryRefreshTimer !== null) return;
	summaryRefreshTimer = setTimeout(() => {
		summaryRefreshTimer = null;
		const cur = useSessions.getState();
		if (cur.hasMore) {
			void cur.refreshSummary(cur.summaryWindowHours ?? undefined);
		}
	}, SUMMARY_REFRESH_DEBOUNCE_MS);
}

let nextLoadId = 0;
let latestAppliedLoadId = 0;
const activeLoads = new Set<InFlightLoad>();
const inFlightMarkSeen = new Set<string>();
/** Coalesce rapid key-repeat selection changes only; marking is otherwise immediate. */
const MARK_SEEN_DEBOUNCE_MS = 50;
let markSeenTimer: number | null = null;
let markSeenTargetId: string | null = null;

/** True while the app window is visible and focused (the user can actually read). */
function isAppForeground(): boolean {
	if (typeof document === "undefined") return true;
	return document.visibilityState !== "hidden" && document.hasFocus();
}

function needsSeen(sessionId: string): boolean {
	const s = useSessions.getState().sessions[sessionId];
	return !!s && (s.unread || s.status === "review" || s.pending === "review");
}

function scheduleMarkSessionSeen(sessionId: string | null): void {
	if (typeof window === "undefined") return;
	// Same target: only re-fire when it picked up an unread/review cue while selected.
	if (markSeenTargetId === sessionId && markSeenTimer !== null) return;
	if (markSeenTargetId === sessionId && !(sessionId && needsSeen(sessionId))) return;
	markSeenTargetId = sessionId;
	if (markSeenTimer !== null) {
		window.clearTimeout(markSeenTimer);
		markSeenTimer = null;
	}
	if (!sessionId) return;
	markSeenTimer = window.setTimeout(() => {
		markSeenTimer = null;
		// A hidden/unfocused window must keep its cue; forget the target so the
		// next focus event re-schedules the view.
		if (!isAppForeground()) {
			markSeenTargetId = null;
			return;
		}
		// Always record the view: besides clearing `unread`, it stamps
		// `last_seen_at` (hides 中断 from the inbox) and accepts a pending review.
		if (useSessions.getState().sessions[sessionId]) {
			void markSessionSeen(sessionId);
		}
	}, MARK_SEEN_DEBOUNCE_MS);
}

export async function markSessionSeen(sessionId: string): Promise<void> {
	if (!sessionId || inFlightMarkSeen.has(sessionId)) return;
	const current = useSessions.getState().sessions[sessionId];
	if (!current) return;

	inFlightMarkSeen.add(sessionId);
	const reviewStatus = current.status === "review";
	const reviewPending = current.pending === "review";
	if (current.unread || reviewStatus || reviewPending) {
		// Mirror backend accept: only Review is cleared; other pending kinds
		// (error/approval/question) and other statuses are preserved.
		useSessions.getState().upsert([
			{
				...current,
				unread: false,
				...(reviewStatus ? { status: "idle" as const } : {}),
				...(reviewPending ? { pending: null } : {}),
			},
		]);
		// Keep cached cross-space summary aligned optimistically while `hasMore` is true.
		if (
			current.attention === "unread" &&
			!current.archived &&
			current.createdByApp !== false
		) {
			useSessions.setState((s) => {
				if (!s.summary) return s;
				const modeAct = s.summary.modeActivity[current.mode];
				return {
					summary: {
						...s.summary,
						inboxSessionBadge: Math.max(0, s.summary.inboxSessionBadge - 1),
						...(modeAct
							? {
									modeActivity: {
										...s.summary.modeActivity,
										[current.mode]: {
											...modeAct,
											badge: Math.max(0, modeAct.badge - 1),
										},
									},
								}
							: {}),
					},
				};
			});
		}
	}

	try {
		if (typeof markSeen === "function") {
			await markSeen(sessionId);
		}
	} catch (err) {
		console.error(`Failed to mark session ${sessionId} as seen:`, err);
	} finally {
		inFlightMarkSeen.delete(sessionId);
	}
}

export function checkAndMarkSelectedSession(): void {
	const ui = useUi.getState();
	if (ui.selectedSessionId && ui.centerView === "session") {
		scheduleMarkSessionSeen(ui.selectedSessionId);
	} else {
		scheduleMarkSessionSeen(null);
	}
}

let uiUnsubscribe: (() => void) | null = null;
let sessionsUnsubscribe: (() => void) | null = null;
let windowFocusListener: (() => void) | null = null;

export function setupMarkSeenSubscription(): () => void {
	if (!uiUnsubscribe) {
		uiUnsubscribe = useUi.subscribe((state) => {
			if (state.selectedSessionId && state.centerView === "session") {
				scheduleMarkSessionSeen(state.selectedSessionId);
			} else {
				// Leaving the session view or clearing selection cancels the pending mark.
				scheduleMarkSessionSeen(null);
			}
		});
	}
	if (!sessionsUnsubscribe) {
		// A turn finishing on the already-selected session must not leave a stuck cue.
		sessionsUnsubscribe = useSessions.subscribe(() => {
			const ui = useUi.getState();
			if (
				ui.selectedSessionId &&
				ui.centerView === "session" &&
				isAppForeground() &&
				needsSeen(ui.selectedSessionId)
			) {
				scheduleMarkSessionSeen(ui.selectedSessionId);
			}
		});
	}

	if (typeof window !== "undefined" && !windowFocusListener) {
		windowFocusListener = () => {
			checkAndMarkSelectedSession();
		};
		window.addEventListener("focus", windowFocusListener);
	}

	return () => {
		if (uiUnsubscribe) {
			uiUnsubscribe();
			uiUnsubscribe = null;
		}
		if (sessionsUnsubscribe) {
			sessionsUnsubscribe();
			sessionsUnsubscribe = null;
		}
		if (windowFocusListener && typeof window !== "undefined") {
			window.removeEventListener("focus", windowFocusListener);
			windowFocusListener = null;
		}
	};
}

// Subscription is initialized after the `useSessions` store is created (see below).


export const useSessions = create<SessionsState>((set, get) => ({
	sessions: {},
	workspaces: [],
	summary: null,
	hasMore: false,
	summaryWindowHours: null,
	loadingScopes: {},
	scopeCursors: {},
	hasLoaded: false,
	loadError: null,
	load: async () => {
		const loadCtx: InFlightLoad = {
			id: ++nextLoadId,
			updatedIds: new Set(),
			removedIds: new Set(),
		};
		activeLoads.add(loadCtx);
		let failed = false;

		try {
			await startSessionEvents();

			const fetchInitial = async (): Promise<{
				sessions: SessionMeta[];
				summary: SessionCatalogSummary | null;
				hasMore: boolean;
				windowHours: number | null;
			}> => {
				if (typeof listSessionsBootstrap === "function") {
					const boot: SessionBootstrapPage | null | undefined =
						await listSessionsBootstrap(BOOTSTRAP_PER_WORKSPACE_LIMIT);
					if (boot && Array.isArray(boot.sessions)) {
						return {
							sessions: boot.sessions,
							summary: boot.summary ?? null,
							hasMore: Boolean(boot.hasMore),
							windowHours:
								typeof boot.windowHours === "number" ? boot.windowHours : null,
						};
					}
				}
				const all = await listSessions();
				return {
					sessions: all,
					summary: null,
					hasMore: false,
					windowHours: null,
				};
			};

			const [initial, workspaces] = await Promise.all([
				fetchInitial(),
				listWorkspaces(),
			]);

			// If a newer load already applied, discard this older snapshot
			if (loadCtx.id < latestAppliedLoadId) {
				return;
			}
			latestAppliedLoadId = loadCtx.id;

			flushCoalescedSessionUpdates();
			set((state) => {
				const currentSessions = state.sessions;
				const nextSessions: Record<string, SessionMeta> = {};

				// Reconcile snapshot with events that occurred in-flight
				for (const session of initial.sessions) {
					if (loadCtx.removedIds.has(session.id)) {
						// Removed during fetch; do not resurrect
						continue;
					}
					if (loadCtx.updatedIds.has(session.id)) {
						// Updated during fetch; prefer current store version
						nextSessions[session.id] =
							currentSessions[session.id] ?? session;
						continue;
					}
					const existing = currentSessions[session.id];
					if (existing && isSessionMetaEqual(existing, session)) {
						nextSessions[session.id] = existing;
					} else {
						nextSessions[session.id] = session;
					}
				}
				// Preserve sessions updated/added in flight but missing from snapshot
				for (const id of loadCtx.updatedIds) {
					if (!loadCtx.removedIds.has(id) && currentSessions[id]) {
						nextSessions[id] = currentSessions[id];
					}
				}

				const nextWorkspaces = areWorkspacesEqual(state.workspaces, workspaces)
					? state.workspaces
					: workspaces;
				return {
					sessions: nextSessions,
					workspaces: nextWorkspaces,
					summary: initial.summary,
					hasMore: initial.hasMore,
					summaryWindowHours: initial.windowHours,
					scopeCursors: {},
				};
			});
			set({ loadError: null });
			checkAndMarkSelectedSession();
		} catch (err) {
			failed = true;
			set({ loadError: err instanceof Error ? err.message : String(err) });
			throw err;
		} finally {
			activeLoads.delete(loadCtx);
			// A failed first load stays "not loaded" so regions show an error, not an empty list.
			if (!failed) set({ hasLoaded: true });
		}
	},
	loadAll: async () => {
		if (!get().hasMore) return;
		if (loadAllInFlight) return loadAllInFlight;
		const loadCtx: InFlightLoad = {
			id: ++nextLoadId,
			updatedIds: new Set(),
			removedIds: new Set(),
		};
		activeLoads.add(loadCtx);
		loadAllInFlight = (async () => {
			try {
				const all = await listSessions();
				if (loadCtx.id < latestAppliedLoadId) return;
				latestAppliedLoadId = loadCtx.id;
				flushCoalescedSessionUpdates();
				set((state) => {
					const currentSessions = state.sessions;
					const nextSessions: Record<string, SessionMeta> = {};
					for (const session of all) {
						if (loadCtx.removedIds.has(session.id)) continue;
						if (loadCtx.updatedIds.has(session.id)) {
							nextSessions[session.id] = currentSessions[session.id] ?? session;
							continue;
						}
						const existing = currentSessions[session.id];
						nextSessions[session.id] =
							existing && isSessionMetaEqual(existing, session) ? existing : session;
					}
					for (const id of loadCtx.updatedIds) {
						if (!loadCtx.removedIds.has(id) && currentSessions[id]) {
							nextSessions[id] = currentSessions[id];
						}
					}
					return { sessions: nextSessions, hasMore: false, scopeCursors: {} };
				});
			} catch {
				// non-fatal: keep currently loaded sessions
			} finally {
				activeLoads.delete(loadCtx);
				loadAllInFlight = null;
			}
		})();
		return loadAllInFlight;
	},
	loadMoreForScope: async (scopeKey, query) => {
		if (typeof listSessionsPage !== "function") return null;
		if (get().scopeCursors[scopeKey]?.exhausted && query.offset === undefined) {
			return null;
		}
		const existingFlight = inFlightScopeLoads.get(scopeKey);
		if (existingFlight) return existingFlight;
		const offset = query.offset ?? get().scopeCursors[scopeKey]?.nextOffset ?? 0;
		const limit = query.limit ?? 25;
		set((s) => ({ loadingScopes: { ...s.loadingScopes, [scopeKey]: true } }));
		const flight = (async (): Promise<SessionPage | null> => {
			try {
				const page = await listSessionsPage({ ...query, offset, limit });
				if (!page || !Array.isArray(page.sessions)) return null;
				if (page.sessions.length > 0) {
					get().upsert(page.sessions);
				}
				set((s) => ({
					scopeCursors: {
						...s.scopeCursors,
						[scopeKey]: {
							nextOffset: offset + page.sessions.length,
							exhausted: !page.hasMore,
						},
					},
				}));
				return page;
			} catch {
				return null;
			} finally {
				inFlightScopeLoads.delete(scopeKey);
				set((s) => {
					if (!(scopeKey in s.loadingScopes)) return s;
					const { [scopeKey]: _done, ...rest } = s.loadingScopes;
					return { loadingScopes: rest };
				});
			}
		})();
		inFlightScopeLoads.set(scopeKey, flight);
		return flight;
	},
	fetchSessionMeta: async (sessionId) => {
		if (!sessionId) return null;
		const existing = get().sessions[sessionId];
		if (existing) return existing;
		if (typeof getSessionMeta !== "function") return null;
		const inflight = inFlightMetaFetches.get(sessionId);
		if (inflight) return inflight;
		const flight = (async () => {
			try {
				const meta = await getSessionMeta(sessionId);
				if (meta) get().upsert([meta]);
				return meta ?? null;
			} catch {
				return null;
			} finally {
				inFlightMetaFetches.delete(sessionId);
			}
		})();
		inFlightMetaFetches.set(sessionId, flight);
		return flight;
	},
	refreshSummary: async (windowHours) => {
		if (typeof getSessionSummary !== "function") return;
		try {
			const summary = await getSessionSummary(windowHours);
			if (!summary) return;
			set({
				summary,
				...(windowHours !== undefined ? { summaryWindowHours: windowHours } : {}),
			});
		} catch {
			// non-fatal: keep last known summary
		}
	},
	refreshWorkspaces: async () => {
		if (workspacesRefreshInFlight) return workspacesRefreshInFlight;
		workspacesRefreshInFlight = (async () => {
			try {
				const workspaces = await listWorkspaces();
				set((state) => {
					if (areWorkspacesEqual(state.workspaces, workspaces)) {
						return state;
					}
					return { workspaces };
				});
			} catch {
				// non-fatal: sidebar keeps last-known groups
			} finally {
				workspacesRefreshInFlight = null;
			}
		})();
		return workspacesRefreshInFlight;
	},
	upsert: (list) => {
		if (list.length === 0) return;
		for (const load of activeLoads) {
			for (const meta of list) {
				load.updatedIds.add(meta.id);
				load.removedIds.delete(meta.id);
			}
		}
		set((s) => {
			let changed = false;
			for (const meta of list) {
				const cur = s.sessions[meta.id];
				if (!cur || !isSessionMetaEqual(cur, meta)) {
					changed = true;
					break;
				}
			}
			if (!changed) {
				return s;
			}
			const sessions = { ...s.sessions };
			for (const meta of list) {
				const cur = s.sessions[meta.id];
				if (!cur || !isSessionMetaEqual(cur, meta)) {
					sessions[meta.id] = meta;
				}
			}
			return { sessions };
		});
	},
	remove: (ids) => {
		if (ids.length === 0) return;
		for (const id of ids) {
			pendingMetaUpdates.delete(id);
		}
		for (const load of activeLoads) {
			for (const id of ids) {
				load.removedIds.add(id);
				load.updatedIds.delete(id);
			}
		}
		set((s) => {
			let changed = false;
			for (const id of ids) {
				if (id in s.sessions) {
					changed = true;
					break;
				}
			}
			if (!changed) return s;
			const sessions = { ...s.sessions };
			for (const id of ids) {
				delete sessions[id];
			}
			return { sessions };
		});
	},
}));

// Initialize mark-seen subscription eagerly once the store exists.
setupMarkSeenSubscription();

const suppressedRelocationToasts = new Map<string, number>();
const MAX_SUPPRESSED_RELOCATIONS = 32;

/** Suppress the auto-relocation toast briefly when the user triggered relocation manually. */
export function suppressRelocationToast(workspaceId: string): void {
	suppressedRelocationToasts.delete(workspaceId);
	suppressedRelocationToasts.set(workspaceId, Date.now() + 5000);
	if (suppressedRelocationToasts.size > MAX_SUPPRESSED_RELOCATIONS) {
		const oldest = suppressedRelocationToasts.keys().next().value;
		if (oldest !== undefined) suppressedRelocationToasts.delete(oldest);
	}
}

export function isRelocationToastSuppressed(workspaceId: string): boolean {
	const exp = suppressedRelocationToasts.get(workspaceId);
	if (!exp) return false;
	if (Date.now() > exp) {
		suppressedRelocationToasts.delete(workspaceId);
		return false;
	}
	suppressedRelocationToasts.delete(workspaceId);
	return true;
}

let activeUnlisteners: UnlistenFn[] | null = null;
let startEventsPromise: Promise<void> | null = null;
/** Wire `sessions:updated`/`sessions:removed` once; call at app start. */
export async function startSessionEvents(): Promise<void> {
	setupMarkSeenSubscription();
	if (activeUnlisteners) {
		return;
	}
	if (startEventsPromise) {
		return startEventsPromise;
	}

	startEventsPromise = (async () => {
		const results = await Promise.allSettled([
			onSessionsUpdated((sessions) => {
				queueSessionUpdates(sessions);
				scheduleSummaryRefresh();
			}),
			onSessionsRemoved((ids) => {
				useSessions.getState().remove(ids);
				scheduleSummaryRefresh();
			}),
		]);
		const [r1, r2] = results;
		if (r1.status === "rejected" || r2.status === "rejected") {
			if (r1.status === "fulfilled") {
				try {
					r1.value();
				} catch (cleanupErr) {
					console.error(
						"Failed to unlisten sessions:updated during cleanup",
						cleanupErr,
					);
				}
			}
			if (r2.status === "fulfilled") {
				try {
					r2.value();
				} catch (cleanupErr) {
					console.error(
						"Failed to unlisten sessions:removed during cleanup",
						cleanupErr,
					);
				}
			}
			activeUnlisteners = null;
			const err =
				r1.status === "rejected"
					? r1.reason
					: (r2 as PromiseRejectedResult).reason;
			throw err;
		}

		activeUnlisteners = [r1.value, r2.value];
	})().finally(() => {
		startEventsPromise = null;
	});

	return startEventsPromise;
}

/** Stop active listeners and clean up; useful for tests and teardown. */
export async function stopSessionEvents(): Promise<void> {
	if (startEventsPromise) {
		try {
			await startEventsPromise;
		} catch {
			// ignore failure of in-flight start
		}
	}
	flushCoalescedSessionUpdates();
	if (coalesceTimer !== null) {
		clearTimeout(coalesceTimer);
		coalesceTimer = null;
	}
	if (summaryRefreshTimer !== null) {
		clearTimeout(summaryRefreshTimer);
		summaryRefreshTimer = null;
	}
	pendingMetaUpdates.clear();
	inFlightMetaFetches.clear();
	inFlightScopeLoads.clear();
	loadAllInFlight = null;
	lastFlushTime = 0;
	if (activeUnlisteners) {
		const fns = activeUnlisteners;
		activeUnlisteners = null;
		for (const unlisten of fns) {
			try {
				unlisten();
			} catch (err) {
				console.error("Failed to unlisten session event", err);
			}
		}
	}
	activeLoads.clear();
	nextLoadId = 0;
	latestAppliedLoadId = 0;
	if (uiUnsubscribe) {
		uiUnsubscribe();
		uiUnsubscribe = null;
	}
	if (windowFocusListener && typeof window !== "undefined") {
		window.removeEventListener("focus", windowFocusListener);
		windowFocusListener = null;
	}
}
