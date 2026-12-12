// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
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
	vi.unstubAllGlobals();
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

describe("saved quote painting", () => {
	function highlightedRanges() {
		return Array.from(CSS.highlights.get("annotation-saved") ?? []);
	}
	beforeEach(() => {
		vi.stubGlobal("CSS", { highlights: new Map() });
		vi.stubGlobal("Highlight", Set);
	});

	it("keeps only saved text ranges through additions, removal, and a replaced Markdown tree", async () => {
		const ref = createRef<HTMLDivElement>();
		const host = (version: number) => (
			<div ref={ref}>
				<div id="msg-m1" key={version}>
					<p>some needle text here</p>
					<p>second quote</p>
					<p>try <code>myCommand</code></p><p>next line ends here</p>
				</div>
				<AnnotationMarkers sessionId="s1" containerRef={ref} />
			</div>
		);
		const { container, rerender, unmount } = render(host(1));
		await waitFor(() => expect(highlightedRanges().map(String)).toEqual(["needle text"]));
		act(() => {
			useComposer.getState().addAnnotation("s1", { source: "message", itemId: "m1", text: "second quote" });
			useComposer.getState().addAnnotation("s1", { source: "message", itemId: "m1", text: "myCommand\n\nnext line" });
		});
		await waitFor(() => expect(highlightedRanges().map(String)).toEqual(["needle text", "second quote", "myCommandnext line"]));
		expect(highlightedRanges()[2].startContainer).toBe(container.querySelector("code")!.firstChild);
		expect(highlightedRanges()[2].endOffset).toBe("next line".length);

		act(() => useComposer.getState().removeAnnotation("s1", "a"));
		rerender(host(2));
		await waitFor(() => {
			expect(highlightedRanges().map(String)).toEqual(["second quote", "myCommandnext line"]);
			expect(highlightedRanges()[1].startContainer).toBe(container.querySelector("code")!.firstChild);
		});
		unmount();
		expect(highlightedRanges()).toEqual([]);
	});

	it("moves a streaming mark only to the persisted answer of the same turn", async () => {
		useComposer.setState({ annotations: { s1: [{
			id: "live-note", source: "message", annotationTurnId: "turn-a", text: "needle text",
		}] } });
		const ref = createRef<HTMLDivElement>();
		const host = (live: boolean) => (
			<div ref={ref}>
				<div id="msg-unrelated" data-message-item-id="unrelated" data-annotation-turn-id="turn-b">needle text</div>
				{live ? <div key="live" id="msg-live-answer" data-annotation-turn-id="turn-a">some needle text here</div> : (
					<div key="saved" id="msg-answer-answer-part-2" data-message-item-id="answer" data-answer-part="2" data-annotation-turn-id="turn-a">some needle text here</div>
				)}
				<AnnotationMarkers sessionId="s1" containerRef={ref} />
			</div>
		);
		const { container, rerender } = render(host(true));
		await waitFor(() => expect(highlightedRanges()[0]?.startContainer).toBe(container.querySelector("#msg-live-answer")!.firstChild));
		rerender(host(false));
		await waitFor(() => {
			expect(highlightedRanges().map(String)).toEqual(["needle text"]);
			expect(highlightedRanges()[0].startContainer).toBe(container.querySelector("#msg-answer-answer-part-2")!.firstChild);
			expect(useComposer.getState().annotations.s1[0]).toMatchObject({ itemId: "answer", answerPart: 2 });
		});
	});
});
