// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { getImageThumbnail } from "../../lib/ipc";
import { useImageThumbnail } from "./useImageThumbnail";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => path }));
vi.mock("../../lib/ipc", () => ({ getImageThumbnail: vi.fn() }));
afterEach(cleanup);

it("does not replace a new size with a late result for the old size", async () => {
	// The ES2021 library target does not provide Promise.withResolvers.
	let finishSmall!: (path: string) => void;
	vi.mocked(getImageThumbnail)
		.mockImplementationOnce(() => new Promise<string>((resolve) => { finishSmall = resolve; }))
		.mockResolvedValueOnce("/cache/640.png");
	const view = renderHook(({ size }) => useImageThumbnail("/clip/photo.png", size), { initialProps: { size: 96 } });
	await waitFor(() => expect(getImageThumbnail).toHaveBeenCalledWith("/clip/photo.png", 96));
	view.rerender({ size: 640 });
	await waitFor(() => expect(view.result.current).toBe("/cache/640.png"));
	await act(async () => finishSmall("/cache/96.png"));
	expect(view.result.current).toBe("/cache/640.png");
});
