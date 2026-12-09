/** Shared "user is annotating" probe for the transcript.
 *
 * True while the selection bubble / comment draft is open (the bubble marks
 * itself `data-selection-toolbar-active="true"`) or a non-collapsed browser
 * selection sits inside the transcript. Automatic scroll-to-bottom and
 * layout-shifting presentation changes defer while this holds. */

import { useEffect, useState } from "react";

const MARKER = '[data-selection-toolbar-active="true"]';

export function isAnnotating(scrollEl?: HTMLElement | null): boolean {
	if (typeof document === "undefined") return false;
	if (document.querySelector(MARKER)) return true;
	const s = window.getSelection();
	if (!s || s.isCollapsed || !s.anchorNode) return false;
	if (scrollEl?.contains(s.anchorNode)) return true;
	const el = s.anchorNode instanceof Element ? s.anchorNode : s.anchorNode.parentElement;
	return Boolean(el?.closest('[id^="msg-"]'));
}

const RELEASE_POLL_MS = 250;

const releaseWaiters = new Set<() => void>();
let releaseTimer: number | null = null;

function subscribeAnnotationRelease(onRelease: () => void): () => void {
	releaseWaiters.add(onRelease);
	if (releaseTimer === null) {
		releaseTimer = window.setInterval(() => {
			if (isAnnotating()) return;
			if (releaseTimer !== null) {
				window.clearInterval(releaseTimer);
				releaseTimer = null;
			}
			const pending = [...releaseWaiters];
			releaseWaiters.clear();
			for (const cb of pending) cb();
		}, RELEASE_POLL_MS);
	}
	return () => {
		releaseWaiters.delete(onRelease);
		if (releaseWaiters.size === 0 && releaseTimer !== null) {
			window.clearInterval(releaseTimer);
			releaseTimer = null;
		}
	};
}

/**
 * Returns `value`, except while the user is annotating: then the value last
 * seen before the annotation began stays in effect, so the disclosure DOM under
 * the selection does not change (header text, divider, height). Releases to the
 * live value once the annotation is submitted or dismissed.
 */
export function useValueFrozenWhileAnnotating<T>(value: T): T {
	const [held, setHeld] = useState(value);
	const annotating = isAnnotating();
	const frozen = annotating && held !== value;
	useEffect(() => {
		if (!annotating) {
			if (held !== value) setHeld(value);
			return;
		}
		if (held === value) return;
		// Annotating with a pending change: share one poller across all disclosures.
		return subscribeAnnotationRelease(() => setHeld(value));
	}, [annotating, held, value]);
	return frozen ? held : value;
}
