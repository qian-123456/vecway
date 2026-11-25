// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const openPath = vi.fn(async (_p: string) => {});
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: (p: string) => openPath(p) }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => s }));
vi.mock("./imageTokens", async (orig) => ({ ...(await orig<Record<string, unknown>>()), getImageTokenPalette: () => ({ hex: "#888" }) }));
const validatePath = vi.fn(async (_p: string) => ({ exists: true, isDir: false, size: 100, isImage: false }));
vi.mock("../../lib/ipc", () => ({ validatePath: (p: string) => validatePath(p) }));
vi.mock("../../lib/toast", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));

import { useFilePreview } from "../../stores/filePreview";
import { AttachmentThumb, FileChip } from "./ImageChips";

afterEach(() => {
	cleanup();
	openPath.mockClear();
});

describe("AttachmentThumb", () => {
	it("opens the preview when the loaded thumbnail is clicked", () => {
		const onOpen = vi.fn();
		render(<AttachmentThumb path="/a/b.png" index={1} variant="bubble" onOpen={onOpen} />);
		fireEvent.click(screen.getByAltText("图片 #1"));
		expect(onOpen).toHaveBeenCalledTimes(1);
	});

	it("a thumbnail that fails to load is still clickable and opens the file", () => {
		render(<AttachmentThumb path="/a/b.png" index={1} variant="bubble" onOpen={vi.fn()} />);
		fireEvent.error(screen.getByAltText("图片 #1"));
		fireEvent.click(screen.getByRole("button"));
		expect(openPath).toHaveBeenCalledWith("/a/b.png");
	});
});

describe("FileChip", () => {
	it("opens extensionless image files in the image preview panel instead of system opener", async () => {
		validatePath.mockResolvedValueOnce({ exists: true, isDir: false, size: 54100, isImage: true });
		useFilePreview.setState({ tabs: [], activePath: null });
		render(<FileChip path="/tmp/362de34b6d6060e3" index={1} variant="bubble" />);
		await screen.findByText("IMG");
		fireEvent.click(screen.getByText("362de34b6d6060e3"));
		expect(openPath).not.toHaveBeenCalled();
		expect(useFilePreview.getState().activePath).toBe("/tmp/362de34b6d6060e3");
		expect(useFilePreview.getState().tabs[0]?.isImage).toBe(true);
	});
});
