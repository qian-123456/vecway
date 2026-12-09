import { useEffect } from "react";
import type { RefObject } from "react";

/** Keep native dragging and scrolling, correcting only a drag begun in the left gutter. */
export function useGutterSelection(containerRef: RefObject<HTMLElement | null>): void {
	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		let anchor: { node: Node; offset: number } | null = null;
		let dragging = false;
		let correcting = false;
		let clearTimer = 0;
		const down = (event: MouseEvent) => {
			window.clearTimeout(clearTimer);
			anchor = null;
			dragging = false;
			if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target;
			if (!(target instanceof HTMLElement) || target.closest("a,button,input,textarea,select,[contenteditable=true]")) return;
			// Only empty layout surfaces qualify, not a press on rich text itself.
			if (target.tagName !== "DIV") return;
			const containerRect = container.getBoundingClientRect();
			if (event.clientX < containerRect.left || event.clientX > containerRect.right) return;
			const SKIP_CONTROLS = "button,a,input,textarea,select,[contenteditable=true]";
			let left = Infinity;
			let row: HTMLElement | null = null;
			const measureRange = document.createRange();
			for (const candidate of container.querySelectorAll<HTMLElement>("[data-index]")) {
				const box = candidate.getBoundingClientRect();
				if (
					event.clientY < box.top ||
					event.clientY > box.bottom ||
					event.clientX < box.left ||
					event.clientX > box.right
				) {
					continue;
				}
				const walker = document.createTreeWalker(
					candidate,
					NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
					{
						acceptNode(node) {
							if (node.nodeType === Node.ELEMENT_NODE) {
								const el = node as Element;
								if (el.matches(SKIP_CONTROLS)) return NodeFilter.FILTER_REJECT;
								const r = el.getBoundingClientRect();
								if (r.height > 0 && (event.clientY < r.top || event.clientY > r.bottom)) {
									return NodeFilter.FILTER_REJECT;
								}
								return NodeFilter.FILTER_SKIP;
							}
							return NodeFilter.FILTER_ACCEPT;
						},
					},
				);
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					if (!node.textContent?.trim()) continue;
					measureRange.selectNodeContents(node);
					for (const rect of measureRange.getClientRects()) {
						if (event.clientY >= rect.top && event.clientY <= rect.bottom && rect.width > 0) {
							if (event.clientX >= rect.left) return;
							if (rect.left < left) {
								left = rect.left;
								row = candidate;
							}
						}
					}
				}
			}
			if (!row || event.clientX >= left) return;
			const range = document.caretRangeFromPoint?.(left + 1, event.clientY);
			if (range && row.contains(range.startContainer)) anchor = { node: range.startContainer, offset: range.startOffset };
		};
		const move = (event: MouseEvent) => { if (anchor && (event.buttons & 1)) dragging = true; };
		const change = () => {
			if (!anchor || !dragging || correcting || !anchor.node.isConnected) return;
			const selection = window.getSelection();
			if (!selection?.focusNode || !container.contains(selection.focusNode)) return;
			const focusElement = selection.focusNode instanceof Element ? selection.focusNode : selection.focusNode.parentElement;
			if (!focusElement?.closest("[data-index]")) return;
			if (selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset) return;
			correcting = true;
			selection.setBaseAndExtent(anchor.node, anchor.offset, selection.focusNode, selection.focusOffset);
			correcting = false;
		};
		const up = () => { clearTimer = window.setTimeout(() => { anchor = null; dragging = false; }, 0); };
		const blur = () => { window.clearTimeout(clearTimer); anchor = null; dragging = false; };
		container.addEventListener("mousedown", down);
		window.addEventListener("mousemove", move);
		window.addEventListener("mouseup", up);
		window.addEventListener("blur", blur);
		document.addEventListener("selectionchange", change);
		return () => {
			window.clearTimeout(clearTimer);
			container.removeEventListener("mousedown", down);
			window.removeEventListener("mousemove", move);
			window.removeEventListener("mouseup", up);
			window.removeEventListener("blur", blur);
			document.removeEventListener("selectionchange", change);
		};
	}, [containerRef]);
}
