/** [B] Held-queue sending: merge every ready item at turn end, plus send-now
 * for one item. Queued items appear as grey bubbles in the thread. */

import { useEffect, useRef } from "react";
import { create } from "zustand";
import { errMsg } from "../../lib/dialogs";
import { rpcSend } from "../../lib/ipc";
import { isResumeCancelled } from "../../lib/ensureLive";
import { toast } from "../../lib/toast";
import { tNow } from "../../stores/language";
import { useSettings } from "../settings/store";
import { isFlowBusy, ompQueueSlot, type UserEcho, useLive } from "../../stores/live";
import { type HeldItem, hasPromptPayload, heldQueueItems, isHeldAutoSendPaused, mergeHeldItems, useHeldQueue } from "./heldQueue";
import { restoreQueuedMessageToComposer } from "./restoreQueuedMessage";
import { sendPrompt } from "./send";
import { serializeOmpQueueMutation } from "./ompQueueMutation";

const EMPTY_LIST: HeldItem[] = [];
/** Sessions with an auto-send in flight (guards concurrent drains). */
const draining = new Set<string>();

export interface ReadyHeldBatch {
	items: HeldItem[];
	originalItems: HeldItem[];
}

/** Reserve the currently ready messages so a user send and drain cannot duplicate them. */
export function takeReadyHeldBatch(sid: string, allowStreaming = false): ReadyHeldBatch | null {
	if (draining.has(sid)) return null;
	const live = useLive.getState().sessions[sid];
	if (live && (isFlowBusy(live) || (!allowStreaming && live.streaming))) return null;
	const originalItems = heldQueueItems(sid);
	const busy = useQueuedBusy.getState().busy;
	const items = originalItems.filter((item) => hasPromptPayload(item.text) && !(item.id in busy));
	if (items.length === 0) return null;
	draining.add(sid);
	const ids = new Set(items.map((item) => item.id));
	const queue = useHeldQueue.getState();
	for (let i = (queue.queues[sid]?.length ?? 0) - 1; i >= 0; i--) {
		if (ids.has(queue.queues[sid][i].id)) queue.remove(sid, i);
	}
	return { items, originalItems };
}

/** Restore exactly the reserved snapshot after a failed or cancelled send. */
export function restoreReadyHeldBatch(sid: string, batch: ReadyHeldBatch): void {
	useHeldQueue.getState().restore(sid, batch.items, batch.originalItems);
}

export function releaseReadyHeldBatch(sid: string): void {
	draining.delete(sid);
	setPreparing(sid, EMPTY_LIST);
}

/** Send all ready queued items for `sid` as one prompt. */
export async function drainNext(sid: string): Promise<boolean> {
	const batch = takeReadyHeldBatch(sid);
	if (!batch) return false;
	setPreparing(sid, batch.items);
	const { text, images, ideaIds, ideaRanges, attachedIdeas, userText } = mergeHeldItems(batch.items);
	try {
		await sendPrompt(sid, text, {
			...(images.length ? { images } : {}),
			...(ideaIds?.length ? { ideaIds } : {}),
			...(ideaRanges?.length ? { ideaRanges } : {}),
			...(attachedIdeas?.length ? { attachedIdeas, userText } : {}),
			onEchoed: () => setPreparing(sid, EMPTY_LIST),
		});
		return true;
	} catch (err) {
		restoreReadyHeldBatch(sid, batch);
		if (!isResumeCancelled(err)) toast.error(tNow("chatView.queue.sendFailed", { error: errMsg(err) }));
		return false;
	} finally {
		releaseReadyHeldBatch(sid);
	}
}

const autoSendEnabled = (): boolean => useSettings.getState().settings?.queueAutoSend !== false;

/** Drain on every session's turn end (streaming true→false), mounted or not.
 * Installed once at module load. */
useLive.subscribe((state, prev) => {
	if (state.sessions === prev.sessions) return;
	for (const sid in state.sessions) {
		const cur = state.sessions[sid];
		const was = prev.sessions[sid];
		if (cur === was || !cur || !was || cur.streaming) continue;
		const turnEnded = was.streaming;
		// A compaction/handoff that ended while idle releases held items too.
		const flowCleared = cur.alive && isFlowBusy(was) && !isFlowBusy(cur);
		// A session brought alive while idle (resume, start-on-type) releases
		// items queued before it was running.
		const becameAlive = !was.alive && cur.alive && !isFlowBusy(cur);
		// Checking the stop latch can synchronously read WebKit storage. Only
		// consult it for a session that could actually release its queue.
		if ((turnEnded || flowCleared || becameAlive) && autoSendEnabled() && !isHeldAutoSendPaused(sid)) {
			void drainNext(sid);
		}
	}
});

/** Returns the effective `queueAutoSend` setting (undefined = enabled). Turn-end
 * draining is global (above); on mount, an idle session that still has queued
 * items (e.g. after a reload or a switch) is drained too. */
export function useQueueAutoSend(sid: string, streaming: boolean): boolean {
	const autoSend = useSettings((s) => s.settings?.queueAutoSend) !== false;
	const streamingRef = useRef(streaming);
	streamingRef.current = streaming;
	useEffect(() => {
		if (!autoSend || streamingRef.current || isHeldAutoSendPaused(sid) || useLive.getState().sessions[sid]?.alive !== true) return;
		if (heldQueueItems(sid).length > 0) void drainNext(sid);
	}, [sid, autoSend]);
	return autoSend;
}

