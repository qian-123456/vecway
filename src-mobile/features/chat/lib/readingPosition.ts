/** A page-local bookmark, never transcript text, element references or a persisted snapshot. */
export interface ReadingPosition {
	blockId: string;
	top: number;
	paragraph?: { index: number; top: number };
	tailKey: string | null;
}

const positions = new Map<string, ReadingPosition>();
const MAX_BOOKMARKS = 24;

export function readingPosition(sessionId: string): ReadingPosition | null {
	return positions.get(sessionId) ?? null;
}

export function rememberPosition(sessionId: string, position: ReadingPosition | null): void {
	positions.delete(sessionId);
	if (!position) return;
	positions.set(sessionId, position);
	if (positions.size > MAX_BOOKMARKS) positions.delete(positions.keys().next().value!);
}

/** Measure only on departure, not on each scroll or streamed token. The menu may cover the chat. */
export function capturePosition(scroller: HTMLElement, tailKey: string | null): ReadingPosition | null {
	const view = scroller.getBoundingClientRect();
	const line = view.top + view.height / 4;
	for (const row of scroller.querySelectorAll<HTMLElement>("[data-reading-id]")) {
		const box = row.getBoundingClientRect();
		if (box.bottom <= line || box.top >= view.bottom || !box.height) continue;
		const position: ReadingPosition = { blockId: row.dataset.readingId!, top: box.top - view.top, tailKey };
		// A long reply can rewrap when the phone rotates or the font size changes.
		const reply = row.querySelector(".m-msg");
		if (reply && reply.getBoundingClientRect().top <= line) {
			for (let i = 0; i < reply.children.length; i++) {
				const part = reply.children[i].getBoundingClientRect();
				if (part.bottom <= line || !part.height) continue;
				position.paragraph = { index: i, top: part.top - view.top };
				break;
			}
		}
		return position;
	}
	return null;
}

export function restorePosition(scroller: HTMLElement, position: ReadingPosition): boolean {
	// Compare IDs directly: entry IDs are not necessarily valid CSS selectors.
	for (const row of scroller.querySelectorAll<HTMLElement>("[data-reading-id]")) {
		if (row.dataset.readingId !== position.blockId) continue;
		const part = position.paragraph;
		const paragraph = part && row.querySelector(".m-msg")?.children[part.index];
		const target = paragraph ?? row;
		const box = target.getBoundingClientRect();
		if (!box.height) return false;
		const top = paragraph && part ? part.top : position.top;
		// Don't land in an unrelated following turn if the original content shrank.
		scroller.scrollTop += box.top - scroller.getBoundingClientRect().top - (top + box.height > 0 ? top : 0);
		return true;
	}
	return false;
}
