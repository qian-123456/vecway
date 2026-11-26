import type { ImageAttachment } from "../../lib/contracts";
import { useComposer } from "../../stores/composer";
import { useHeldQueue } from "./heldQueue";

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
	item: { text?: string | null; images?: ImageAttachment[] },
): void {
	const composer = useComposer.getState();
	const existingImages = composer.images[sessionId] ?? [];
	const validImages = (item.images ?? []).filter(
		(img): img is ImageAttachment & { path: string } => Boolean(img.path),
	);
	const offset = existingImages.length;
	const referenced = new Set<number>();
	let restoredText = (item.text ?? "").replace(
		/\[(?:Image|图片)\s*#(\d+)(?:,\s*\d+x\d+)?(?::\s*[^\]]+)?\]|\[图片:\s*([^\]]+)\]|🖼️\s*#(\d+)/gu,
		(marker, number: string | undefined, path: string | undefined, token: string | undefined) => {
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
	).trim();
	for (let i = 0; i < validImages.length; i++) {
		if (!referenced.has(i)) {
			restoredText = `${restoredText} 🖼️#${offset + i + 1}`.trim();
		}
	}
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
	const prevDraft = (composer.drafts[sessionId] ?? "").replace(/\s+$/, "");
	const nextDraft = prevDraft && restoredText ? `${prevDraft}\n\n${restoredText}` : prevDraft || restoredText;
	composer.setDraft(sessionId, nextDraft);
	composer.focusComposer(sessionId);
}
