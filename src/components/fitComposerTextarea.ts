import type { RefObject } from "react";

/** Fit edits immediately, then track rewrapping when the pane changes width. */
export function fitComposerTextarea(
	textarea: HTMLTextAreaElement,
	backdrop: RefObject<HTMLDivElement | null>,
	maxHeight: number,
): () => void {
	const fit = () => {
		const scrollTop = textarea.scrollTop;
		textarea.style.height = "auto";
		const height = textarea.scrollHeight;
		textarea.style.height = `${Math.min(Math.max(height, 26), maxHeight)}px`;
		textarea.style.overflowX = "hidden";
		textarea.style.overflowY = height > maxHeight ? "auto" : "hidden";
		textarea.scrollLeft = 0;
		textarea.scrollTop = height > maxHeight ? scrollTop : 0;
		const width = textarea.clientWidth;
		const mirror = backdrop.current;
		if (mirror) {
			// Both layers must wrap at the same width, including the scrollbar gutter.
			mirror.style.height = textarea.style.height;
			mirror.style.paddingRight = `calc(1rem + ${Math.max(0, textarea.offsetWidth - width)}px)`;
			mirror.scrollTop = textarea.scrollTop;
		}
		return width;
	};
	let width = fit();
	let frame = 0;
	const observer = new ResizeObserver(() => {
		// Writing height inside this element's own resize notification triggers
		// a second layout in the same delivery cycle. Coalesce width changes only.
		if (frame || textarea.clientWidth === width) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			if (textarea.clientWidth !== width) width = fit();
		});
	});
	observer.observe(textarea);
	return () => {
		observer.disconnect();
		if (frame) cancelAnimationFrame(frame);
	};
}
