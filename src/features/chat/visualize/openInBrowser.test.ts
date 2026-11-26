// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const { saveClipboardFile, openPath } = vi.hoisted(() => ({
	saveClipboardFile: vi.fn(),
	openPath: vi.fn(),
}));
vi.mock("../../../lib/ipc", () => ({ saveClipboardFile }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath }));

import { openHtmlInBrowser, utf8ToBase64 } from "./openInBrowser";

beforeEach(() => {
	saveClipboardFile.mockReset();
	openPath.mockReset();
});

describe("openHtmlInBrowser", () => {
	it("persists and opens a scripts-only sandbox with the original UTF-8 document inside", async () => {
		saveClipboardFile.mockResolvedValue("/cache/ompws-clip-files/uuid-visualize-1.html");
		const source = "<p>你好 &amp; &quot;</p><script>const s = '\" ></iframe><section>';</script>";
		const path = await openHtmlInBrowser(source);
		const [b64, name] = saveClipboardFile.mock.calls[0] as [string, string];
		expect(name).toMatch(/^visualize-\d+\.html$/);
		const shell = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
		const page = new DOMParser().parseFromString(shell, "text/html");
		expect(page.querySelectorAll("iframe")).toHaveLength(1);
		expect(page.querySelector("section, script")).toBeNull();
		const frame = page.querySelector("iframe")!;
		expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
		expect(frame.getAttribute("srcdoc")).toBe(source);
		expect(openPath).toHaveBeenCalledWith("/cache/ompws-clip-files/uuid-visualize-1.html");
		expect(path).toBe("/cache/ompws-clip-files/uuid-visualize-1.html");
	});

	it("does not open anything when saving fails", async () => {
		saveClipboardFile.mockRejectedValue("disk full");
		await expect(openHtmlInBrowser("x")).rejects.toBe("disk full");
		expect(openPath).not.toHaveBeenCalled();
	});

	it("encodes large documents without overflowing", () => {
		expect(utf8ToBase64("a".repeat(200_000)).length).toBeGreaterThan(200_000);
	});
});
