// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FloatingLayer } from "./FloatingLayer";

// jsdom lacks ResizeObserver, which FloatingLayer uses for positioning.
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;

afterEach(() => {
	cleanup();
	document.body.innerHTML = "";
});

/** Placement belongs to the primitive: a caller's skin must not be able to drop a
 *  layer into normal flow, where `left`/`top` become offsets from the page bottom
 *  and the dialog lands outside the window (the quick-capture "opens nothing" bug). */
describe("FloatingLayer placement is immune to caller position classes", () => {
	it("stays fixed when the caller passes a conflicting position utility", () => {
		render(
			<FloatingLayer anchor={{ x: 10, y: 10 }} placement="center" layer="modal" className="relative mt-6">
				<span>dialog</span>
			</FloatingLayer>,
		);
		const el = document.querySelector<HTMLElement>('[data-layer="modal"]')!;
		expect(getComputedStyle(el).position).toBe("fixed");
	});

	it("pins the measured placement inline so no class can override it", () => {
		render(
			<FloatingLayer anchor={{ x: 10, y: 10 }} placement="center" layer="modal" className="absolute">
				<span>dialog</span>
			</FloatingLayer>,
		);
		const el = document.querySelector<HTMLElement>('[data-layer="modal"]')!;
		expect(el.style.position).toBe("fixed");
		expect(el.style.zIndex).toBe("400");
	});

	it("immediately unmounts an open hovercard when a blocking modal appears (M21)", async () => {
		render(
			<FloatingLayer anchor={{ x: 10, y: 10 }} layer="hovercard">
				<span data-testid="hover-body">hovercard</span>
			</FloatingLayer>,
		);
		expect(document.querySelector('[data-layer="hovercard"]')).not.toBeNull();

		const modal = document.createElement("div");
		modal.setAttribute("data-layer", "modal");
		act(() => {
			document.body.appendChild(modal);
		});

		await waitFor(() => {
			expect(document.body.textContent).not.toContain("hovercard");
		});
	});
});

it("repositions on external scroll but not when a pane inside the layer scrolls", () => {
	const scroller = document.createElement("div");
	const anchor = document.createElement("button");
	scroller.appendChild(anchor);
	document.body.appendChild(scroller);
	const measure = vi.spyOn(anchor, "getBoundingClientRect");
	const { getByRole } = render(
		<FloatingLayer anchor={anchor}>
			<div role="listbox" className="overflow-y-auto" />
		</FloatingLayer>,
	);
	const pane = getByRole("listbox");
	measure.mockClear();

	fireEvent.scroll(pane);
	expect(measure).not.toHaveBeenCalled();

	fireEvent.scroll(scroller);
	expect(measure).toHaveBeenCalledTimes(1);
});

it("keeps the layer itself from scrolling when the caller hides overflow", () => {
	render(
		<FloatingLayer anchor={{ x: 10, y: 10 }} className="overflow-hidden flex">
			<span>popover</span>
		</FloatingLayer>,
	);
	const el = document.querySelector<HTMLElement>('[data-layer="popover"]')!;
	expect(el.classList.contains("overflow-hidden")).toBe(true);
	expect(el.classList.contains("overflow-y-auto")).toBe(false);
});

it("caps width to the usable viewport unless the caller specifies a max-width", () => {
	render(
		<FloatingLayer anchor={{ x: 10, y: 10 }} className="w-[360px]">
			<span>default-cap</span>
		</FloatingLayer>,
	);
	const capped = document.querySelector<HTMLElement>('[data-layer="popover"]')!;
	expect(capped.classList.contains("max-w-[calc(100vw-16px)]")).toBe(true);

	cleanup();
	render(
		<FloatingLayer anchor={{ x: 10, y: 10 }} className="w-max max-w-[260px]">
			<span>custom-cap</span>
		</FloatingLayer>,
	);
	const custom = document.querySelector<HTMLElement>('[data-layer="popover"]')!;
	expect(custom.classList.contains("max-w-[260px]")).toBe(true);
	expect(custom.classList.contains("max-w-[calc(100vw-16px)]")).toBe(false);
});
