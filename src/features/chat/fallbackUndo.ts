/**
 * Undo of an automatic fallback-model switch: puts the session back on the
 * original model (and thinking level) through the same `set_model` RPC the
 * model picker uses. omp records the switch as a `model_change` entry, which
 * the thread already renders as the 「模型切换 → X」 divider.
 */
import { parseSelection } from "../../components/modelSelectLogic";
import { ensureLive, isResumeCancelled } from "../../lib/ensureLive";
import { errMsg } from "../../lib/dialogs";
import { rpcSend } from "../../lib/ipc";
import { buildSetModelPayload, resolveCurrentModel, type SetModelPayload, toModelKey } from "../../lib/models";
import { toast } from "../../lib/toast";
import { tNow } from "../../stores/language";
import { useLive } from "../../stores/live";
import type { FallbackInfo } from "../../stores/retryNotice";

/** The button shows only while the session still sits on the fallback model. */
export function canUndoFallback(fb: FallbackInfo | undefined, stateModel: unknown): boolean {
	if (!fb || fb.undone) return false;
	const cur = resolveCurrentModel(stateModel).value;
	return cur !== "" && (cur === fb.to || fb.to.endsWith(`/${cur}`));
}

const modelNotFound = ({ provider, modelId }: SetModelPayload) =>
	`Model not found: ${toModelKey(provider, modelId)}`;

export async function undoFallback(sessionId: string, fb: FallbackInfo): Promise<void> {
	let payload = buildSetModelPayload(fb.from);
	if (!payload) {
		toast.error(tNow("chat.fallback.cannotSwitchBack", { model: fb.from }));
		return;
	}
	try {
		if (!useLive.getState().sessions[sessionId]?.alive) await ensureLive(sessionId);
		let thinking = fb.thinking;
		try {
			await rpcSend(sessionId, payload);
		} catch (err) {
			// OMP reports a selector in the event, but set_model looks up an exact ID.
			// A real ID ending in e.g. ":high" takes precedence over selector syntax.
			if (errMsg(err) !== modelNotFound(payload)) throw err;
			const { selector, level } = parseSelection(fb.from);
			if (!level) throw err;
			const base = buildSetModelPayload(selector);
			if (!base) throw err;
			payload = base;
			await rpcSend(sessionId, payload);
			// By the time the event arrives, cached thinking can belong to the backup.
			thinking = level;
		}
		if (thinking) {
			await rpcSend(sessionId, { type: "set_thinking_level", level: thinking });
		}
		await rpcSend(sessionId, { type: "get_state" });
		useLive.getState().markFallbackUndone(sessionId, fb.id);
		toast.success(tNow("chat.fallback.switchedBack"));
	} catch (err) {
		if (isResumeCancelled(err)) return;
		const error = errMsg(err);
		if (error === modelNotFound(payload)) {
			toast.error(tNow("chat.fallback.originalUnavailable", { model: toModelKey(payload.provider, payload.modelId) }));
		} else {
			toast.error(tNow("chat.fallback.switchBackFailed", { error }));
		}
	}
}
