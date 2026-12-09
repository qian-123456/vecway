/**
 * Shared on-disk subagent list per parent session file.
 *
 * `subagentList` re-reads the parent's subagent transcripts on the Rust side, so
 * every hook consumer (TopCapsule, MessageList, ...) must share ONE poll per
 * parent file instead of each running its own timer.
 *
 * Polling continues while any consumer reports the parent turn as active
 * (working / external) OR while the latest list still has a running subagent
 * (subagents routinely outlive the parent turn). Otherwise the timer stops; no
 * idle timers remain.
 */

import type { SubagentSummary } from "../../../lib/contracts";
import { subagentList } from "../../../lib/ipc";

export const DISK_POLL_MS = 3000;
/** Hard upper bound on concurrent tracked parent session files in memory. */
export const MAX_DISK_POLLER_ENTRIES = 16;

type Listener = (list: SubagentSummary[]) => void;

interface Entry {
	listeners: Map<Listener, boolean>; // listener → parent turn active
	last: SubagentSummary[] | null;
	timer: number | undefined;
	inflight: boolean;
	dirty: boolean;
	dead: boolean;
}

const entries = new Map<string, Entry>();

function disposeEntry(file: string, entry: Entry): void {
	entry.dead = true;
	clearTimeout(entry.timer);
	entry.timer = undefined;
	entry.last = null;
	entry.listeners.clear();
	if (entries.get(file) === entry) entries.delete(file);
}

function evictOverflow(protectFile?: string): void {
	while (entries.size > MAX_DISK_POLLER_ENTRIES) {
		let victim: [string, Entry] | undefined;
		// Prefer evicting an idle entry before an active one.
		for (const pair of entries) {
			if (pair[0] === protectFile) continue;
			if (!shouldPoll(pair[1])) {
				victim = pair;
				break;
			}
			if (!victim) victim = pair;
		}
		if (!victim) break;
		disposeEntry(victim[0], victim[1]);
	}
}

/** Drop cached poller entries (all entries when `file` is omitted) and stop timers. */
export function clearDiskSubagentCache(file?: string): void {
	if (file !== undefined) {
		const entry = entries.get(file);
		if (entry) disposeEntry(file, entry);
		return;
	}
	for (const [key, entry] of [...entries]) {
		disposeEntry(key, entry);
	}
}

/** Current number of tracked parent files in the disk poller cache. */
export function diskSubagentCacheSize(): number {
	return entries.size;
}

function shouldPoll(e: Entry): boolean {
	if ([...e.listeners.values()].some(Boolean)) return true;
	return e.last?.some((s) => s.status === "running") ?? false;
}

function fetchNow(file: string, e: Entry): void {
	clearTimeout(e.timer);
	e.timer = undefined;
	e.inflight = true;
	e.dirty = false;
	subagentList(file)
		.then((list) => {
			if (e.dead) return;
			e.last = list;
			for (const l of [...e.listeners.keys()]) l(list);
		})
		.catch(() => {})
		.finally(() => {
			e.inflight = false;
			if (e.dead) return;
			if (e.dirty) fetchNow(file, e);
			else if (shouldPoll(e)) e.timer = window.setTimeout(() => fetchNow(file, e), DISK_POLL_MS);
		});
}

/** Ask for a fresh list now (coalesced with an in-flight fetch). */
function request(file: string, e: Entry): void {
	if (e.inflight) e.dirty = true;
	else fetchNow(file, e);
}

export interface DiskSubscription {
	/** Report whether the parent turn is active; a change triggers one refresh. */
	setParentActive(active: boolean): void;
	unsubscribe(): void;
}

export function subscribeDiskSubagents(
	file: string,
	listener: Listener,
	parentActive: boolean,
): DiskSubscription {
	let e = entries.get(file);
	const isNew = !e;
	if (!e) {
		e = {
			listeners: new Map(),
			last: null,
			timer: undefined,
			inflight: false,
			dirty: false,
			dead: false,
		};
		entries.set(file, e);
		evictOverflow(file);
	} else {
		// Refresh LRU insertion order.
		entries.delete(file);
		entries.set(file, e);
	}
	const entry = e;
	entry.listeners.set(listener, parentActive);
	if (isNew) {
		fetchNow(file, entry);
	} else if (entry.last) {
		listener(entry.last);
		// A newly active consumer on an idle entry restarts polling.
		if (parentActive && !entry.timer && !entry.inflight) fetchNow(file, entry);
	}
	return {
		setParentActive(active) {
			if (entry.dead || entry.listeners.get(listener) === active) return;
			entry.listeners.set(listener, active);
			request(file, entry);
		},
		unsubscribe() {
			entry.listeners.delete(listener);
			if (entry.listeners.size > 0 || entry.dead) return;
			disposeEntry(file, entry);
		},
	};
}
