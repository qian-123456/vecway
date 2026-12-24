/**
 * Shared on-disk subagent list per parent session file.
 *
 * `subagentList` re-reads the parent's subagent transcripts on the Rust side, so
 * every hook consumer (TopCapsule, MessageList, ...) must share ONE poll per
 * parent file instead of each running its own timer.
 *
 * While visible, poll while a consumer reports an active parent turn or the
 * latest list has a running child. If interrupted by hiding the window, read
 * once on return even if the parent turn has since ended.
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
	discardResult: boolean;
	dirty: boolean;
	lastReadFailed: boolean;
	dead: boolean;
}

const entries = new Map<string, Entry>();

function stopTimer(entry: Entry): void {
	clearTimeout(entry.timer);
	entry.timer = undefined;
}

function onVisibilityChange(): void {
	if (document.visibilityState === "hidden") {
		for (const entry of entries.values()) {
			if (entry.inflight || shouldPoll(entry)) entry.dirty = true;
			if (entry.inflight) entry.discardResult = true;
			stopTimer(entry);
		}
		return;
	}
	for (const [file, entry] of entries) {
		if (entry.dirty || entry.lastReadFailed) request(file, entry);
	}
}

function disposeEntry(file: string, entry: Entry): void {
	entry.dead = true;
	stopTimer(entry);
	entry.last = null;
	entry.listeners.clear();
	if (entries.get(file) === entry) entries.delete(file);
	if (entries.size === 0) document.removeEventListener("visibilitychange", onVisibilityChange);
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
	for (const active of e.listeners.values()) {
		if (active) return true;
	}
	return e.last?.some((s) => s.status === "running") ?? false;
}

function fetchNow(file: string, e: Entry): void {
	stopTimer(e);
	e.inflight = true;
	e.dirty = false;
	e.discardResult = false;
	subagentList(file)
		.then((list) => {
			if (e.dead || e.discardResult) return;
			e.lastReadFailed = false;
			e.last = list;
			for (const l of [...e.listeners.keys()]) l(list);
		})
		.catch(() => {
			// Keep the last successful rows. An idle pane can retry when
			// shown again without scheduling permanent background polling.
			if (!e.dead && !e.discardResult) e.lastReadFailed = true;
		})
		.finally(() => {
			e.inflight = false;
			if (e.dead) return;
			if (e.dirty) request(file, e);
			else if (shouldPoll(e)) {
				if (document.visibilityState === "hidden") e.dirty = true;
				else e.timer = window.setTimeout(() => request(file, e), DISK_POLL_MS);
			}
		});
}

/** Ask for a fresh list now (coalesced with an in-flight fetch). */
function request(file: string, e: Entry): void {
	if (e.dead) return;
	if (e.inflight || document.visibilityState === "hidden") e.dirty = true;
	else fetchNow(file, e);
}

/** A detail read can discover a changed outcome after the parent has gone idle. */
export function refreshDiskSubagents(file: string, summary: SubagentSummary): void {
	const entry = entries.get(file);
	const previous = entry?.last?.find(({ id }) => id === summary.id);
	if (entry && previous && previous.status !== summary.status) {
		request(file, entry);
	}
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
			discardResult: false,
			dirty: false,
			lastReadFailed: false,
			dead: false,
		};
		if (entries.size === 0) document.addEventListener("visibilitychange", onVisibilityChange);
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
		request(file, entry);
	} else if (entry.last) {
		listener(entry.last);
		// A newly active consumer on an idle entry restarts polling.
		if (parentActive && !entry.timer && !entry.inflight) request(file, entry);
	}
	return {
		setParentActive(active) {
			const previous = entry.listeners.get(listener);
			if (previous === undefined || previous === active) return;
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
