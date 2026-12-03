import type { AttachedIdeaItem, ImageAttachment } from "../../lib/contracts";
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
	item: {
		text?: string | null;
		images?: ImageAttachment[];
		ideaRanges?: readonly DraftIdea[];
		attachedIdeas?: readonly AttachedIdeaItem[];
		userText?: string;
	},
): void {
	const composer = useComposer.getState();
	const hasAttachedIdeas = (item.attachedIdeas?.length ?? 0) > 0;
	const attachedIdeaPaths = new Set<string>();
	if (hasAttachedIdeas && item.attachedIdeas) {
		composer.addAttachedIdeas(sessionId, item.attachedIdeas);
		for (const idea of item.attachedIdeas) {
			for (const path of idea.images) attachedIdeaPaths.add(path);
		}
	}

	const existingImages = composer.images[sessionId] ?? [];
	const validImages = (item.images ?? []).filter(
		(img): img is ImageAttachment & { path: string } => Boolean(img.path),
	);
	const offset = existingImages.length;
	const rawSourceText = hasAttachedIdeas && item.userText !== undefined
		? item.userText
		: (item.text ?? "");

	const markerRegex = /\[(?:Image|图片)\s*#(\d+)(?:,\s*\d+x\d+)?(?::\s*[^\]]+)?\]|\[图片:\s*([^\]]+)\]|🖼️\s*#(\d+)/gu;
	const matchImageIndex = (number: string | undefined, path: string | undefined, token: string | undefined): number => {
		const slot = number ?? token;
		return validImages.findIndex((image, pos) =>
			slot
				? (image.marker?.match(/#(\d+)/u)?.[1] ?? String(pos + 1)) === slot
				: image.path === path?.trim(),
		);
	};

	// Pass 1: find which images are explicitly referenced in the user's text.
	const referenced = new Set<number>();
	for (const m of rawSourceText.matchAll(markerRegex)) {
		const idx = matchImageIndex(m[1], m[2], m[3]);
		if (idx >= 0) referenced.add(idx);
	}

	// Keep images referenced in userText, plus unreferenced images that do not belong solely to attachedIdeas.
	const keptImages: Array<ImageAttachment & { path: string }> = [];
	const oldToKept = new Map<number, number>();
	const keptReferenced = new Set<number>();
	for (let i = 0; i < validImages.length; i++) {
		const isRef = referenced.has(i);
		if (isRef || !hasAttachedIdeas || !attachedIdeaPaths.has(validImages[i].path)) {
			const keptIdx = keptImages.length;
			keptImages.push(validImages[i]);
			oldToKept.set(i, keptIdx);
			if (isRef) keptReferenced.add(keptIdx);
		}
	}

	// Pass 2: rewrite markers in rawSourceText to the restored composer image slots.
	let ranges = item.ideaRanges ?? [];
	const expandedText = replacePromptText(
		rawSourceText,
		markerRegex,
		([marker, number, path, token]) => {
			const idx = matchImageIndex(number, path, token);
			if (idx < 0) return marker;
			const keptIdx = oldToKept.get(idx);
			if (keptIdx === undefined) return marker;
			return `🖼️#${offset + keptIdx + 1}`;
		},
		ranges.length ? (start, end, size) => { ranges = editPromptIdeas(ranges, start, end, size); } : undefined,
	);
	let restoredText = expandedText.trim();
	const start = expandedText.length - expandedText.trimStart().length;
	ranges = copyPromptIdeas(ranges, start, start + restoredText.length);
	for (let i = 0; i < keptImages.length; i++) {
		if (!keptReferenced.has(i)) {
			restoredText = `${restoredText} 🖼️#${offset + i + 1}`.trim();
		}
	}
	if (!restoredText) {
		if (hasAttachedIdeas) composer.focusComposer(sessionId);
		return;
	}
	if (keptImages.length > 0) {
		composer.setImages(sessionId, [
			...existingImages,
			...keptImages.map((img) => ({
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
