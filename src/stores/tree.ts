/**
 * Per-session conversation-tree state (phase 1): the cached current leaf id
 * from `get_entry_ids` plus the "edit & resend" draft banner state. The full entry
 * tree is not cached — siblings and parent chains are already in the
 * transcript items (`parentId`, §4), only `leafId` is missing there.
 * Entry identities from the confirmed tree guard against filtering newer
 * disk history with an older RPC snapshot.
 *
 * The leaf is fetched only for live, idle sessions: tree commands are
 * upstream RPC commands and are refused while streaming, and offline sessions
 * have no process to ask (their rendering stays unfiltered — a phase-1
 * limitation, see docs/ARCHITECTURE.md §7).
 */

import { create } from "zustand";
import { rpcSend } from "../lib/ipc";
import { setTreeResendActive, useLive } from "./live";

export interface TreeResend {
	/** User entry the composer will restart from (already navigated past). */
	entryId: string;
	/** Leaf before the navigation; a cancelled edit navigates back to it. */
	prevLeafId: string | null;
}

interface TreeState {
	/** Session id → current leaf id (unknown sessions absent). */
	leaf: Record<string, string | null>;
	/** Session id → active edit-&-resend draft. */
	resend: Record<string, TreeResend | undefined>;
	setLeaf(sessionId: string, leafId: string | null): void;
	/** Clear a cached leaf synchronously once items include ids outside its confirmed snapshot. */
	invalidateStaleLeaf(sessionId: string, items: readonly { id: string }[]): void;
	refreshLeaf(sessionId: string): Promise<void>;
	startResend(sessionId: string, draft: TreeResend): void;
	cancelResend(sessionId: string): void;
}

const leafRequests = new Map<string, number>();
const leafEntries = new Map<string, Set<string>>();
const MAX_TREE_LEAF_ENTRIES = 16;

function setLeafEntries(sessionId: string, ids: Set<string>): void {
	leafEntries.delete(sessionId);
	leafEntries.set(sessionId, ids);
	if (leafEntries.size > MAX_TREE_LEAF_ENTRIES) {
		const oldest = leafEntries.keys().next().value;
		if (oldest !== undefined) leafEntries.delete(oldest);
	}
}

/** Drop cached entry-id sets for hidden/evicted sessions (their transcripts were evicted). */
export function evictTreeLeafEntries(ids: readonly string[]): void {
	for (const id of ids) leafEntries.delete(id);
}

/** Drop all tree state for deleted sessions. */
export function pruneTreeSessions(ids: readonly string[]): void {
	if (ids.length === 0) return;
	for (const id of ids) {
		leafRequests.delete(id);
		leafEntries.delete(id);
		setTreeResendActive(id, false);
	}
	useTree.setState((s) => {
		let leaf = s.leaf;
		let resend = s.resend;
		for (const id of ids) {
			if (id in leaf) {
				if (leaf === s.leaf) leaf = { ...leaf };
				delete leaf[id];
			}
			if (id in resend) {
				if (resend === s.resend) resend = { ...resend };
				delete resend[id];
			}
		}
		if (leaf === s.leaf && resend === s.resend) return s;
		return { leaf, resend };
	});
}

interface EntrySnapshot {
	entries: { id: string }[];
	leafId: string | null;
}

/** Canonical append history and current leaf, read after resume and before a leaf move. */
export async function readEntrySnapshot(sessionId: string): Promise<EntrySnapshot> {
	// Desktop projects flat `get_entries` in Rust, avoiding both recursive trees and full history IPC.
	const response = await rpcSend(sessionId, { type: "get_entry_ids" }) as { data: EntrySnapshot };
	return response.data;
}

export const useTree = create<TreeState>((set, get) => ({
	leaf: {},
	resend: {},
	setLeaf: (sessionId, leafId) => {
		leafEntries.delete(sessionId);
		set((s) => s.leaf[sessionId] === leafId ? s : { leaf: { ...s.leaf, [sessionId]: leafId } });
	},
	invalidateStaleLeaf: (sessionId, items) => {
		if (get().leaf[sessionId] == null) return;
		const known = leafEntries.get(sessionId);
		if (!known || items.some((item) => !known.has(item.id))) {
			// An unconfirmed filter must not hide newly committed messages,
			// even if the next RPC read is refused or never completes.
			get().setLeaf(sessionId, null);
		}
	},
	refreshLeaf: async (sessionId) => {
		// Streaming/offline transitions also invalidate an older idle read.
		const request = (leafRequests.get(sessionId) ?? 0) + 1;
		leafRequests.set(sessionId, request);
		const live = useLive.getState().sessions[sessionId];
		if (!live?.alive) {
			get().setLeaf(sessionId, null);
			return;
		}
		get().invalidateStaleLeaf(sessionId, live.items);
		if (live.streaming) return;
		try {
			const data = await readEntrySnapshot(sessionId);
			if (leafRequests.get(sessionId) !== request) return;
			const ids = new Set(data.entries.map((entry) => entry.id));
			const items = useLive.getState().sessions[sessionId]?.items ?? [];
			if (items.some((item) => !ids.has(item.id))) {
				get().setLeaf(sessionId, null);
				return;
			}
			get().setLeaf(sessionId, data.leafId ?? null);
			setLeafEntries(sessionId, ids);
		} catch {
			// Keep only a branch confirmed against the current transcript.
		}
	},
	startResend: (sessionId, draft) => {
		setTreeResendActive(sessionId, true);
		set((s) => ({ resend: { ...s.resend, [sessionId]: draft } }));
	},
	cancelResend: (sessionId) => {
		setTreeResendActive(sessionId, false);
		set((s) => {
			if (!(sessionId in s.resend)) return s;
			const { [sessionId]: _gone, ...rest } = s.resend;
			return { resend: rest };
		});
	},
}));
