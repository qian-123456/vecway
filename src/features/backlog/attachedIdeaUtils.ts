import type { AttachedIdeaItem, BacklogItem, BacklogKind } from "../../lib/contracts";
import { imageTokenRegex, refImagePaths, storedToDoc } from "./ideaTokens";

const STORED_IMAGE_TAG = /\[图片:\s*([^\]]+?)\s*\]/g;
const KIND_LABEL: Record<BacklogKind, string> = { bug: "缺陷", idea: "想法" };

/** Snapshot a backlog item into a discrete editable copy (leaves the backlog item untouched). */
export function backlogItemToAttachedIdea(item: BacklogItem): AttachedIdeaItem {
	const doc = storedToDoc(item.text, refImagePaths(item.refs));
	return {
		id: item.id,
		kind: item.kind,
		text: doc.text,
		images: doc.images,
	};
}

/** Merge incoming attached ideas into existing ones, deduping by `id` while preserving existing edits and order. */
export function mergeAttachedIdeas(
	existing: readonly AttachedIdeaItem[],
	incoming: readonly AttachedIdeaItem[],
): AttachedIdeaItem[] {
	if (incoming.length === 0) return existing.length === 0 ? [] : [...existing];
	const seen = new Set(existing.map((item) => item.id));
	const added: AttachedIdeaItem[] = [];
	for (const item of incoming) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		added.push(item);
	}
	return added.length === 0 ? [...existing] : [...existing, ...added];
}

export interface SerializedAttachedIdeas {
	text: string;
	images: string[];
	ideaIds: string[];
}

/**
 * Serialize attached ideas into outgoing prompt text (`[缺陷] ...` / `[想法] ...`),
 * deduped new image paths, and tracked idea IDs.
 *
 * Inline `🖼️ #N` placeholders and legacy `[图片: path]` tags are expanded to `[Image #M: path]`
 * where `M` continues after `baseImages.length` (reusing an existing slot if a path is already present).
 */
export function serializeAttachedIdeasForPrompt(
	items: readonly AttachedIdeaItem[],
	baseImages: readonly { path: string }[] = [],
): SerializedAttachedIdeas {
	if (items.length === 0) return { text: "", images: [], ideaIds: [] };

	const slotByPath = new Map<string, number>();
	for (let i = 0; i < baseImages.length; i++) {
		const path = baseImages[i]?.path?.trim();
		if (path && !slotByPath.has(path)) slotByPath.set(path, i + 1);
	}

	const addedImages: string[] = [];
	const markerFor = (rawPath: string): string => {
		const path = rawPath.trim();
		if (!path) return "";
		let slot = slotByPath.get(path);
		if (slot === undefined) {
			addedImages.push(path);
			slot = baseImages.length + addedImages.length;
			slotByPath.set(path, slot);
		}
		return `[Image #${slot}: ${path}]`;
	};

	const entries: Array<{ id: string; kind: BacklogKind; body: string }> = [];

	for (const item of items) {
		const referencedPaths = new Set<string>();
		let body = item.text.replace(imageTokenRegex(), (_m, n: string) => {
			const raw = item.images[Number(n) - 1];
			const path = raw?.trim();
			if (!path) return "";
			referencedPaths.add(path);
			return markerFor(path);
		});
		body = body.replace(STORED_IMAGE_TAG, (_m, p: string) => {
			const path = p.trim();
			if (!path) return "";
			referencedPaths.add(path);
			return markerFor(path);
		});
		const extraMarkers: string[] = [];
		for (const raw of item.images) {
			const clean = raw.trim();
			if (!clean || referencedPaths.has(clean)) continue;
			referencedPaths.add(clean);
			extraMarkers.push(markerFor(clean));
		}
		const trimmed = body.trim();
		const fullBody = extraMarkers.length > 0
			? (trimmed.length > 0 ? `${trimmed} ${extraMarkers.join(" ")}` : extraMarkers.join(" "))
			: trimmed;
		if (!fullBody) continue;
		entries.push({ id: item.id, kind: item.kind, body: fullBody });
	}

	if (entries.length === 0) return { text: "", images: [], ideaIds: [] };

	const seenIds = new Set<string>();
	const ideaIds: string[] = [];
	for (const entry of entries) {
		if (entry.id && !seenIds.has(entry.id)) {
			seenIds.add(entry.id);
			ideaIds.push(entry.id);
		}
	}

	const formatEntry = (entry: { kind: BacklogKind; body: string }, prefix: string) => {
		const [first, ...rest] = entry.body.split("\n");
		const indent = prefix.length > 0 ? " ".repeat(prefix.length) : "";
		return [
			`${prefix}[${KIND_LABEL[entry.kind]}] ${first}`,
			...rest.map((line) => (line.length > 0 ? `${indent}${line}` : line)),
		].join("\n");
	};

	const text = entries.length === 1
		? formatEntry(entries[0], "")
		: entries.map((entry, idx) => formatEntry(entry, `${idx + 1}. `)).join("\n");

	return { text, images: addedImages, ideaIds };
}
