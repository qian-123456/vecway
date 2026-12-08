import type { AttachedIdeaItem, BacklogItem, BacklogKind, IdeaDispatchPreset } from "../../lib/contracts";
import { applyDispatchPreset } from "./dispatchPresets";
import { fileTokenRegex, imageToken, imageTokenRegex, refImagePaths, removeImage, storedToDoc, type TokenDoc } from "./ideaTokens";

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
		...(doc.files ? { files: doc.files } : {}),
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

export interface AttachedIdeaImageIndex {
	/** Ordered deduped image paths added by attachedIdeas after `baseImages`. */
	addedImages: string[];
	/** Combined ordered paths: `[...basePaths, ...addedImages]` (note: `baseImages` indices 0..baseImages.length-1 are preserved 1:1). */
	allImages: string[];
	/** Maps trimmed image path -> 1-based unified slot number (1, 2, 3, ...). */
	slotByPath: Map<string, number>;
}

/**
 * Collect unified 1-based image slots across `baseImages` followed by all images referenced
 * by `items` (inline `🖼️ #N`, legacy `[图片: path]`, and any remaining unreferenced `item.images`),
 * deduplicating by trimmed path while preserving `baseImages` positions 1:1.
 */
export function collectAttachedIdeaImages(
	items: readonly AttachedIdeaItem[],
	baseImages: readonly { path: string }[] = [],
): AttachedIdeaImageIndex {
	const slotByPath = new Map<string, number>();
	const basePaths: string[] = [];
	for (let i = 0; i < baseImages.length; i++) {
		const path = baseImages[i]?.path?.trim() ?? "";
		basePaths.push(path);
		if (path && !slotByPath.has(path)) slotByPath.set(path, i + 1);
	}

	const addedImages: string[] = [];
	const register = (rawPath: string | undefined) => {
		const path = rawPath?.trim();
		if (!path || slotByPath.has(path)) return;
		addedImages.push(path);
		slotByPath.set(path, basePaths.length + addedImages.length);
	};

	for (const item of items) {
		for (const match of item.text.matchAll(imageTokenRegex())) {
			register(item.images[Number(match[1]) - 1]);
		}
		for (const match of item.text.matchAll(STORED_IMAGE_TAG)) {
			register(match[1]);
		}
		for (const raw of item.images) {
			register(raw);
		}
	}

	return {
		addedImages,
		allImages: [...basePaths, ...addedImages],
		slotByPath,
	};
}

/** Remap an AttachedIdeaItem's inline `🖼️ #N` and `[图片: path]` markers to unified 1-based slots from `slotByPath` for display. Does not mutate the stored item. */
export function remapIdeaTextTokensForDisplay(
	item: AttachedIdeaItem,
	slotByPath: ReadonlyMap<string, number>,
): string {
	return item.text
		.replace(imageTokenRegex(), (match, n: string) => {
			const path = item.images[Number(n) - 1]?.trim();
			const slot = path ? slotByPath.get(path) : undefined;
			return slot !== undefined ? imageToken(slot) : match;
		})
		.replace(STORED_IMAGE_TAG, (match, rawPath: string) => {
			const path = rawPath.trim();
			const slot = path ? slotByPath.get(path) : undefined;
			return slot !== undefined ? imageToken(slot) : match;
		});
}

/** Return a copy of `item` with `targetPath` removed (renumbering remaining item-local tokens via `removeImage`), or `null` if `item` does not reference `targetPath`. */
export function removeImagePathFromIdea(
	item: AttachedIdeaItem,
	targetPath: string,
): AttachedIdeaItem | null {
	const target = targetPath.trim();
	if (!target) return null;

	let next: TokenDoc = { text: item.text, images: [...item.images], ...(item.files ? { files: [...item.files] } : {}) };
	let changed = false;

	while (true) {
		const idx = next.images.findIndex((p) => p.trim() === target);
		if (idx < 0) break;
		next = removeImage(next, idx + 1);
		changed = true;
	}

	const strippedText = next.text.replace(STORED_IMAGE_TAG, (match, rawPath: string) => {
		if (rawPath.trim() === target) {
			changed = true;
			return "";
		}
		return match;
	});

	if (!changed) return null;
	return {
		...item,
		text: strippedText.trim(),
		images: next.images,
	};
}

export interface SerializedAttachedIdeas {
	text: string;
	images: string[];
	files: string[];
	ideaIds: string[];
}

/**
 * Serialize attached ideas into outgoing prompt text (`[缺陷] ...` / `[想法] ...`),
 * deduped new image paths, and tracked idea IDs.
 *
 * Inline `🖼️ #N` placeholders and legacy `[图片: path]` tags are expanded to `[Image #M: path]`
 * where `M` continues after `baseImages.length` (reusing an existing slot if a path is already present).
 */
export interface SerializeAttachedIdeasOptions {
	preset?: Pick<IdeaDispatchPreset, "prefix" | "suffix"> | null;
	baseFiles?: readonly { path: string }[];
}

export function serializeAttachedIdeasForPrompt(
	items: readonly AttachedIdeaItem[],
	baseImages: readonly { path: string }[] = [],
	options?: SerializeAttachedIdeasOptions,
): SerializedAttachedIdeas {
	if (items.length === 0) return { text: "", images: [], files: [], ideaIds: [] };

	const { addedImages, slotByPath } = collectAttachedIdeaImages(items, baseImages);
	const markerFor = (rawPath: string): string => {
		const path = rawPath.trim();
		const slot = path ? slotByPath.get(path) : undefined;
		return slot !== undefined ? `[Image #${slot}: ${path}]` : "";
	};

	const addedFiles: string[] = [];
	const fileSlots = new Map<string, number>();
	const baseFiles = options?.baseFiles ?? [];
	baseFiles.forEach(({ path }, i) => { const p = path.trim(); if (p && !fileSlots.has(p)) fileSlots.set(p, i + 1); });
	const fileMarker = (raw: string | undefined): string => {
		const path = raw?.trim();
		if (!path) return "";
		let slot = fileSlots.get(path);
		if (slot === undefined) { addedFiles.push(path); slot = baseFiles.length + addedFiles.length; fileSlots.set(path, slot); }
		return `[文件 #${slot}: ${path}]`;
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
		const referencedFiles = new Set<string>();
		const referenceFile = (raw: string | undefined) => {
			const path = raw?.trim();
			if (path) referencedFiles.add(path);
			return fileMarker(path);
		};
		body = body.replace(fileTokenRegex(), (_m, n: string) => referenceFile(item.files?.[Number(n) - 1]));
		body = body.replace(/\[(?:文件|File)(?:\s*#\d+)?:\s*([^\]]+?)\s*\]/gu, (_m, path: string) => referenceFile(path));
		const extraMarkers: string[] = [];
		for (const raw of item.files ?? []) {
			const path = raw.trim();
			if (!path || referencedFiles.has(path)) continue;
			referencedFiles.add(path);
			extraMarkers.push(fileMarker(path));
		}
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

	if (entries.length === 0) return { text: "", images: [], files: [], ideaIds: [] };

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

	const bodyText = entries.length === 1
		? formatEntry(entries[0], "")
		: entries.map((entry, idx) => formatEntry(entry, `${idx + 1}. `)).join("\n");
	const text = options?.preset ? applyDispatchPreset(bodyText, options.preset) : bodyText;

	return { text, images: addedImages, files: addedFiles, ideaIds };
}
