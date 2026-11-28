import type { DraftIdea } from "../../stores/composer";

export type PromptTextEdit = (start: number, end: number, replacementLength: number) => void;

/** Copy a source segment into an output field, clipping identities at the slice boundaries. */
export function copyPromptIdeas(
	ideas: readonly DraftIdea[], start: number, end: number, destination = 0,
): DraftIdea[] {
	return ideas.flatMap((idea) => {
		const left = Math.max(start, idea.start);
		const right = Math.min(end, idea.end);
		return left < right ? [{ id: idea.id, start: left - start + destination, end: right - start + destination }] : [];
	});
}

/** Map spans through a known serialization edit. A replaced token inside an idea
 * is still part of that idea; newly inserted prefixes/suffixes are not. */
export function editPromptIdeas(
	ideas: readonly DraftIdea[], start: number, end: number, length: number,
): DraftIdea[] {
	const delta = length - (end - start);
	return ideas.flatMap((idea) => {
		if (idea.end <= start) return [idea];
		if (idea.start >= end) return [{ ...idea, start: idea.start + delta, end: idea.end + delta }];
		const left = Math.min(idea.start, start);
		const right = idea.end > end ? idea.end + delta : start + length;
		return left < right ? [{ id: idea.id, start: left, end: right }] : [];
	});
}

/** Global regexp replacement that reports edits in the coordinates in which they apply. */
export function replacePromptText(
	text: string, pattern: RegExp, replacement: (match: RegExpMatchArray) => string, onEdit?: PromptTextEdit,
): string {
	let out = "";
	let cursor = 0;
	for (const match of text.matchAll(pattern)) {
		const index = match.index!;
		out += text.slice(cursor, index);
		const value = replacement(match);
		if (onEdit && value !== match[0]) onEdit(out.length, out.length + match[0].length, value.length);
		out += value;
		cursor = index + match[0].length;
	}
	return cursor ? out + text.slice(cursor) : text;
}
