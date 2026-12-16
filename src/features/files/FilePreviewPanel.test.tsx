// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Dialogs from "../../lib/dialogs";

const { openPath, openUrl, revealItemInDir, importImageFile, prepareVideoPreview, copyText } = vi.hoisted(() => ({
	openPath: vi.fn(async (_path: string): Promise<void> => undefined),
	openUrl: vi.fn(async (_url: string): Promise<void> => undefined),
	revealItemInDir: vi.fn(async (_path: string): Promise<void> => undefined),
	importImageFile: vi.fn(async (path: string) => path),
	prepareVideoPreview: vi.fn<(path: string) => Promise<string>>(),
	copyText: vi.fn(async (_text: string, _opts?: { label?: string }): Promise<void> => undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
	openPath,
	openUrl,
	revealItemInDir,
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => s }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/Users/me" }));

const readTextFile = vi.fn<(path: string) => Promise<string>>();
vi.mock("../../lib/ipc", () => ({
	readTextFile: (path: string) => readTextFile(path),
	writeTextFile: vi.fn(async () => undefined),
	importImageFile,
	prepareVideoPreview,
}));
vi.mock("../../lib/dialogs", async (original) => ({
	...(await original<typeof Dialogs>()),
	copyText,
}));
// Mock Mermaid's layout engine (jsdom has no SVG layout), not our renderer.
// HTML void elements and named entities in label output cannot be fed directly to an SVG image.
vi.mock("mermaid", () => ({
	default: {
		initialize: vi.fn(),
		render: async () => ({
			svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">Line 1<br>Line&nbsp;2</div></foreignObject></svg>',
		}),
	},
}));

import { FilePreviewPanel } from "./FilePreviewPanel";
import { useFilePreview } from "../../stores/filePreview";
import { useUi } from "../../stores/ui";

describe("FilePreviewPanel", () => {
	beforeEach(() => {
		readTextFile.mockReset();
		importImageFile.mockReset();
		importImageFile.mockImplementation(async (path: string) => path);
		prepareVideoPreview.mockReset();
		revealItemInDir.mockClear();
		useFilePreview.setState({ tabs: [], activePath: null });
		copyText.mockReset();
		useUi.setState({ rightOpen: true, rightTab: "files", rightMaximized: false });
	});

	afterEach(cleanup);

	it("previews markdown in the right panel", async () => {
		readTextFile.mockResolvedValue("# 规则\n\n正文");
		useFilePreview.getState().openFile("/Users/me/AGENTS.md");
		render(<FilePreviewPanel />);
		expect(await screen.findByRole("heading", { name: "规则" })).toBeTruthy();
		expect(screen.getByText("预览")).toBeTruthy();
		expect(screen.getByText("编辑")).toBeTruthy();
		expect(readTextFile).toHaveBeenCalledWith("/Users/me/AGENTS.md");
	});
	it("renders .mmd as a Mermaid diagram instead of blocking the file", async () => {
		readTextFile.mockResolvedValue("graph TD\n  A-->B");
		useFilePreview.getState().openFile("/Users/me/chart.mmd");
		const { container } = render(<FilePreviewPanel />);
		await waitFor(() => expect(container.querySelector("img")).toBeTruthy());
		expect(screen.getByText("图表")).toBeTruthy();
	});
	it("renders a markdown file's mermaid fence as a diagram, toggles source, and falls back on image decode error", async () => {
		readTextFile.mockResolvedValue("# 架构\n\n```mermaid\nflowchart LR\n  A[Line 1<br>Line 2] --> B\n```\n");
		useFilePreview.getState().openFile("/Users/me/architecture.md");
		render(<FilePreviewPanel />);
		const img = await screen.findByRole("img", { name: "Mermaid 图表" });
		expect(img.getAttribute("src")).toContain("data:image/svg+xml;charset=utf-8,");
		const decodedSvg = decodeURIComponent(img.getAttribute("src")!.split(",")[1]);
		const xml = new DOMParser().parseFromString(decodedSvg, "image/svg+xml");
		expect(xml.querySelector("parsererror")).toBeNull();
		expect(xml.documentElement.namespaceURI).toBe("http://www.w3.org/2000/svg");
		const label = xml.getElementsByTagNameNS("http://www.w3.org/1999/xhtml", "div")[0];
		expect(label.textContent).toBe("Line 1Line\u00a02");
		expect(label.firstElementChild?.localName).toBe("br");

		fireEvent.click(screen.getByRole("button", { name: "源码" }));
		expect(screen.queryByRole("img", { name: "Mermaid 图表" })).toBeNull();
		expect(screen.getByText(/Line 1<br>Line 2/)).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "图表" }));
		const reloadedImg = screen.getByRole("img", { name: "Mermaid 图表" });
		fireEvent.error(reloadedImg);

		await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("无法解码生成的 SVG 图像"));
		expect(screen.queryByRole("img", { name: "Mermaid 图表" })).toBeNull();
		expect(screen.getByText(/Line 1<br>Line 2/)).toBeTruthy();
	});
	it("imports a project image and opens the large viewer when the image is clicked", async () => {
		const path = "/Users/me/project/chart.png";
		useFilePreview.getState().openFile(path);
		render(<FilePreviewPanel />);
		const image = await screen.findByRole("img", { name: "chart.png" });
		expect(importImageFile).toHaveBeenCalledWith(path);
		expect(image.getAttribute("src")).toBe(path);
		expect(screen.queryByRole("dialog")).toBeNull();
		fireEvent.click(image);
		expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe(path);
	});
	it("shows an honest error when importing a project image fails", async () => {
		importImageFile.mockRejectedValueOnce(new Error("outside asset scope"));
		useFilePreview.getState().openFile("/Users/me/project/missing.png");
		render(<FilePreviewPanel />);
		expect(await screen.findByText("无法加载这张图片")).toBeTruthy();
		expect(screen.getByText("/Users/me/project/missing.png")).toBeTruthy();
	});

	it("maximizes from the video surface without resetting playback or intercepting native controls", async () => {
		const path = "/Users/me/project/clip.mp4";
		prepareVideoPreview.mockResolvedValue(path);
		useFilePreview.getState().openFile(path);
		render(<FilePreviewPanel />);
		const video = await screen.findByLabelText<HTMLVideoElement>("clip.mp4");
		vi.spyOn(video, "pause").mockImplementation(() => {});
		const load = vi.spyOn(video, "load").mockImplementation(() => {});
		const bounds = new DOMRect(20, 80, 400, 240);
		vi.spyOn(video, "getBoundingClientRect").mockReturnValue(bounds);

		const clientX = bounds.left + bounds.width / 2;
		expect(fireEvent.click(video, { clientX, clientY: bounds.bottom - 48 })).toBe(true);
		expect(useUi.getState().rightMaximized).toBe(false);

		const center = { clientX, clientY: bounds.top + bounds.height / 2 };
		expect(fireEvent.click(video, center)).toBe(true);
		expect(useUi.getState().rightMaximized).toBe(false);
		video.currentTime = 12.5;
		fireEvent.click(video, center);
		expect(useUi.getState().rightMaximized).toBe(true);
		expect(screen.getByLabelText("clip.mp4")).toBe(video);
		expect(video.currentTime).toBe(12.5);
		expect(load).not.toHaveBeenCalled();

		fireEvent.click(video, center);
		expect(useUi.getState().rightMaximized).toBe(true);
	});

	it.each(["hide", "switch", "close"] as const)("releases native video playback on %s without reading video as text", async (action) => {
		const path = "/Users/me/project/clip.MOV";
		const allowedPath = "/Users/me/recordings/clip.MOV";
		prepareVideoPreview.mockResolvedValue(allowedPath);
		useFilePreview.getState().openFile(path, { mode: "edit" });
		const { unmount } = render(<FilePreviewPanel />);
		const video = await screen.findByLabelText<HTMLVideoElement>("clip.MOV");
		const pause = vi.spyOn(video, "pause").mockImplementation(() => {});
		const load = vi.spyOn(video, "load").mockImplementation(() => {});
		expect(prepareVideoPreview).toHaveBeenCalledWith(path);
		expect(video.controls).toBe(true);
		expect(video.preload).toBe("none");
		expect(video.autoplay).toBe(false);
		expect(video.getAttribute("src")).toBe(allowedPath);
		expect(readTextFile).not.toHaveBeenCalled();

		if (action === "hide") {
			unmount();
		} else {
			act(() => {
				if (action === "switch") useFilePreview.getState().openFile("/Users/me/project/chart.png");
				else useFilePreview.getState().closeFile(path);
			});
		}
		expect(screen.queryByLabelText("clip.MOV")).toBeNull();
		expect(pause).toHaveBeenCalledOnce();
		expect(video.getAttribute("src")).toBeNull();
		expect(load).toHaveBeenCalledOnce();
		if (action === "switch") await screen.findByRole("img", { name: "chart.png" });
	});

	it.each(["preparation", "playback"] as const)("offers Finder when video %s fails", async (phase) => {
		const path = "/Users/me/project/clip.webm";
		if (phase === "preparation") prepareVideoPreview.mockRejectedValue(new Error("Not accessible"));
		else prepareVideoPreview.mockResolvedValue(path);
		useFilePreview.getState().openFile(path);
		render(<FilePreviewPanel />);
		if (phase === "playback") {
			const video = await screen.findByLabelText<HTMLVideoElement>("clip.webm");
			vi.spyOn(video, "pause").mockImplementation(() => {});
			vi.spyOn(video, "load").mockImplementation(() => {});
			fireEvent.error(video);
		}
		const reveal = await screen.findByRole("button", { name: "在访达中显示" });
		expect(screen.getByRole("status").textContent).toBe("无法预览此视频。");
		fireEvent.click(reveal);
		expect(revealItemInDir).toHaveBeenCalledWith(path);
		expect(readTextFile).not.toHaveBeenCalled();
	});

	it("shows the read error in full instead of a blank pane", async () => {
		readTextFile.mockRejectedValue("无法读取 /Users/me/missing.md：No such file");
		useFilePreview.getState().openFile("/Users/me/missing.md");
		render(<FilePreviewPanel />);
		expect(await screen.findByText(/No such file/)).toBeTruthy();
	});

	it("explains the empty state before any file is opened", async () => {
		render(<FilePreviewPanel />);
		await waitFor(() => expect(screen.getByText("还没有打开的文件")).toBeTruthy());
	});

	it("renders .html in a sandboxed iframe by default and toggles to editable source", async () => {
		readTextFile.mockResolvedValue("<html><head></head><body><h1>Hi</h1></body></html>");
		useFilePreview.getState().openFile("/Users/me/page.html");
		const { container } = render(<FilePreviewPanel />);
		await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
		const frame = container.querySelector("iframe") as HTMLIFrameElement;
		expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
		expect(frame.getAttribute("srcdoc")).toContain("<h1>Hi</h1>");
		expect(screen.getByText("浏览器打开")).toBeTruthy();
		fireEvent.click(screen.getByText("编辑"));
		await waitFor(() => expect(container.querySelector("iframe")).toBeNull());
	});

	it("opens the html file through openPath from the 浏览器打开 button", async () => {
		readTextFile.mockResolvedValue("<p>x</p>");
		useFilePreview.getState().openFile("/Users/me/page.html");
		render(<FilePreviewPanel />);
		fireEvent.click(await screen.findByText("浏览器打开"));
		expect(openPath).toHaveBeenCalledWith("/Users/me/page.html");
	});

	it("renders .svg through the same preview", async () => {
		readTextFile.mockResolvedValue('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
		useFilePreview.getState().openFile("/Users/me/a.svg");
		const { container } = render(<FilePreviewPanel />);
		await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
	});

	it("relays http(s) clicks from the preview to openUrl only", async () => {
		readTextFile.mockResolvedValue("<a href='https://example.com'>x</a>");
		useFilePreview.getState().openFile("/Users/me/page.html");
		const { container } = render(<FilePreviewPanel />);
		await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
		const frame = container.querySelector("iframe") as HTMLIFrameElement;
		const fire = (data: unknown, source: unknown) =>
			window.dispatchEvent(new MessageEvent("message", { data, source: source as MessageEventSource }));
		fire({ type: "omp-html-preview-open", href: "https://example.com/" }, frame.contentWindow);
		fire({ type: "omp-html-preview-open", href: "file:///etc/passwd" }, frame.contentWindow);
		fire({ type: "omp-html-preview-open", href: "https://evil.test/" }, window);
		expect(openUrl).toHaveBeenCalledTimes(1);
		expect(openUrl).toHaveBeenCalledWith("https://example.com/");
	});

	it("copies the full path from the compact toolbar and toggles right-panel maximize", async () => {
		readTextFile.mockResolvedValue("# Doc");
		useFilePreview.getState().openFile("/Users/me/.local/share/report.md");
		render(<FilePreviewPanel />);
		const pathBtn = await screen.findByTitle("/Users/me/.local/share/report.md");
		await waitFor(() => expect(pathBtn.textContent).toBe("~/.local/share/report.md"));
		fireEvent.click(pathBtn);
		expect(copyText).toHaveBeenCalledWith("/Users/me/.local/share/report.md", { label: "已复制路径" });

		const maxBtn = screen.getByRole("button", { name: "全屏展开右侧面板" });
		fireEvent.click(maxBtn);
		expect(useUi.getState().rightMaximized).toBe(true);
		const restoreBtn = screen.getByRole("button", { name: "还原分栏" });
		fireEvent.click(restoreBtn);
		expect(useUi.getState().rightMaximized).toBe(false);
	});

	it("shows clickable path and maximize toggle in the image preview toolbar", async () => {
		useFilePreview.getState().openFile("/Users/me/project/chart.png");
		render(<FilePreviewPanel />);
		const pathBtn = await screen.findByTitle("/Users/me/project/chart.png");
		await waitFor(() => expect(pathBtn.textContent).toBe("~/project/chart.png"));
		fireEvent.click(pathBtn);
		expect(copyText).toHaveBeenCalledWith("/Users/me/project/chart.png", { label: "已复制路径" });

		fireEvent.click(screen.getByRole("button", { name: "全屏展开右侧面板" }));
		expect(useUi.getState().rightMaximized).toBe(true);
	});
});
