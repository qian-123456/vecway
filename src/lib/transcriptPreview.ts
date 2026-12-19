const TRACE_PREVIEW_MAX_CHARS = 220;
const TRACE_PREVIEW_MAX_PARAGRAPHS = 2;

/** Image/file markers and annotation-header noise removed; plain prose left. */
export function stripImageMarkers(text: string): string {
	return text
		.replace(
			/\[\d+\]\s*\([^)]*?\.(?:png|jpe?g|gif|webp|svg|bmp)[^)]*\)\s*\n?>?\s*(?:\[图片:[^\]]+\])?/gi,
			"",
		)
		.replace(
			/\[(?:Image|图片)\s*#\d+(?:,\s*\d+x\d+)?(?::\s*[^\]]+)?\]|\[(?:Image|图片|File|文件):\s*[^\]]+\]|🖼️\s*#\d+|\[(?:File|文件)\s*#\d+(?::\s*[^\]]+)?\]|📎\s*#\d+/gu,
			"",
		)
		.trim();
}

export function splitPreviewParagraphs(text: string, max: number): string[] {
	return text
		.trim()
		.split(/\n\s*\n/u)
		.map((p) => p.replace(/\s+/gu, " ").trim())
		.filter(Boolean)
		.slice(0, Math.max(1, max));
}

export function truncatePreview(text: string, maxChars: number): string {
	const n = Math.max(8, maxChars);
	if (text.length <= n) return text;
	let count = 0;
	let cut = 0;
	for (const char of text) {
		if (++count > n) return `${text.slice(0, cut).trimEnd()}...`;
		if (count <= n - 3) cut += char.length;
	}
	return text;
}

export function buildPreview(
	texts: string[],
	fallback: string,
	maxChars = TRACE_PREVIEW_MAX_CHARS,
	maxParagraphs = TRACE_PREVIEW_MAX_PARAGRAPHS,
): string {
	const parts = splitPreviewParagraphs(texts.join("\n\n"), maxParagraphs);
	return parts.length === 0 ? fallback : truncatePreview(parts.join("\n"), maxChars);
}
