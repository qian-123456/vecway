// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useMinuteTick } from "../features/sessions/useMinuteTick";
import { useVisibleSecond } from "./visibleClock";

it("catches up elapsed and sidebar times after a simulated day hidden without ticks or a wake-up backlog", () => {
	vi.useFakeTimers();
	const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
	const show = (state: DocumentVisibilityState) => act(() => {
		visibility.mockReturnValue(state);
		document.dispatchEvent(new Event("visibilitychange"));
	});
	const before = vi.getTimerCount();
	const { result, unmount } = renderHook(() => [useVisibleSecond(true), useVisibleSecond(true), useMinuteTick()]);
	try {
		act(() => { vi.advanceTimersByTime(1000); });
		expect(result.current.slice(0, 2)).toEqual([Date.now(), Date.now()]);
		show("hidden");
		const frozen = result.current;
		expect(vi.getTimerCount()).toBe(before);
		act(() => { vi.advanceTimersByTime(86_400_000); });
		expect(result.current).toBe(frozen);
		show("visible");
		show("visible");
		expect(result.current).toEqual([Date.now(), Date.now(), Math.floor(Date.now() / 60_000)]);
		expect(vi.getTimerCount()).toBe(before + 2);
	} finally {
		unmount();
		visibility.mockRestore();
		vi.useRealTimers();
	}
});
