/**
 * Lazy Mermaid rendering for ```mermaid fences. The library (~1 MB) is imported
 * on first use only. Output is an SVG string that callers show through an
 * <img data:…> so nothing inside it can run script or touch the page's CSS.
 */

import type mermaidDefault from "mermaid";
import { serializeMermaidSvg } from "../../lib/mermaidSvg";

type MermaidApi = typeof mermaidDefault;

let mermaidLoad: Promise<MermaidApi> | null = null;
/** Theme the library was last initialised with (initialize is global state). */
let initializedFor: "dark" | "light" | null = null;
let seq = 0;
/** Mermaid renders through a shared scratch element; run one render at a time. */
let queue = Promise.resolve();

const CACHE_LIMIT = 100;
// Count UTF-16 code units in both the source key and serialized SVG.
const CACHE_TEXT_LIMIT = 1024 * 1024;
let cachedText = 0;
const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();

function cacheSvg(key: string, svg: string): void {
	const weight = key.length + svg.length;
	if (weight > CACHE_TEXT_LIMIT) return;

	cache.set(key, svg);
	cachedText += weight;
	while (cache.size > CACHE_LIMIT || cachedText > CACHE_TEXT_LIMIT) {
		const [oldestKey, oldestSvg] = cache.entries().next().value!;
		cache.delete(oldestKey);
		cachedText -= oldestKey.length + oldestSvg.length;
	}
}

function load(): Promise<MermaidApi> {
	mermaidLoad ??= import("mermaid").then(
		(m) => m.default,
		(err) => {
			// A failed import must not stay cached as a rejected promise.
			mermaidLoad = null;
			throw err;
		},
	);
	return mermaidLoad;
}

function configure(mermaid: MermaidApi, mode: "dark" | "light"): void {
	if (initializedFor === mode) return;
	mermaid.initialize({
		startOnLoad: false,
		// "strict" encodes HTML in labels and disables click handlers/scripts.
		securityLevel: "strict",
		// Failures reject; without this mermaid also leaves an error graphic in <body>.
		suppressErrorRendering: true,
		theme: mode === "dark" ? "dark" : "default",
		// Plain SVG <text> instead of <foreignObject>: avoids HTML-only labels in <img>.
		// Mermaid 11 reads top-level `htmlLabels` before `flowchart.htmlLabels`.
		htmlLabels: false,
		flowchart: { htmlLabels: false },
		class: { htmlLabels: false },
		fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif",
	});
	initializedFor = mode;
}

/** Current app color mode (`data-mode` on <html>); dark when unknown or outside a DOM (static render). */
export function currentMermaidMode(): "dark" | "light" {
	return typeof document !== "undefined" && document.documentElement.dataset.mode === "light" ? "light" : "dark";
}

/** Render Mermaid source to an SVG string. Rejects with the parser's message on bad syntax. */
export function renderMermaidSvg(source: string, mode: "dark" | "light"): Promise<string> {
	const key = `${mode}\0${source}`;
	const hit = cache.get(key);
	if (hit !== undefined) {
		cache.delete(key);
		cache.set(key, hit);
		return Promise.resolve(hit);
	}
	const pending = inFlight.get(key);
	if (pending !== undefined) return pending;

	const result = queue.then(async () => {
		const mermaid = await load();
		configure(mermaid, mode);
		const { svg: rawSvg } = await mermaid.render(`omp-mermaid-${++seq}`, source);
		const svg = serializeMermaidSvg(rawSvg);
		cacheSvg(key, svg);
		return svg;
	});
	inFlight.set(key, result);
	const finish = () => {
		inFlight.delete(key);
	};
	// The queue is only a completion signal; it must not retain the SVG or error.
	queue = result.then(finish, finish);
	return result;
}

export { svgViewBoxSize } from "../../lib/mermaidSvg";
