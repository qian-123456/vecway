/** [B] Shared prompt-send helpers for Composer and the held-queue bar. */

import { create } from "zustand";
import { confirmDialog } from "../../lib/dialogs";
import { ensureLive, ResumeCancelledError } from "../../lib/ensureLive";
import { imageContentsFromPaths, privacyClassify, privacyMark, rpcSend, takeoverExternal } from "../../lib/ipc";
import { useSessions } from "../../stores/sessions";
import { queuedEchoSlots, restoreUserEchoToDraft, setExitIntent, trackQueueRestorations, useLive } from "../../stores/live";
import { useUi } from "../../stores/ui";
import { createSession } from "../../lib/createSession";
import { errMsg } from "../../lib/dialogs";
import type { AttachedIdeaItem, ImageAttachment, PrivacyMarkScope, SecretEntry } from "../../lib/contracts";
import { resolveLinkScope } from "./privacy/composerPrivacy";
import { isForkDraftId, sendFromForkDraft } from "../sessions/forkDraft";
import { isLocalDraftId } from "../sessions/pendingSession";
import { sendFromDraft, transferDraft } from "../sessions/draftSession";
import { emitPromptSend } from "../../stores/promptSendEvents";
import { toast } from "../../lib/toast";
import { tNow } from "../../stores/language";
import { hasPromptPayload, heldAutoSendStopToken, pauseHeldAutoSend, resumeHeldAutoSend } from "./heldQueue";
import { useStopHint } from "./stopHint";
import type { DraftIdea } from "../../stores/composer";
import { copyPromptIdeas } from "./promptIdeaRanges";
import { needsImageSessionRefresh, prepareSessionForModelSelection } from "../sessions/modelRegistrySync";
import { serializeOmpQueueMutation } from "./ompQueueMutation";
import { restoreQueuedMessageToComposer } from "./restoreQueuedMessage";

export interface AbortState {
	aborting: Record<string, boolean>;
	setAborting(sessionId: string, aborting: boolean): void;
}

const abortTimers = new Map<string, number>();

function clearAbortTimer(sessionId: string) {
	const timer = abortTimers.get(sessionId);
	if (timer) {
		clearTimeout(timer);
		abortTimers.delete(sessionId);
	}
}

export const useAbortState = create<AbortState>((set) => ({
	aborting: {},
	setAborting: (sessionId, aborting) => {
		if (!aborting) {
			clearAbortTimer(sessionId);
		}
		set((s) => ({ aborting: { ...s.aborting, [sessionId]: aborting } }));
	},
}));

interface SendPromptOptions {
	steer?: boolean;
	images?: ImageAttachment[];
	ideaIds?: readonly string[];
	ideaRanges?: readonly DraftIdea[];
	attachedIdeas?: readonly AttachedIdeaItem[];
	userText?: string;
	onEchoed?: (sessionId?: string) => void;
	/** The draft moved; retarget recovery without consuming any more input. */
	onHandoff?: (sessionId: string) => void;
}

/**
 * Send a user prompt. Ensures the session is live first; while a turn is
 * streaming, `steer` sends it immediately (interrupt path) and otherwise the
 * caller is expected to have decided held-queue vs follow-up already — here a
 * non-steer send during streaming uses `followUp` (post-turn queue in omp).
 */
