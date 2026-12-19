/** Client-side 「已切换模型」 dividers for a confirmed model switch.
 *
 * omp persists the `model_change` entry only after emitting `model_changed`, and
 * the transcript is not re-read until the turn ends. The store records the
 * confirmed switch from get_state / set_model; this splices it into the thread
 * at once and drops it as soon as the transcript carries the persisted entry
 * for the same model after the notice's anchor. */

import { tNow } from "../../stores/language";
import type { TranscriptItem } from "../../lib/contracts";
import { resolveCurrentModel } from "../../lib/models";
import type { ModelSwitchNotice } from "../../stores/live";
import { rowSlots, type RowWindow } from "./localRows";

const ID_PREFIX = "model-notice-";

const noticeItem = (n: ModelSwitchNotice): TranscriptItem => ({
	id: `${ID_PREFIX}${n.id}`,
	parentId: null,
	ts: new Date(n.ts).toISOString(),
	kind: "model_change",
	text: n.pending ? tNow("chat.modelSwitch.appliesNextRequest") : null,
	thinking: null,
	toolCalls: [],
	toolResult: null,
	usage: null,
	model: n.model,
	stopReason: null,
	hidden: false,
});

export function withModelNotices(
	items: TranscriptItem[],
	notices: readonly ModelSwitchNotice[] | undefined,
	window?: RowWindow,
): TranscriptItem[] {
	if (!notices || notices.length === 0) return items;
	const slots = rowSlots(items, window);
	const claimed = new Set<number>();
	let previousAnchor = -1;
	for (const n of [...notices].sort((a, b) => a.ts - b.ts)) {
		const matchedAnchor = n.anchorId === null ? undefined : slots.anchors.get(n.anchorId);
		const idx = slots.slot(n.ts, n.anchorId);
		if (idx === undefined) continue;
		const anchor = items[idx];
		let persisted = false;
		// A missing anchor can also have been replaced by a persisted switch
		// and its first reply. Search both sides of the recovered time slot.
		const from = matchedAnchor === undefined ? 0 : Math.max(0, idx, previousAnchor + 1);
		for (let i = from; i < items.length; i++) {
			const it = items[i];
			if (it.kind !== "model_change" || claimed.has(i)) continue;
			if (matchedAnchor === undefined && !(Math.abs(Date.parse(it.ts) - n.ts) <= 5_000)) continue;
			if (resolveCurrentModel(it.model).value === n.model) {
				claimed.add(i);
				persisted = true;
				break;
			}
		}
		// History can arrive before confirmation, including a reply from the
		// new model. The matching divider can then predate the notice anchor.
		if (!persisted && matchedAnchor !== undefined && anchor?.kind === "assistant" && resolveCurrentModel(anchor.model).value === n.model) {
			for (let i = idx - 1; i > previousAnchor; i--) {
				const it = items[i];
				if (it.kind !== "model_change") continue;
				persisted = resolveCurrentModel(it.model).value === n.model;
				break;
			}
		}
		previousAnchor = idx;
		if (persisted) continue;
		slots.add(idx, n.ts, noticeItem(n));
	}
	return slots.merge();
}
