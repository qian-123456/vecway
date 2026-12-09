// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposer } from "../../stores/composer";
import { AnnotationMarkers } from "./AnnotationMarkers";

vi.mock("../../stores/live", () => ({
	useLive: { getState: () => ({ scrollToItem: () => {} }) },
}));

/** Text x-position inside the nested scroller; moves when it scrolls. */
let textLeft = 200;

beforeEach(() => {
	textLeft = 200;
	vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
		() => new DOMRect(0, 0, 1000, 500),
	);
	const rect = () => new DOMRect(textLeft, 100, 80, 20);
	if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => new DOMRect();
	vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(rect);
	Range.prototype.getClientRects = () => [rect()] as unknown as DOMRectList;
	useComposer.setState({
		annotations: {
			s1: [{ id: "a", source: "message", itemId: "m1", text: "needle text" }],
		},
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	useComposer.setState({ annotations: {} });
});

describe("AnnotationMarkers nested scrolling", () => {
	it("follows quoted text when a code block inside the stream scrolls horizontally", async () => {
		const ref = createRef<HTMLDivElement>();
		const { container } = render(
			<div ref={ref}>
				<div id="msg-m1">
					<pre style={{ overflowX: "auto" }}>
						<code>some needle text here</code>
					</pre>
				</div>
				<AnnotationMarkers sessionId="s1" containerRef={ref} />
			</div>,
		);
		const badge = () => container.querySelector<HTMLButtonElement>("button[aria-label]");
		await waitFor(() => expect(badge()).not.toBeNull());
		const before = badge()!.style.left;

		textLeft = 120;
		// Nested scroll coalesces badge repositioning via requestAnimationFrame.
		container.querySelector("pre")!.dispatchEvent(new Event("scroll"));
		await waitFor(() => expect(badge()!.style.left).not.toBe(before));
	});

	it("updates badge title on comment edit without re-measuring geometry", async () => {
		const ref = createRef<HTMLDivElement>();
		const { container } = render(
			<div ref={ref}>
				<div id="msg-m1">
					<p>some needle text here</p>
				</div>
				<AnnotationMarkers sessionId="s1" containerRef={ref} />
			</div>,
		);
		const badge = () => container.querySelector<HTMLButtonElement>("button[aria-label]");
		await waitFor(() => expect(badge()).not.toBeNull());
		const rectsSpy = vi.spyOn(Range.prototype, "getClientRects");
		rectsSpy.mockClear();

		useComposer.getState().updateAnnotation("s1", "a", "edited comment");
		await waitFor(() => expect(badge()!.getAttribute("aria-label")).toContain("edited comment"));
		expect(rectsSpy).not.toHaveBeenCalled();
	});
});
