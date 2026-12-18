import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onServicesChanged } from "../../lib/events";
import { gitSummary, servicesList } from "../../lib/ipc";
import { type SessionLive, useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import type { SessionMeta } from "../../lib/contracts";
import type { RightTab } from "../../stores/ui";
import { useDrawerStore, countLiveCommandTabs } from "../terminal/drawerStore";
import { useTerminalScope } from "../terminal/terminalTarget";
import { findOpenAsks } from "../chat/ask/askDriver";
import { useSpaceBuilder } from "../chat/spaceBuilder/spaceBuilderStore";

export function computeSidechatBadge(
	sessions: Record<string, SessionMeta>,
	selectedSessionId: string | null,
): number {
	if (!selectedSessionId) return 0;
	let count = 0;
	for (const id in sessions) {
		if (sessions[id]?.parentId === selectedSessionId && sessions[id]?.kind !== "fork") {
			count++;
		}
	}
	return count;
}

export function computeHeatmapBadge(
	liveSession: SessionLive | undefined,
): number {
	return liveSession?.items.length ?? 0;
}

/**
 * Git dirty badge calculation.
 * Crucial performance fix: does NOT subscribe to activeSession.updatedAt.
 * Triggers gitSummary only on session switch, turn end (streaming stops),
 * or initial dirty flag change, debounced at 300ms.
 */
export function useGitDirtyBadge(sessionId: string | null): number {
	const cwd = useSessions(
		useCallback(
			(s) => (sessionId ? (s.sessions[sessionId]?.cwd ?? null) : null),
			[sessionId],
		),
	);
	const initialDirty = useSessions(
		useCallback(
			(s) => (sessionId ? (s.sessions[sessionId]?.git?.dirty ?? 0) : 0),
			[sessionId],
		),
	);
	const isStreaming = useLive(
		useCallback(
			(s) => (sessionId ? s.sessions[sessionId]?.streaming === true : false),
			[sessionId],
		),
	);

	const [count, setCount] = useState<number>(initialDirty);
	const prevStreamingRef = useRef(isStreaming);

	useEffect(() => {
		setCount(initialDirty);
	}, [initialDirty]);

	useEffect(() => {
		if (!cwd) {
			setCount(0);
			return;
		}

		prevStreamingRef.current = isStreaming;

		// While actively streaming, never invoke child Git processes
		if (isStreaming) {
			return;
		}

		let cancelled = false;
		const timer = setTimeout(() => {
			gitSummary(cwd)
				.then((summary) => {
					if (!cancelled && summary && Array.isArray(summary.files)) {
						setCount(summary.files.length);
					}
				})
				.catch(() => {});
		}, 300);

		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [cwd, isStreaming]);

	return count;
}

export function useServicesBadge(): number {
	const [count, setCount] = useState<number>(0);
	useEffect(() => {
		let unlisten: (() => void) | undefined;
		let cancelled = false;
		servicesList(false)
			.then((list) => {
				if (!cancelled) setCount(list.length);
			})
			.catch(() => {});
		onServicesChanged((list) => {
			if (!cancelled) setCount(list.length);
		})
			.then((u) => {
				if (cancelled) u();
				else unlisten = u;
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			unlisten?.();
		};
	}, []);
	return count;
}

export function useSidechatBadge(sessionId: string | null): number {
	return useSessions(
		useCallback(
			(s) => computeSidechatBadge(s.sessions, sessionId),
			[sessionId],
		),
	);
}

export function useHeatmapBadge(sessionId: string | null): number {
	return useLive(
		useCallback(
			(s) => computeHeatmapBadge(sessionId ? s.sessions[sessionId] : undefined),
			[sessionId],
		),
	);
}

export function useAutomationDraftsBadge(sessionId: string | null): number {
	return useLive(
		useCallback(
			(s) => {
				if (!sessionId) return 0;
				const drafts = s.sessions[sessionId]?.automationState?.drafts ?? [];
				let count = 0;
				for (const d of drafts) {
					if (d.status === "pending") count++;
				}
				return count;
			},
			[sessionId],
		),
	);
}

export function useSpaceDraftsBadge(sessionId: string | null): number {
	return useSpaceBuilder(
		useCallback(
			(s) => {
				if (!sessionId) return 0;
				const drafts = s.sessions[sessionId]?.drafts ?? [];
				let count = 0;
				for (const d of drafts) {
					if (d.status === "pending") count++;
				}
				return count;
			},
			[sessionId],
		),
	);
}

// The immutable transcript and tool map change far less often than the
// streaming message. Cache counts only, never ask forms or their contents.
const openAskCounts = new WeakMap<SessionLive["items"], WeakMap<SessionLive["tools"], number>>();

function openAskCount({ items, tools }: SessionLive): number {
	let byTools = openAskCounts.get(items);
	const cached = byTools?.get(tools);
	if (cached !== undefined) return cached;
	const count = findOpenAsks(Object.values(tools), items).length;
	if (!byTools) {
		byTools = new WeakMap();
		openAskCounts.set(items, byTools);
	}
	byTools.set(tools, count);
	return count;
}

export function useTabBadges(
	selectedSessionId: string | null,
): Record<RightTab, number> {
	const gitDirtyCount = useGitDirtyBadge(selectedSessionId);
	const servicesCount = useServicesBadge();
	const sidechatCount = useSidechatBadge(selectedSessionId);
	const heatmapCount = useHeatmapBadge(selectedSessionId);
	const automationCount = useAutomationDraftsBadge(selectedSessionId);
	const spaceCount = useSpaceDraftsBadge(selectedSessionId);
	const askCount = useLive(useCallback((s) => {
		const live = selectedSessionId ? s.sessions[selectedSessionId] : undefined;
		if (!live) return 0;
		const open = openAskCount(live);
		const hasPendingForm = live.pendingUi.some(({ request }) =>
			typeof request === "object" && request !== null && "method" in request && request.method === "form",
		);
		return Math.max(open, hasPendingForm ? 1 : 0);
	}, [selectedSessionId]));
	const { scope: terminalScope } = useTerminalScope();
	const terminalCount = useDrawerStore((s) => countLiveCommandTabs(s.tabs.filter((tab) => tab.scope === terminalScope)));

	return useMemo(
		() => ({
			explorer: 0,
			sidechat: sidechatCount,
			heatmap: heatmapCount,
			git: gitDirtyCount,
			services: servicesCount,
			terminal: terminalCount,
			plan: 0,
			automation: automationCount,
			space: spaceCount,
			ask: askCount,
			files: 0,
		}),
		[gitDirtyCount, servicesCount, sidechatCount, heatmapCount, automationCount, spaceCount, terminalCount, askCount],
	);
}
