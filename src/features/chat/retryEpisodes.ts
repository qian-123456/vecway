/**
 * Retry / fallback history entries in the message flow. Each finished turn's
 * episode is spliced in as a synthetic `system` item right after the last
 * transcript item written at or before the turn ended, so it scrolls with the
 * thread instead of staying pinned at the bottom.
 */
import type { TranscriptItem } from "../../lib/contracts";
import { type RetryEpisode, retrySummary } from "../../stores/retryNotice";
import { rowSlots, type RowWindow } from "./localRows";

export type RetryItem = TranscriptItem & { retry?: RetryEpisode };

export const isRetryItem = (
	item: TranscriptItem,
): item is RetryItem & { retry: RetryEpisode } => (item as RetryItem).retry !== undefined;

function episodeItem(ep: RetryEpisode): RetryItem {
	return {
		id: `retry-episode-${ep.id}`,
		parentId: null,
		ts: new Date(ep.endedAt).toISOString(),
		kind: "system",
		text: retrySummary(ep.notices, ep.fallback),
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
		retry: ep,
	};
}

export function withRetryEpisodes(
	items: TranscriptItem[],
	episodes: readonly RetryEpisode[],
	window?: RowWindow,
): TranscriptItem[] {
	if (episodes.length === 0) return items;
	const slots = rowSlots(items, window);
	for (const ep of episodes) {
		const idx = slots.slot(ep.endedAt);
		if (idx !== undefined) slots.add(idx, ep.endedAt, episodeItem(ep));
	}
	return slots.merge();
}
