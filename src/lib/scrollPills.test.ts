// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Z_LAYER } from "../components/FloatingLayer";
import { PILL_BASE_Z, pillZIndex, startScrollPills } from "./scrollPills";

describe("pillZIndex", () => {
	it("keeps page scrollers below every floating tier", () => {
		expect(pillZIndex([])).toBe(PILL_BASE_Z);
		expect(pillZIndex([10, 30, 20])).toBe(PILL_BASE_Z);
		expect(PILL_BASE_Z).toBeLessThan(Z_LAYER.drawer);
	});

	it("lifts scrollers inside a floating tier just above it", () => {
		expect(pillZIndex([10, Z_LAYER.popover])).toBe(Z_LAYER.popover + 1);
		expect(pillZIndex([Z_LAYER.modal, Z_LAYER.menu])).toBe(Z_LAYER.modal + 1);
	});
});

describe("scrollPills pointermove fast path", () => {
	it("skips getComputedStyle on pointermove when no scroll pill is visible", () => {
		const stop = startScrollPills();
		const target = document.createElement("div");
		document.body.append(target);
		const styleSpy = vi.spyOn(window, "getComputedStyle");
		try {
			target.dispatchEvent(new Event("pointermove", { bubbles: true }));
			expect(styleSpy).not.toHaveBeenCalled();
		} finally {
			styleSpy.mockRestore();
			target.remove();
			stop();
		}
	});

	it("shows a pill when an overflow-y:auto container starts non-scrollable and later grows", () => {
		class RO {
			observe() {}
			disconnect() {}
		}
		vi.stubGlobal("ResizeObserver", RO);
		const stop = startScrollPills();
		const scroller = document.createElement("div");
		scroller.style.overflowY = "auto";
		const child = document.createElement("div");
		scroller.append(child);
		document.body.append(scroller);

		let scrollHeight = 200;
		Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 200 });
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
		vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));

		try {
			// Wheel while not yet overflowing -> no pill created.
			child.dispatchEvent(new Event("wheel", { bubbles: true }));
			expect(document.querySelector(".scroll-pill")).toBeNull();

			// Content grows -> subsequent wheel must discover the scroller and show its pill.
			scrollHeight = 800;
			child.dispatchEvent(new Event("wheel", { bubbles: true }));
			const pill = document.querySelector(".scroll-pill");
			expect(pill).not.toBeNull();
			expect(pill!.classList.contains("scroll-pill--visible")).toBe(true);
		} finally {
			scroller.remove();
			stop();
			vi.unstubAllGlobals();
		}
	});
});