export async function sendPrompt(
	sessionId: string,
	text: string,
	opts?: SendPromptOptions,
): Promise<void> {
	const trimmed = text.trim();
	if (!hasPromptPayload(trimmed)) throw new Error(tNow("chatView.pendingUi.inputCannotBeEmpty"));
	const start = text.length - text.trimStart().length;
	const ideaRanges = opts?.ideaRanges?.length ? copyPromptIdeas(opts.ideaRanges, start, start + trimmed.length) : undefined;
	const ideaIds = [...new Set([
		...(opts?.ideaIds ?? []),
		...(opts?.attachedIdeas?.map((idea) => idea.id) ?? []),
		...(ideaRanges?.map((idea) => idea.id) ?? []),
	])];
	const trimmedOpts = ideaRanges ? { ...opts, ideaRanges } : opts;
	// Local draft: no process exists yet. Spawn/join the prewarm, apply the
	// chosen model and thinking level, then send once on the real session
	// (its own echo releases the composer, keyed by the real id).
	if (isLocalDraftId(sessionId)) {
		return sendFromDraft(sessionId, (realId) => sendPrompt(realId, trimmed, trimmedOpts));
	}
	// Fork draft: the first send creates the fork, then sends this text there.
	if (isForkDraftId(sessionId)) {
		const { onEchoed, ...rest } = trimmedOpts ?? {};
		return sendFromForkDraft(
			sessionId,
			trimmed,
			{ images: opts?.images, onEchoed, onHandoff: opts?.onHandoff },
			(newId) => sendPrompt(newId, trimmed, rest),
		);
	}
	return sendToSession(sessionId, trimmed, trimmedOpts, ideaIds, false);
}

