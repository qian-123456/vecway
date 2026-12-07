/**
 * Dedicated Zustand store for per-session Space Builder state (`ompws-space`).
 * Kept separate from `src/stores/live.ts` so state updates remain isolated and
 * coordinator wiring stays a single-line call.
 */

import { create } from "zustand";
import {
	SPACE_STATUS_KEY,
	type SpaceBuilderSessionState,
	type SpaceDraftStatus,
	parseSavedSpaceBuilderState,
	parseSpaceBuilderSessionState,
} from "./spaceBuilderStatus";

export interface SpaceBuilderStoreState {
	sessions: Record<string, SpaceBuilderSessionState>;
	/** Parse and apply raw `setStatus` text for `ompws-space`. */
	applyStatusText(sessionId: string, statusText: unknown): void;
	/** Hydrate persisted `ompws-space-state` JSON object from transcript snapshot. */
	hydrateState(sessionId: string, rawState: unknown, opts?: { force?: boolean }): void;
	/** Update an existing draft's status locally (e.g. optimistic save/dismiss). */
	markDraftStatus(
		sessionId: string,
		draftId: string,
		status: SpaceDraftStatus["status"],
		savedSpaceId?: string | null,
	): void;
	/** Drop stored state for a closed/deleted session. */
	clearSession(sessionId: string): void;
}

/** Preserve client-side `savedSpaceId` across subsequent extension status snapshots. */
function preserveSavedSpaceIds(
	prev: SpaceBuilderSessionState | undefined,
	next: SpaceBuilderSessionState,
): SpaceBuilderSessionState {
	if (!prev || prev.drafts.length === 0 || next.drafts.length === 0) return next;
	const savedByDraft = new Map<string, string>();
	for (const d of prev.drafts) {
		if (d.savedSpaceId) savedByDraft.set(d.draftId, d.savedSpaceId);
	}
	if (savedByDraft.size === 0) return next;
	return {
		...next,
		drafts: next.drafts.map((d) => {
			if (d.savedSpaceId) return d;
			const kept = savedByDraft.get(d.draftId);
			return kept ? { ...d, savedSpaceId: kept } : d;
		}),
	};
}

export const useSpaceBuilder = create<SpaceBuilderStoreState>((set) => ({
	sessions: {},

	applyStatusText: (sessionId, statusText) => {
		const parsed = parseSpaceBuilderSessionState(statusText);
		if (!parsed) return;
		set((state) => ({
			sessions: {
				...state.sessions,
				[sessionId]: preserveSavedSpaceIds(state.sessions[sessionId], parsed),
			},
		}));
	},

	hydrateState: (sessionId, rawState, opts) => {
		const parsed = parseSavedSpaceBuilderState(rawState);
		if (!parsed) return;
		set((state) => {
			if (!opts?.force && state.sessions[sessionId] !== undefined) {
				return state;
			}
			return {
				sessions: {
					...state.sessions,
					[sessionId]: preserveSavedSpaceIds(state.sessions[sessionId], parsed),
				},
			};
		});
	},

	markDraftStatus: (sessionId, draftId, status, savedSpaceId) => {
		set((state) => {
			const existing = state.sessions[sessionId];
			if (!existing) return state;
			let changed = false;
			const drafts = existing.drafts.map((item) => {
				if (item.draftId !== draftId) return item;
				changed = true;
				return {
					...item,
					status,
					...(savedSpaceId !== undefined ? { savedSpaceId } : {}),
				};
			});
			if (!changed) return state;
			return {
				sessions: {
					...state.sessions,
					[sessionId]: { ...existing, drafts },
				},
			};
		});
	},

	clearSession: (sessionId) => {
		set((state) => {
			if (!(sessionId in state.sessions)) return state;
			const next = { ...state.sessions };
			delete next[sessionId];
			return { sessions: next };
		});
	},
}));

/**
 * Convenience dispatcher for `live.ts` `extension_ui_request` (`setStatus`) frames.
 * Returns `true` when the frame matched `SPACE_STATUS_KEY`.
 */
export function handleSpaceStatusFrame(
	sessionId: string,
	statusKey: string | undefined,
	statusText: unknown,
): boolean {
	if (statusKey !== SPACE_STATUS_KEY) return false;
	useSpaceBuilder.getState().applyStatusText(sessionId, statusText);
	return true;
}

/** Test helper to reset the Space Builder store between unit tests. */
export function _resetSpaceBuilderStore(): void {
	useSpaceBuilder.setState({ sessions: {} });
}
