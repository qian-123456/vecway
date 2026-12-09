import { useEffect, useMemo, useState } from "react";
import { startTodos, useTodos } from "../todos/store";
import { useSessions } from "../../stores/sessions";
import { useSettings } from "../settings/store";
import type { SessionMeta } from "../../lib/contracts";
import { getConfiguredSpaces } from "../sessions/modes";
import { type InboxGroups, groupInbox } from "./attention";

const TICK_MS = 60_000;

/** Shared minute-tick clock + inbox window setting; entries age out without a session change. */
export function useInboxWindow(): { now: number; windowHours: number } {
	const windowHours = useSettings((s) => s.settings?.inboxWindowHours ?? 24);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const id = window.setInterval(() => setNow(Date.now()), TICK_MS);
		return () => window.clearInterval(id);
	}, []);
	return { now, windowHours };
}

/** Live inbox groups across ALL space modes (code/work/study share one inbox);
 * re-evaluated every minute so entries age out of the time window without a
 * session change. */
export function useInboxGroups(): InboxGroups {
	const sessions = useSessions((s) => s.sessions);
	const todos = useTodos((s) => s.todos);
	const { now, windowHours } = useInboxWindow();
	useEffect(() => {
		void startTodos();
	}, []);
	return useMemo(
		() =>
			groupInbox(Object.values(sessions), now, windowHours, todos),
		[sessions, now, windowHours, todos],
	);
}

/** Sidebar 收件箱 badge: attention sessions within the window + open schedule todos.
 * When sessions are partially loaded (`hasMore`), merges any unloaded attention overflow
 * from Rust's full-catalog summary (matching `notify::refresh_badge`) without double-counting
 * schedule-todo superseded entries. */
export function useInboxBadge(): number {
	const groups = useInboxGroups();
	const sessions = useSessions((s) => s.sessions);
	const summary = useSessions((s) => s.summary);
	const hasMore = useSessions((s) => s.hasMore);
	const summaryWindowHours = useSessions((s) => s.summaryWindowHours);
	const { now, windowHours } = useInboxWindow();

	useEffect(() => {
		if (hasMore && summaryWindowHours !== null && summaryWindowHours !== windowHours) {
			void useSessions.getState().refreshSummary(windowHours);
		}
	}, [hasMore, summaryWindowHours, windowHours]);

	const rawLocalSessionBadge = useMemo(
		() => (hasMore && summary ? groupInbox(Object.values(sessions), now, windowHours).badge : 0),
		[hasMore, summary, sessions, now, windowHours],
	);
	const unloadedOverflow =
		hasMore && summary ? Math.max(0, summary.inboxSessionBadge - rawLocalSessionBadge) : 0;
	return groups.badge + unloadedOverflow;
}

export interface ModeActivity {
	/** Session badge only (approval/question/error/interrupted/unread within the window). */
	badge: number;
	/** Sessions currently running. */
	running: number;
}

/** Per-space activity, used to hint at changes in spaces other than the active one. */
export function useModeActivity(): Record<string, ModeActivity> {
	const sessions = useSessions((s) => s.sessions);
	const summary = useSessions((s) => s.summary);
	const hasMore = useSessions((s) => s.hasMore);
	const summaryWindowHours = useSessions((s) => s.summaryWindowHours);
	const configuredSpaces = useSettings((s) => s.settings?.spaces);
	const { now, windowHours } = useInboxWindow();

	useEffect(() => {
		if (hasMore && summaryWindowHours !== null && summaryWindowHours !== windowHours) {
			void useSessions.getState().refreshSummary(windowHours);
		}
	}, [hasMore, summaryWindowHours, windowHours]);

	return useMemo(() => {
		const spaceIds = getConfiguredSpaces(configuredSpaces).map((s) => s.id);
		const byMode: Record<string, SessionMeta[]> = {};
		for (const mode of spaceIds) byMode[mode] = [];
		for (const s of Object.values(sessions)) {
			if (!byMode[s.mode]) byMode[s.mode] = [];
			byMode[s.mode].push(s);
		}
		if (hasMore && summary) {
			for (const mode of Object.keys(summary.modeActivity)) {
				if (!byMode[mode]) byMode[mode] = [];
			}
		}
		const out: Record<string, ModeActivity> = {};
		for (const [mode, list] of Object.entries(byMode)) {
			const g = groupInbox(list, now, windowHours);
			const server = hasMore && summary ? summary.modeActivity[mode] : undefined;
			out[mode] = {
				badge: Math.max(g.badge, server?.badge ?? 0),
				running: Math.max(g.byKind.running.length, server?.running ?? 0),
			};
		}
		return out;
	}, [sessions, summary, hasMore, configuredSpaces, now, windowHours]);
}