async function sendToSession(
	sessionId: string,
	trimmed: string,
	opts: SendPromptOptions | undefined,
	ideaIds: string[],
	retrying: boolean,
): Promise<void> {
	const stopToken = heldAutoSendStopToken(sessionId);
	const ideaRanges = opts?.ideaRanges;
	// Session running in an external terminal: take it over (the backend stops
	// the external PID and waits for it to flush its exit record) before
	// resuming an app-owned RPC process. Cancel aborts the send.
	const meta = useSessions.getState().sessions[sessionId];
	const external = meta?.status === "external";
	if (external) {
		const ok = await confirmDialog(
			tNow("chatView.send.takeoverConfirm"),
			{ danger: true, okLabel: tNow("chatView.send.takeoverAction") },
		);
		if (!ok) throw new ResumeCancelledError();
	}
	// Native image blocks come from the one canonical Rust conversion (png/jpeg/gif/webp, base64).
	// An unreadable or unsupported file fails the whole send before anything is echoed or sent, so
	// the caller keeps its draft/images/annotations and the user can fix it and retry.
	const imagePaths = [...new Set((opts?.images ?? []).map((i) => i.path).filter((p): p is string => !!p))];
	let imageContent: Awaited<ReturnType<typeof imageContentsFromPaths>> = [];
	if (imagePaths.length > 0) {
		try {
			imageContent = await imageContentsFromPaths(imagePaths);
		} catch (err) {
			throw new Error(`图片附件无法发送，请移除或替换后重试：${errMsg(err)}`);
		}
	}
	if (!external && needsImageSessionRefresh(sessionId)) {
		const result = await prepareSessionForModelSelection(sessionId);
		if (result.status === "failed") throw new Error(result.error);
		if (result.status === "busy" && imageContent.length) throw new Error(tNow("providers.imageReviewBusy"));
	}
	// Optimistic echo: add before network calls so the user bubble appears
	// immediately and never arrives after the assistant stream.
	const steerEcho =
		opts?.steer === true &&
		useLive.getState().sessions[sessionId]?.streaming === true;
	const live = useLive.getState();
	const echoId = opts?.attachedIdeas?.length
		? live.addUserEcho(sessionId, trimmed, opts?.images, steerEcho, ideaIds, ideaRanges, opts.attachedIdeas, opts.userText)
		: ideaRanges?.length
			? live.addUserEcho(sessionId, trimmed, opts?.images, steerEcho, ideaIds, ideaRanges)
			: ideaIds.length
				? live.addUserEcho(sessionId, trimmed, opts?.images, steerEcho, ideaIds)
				: live.addUserEcho(sessionId, trimmed, opts?.images, steerEcho);
	// The message is now visible in the thread: let the caller release its input
	// instead of holding the text until slow resume/RPC calls below finish.
	emitPromptSend("echoed", sessionId, trimmed);
	if (!retrying) opts?.onEchoed?.(sessionId);
	try {
		const wasLive = !external && useLive.getState().sessions[sessionId]?.alive;
		if (external) {
			if (echoId) useLive.getState().setUserEchoPhase?.(sessionId, echoId, "waking");
			await takeoverExternal(sessionId);
		} else if (!wasLive) {
			if (echoId) useLive.getState().setUserEchoPhase?.(sessionId, echoId, "waking");
			await ensureLive(sessionId);
		}
		const streaming = useLive.getState().sessions[sessionId]?.streaming === true;
		const behavior = opts?.steer ? "steer" : "followUp";
		const command: Record<string, unknown> = { type: "prompt", message: trimmed };
		if (imageContent.length > 0) command.images = imageContent;
		if (streaming) command.streamingBehavior = behavior;
		if (echoId) useLive.getState().setUserEchoPhase?.(sessionId, echoId, "sending", streaming ? behavior : undefined);
		const dispatch = (payload: Record<string, unknown>) => ideaIds.length
			? rpcSend(sessionId, payload, ideaIds)
			: rpcSend(sessionId, payload);
		const send = async () => {
			try {
				return await dispatch(command);
			} catch (err) {
				// The native handle lookup failed before writing to OMP. Never
				// replay an ambiguous transport failure or a failed fresh resume.
				if (!wasLive || errMsg(err) !== "session is not live") throw err;
				if (echoId) useLive.getState().setUserEchoPhase?.(sessionId, echoId, "waking");
				await ensureLive(sessionId);
				if (echoId) useLive.getState().setUserEchoPhase?.(sessionId, echoId, "sending", streaming ? behavior : undefined);
				return dispatch(command);
			}
		};
		let response: unknown;
		try {
			response = await send();
		} catch (err) {
			// Live state said idle but omp is mid-turn (e.g. waiting on subagents,
			// or a stale `streaming` flag): reconcile state and resend as steer/followUp.
			if (streaming || !/already processing/i.test(errMsg(err))) throw err;
			void rpcSend(sessionId, { type: "get_state" }).catch(() => {});
			if (echoId) useLive.getState().setUserEchoPhase?.(sessionId, echoId, "sending", behavior);
			response = await dispatch({
				...command,
				streamingBehavior: behavior,
			});
			if (!opts?.steer) {
				toast.info?.(tNow("chatView.queue.queuedBecauseBusy"));
			}
		}
		if (echoId) {
			const id = (response as { id?: unknown } | null | undefined)?.id;
			useLive.getState().acknowledgeUserEcho?.(sessionId, echoId, typeof id === "string" ? id : undefined);
		}
		emitPromptSend("sent", sessionId, trimmed);
		if (heldAutoSendStopToken(sessionId) === stopToken) resumeHeldAutoSend(sessionId);
	} catch (err) {
		// Not sent: drop the bubble so a retry doesn't duplicate it.
		emitPromptSend("failed", sessionId, trimmed);
		if (echoId) useLive.getState().removeUserEcho(sessionId, echoId);
		const replacement = retrying ? null : await replaceStaleDraft(sessionId, err);
		if (replacement) {
			opts?.onHandoff?.(replacement);
			return sendToSession(replacement, trimmed, opts, ideaIds, true);
		}
		throw err;
	}
}

/**
 * A never-sent draft is only an RPC process: once it is gone (app restart,
 * idle reap) no transcript exists to resume, so "cannot locate session file"
 * can never succeed on retry. Start a fresh session in the same place, swap it
 * in for the stub, and let the caller send there. Returns the new id, or null
 * when `err` is something else or the session has real content.
 */
