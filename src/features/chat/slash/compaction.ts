/**
 * Manual context compaction state machine, shared by `/compact` and the
 * context-ring button. Tracks one in-flight compaction per session, emits a
 * single coherent status flow, and refreshes `get_state` afterwards so the
 * context ring shows the post-compaction size.
 */
import { create } from "zustand";
import { useLive } from "../../../stores/live";
import { tNow } from "../../../stores/language";
import { rpcSend as defaultRpcSend } from "../../../lib/ipc";
import { errMsg } from "../../../lib/dialogs";
import { toast } from "../../../lib/toast";
import { isCompactionCancellation } from "../localRows";
import { formatTokens } from "../sessionStats";
import { formatDurationCompact } from "../turnGrouping";

/** Default compaction timeout (15 minutes), aligned with backend `LONG_CMD_TIMEOUT`. */
export const DEFAULT_COMPACTION_TIMEOUT_MS = 900_000;

/** Promise plus its settlers (lib target predates Promise.withResolvers). */
export function deferred<T>(): {
	promise: Promise<T>;
	resolve: (v: T | PromiseLike<T>) => void;
	reject: (e: unknown) => void;
} {
	let resolve!: (v: T | PromiseLike<T>) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}
const compactionControllers = new Map<string, { controller: AbortController; dispatched: boolean }>();
/** Sessions with a compaction currently running. */
export const useCompaction = create<{ active: Record<string, true> }>(() => ({ active: {} }));

export const isCompacting = (sessionId: string): boolean =>
	useCompaction.getState().active[sessionId] === true;

const setActive = (sessionId: string, on: boolean) =>
	useCompaction.setState((s) => {
		const next = { ...s.active };
		if (on) next[sessionId] = true;
		else delete next[sessionId];
		return { active: next };
	});

/** Cancels an in-flight compaction (manual or auto) and resets the session state. */
export async function cancelCompaction(
	sessionId: string,
	deps?: { rpcSend?: (cmd: Record<string, unknown>) => Promise<unknown> },
): Promise<void> {
	const live = useLive.getState().sessions[sessionId];
	const running = live?.flowNotices.find((n) => n.status === "running");
	const task = compactionControllers.get(sessionId);
	if (!task && !running && !live?.state?.isCompacting) return;
	// Startup is entirely local. Once dispatched, an abort request is not
	// evidence of cancellation until the host acknowledges it.
	if (!task || task.dispatched) {
		const send = deps?.rpcSend ?? ((cmd) => defaultRpcSend(sessionId, cmd));
		try {
			await send({ type: "abort" });
		} catch (error) {
			toast.error(tNow("chatView.sessionView.abortFailed", { error: errMsg(error) }));
			return;
		}
	}
	// Never dismiss a settled failure or a replacement run on a late reply.
	const current = useLive.getState().sessions[sessionId];
	if (!current || current.processGeneration !== live?.processGeneration ||
		compactionControllers.get(sessionId) !== task ||
		current.flowNotices.find((n) => n.status === "running") !== running) return;
	if (task) {
		task.controller.abort();
		compactionControllers.delete(sessionId);
		setActive(sessionId, false);
	}
	useLive.getState().acknowledgeCompactionAbort(sessionId, running?.id);
}

/** omp refuses to compact when there is nothing (left) to summarise. */
export function isNothingToCompact(message: string): boolean {
	return /already compacted|nothing to compact|no (messages|content) to compact|too few messages/i.test(
		message,
	);
}

export type CompactOutcome = "done" | "busy" | "nothing" | "failed";

export interface CompactDeps {
	sessionId: string;
	/** The failure this explicit retry replaces, not unrelated history. */
	retryOf?: number;
	/** Optional custom compaction instructions. */
	instructions?: string;
	/** Optional model label for diagnostics & notices. */
	modelLabel?: string;
	rpcSend(command: Record<string, unknown>): Promise<unknown>;
	/** Bring the session process up if it is not alive yet. */
	ensureAlive?(): Promise<void>;
	/** Resolve an error to display text; cancelled resumes return null (silent). */
	errorText(err: unknown): string | null;
	/** Context tokens currently in use (default: live `contextUsage.tokens`). */
	tokens?(): number | null;
	/** Max wait time before timing out (ms); default 900_000 (15 minutes). */
	timeoutMs?: number;
}

const liveTokens = (sessionId: string): number | null => {
	const u = useLive.getState().sessions[sessionId]?.state?.contextUsage;
	const t = u && typeof u === "object" ? (u as Record<string, unknown>).tokens : null;
	return typeof t === "number" ? t : null;
};

/** Extract a human-readable model label from live session state, if available. */
export function liveModelLabel(sessionId: string): string | undefined {
	const m = useLive.getState().sessions[sessionId]?.state?.model;
	if (typeof m === "string" && m.trim()) return m.trim();
	if (m && typeof m === "object") {
		const o = m as Record<string, unknown>;
		const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : "";
		if (name) return name;
		const provider = typeof o.provider === "string" && o.provider.trim() ? o.provider.trim() : "";
		const id =
			(typeof o.id === "string" && o.id.trim()) ||
			(typeof o.modelId === "string" && o.modelId.trim()) ||
			(typeof o.model === "string" && o.model.trim()) ||
			"";
		if (provider && id) return `${provider}/${id}`;
		if (id) return id;
	}
	return undefined;
}