/** Per-item in-flight state of the queue actions (send-now / remove / promote). */
export const useQueuedBusy = create<{ busy: Record<string, true>; preparing: Record<string, HeldItem[]> }>(() => ({ busy: {}, preparing: {} }));
const setBusy = (id: string, on: boolean) =>
	useQueuedBusy.setState((s) => {
		if (on === (id in s.busy)) return s;
		const busy = { ...s.busy };
		if (on) busy[id] = true;
		else delete busy[id];
		return { busy };
	});

/** Reserved items stay visible until their real optimistic echo takes over. */
const setPreparing = (sid: string, items: HeldItem[]) =>
	useQueuedBusy.setState((state) => {
		if (items.length === 0 && !state.preparing[sid]) return state;
		const preparing = { ...state.preparing };
		if (items.length) preparing[sid] = items;
		else delete preparing[sid];
		return { preparing };
	});

/** Send queued item `i` now (steer or normal follow-up); removed only on success.
 * A second call while one is in flight, or for an item the turn-end drain
 * already took, sends nothing. */
export async function sendQueuedNow(sid: string, item: HeldItem, steer: boolean): Promise<boolean> {
	if (draining.has(sid) || item.id in useQueuedBusy.getState().busy) return false;
	const snapshot = (useHeldQueue.getState().queues[sid] ?? EMPTY_LIST).find((queued) => queued.id === item.id);
	if (!snapshot) return false;
	setBusy(item.id, true);
	try {
		await sendPrompt(sid, snapshot.text, {
			steer,
			...(snapshot.images?.length ? { images: snapshot.images } : {}),
			...(snapshot.ideaIds?.length ? { ideaIds: snapshot.ideaIds } : {}),
			...(snapshot.ideaRanges?.length ? { ideaRanges: snapshot.ideaRanges } : {}),
			...(snapshot.attachedIdeas?.length ? { attachedIdeas: snapshot.attachedIdeas, userText: snapshot.userText } : {}),
		});
		const q = useHeldQueue.getState();
		// Edits replace the item object but retain its ID; never consume that newer version.
		const idx = (q.queues[sid] ?? EMPTY_LIST).findIndex((queued) => queued === snapshot);
		if (idx >= 0) q.remove(sid, idx);
		return true;
	} catch (err) {
		if (!isResumeCancelled(err)) toast.error(tNow("chatView.queue.sendFailed", { error: errMsg(err) }));
		return false;
	} finally {
		setBusy(item.id, false);
	}
}

/** Take an omp-side queued echo back out of omp's queue and into the composer draft. */
export async function removeOmpQueued(
	sid: string,
	echo: UserEcho,
	queue: "steering" | "followUp",
): Promise<void> {
	if (echo.id in useQueuedBusy.getState().busy) return;
	setBusy(echo.id, true);
	try {
		await serializeOmpQueueMutation(sid, async () => {
			const live = useLive.getState().sessions[sid];
			if (!live) return;
			const current = live.pendingUserEchoes.find((entry) => entry.id === echo.id);
			if (!current || ompQueueSlot(live.ompQueue, current, live.pendingUserEchoes) !== queue) return;
			const text = current.text ?? "";
			// OMP removes the first matching entry in the requested lane, not the
			// clicked host ID. Resolve that exact FIFO entry inside the mutation lock.
			const target = live.pendingUserEchoes.find((entry) => entry.text === text &&
				ompQueueSlot(live.ompQueue, entry, live.pendingUserEchoes) === queue);
			if (!target) return;
			const response = await rpcSend(sid, {
				type: "remove_queued_message", message: text, queue,
				...((target.ideaIds?.length || target.ideaRanges?.length || target.attachedIdeas?.length) && target.promptRequestId
					? { withdrawnIdeaPrompt: target.promptRequestId } : {}),
			}) as { data?: { removed?: boolean } } | undefined;
			if (response?.data?.removed === false) return;
			// An abort frame may already have restored it while the RPC was pending.
			if (!useLive.getState().sessions[sid]?.pendingUserEchoes.some((entry) => entry.id === target.id && !entry.delivered)) return;
			useLive.getState().removeUserEcho(sid, target.id);
			restoreQueuedMessageToComposer(sid, target);
		});
	} catch (err) {
		toast.error(tNow("chatView.queue.removeFailed", { error: errMsg(err) }));
	} finally {
		setBusy(echo.id, false);
	}
}

/** Move an omp-side queued follow-up to the steering queue (插队). */
export async function promoteOmpQueued(sid: string, echo: { id: string; text?: string | null }): Promise<void> {
	if (echo.id in useQueuedBusy.getState().busy) return;
	setBusy(echo.id, true);
	try {
		await serializeOmpQueueMutation(sid, async () => {
			const live = useLive.getState().sessions[sid];
			if (!live) return;
			const target = live.pendingUserEchoes.find((entry) => entry.text === (echo.text ?? "") &&
				ompQueueSlot(live.ompQueue, entry, live.pendingUserEchoes) === "followUp");
			if (!target) return;
			const response = await rpcSend(sid, { type: "promote_queued_message", message: target.text ?? "" }) as
				{ data?: { promoted?: boolean } } | undefined;
			if (response?.data?.promoted === false) return;
			useLive.setState((state) => {
				const current = state.sessions[sid];
				if (!current) return state;
				return { sessions: { ...state.sessions, [sid]: { ...current,
					pendingUserEchoes: current.pendingUserEchoes.map((entry) => entry.id === target.id
						? { ...entry, steer: true, queueLane: "steering" as const } : entry),
				} } };
			});
		});
	} catch (err) {
		toast.error(tNow("chatView.queue.promoteFailed", { error: errMsg(err) }));
	} finally {
		setBusy(echo.id, false);
	}
}