async function replaceStaleDraft(sessionId: string, err: unknown): Promise<string | null> {
	if (!errMsg(err).startsWith("cannot locate session file")) return null;
	const s = useSessions.getState().sessions[sessionId];
	if (!s || s.title?.trim() || s.label?.trim() || s.lastAssistant) return null;
	const { sessionId: newId, stub } = await createSession({
		cwd: s.cwd,
		model: s.model,
		workspaceId: s.workspaceId,
		mode: s.mode,
		groupId: s.groupId,
	});
	const ui = useUi.getState();
	const wasSelected = ui.selectedSessionId === sessionId;
	useSessions.getState().upsert([stub]);
	// The first echo already released the input. Move whatever the user wrote
	// during resume/start before retiring the old id or mounting the new view.
	transferDraft(sessionId, newId);
	useSessions.getState().remove([sessionId]);
	if (wasSelected) ui.selectSession(newId);
	return newId;
}

/**
 * [P] After a masked send, link library entries that were auto-replaced to
 * the session (re-marking an existing value only links it). Best effort.
 */
export async function linkSentSecrets(
	sessionId: string,
	entries: SecretEntry[],
	sessionEntryIds: ReadonlySet<string>,
	scopes: Readonly<Record<string, PrivacyMarkScope>> = {},
): Promise<void> {
	const missing = entries.filter((e) => !sessionEntryIds.has(e.id));
	await Promise.all(
		missing.map(async (e) => {
			try {
				// A value already in the transcript was sent upstream: protect only later content.
				const remembered = scopes[e.id];
				const occurrences = remembered
					? 0
					: (await privacyClassify(sessionId, e.value)).sessionOccurrences;
				await privacyMark(sessionId, e.value, null, e.track, resolveLinkScope(remembered, occurrences));
			} catch (err) {
				console.warn("[privacy] link entry failed", err);
			}
		}),
	);
}

/** Texts of omp's `abort_and_restore_queue` result `{steering, followUp}`
 * (entries `{text}`), steering first; accepts the bare response frame too. */
function restoredQueueLanes(resp: unknown): { steering: string[]; followUp: string[] } {
	const frame = (resp ?? {}) as { data?: unknown };
	const data = (frame.data ?? frame) as { steering?: unknown; followUp?: unknown };
	const pick = (v: unknown): string[] =>
		Array.isArray(v)
			? v.map((x) => (typeof x === "string" ? x : (x as { text?: unknown } | null)?.text))
				.filter((text): text is string => typeof text === "string" && text.trim() !== "")
			: [];
	return { steering: pick(data.steering), followUp: pick(data.followUp) };
}

export function restoredQueueTexts(resp: unknown): string[] {
	const queue = restoredQueueLanes(resp);
	return [...queue.steering, ...queue.followUp];
}

/** Abort the running turn with stopping transition state. */
export async function abortTurn(sessionId: string): Promise<void> {
	// Set before RPC: its terminal frame can arrive before the response resolves.
	pauseHeldAutoSend(sessionId);
	setExitIntent(sessionId, "stop");
	try {
		return await abortAndRestoreQueue(sessionId);
	} catch (error) {
		if (useLive.getState().sessions[sessionId]?.exitIntent === "stop") setExitIntent(sessionId, undefined);
		throw error;
	}
}

