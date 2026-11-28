import type { ImageAttachment } from "../../lib/contracts";
import { useComposer, type DraftIdea } from "../../stores/composer";
import { useHeldQueue } from "./heldQueue";
import { copyPromptIdeas, editPromptIdeas, replacePromptText } from "./promptIdeaRanges";

export function restoreHeldItemToComposer(sessionId: string, itemId: string): void {
	const queue = useHeldQueue.getState();
	const items = queue.queues[sessionId] ?? [];
	const index = items.findIndex((item) => item.id === itemId);
	if (index < 0) return;
	restoreQueuedMessageToComposer(sessionId, items[index]);
	queue.remove(sessionId, index);
}

export function restoreQueuedMessageToComposer(
	sessionId: string,
	item: { text?: string | null; images?: ImageAttachment[]; ideaRanges?: readonly DraftIdea[] },
): void {
	const composer = useComposer.getState();
	const existingImages = composer.images[sessionId] ?? [];
	const validImages = (item.images ?? []).filter(
		(img): img is ImageAttachment & { path: string } => Boolean(img.path),
	);
	const offset = existingImages.length;
	const referenced = new Set<number>();
	let ranges = item.ideaRanges ?? [];
	const expandedText = replacePromptText(item.text ?? "",
		/\[(?:Image|图片)\s*#(\d+)(?:,\s*\d+x\d+)?(?::\s*[^\]]+)?\]|\[图片:\s*([^\]]+)\]|🖼️\s*#(\d+)/gu,
		([marker, number, path, token]) => {
			const slot = number ?? token;
			const idx = validImages.findIndex((image, pos) =>
				slot
					? (image.marker?.match(/#(\d+)/u)?.[1] ?? String(pos + 1)) === slot
					: image.path === path?.trim(),
			);
			if (idx < 0) return marker;
			referenced.add(idx);
			return `🖼️#${offset + idx + 1}`;
		},
		ranges.length ? (start, end, size) => { ranges = editPromptIdeas(ranges, start, end, size); } : undefined,
	);
	let restoredText = expandedText.trim();
	const start = expandedText.length - expandedText.trimStart().length;
	ranges = copyPromptIdeas(ranges, start, start + restoredText.length);
	for (let i = 0; i < validImages.length; i++) {
		if (!referenced.has(i)) {
			restoredText = `${restoredText} 🖼️#${offset + i + 1}`.trim();
		}
	}
	if (!restoredText) return;
	if (validImages.length > 0) {
		composer.setImages(sessionId, [
			...existingImages,
			...validImages.map((img) => ({
				id: img.id,
				path: img.path,
				width: img.width ?? undefined,
				height: img.height ?? undefined,
			})),
		]);
	}
	const current = composer.drafts[sessionId] ?? "";
	const prevDraft = current.trimEnd();
	const prefix = prevDraft ? `${prevDraft}\n\n` : "";
	composer.setDraft(sessionId, prefix + restoredText, copyPromptIdeas(ranges, 0, restoredText.length, prefix.length), 0, {
		start: prevDraft.length, end: current.length,
	});
	composer.focusComposer(sessionId);
}
