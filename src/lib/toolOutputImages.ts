import type { ToolOutputImage } from "./contracts";

// Match the historical-result budget; never hand unbounded inline data to the webview.
const MAX_INLINE_CHARS = 8 * 1024 * 1024;
const MAX_IMAGES = 32;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const RASTER_MIME = /^(?:image\/(?:png|jpeg|gif|webp))$/;

/** Extract only structured image blocks, never URLs or paths printed in stdout. */
export function toolOutputImages(content: unknown): ToolOutputImage[] | undefined {
	if (!Array.isArray(content)) return undefined;
	let images: ToolOutputImage[] | undefined;
	let remaining = MAX_INLINE_CHARS;
	for (const block of content) {
		if (!block || block.type !== "image" || typeof block.mimeType !== "string") continue;
		const mimeType = block.mimeType === "image/jpg" ? "image/jpeg" : block.mimeType;
		if (!RASTER_MIME.test(mimeType)) continue;
		const data = block.data;
		if (typeof data !== "string" || !data.length) continue;
		images ??= [];
		if (data.length > remaining) {
			images.push({ mimeType });
		} else if (data.length % 4 === 0 && BASE64.test(data)) {
			images.push({ mimeType, data });
			remaining -= data.length;
		}
		if (images.length === MAX_IMAGES) break;
	}
	return images?.length ? images : undefined;
}

/** A local data source for trusted, normalized execution output. */
export function inlineToolImageSrc({ data, mimeType }: ToolOutputImage): string | undefined {
	return data && RASTER_MIME.test(mimeType) ? `data:${mimeType};base64,${data}` : undefined;
}