/** Internal interrupt sends intentionally continue; only an explicit stop pauses local held items. */
async function abortAndRestoreQueue(sessionId: string): Promise<void> {
	clearAbortTimer(sessionId);
	useAbortState.getState().setAborting(sessionId, true);
	let releaseQueue!: () => void;
	// The supported ES2021 webview/TS target predates Promise.withResolvers.
	const queueTimeout = new Promise<void>((resolve) => { releaseQueue = resolve; });

	const timer = window.setTimeout(() => {
		releaseQueue();
		abortTimers.delete(sessionId);
		if (useAbortState.getState().aborting[sessionId]) {
			useAbortState.getState().setAborting(sessionId, false);
			// No transient toast: a persistent banner explains the situation and
			// offers 「再次尝试停止」 / 「重启会话」 until the turn really ends.
			useStopHint.getState().show(sessionId);
		}
	}, 10_000);
	abortTimers.set(sessionId, timer);

	try {
		// Stop like Esc in omp's TUI: queued steer/follow-up inputs are
		// withdrawn and handed back instead of running after the abort.
		await serializeOmpQueueMutation(sessionId, async () => {
			const live = useLive.getState().sessions[sessionId];
			const before = live?.pendingUserEchoes ?? [];
			const slots = live ? queuedEchoSlots(live) : undefined;
			const recovery = trackQueueRestorations(sessionId, before);
			try {
				const resp = await rpcSend(sessionId, { type: "abort_and_restore_queue" });
				const queue = restoredQueueLanes(resp);
				const pending = new Set(useLive.getState().sessions[sessionId]?.pendingUserEchoes
					.filter((echo) => !echo.delivered).map((echo) => echo.id));
				for (const lane of ["steering", "followUp"] as const) {
					if (!queue[lane].length) continue;
					const candidates = before.filter((echo) => !echo.delivered && (pending.has(echo.id) || recovery.restored.has(echo.id)) &&
						(slots?.get(echo.id) ?? echo.queueLane ?? (echo.steer ? "steering" : "followUp")) === lane);
					const returnedCounts = new Map<string, number>();
					for (const text of queue[lane]) returnedCounts.set(text, (returnedCounts.get(text) ?? 0) + 1);
					for (const echo of candidates) {
						if (echo.text != null && returnedCounts.has(echo.text)) {
							returnedCounts.set(echo.text, returnedCounts.get(echo.text)! - 1);
						}
					}
					for (const text of queue[lane]) {
						// The response carries text, not identity. When delivery frames
						// haven't caught up, leave ambiguous copies for those frames to settle.
						if (returnedCounts.get(text)! < 0) continue;
						const index = candidates.findIndex((echo) => echo.text === text);
						const target = index >= 0 ? candidates.splice(index, 1)[0] : undefined;
						if (target) {
							if (recovery.restored.has(target.id)) continue;
							useLive.getState().removeUserEcho(sessionId, target.id);
							restoreUserEchoToDraft(sessionId, target);
						} else {
							restoreQueuedMessageToComposer(sessionId, { text });
						}
					}
				}
			} finally {
				recovery.stop();
			}
		}, queueTimeout);
		// Backend acknowledged: no Composer may be mounted to clear the flag, so do it here.
		clearAbortTimer(sessionId);
		useAbortState.getState().setAborting(sessionId, false);
		// A later attempt answered: retire the timeout banner.
		useStopHint.getState().clear(sessionId);
	} catch (err) {
		clearAbortTimer(sessionId);
		useAbortState.getState().setAborting(sessionId, false);
		throw err;
	}
}

/**
 * Abort the running turn, then wait until the live session stops streaming.
 * Resolves `true` once idle (immediately if nothing was streaming) and `false`
 * if the turn is still running after `timeoutMs`. Throws if the abort RPC fails.
 */
export async function interruptAndWait(sessionId: string, timeoutMs: number): Promise<boolean> {
	if (useLive.getState().sessions[sessionId]?.streaming !== true) return true;
	await abortAndRestoreQueue(sessionId);
	return new Promise<boolean>((resolve) => {
		let timer: number | undefined;
		const finish = (idle: boolean) => {
			if (timer !== undefined) window.clearTimeout(timer);
			unsubscribe();
			resolve(idle);
		};
		const unsubscribe = useLive.subscribe((state) => {
			if (state.sessions[sessionId]?.streaming !== true) finish(true);
		});
		timer = window.setTimeout(() => {
			finish(useLive.getState().sessions[sessionId]?.streaming !== true);
		}, timeoutMs);
		// The turn may have ended between the abort RPC and subscribing.
		if (useLive.getState().sessions[sessionId]?.streaming !== true) finish(true);
	});
}