/** Build a detailed, actionable diagnostic string for a compaction timeout. */
export function formatCompactionTimeoutDetail(info: {
	elapsedMs: number;
	tokensBefore?: number;
	modelLabel?: string;
}): string {
	const duration = formatDurationCompact(info.elapsedMs);
	const metaParts: string[] = [];
	if (info.tokensBefore !== undefined) {
		metaParts.push(
			tNow("chat.context.compactionTimeoutMetaTokens", {
				tokens: formatTokens(info.tokensBefore),
			}),
		);
	}
	if (info.modelLabel) {
		metaParts.push(
			tNow("chat.context.compactionTimeoutMetaModel", {
				model: info.modelLabel,
			}),
		);
	}
	return tNow("chat.context.compactionTimeoutDetail", {
		duration,
		meta: metaParts.join(""),
	});
}

/**
 * Runs a compaction and reports it as ONE divider in the message flow that
 * goes running → done/error in place. A second call while one runs shows
 * nothing new (the running divider is already in the transcript).
 */
export async function runCompaction(deps: CompactDeps): Promise<CompactOutcome> {
	const { sessionId } = deps;
	if (isCompacting(sessionId)) return "busy";
	setActive(sessionId, true);
	const controller = new AbortController();
	const task = { controller, dispatched: false };
	compactionControllers.set(sessionId, task);
	const instructions = deps.instructions?.trim() || undefined;
	const readTokens = deps.tokens ?? (() => liveTokens(sessionId));
	const initialTokens = readTokens();
	const initialModel = deps.modelLabel?.trim() || liveModelLabel(sessionId);
	const live = useLive.getState();
	const noticeId = live.beginFlowNotice(sessionId, "compaction", {
		manual: true,
		instructions,
		modelLabel: initialModel,
		tokensBefore: initialTokens ?? undefined,
	});
	const startedAt = Date.now();
	const finish = (patch: Parameters<typeof live.finishFlowNotice>[2]) => {
		const store = useLive.getState();
		store.finishFlowNotice(sessionId, noticeId, patch);
		if (deps.retryOf !== undefined) store.dismissFlowNotice(sessionId, deps.retryOf);
	};

	const timeoutMs = deps.timeoutMs ?? DEFAULT_COMPACTION_TIMEOUT_MS;
	let didTimeout = false;
	const timeoutGate = deferred<never>();
	const timer = setTimeout(() => {
		didTimeout = true;
		timeoutGate.reject(new Error(tNow("chat.context.compactionTimeout")));
	}, timeoutMs);
	const abortGate = deferred<never>();
	if (controller.signal.aborted) {
		abortGate.reject(new Error(tNow("chat.context.compactionCancelled")));
	} else {
		controller.signal.addEventListener(
			"abort",
			() => abortGate.reject(new Error(tNow("chat.context.compactionCancelled"))),
			{ once: true },
		);
	}

	let before: number | null = initialTokens;
	try {
		if (deps.ensureAlive) {
			await Promise.race([deps.ensureAlive(), timeoutGate.promise, abortGate.promise]);
		}
		controller.signal.throwIfAborted();
		if (before === null) before = readTokens();
		const command: Record<string, unknown> = { type: "compact" };
		if (instructions) command.customInstructions = instructions;
		task.dispatched = true;
		await Promise.race([deps.rpcSend(command), timeoutGate.promise, abortGate.promise]);
		clearTimeout(timer);
		await Promise.race([deps.rpcSend({ type: "get_state" }).catch(() => {}), abortGate.promise]);
		controller.signal.throwIfAborted();
		const after = readTokens();
		const elapsedMs = Math.max(0, Date.now() - startedAt);
		const finalModel = initialModel ?? liveModelLabel(sessionId);
		finish({
			status: "done",
			elapsedMs,
			...(instructions ? { instructions } : {}),
			...(finalModel ? { modelLabel: finalModel } : {}),
			...(before !== null && after !== null && before !== after
				? { tokensBefore: before, tokensAfter: after }
				: before !== null
					? { tokensBefore: before }
					: {}),
		});
		return "done";
	} catch (err) {
		const elapsedMs = Math.max(0, Date.now() - startedAt);
		if (controller.signal.aborted) return "failed";
		const isTimeout = didTimeout ||
			(err instanceof Error && err.message === tNow("chat.context.compactionTimeout"));
		const reason = isTimeout ? undefined : deps.errorText(err);
		if (reason === null || isCompactionCancellation(reason) ||
			(err instanceof Error && (err.name === "AbortError" || isCompactionCancellation(err.message)))) {
			useLive.getState().dismissFlowNotice(sessionId, noticeId);
			return "failed";
		}
		if (isTimeout) {
			// Best-effort abort of the stuck compaction on the backend BEFORE resyncing state.
			await deps.rpcSend({ type: "abort" }).catch(() => {});
		}
		// The process may have finished compacting despite the error; resync so
		// the ring never keeps showing the pre-compaction size.
		await deps.rpcSend({ type: "get_state" }).catch(() => {});
		const finalModel = initialModel ?? liveModelLabel(sessionId);
		if (controller.signal.aborted) return "failed";
		const text = reason ?? formatCompactionTimeoutDetail({
			elapsedMs,
			tokensBefore: before ?? undefined,
			modelLabel: finalModel,
		});
		if (isNothingToCompact(text)) {
			finish({
				status: "done",
				detail: tNow("slash.nothingToCompact"),
				elapsedMs,
				...(instructions ? { instructions } : {}),
				...(finalModel ? { modelLabel: finalModel } : {}),
				...(before !== null ? { tokensBefore: before } : {}),
			});
			return "nothing";
		}
		finish({
			status: "error",
			detail: text,
			elapsedMs,
			...(isTimeout ? { timedOut: true } : {}),
			...(instructions ? { instructions } : {}),
			...(finalModel ? { modelLabel: finalModel } : {}),
			...(before !== null ? { tokensBefore: before } : {}),
		});
		return "failed";
	} finally {
		clearTimeout(timer);
		if (compactionControllers.get(sessionId) === task) {
			compactionControllers.delete(sessionId);
			setActive(sessionId, false);
		}
	}
}
