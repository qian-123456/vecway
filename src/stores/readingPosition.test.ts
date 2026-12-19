// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readingPosition, saveReadingPosition } from "./readingPosition";

const now = Date.UTC(2026, 11, 19);
const position = {
	atBottom: false, savedAt: now, distanceFromBottom: 800, anchorItemId: "a",
	point: { rowKey: "turn-u#2", messageId: "msg-a-answer-part-2", top: -90, start: 27, end: 28, dy: 10 },
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
});
afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
	vi.useRealTimers();
});

it("restores a detached slice after restart and expires disk and resident copies together", () => {
	saveReadingPosition("a", position);
	vi.advanceTimersByTime(48 * 60 * 60_000 - 1);
	expect(readingPosition("a")).toEqual(position);
	expect(readingPosition("b")).toBeUndefined();
	vi.advanceTimersByTime(1);
	expect(readingPosition("a")).toBeUndefined();
	expect(readingPosition("a", position)).toBeUndefined();
});

it("forgets a deleted session and a return to latest without deleting another position", () => {
	for (let i = 0; i < 65; i++) saveReadingPosition(String(i), position);
	expect(readingPosition("0")).toBeUndefined();
	saveReadingPosition("64", null);
	saveReadingPosition("63", { ...position, atBottom: true });
	expect(readingPosition("64")).toBeUndefined();
	expect(readingPosition("63")).toBeUndefined();
	expect(readingPosition("62")).toEqual(position);
	const set = vi.spyOn(Storage.prototype, "setItem");
	saveReadingPosition("at-latest", { ...position, atBottom: true, distanceFromBottom: 0 });
	expect(set).not.toHaveBeenCalled();
});

it("ignores corrupt offsets, invalid storage and clock rollback without breaking navigation", () => {
	const key = "vecway.readingPositions.v1";
	localStorage.setItem(key, "{");
	expect(readingPosition("a")).toBeUndefined();
	localStorage.setItem(key, JSON.stringify([["a", { ...position, point: { ...position.point, start: "bad" } }]]));
	expect(readingPosition("a")).toBeUndefined();
	saveReadingPosition("a", position);
	vi.setSystemTime(now - 1);
	expect(readingPosition("a")).toBeUndefined();
	vi.setSystemTime(now);
	vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("Denied"); });
	expect(readingPosition("a")).toBeUndefined();
	expect(readingPosition("a", position)).toEqual(position);
});
