// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openUrl } from "@tauri-apps/plugin-opener";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => s, isTauri: vi.fn(() => false) }));
vi.mock("../features/chat/mermaidRender", () => ({
	currentMermaidMode: () => "dark",
	renderMermaidSvg: vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><text>A to B</text></svg>'),
	svgViewBoxSize: () => ({ width: 100, height: 40 }),
}));

import { Markdown, splitHeadBlocks } from "./Markdown";
import { pendingMarkdownAssets } from "../features/chat/markdownAssets";
import { suppressWebViewContextMenu } from "../lib/webviewContextMenu";
import { tNow } from "../stores/language";
import { isTauri } from "@tauri-apps/api/core";
import { useImageThumbnail } from "../features/chat/useImageThumbnail";
import { resolveLocalImage } from "../lib/ipc";
import type * as Ipc from "../lib/ipc";
import { ImagePreviewModal } from "./ImagePreviewModal";
vi.mock("../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof Ipc>()),
	resolveLocalImage: vi.fn(),
}));
vi.mock("../features/chat/useImageThumbnail", () => ({ useImageThumbnail: vi.fn((): string | undefined => undefined) }));

afterEach(() => {
	cleanup();
	vi.mocked(isTauri).mockReturnValue(false);
	vi.mocked(useImageThumbnail).mockReturnValue(undefined);
	vi.mocked(resolveLocalImage).mockReset();
	vi.mocked(writeText).mockClear();
});

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

function dispatchContextMenu(target: Element, beforeSuppress?: (e: MouseEvent) => void): MouseEvent {
	const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
	if (beforeSuppress) target.addEventListener("contextmenu", (e) => {
		if (e instanceof MouseEvent) beforeSuppress(e);
	}, { once: true });
	document.addEventListener("contextmenu", suppressWebViewContextMenu, { once: true });
	try {
		target.dispatchEvent(event);
	} finally {
		document.removeEventListener("contextmenu", suppressWebViewContextMenu);
	}
	return event;
}

describe("Markdown list markers", () => {
	it("preserves ordered starts and nested list semantics without marker text nodes", () => {
		const { container } = render(<Markdown text={"4. **动作的顺序**\n   - 子项目\n     - 更深一层\n5. 后续步骤"} />);
		const ordered = container.querySelector("ol");
		expect(ordered?.getAttribute("start")).toBe("4");
		expect(ordered?.querySelectorAll(":scope > li")).toHaveLength(2);
		expect(container.querySelectorAll("ul")).toHaveLength(2);
		const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
		const text: string[] = [];
		while (walker.nextNode()) text.push(walker.currentNode.textContent ?? "");
		expect(text.join("")).not.toMatch(/[•◦▪]|4\.|5\./);
		expect(text.join("")).toContain("动作的顺序");
		expect(text.join("")).toContain("更深一层");
	});

	it("wraps bare item text without adding glyphs or losing inline whitespace", () => {
		const { container } = render(<Markdown text={"- 正文 **加粗** 空格 [链接](https://example.com)\n- 第二项"} />);
		const first = container.querySelector("li")!;
		expect(first.textContent).toBe("正文 加粗 空格 链接");
		expect([...first.childNodes].every((node) => node.nodeType === Node.ELEMENT_NODE)).toBe(true);
		expect(first.querySelector(":scope > span")?.textContent).toBe("正文 ");
		expect(first.querySelector(":scope > strong")?.textContent).toBe("加粗");
		expect(first.querySelector(":scope > a")?.textContent).toBe("链接");
	});

	it("keeps loose paragraphs and task-list checkboxes unchanged", () => {
		const { container } = render(<Markdown text={"- 第一段\n\n  第二段\n\n- [ ] 待办\n- [x] 完成"} />);
		expect(container.querySelectorAll("li:first-child > p")).toHaveLength(2);
		const checkboxes = container.querySelectorAll<HTMLInputElement>("input[type='checkbox']");
		expect(checkboxes).toHaveLength(2);
		expect(checkboxes[0].disabled).toBe(true);
		expect(checkboxes[0].checked).toBe(false);
		expect(checkboxes[1].disabled).toBe(true);
		expect(checkboxes[1].checked).toBe(true);
	});
});

describe("Markdown tables", () => {
	it("keeps short CJK columns readable and wide tables horizontally scrollable", () => {
		const { container } = render(<Markdown text={"| 主题 | Description |\n| --- | --- |\n| 布局 | A long description that should wrap without crushing the short first column. |"} />);
		const table = container.querySelector("table");
		expect(table).not.toBeNull();
		expect(table?.parentElement?.classList.contains("overflow-x-auto")).toBe(true);
		const root = table?.closest("[data-md-root]");
		for (const className of [
			"[&_table]:[overflow-wrap:normal]",
			"[&_th]:min-w-[6em]",
			"[&_th]:align-top",
			"[&_td]:min-w-[8.5em]",
			"[&_td]:align-top",
		]) {
			expect(root?.classList.contains(className)).toBe(true);
		}
	});
});

describe("Markdown context menus", () => {
	afterEach(() => { vi.unstubAllGlobals(); });
	it("preserves native link and image context menus", () => {
		const root = document.createElement("div");
		root.id = "root";
		root.innerHTML = html("[**external link**](https://example.com)\n\n![image](/Users/me/pic.png)");
		document.body.append(root);
		try {
			const linkText = root.querySelector("a strong");
			const image = root.querySelector("img");
			expect(linkText).not.toBeNull();
			expect(image).not.toBeNull();
			expect(dispatchContextMenu(linkText!).defaultPrevented).toBe(false);
			expect(dispatchContextMenu(image!).defaultPrevented).toBe(false);
		} finally {
			root.remove();
		}
	});

	it("opens a link menu on formatted or auto-linked web text, not ordinary body text", async () => {
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		const address = `https://example.com/${"release-notes-without-spaces/".repeat(10)}?a=1&b=2`;
		const view = render(<Markdown text={`[**Report**](${address})\n\n${address}\n\nbody text`} sessionId="chat" />);
		const browserAction = () => within(view.getByRole("menu")).getByRole("menuitem", { name: tNow("components.linkMenu.openBrowser") });
		const first = view.getByText("Report");
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		fireEvent.mouseDown(first, { button: 2 });
		// WebKit highlights the target before dispatching contextmenu.
		selection.selectAllChildren(first);
		expect(fireEvent.contextMenu(first, { button: 2 })).toBe(false);
		expect(selection.isCollapsed).toBe(true);
		expect(within(view.getByRole("menu").parentElement!).getByText(address).textContent).toBe(address);
		fireEvent.click(browserAction());
		expect(openUrl).toHaveBeenLastCalledWith(address);
		const autoLink = view.getByRole("link", { name: address });
		autoLink.focus();
		fireEvent.keyDown(autoLink, { key: "F10", shiftKey: true });
		await waitFor(() => expect(document.activeElement).toBe(browserAction()));
		fireEvent.keyDown(browserAction(), { key: "Escape" });
		expect(document.activeElement).toBe(autoLink);
		fireEvent.contextMenu(view.getByText("body text"));
		expect(view.queryByRole("menu")).toBeNull();
	});

	it("does not replace selected-text Copy with the link menu", () => {
		const view = render(<Markdown text="[Formatted text](https://example.com)" sessionId="chat" />);
		const link = view.getByRole("link");
		const range = document.createRange();
		range.setStart(link.firstChild!, 0);
		range.setEnd(link.firstChild!, 9);
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		try {
			expect(fireEvent.mouseDown(link, { button: 0, ctrlKey: true })).toBe(false);
			expect(fireEvent.contextMenu(link, { button: 0, ctrlKey: true })).toBe(true);
			expect(selection.toString()).toBe("Formatted");
			expect(view.queryByRole("menu")).toBeNull();
		} finally {
			selection.removeAllRanges();
		}
	});

	it("does not offer chat actions in document previews, remote notes, or exported markup", () => {
		const text = "[Report](https://example.com)";
		for (const props of [{ cwd: "/repo" }, { sessionId: "chat", remote: true }, { sessionId: "chat", exportMode: true }]) {
			const view = render(<Markdown text={text} {...props} />);
			expect(fireEvent.contextMenu(view.getByRole("link"))).toBe(true);
			expect(view.queryByRole("menu")).toBeNull();
			view.unmount();
		}
	});

	it("keeps generic WebView suppression and respects custom selection menus", () => {
		const text = document.createElement("p");
		const root = document.createElement("div");
		root.id = "root";
		root.append(text);
		const customSelectionMenu = vi.fn((e: MouseEvent) => e.preventDefault());
		document.body.append(root);
		try {
			expect(dispatchContextMenu(text).defaultPrevented).toBe(true);
			expect(dispatchContextMenu(text, customSelectionMenu).defaultPrevented).toBe(true);
			expect(customSelectionMenu).toHaveBeenCalledOnce();
		} finally {
			root.remove();
		}
	});
});

describe("Markdown inline HTML", () => {
	it("renders details/summary", () => {
		const out = html("<details>\n<summary>展开查看</summary>\n\n正文\n\n</details>");
		expect(out).toContain("<details>");
		expect(out).toContain("<summary>展开查看</summary>");
		expect(out).not.toContain("&lt;details");
	});
	it("survives unclosed details", () => {
		const out = html("<details><summary>x</summary>\n\nbody **b**");
		expect(out).toContain("<details>");
		expect(out).toContain("<strong>b</strong>");
	});
	it("strips scripts and handlers", () => {
		const out = html('<script>alert(1)</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">l</a><kbd>K</kbd>');
		expect(out).not.toContain("<script");
		expect(out).not.toContain("onerror");
		expect(out).not.toContain("javascript:");
		expect(out).toContain("<kbd>K</kbd>");
	});
	it("keeps tags literal in code", () => {
		const out = html("`<details>`\n\n```html\n<summary>s</summary>\n```");
		expect(out).not.toContain("<summary>");
		expect(out).toContain("&lt;");
	});

	it("turns prose and inline-code file paths into preview links", () => {
		const out = html(
			"读取 /Users/me/.omp/agent/AGENTS.md 与 `~/CodingWiki/wiki/rules.md`，目录 /Users/me 不链接。",
		);
		expect(out).toContain('href="/Users/me/.omp/agent/AGENTS.md"');
		expect(out).toContain('href="~/CodingWiki/wiki/rules.md"');
		const root = document.createElement("div");
		root.innerHTML = out;
		const links = root.querySelectorAll("a");
		expect(links).toHaveLength(2);
		for (const link of links) expect(link.title).toContain(link.getAttribute("href"));
		expect(links[1].textContent).toBe("~/CodingWiki/wiki/rules.md");
		// A directory is not a file link.
		expect(out).not.toContain('href="/Users/me"');
	});

	it("keeps a leading @ outside the file link", () => {
		const out = html("见 `@~/CodingWiki/wiki/rules.md` 与 @/Users/me/a.md。");
		expect(out).toContain('href="~/CodingWiki/wiki/rules.md"');
		expect(out).toContain('href="/Users/me/a.md"');
		expect(out).not.toContain('href="@');
		expect(out).not.toContain('>@~/CodingWiki/wiki/rules.md</a>');
	});

	it("does not relink text inside existing links or fenced code", () => {
		const out = html("[见 /a/b.md](/c/d.md)\n\n```\n/a/b.md\n```");
		expect(out).toContain('href="/c/d.md"');
		expect(out).not.toContain('href="/a/b.md"');
	});

	it("links an inline-code URL but not URL-bearing commands or fenced code", () => {
		const out = html("见 `https://a.com/x.json` 与 `curl https://b.com`\n\n```\nhttps://c.com\n```");
		expect(out).toContain('href="https://a.com/x.json"');
		expect(out).toContain("<code>https://a.com/x.json</code></a>");
		expect(out).not.toContain('href="https://b.com"');
		expect(out).not.toContain('href="https://c.com"');
	});
});

describe("Remote release notes", () => {
	it("renders GFM without enabling raw HTML, local paths or interactive fences", () => {
		const releaseUrl = "https://example.com/releases/v2";
		const notes = [
			"## What's new",
			"",
			`- **Improvement**: [Release page](${releaseUrl})`,
			"- [Local file](file:///tmp/release.md), [Relative file](./release.md), [Unsafe link](javascript:alert)",
			"- ![Local image](/tmp/screenshot.png)",
			"",
			"<details><summary>Raw HTML</summary></details>",
			"",
			"```visualize wide",
			"<div>Preview source</div>",
			"```",
			"",
			"```mermaid",
			"graph TD; A-->B",
			"```",
		].join("\n");
		const view = render(<Markdown text={notes} remote />);

		expect(view.getByRole("heading", { name: "What's new", level: 2 })).toBeTruthy();
		expect(view.container.querySelector("li strong")?.textContent).toBe("Improvement");
		expect(view.getAllByRole("link")).toHaveLength(1);
		const releaseLink = view.getByRole("link", { name: "Release page" });
		expect(releaseLink.getAttribute("href")).toBe(releaseUrl);
		fireEvent.click(releaseLink);
		expect(openUrl).toHaveBeenCalledWith(releaseUrl);
		expect(view.container.querySelector("details, summary, iframe, img")).toBeNull();
		expect(
			Array.from(view.container.querySelectorAll("pre code"), (code) => code.textContent?.trim()),
		).toEqual(["<div>Preview source</div>", "graph TD; A-->B"]);
	});
});

describe("Markdown links and finished visualize fences", () => {
	it("keeps file:// hrefs so the file-preview branch can run", () => {
		const out = html("[a.md](file:///Users/me/a.md)");
		expect(out).toContain('href="file:///Users/me/a.md"');
	});
	it("still strips javascript: and data: hrefs", () => {
		const out = html("[x](javascript:alert(1)) [y](data:text/html;base64,AAAA)");
		expect(out).not.toContain("javascript:");
		expect(out).not.toContain("data:text");
		expect(out).not.toContain("<a");
	});
	it("keeps data:image sources", () => {
		const out = html("![p](data:image/png;base64,AAAA)");
		expect(out).toContain('src="data:image/png;base64,AAAA"');
	});
	it("turns a live visualize fence into the same sandboxed preview shown in history", async () => {
		const fragment = '<svg id="motion"><circle r="3"><animate attributeName="r" to="6" dur="1s" /></circle></svg>';
		const open = `An SVG animation.\n\n\`\`\`visualize wide\n${fragment}`;
		const closed = `${open}\n\`\`\``;
		const view = render(<Markdown text={open} sessionId="viz-stream" streaming />);
		await waitFor(() => expect(view.container.textContent).toContain(tNow("visualize.generatingLines", { lines: 1 })));
		expect(view.container.querySelector("pre code, iframe")).toBeNull();
		view.rerender(<Markdown text={closed} sessionId="viz-stream" streaming />);
		await waitFor(() => expect(view.container.querySelector("iframe")).not.toBeNull());
		const frame = view.container.querySelector("iframe")!;
		expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
		expect(frame.getAttribute("srcdoc")).toContain(fragment);
		expect(frame.closest('[class*="max-w-[1024px]"]')).not.toBeNull();
		view.rerender(<Markdown text={closed} sessionId="viz-stream" />);
		expect(view.container.querySelector("iframe")).toBe(frame);
		view.unmount();
		const history = render(<Markdown text={closed} sessionId="viz-history" />);
		expect(history.container.querySelector("iframe")?.getAttribute("srcdoc")).toContain(fragment);
		expect(history.container.querySelector("pre code")).toBeNull();
	});

	it("keeps an HTML code listing and a raw lookalike as literal code, not a preview", async () => {
		const source = "```html\n<!doctype html>\n<script>example()</script>\n```";
		await pendingMarkdownAssets(source);
		const code = render(<Markdown text={source} />);
		expect(code.container.querySelector("pre code")?.textContent).toContain("<script>example()</script>");
		expect(code.container.querySelector("iframe, script")).toBeNull();
		const lookalike = render(<Markdown text={'<pre><code class="language-visualize">&lt;div&gt;source&lt;/div&gt;</code></pre>'} />);
		expect(lookalike.container.querySelector("pre code")?.textContent).toContain("<div>source</div>");
		expect(lookalike.container.querySelector("iframe")).toBeNull();
	});

	it("shows an unclosed visualize fence of a finished message as code", () => {
		const out = html("```visualize\n<div>half");
		expect(out).not.toContain("正在生成可视化");
		expect(out).toContain("&lt;div&gt;half");
	});
	it("export mode expands long code without controls", () => {
		const code = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n");
		const out = renderToStaticMarkup(<Markdown text={"```ts\n" + code + "\n```"} exportMode />);
		expect(out).toContain("line29");
		expect(out).not.toContain("展开剩余");
		expect(out).not.toContain("<button");
	});
});

describe("Markdown images", () => {
	it("never fetches a remote image until the reader explicitly loads it", () => {
		const view = render(<Markdown text="![p](https://tracker.example/pixel.png)" />);
		expect(view.queryByRole("img")).toBeNull();
		const load = view.getByRole("button");
		expect(load.title).toContain("https://tracker.example/pixel.png");
		fireEvent.click(load);
		const image = view.getByRole("img", { name: "p" });
		expect(image.getAttribute("src")).toBe("https://tracker.example/pixel.png");
		expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
	});

	it("opens a local absolute image at its original source", () => {
		const view = render(<Markdown text="![p](/Users/me/pic.png)" />);
		fireEvent.click(view.getByRole("button", { name: "p" }));
		expect(view.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe("/Users/me/pic.png");
	});

	it.each(["/tmp/shot.png", "file:///tmp/shot.png"])("renders a local image link inline: %s", (href) => {
		const view = render(<Markdown text={`[**shot**](${href})`} />);
		expect(view.getByRole("img", { name: "shot" }).getAttribute("src")).toBe("/tmp/shot.png");
		expect(view.queryByRole("link")).toBeNull();
	});

	it.each(["/tmp/shot.png", "file:///tmp/shot.png"])("uses the Tauri thumbnail for a local image link: %s", (href) => {
		vi.mocked(isTauri).mockReturnValue(true);
		vi.mocked(useImageThumbnail).mockReturnValue("/cache/shot.webp");
		const view = render(<Markdown text={`[shot](${href})`} />);
		expect(useImageThumbnail).toHaveBeenLastCalledWith("/tmp/shot.png", 640);
		expect(view.getByRole("img", { name: "shot" }).getAttribute("src")).toBe("/cache/shot.webp");
	});

	it.each([
		["/tmp/shot.png", "/tmp/shot.png", "/tmp/shot.png"],
		["See /tmp/shot.png.", "/tmp/shot.png", "/tmp/shot.png"],
		["`/tmp/shot.png`", "/tmp/shot.png", "/tmp/shot.png"],
		["`chart.png`", "chart.png", "/project/chart.png"],
	])("renders image paths in prose and inline code: %s", (text, alt, src) => {
		const view = render(<Markdown text={text} cwd="/project" />);
		expect(view.getByRole("img", { name: alt }).getAttribute("src")).toBe(src);
		expect(view.queryByRole("link")).toBeNull();
	});

	it.each(["/tmp/shot.svg:12", "`/tmp/shot.svg:12`", "[shot](/tmp/shot.svg:12)"])("preserves a line-specific file link: %s", (text) => {
		const view = render(<Markdown text={text} />);
		expect(view.getByRole("link").getAttribute("href")).toBe("/tmp/shot.svg:12");
		expect(view.queryByRole("img")).toBeNull();
	});

	it("keeps an HTTPS image link as a link", () => {
		const view = render(<Markdown text="[pic](https://example.com/a.png)" />);
		expect(view.getByRole("link", { name: "pic" }).getAttribute("href")).toBe("https://example.com/a.png");
		expect(view.queryByRole("img")).toBeNull();
	});

	it("loads only authorized local images in the Tauri lightbox and thumbnail strip", async () => {
		vi.mocked(isTauri).mockReturnValue(true);
		vi.mocked(resolveLocalImage).mockImplementation(async (path) => {
			if (path === "/tmp/shot.png") return "/private/tmp/shot.png";
			throw new Error("Image rejected");
		});
		const view = render(<ImagePreviewModal images={[
			{ path: "/tmp/shot.png", name: "shot" },
			{ path: "/tmp/rejected.png", src: "/unauthorized.png", name: "rejected" },
		]} onClose={() => {}} />);
		const first = view.getByRole("button", { name: tNow("components.jumpToImage", { index: 1 }) });
		const second = view.getByRole("button", { name: tNow("components.jumpToImage", { index: 2 }) });
		expect(view.queryByRole("img", { name: "shot" })).toBeNull();
		expect(first.querySelector("img")).toBeNull();
		expect((await view.findByRole("img", { name: "shot" })).getAttribute("src")).toBe("/private/tmp/shot.png");
		await waitFor(() => expect(first.querySelector("img")?.getAttribute("src")).toBe("/private/tmp/shot.png"));
		fireEvent.click(second);
		expect(await view.findByText(tNow("components.imageLoadFailed"))).toBeTruthy();
		expect(view.queryByRole("img", { name: "rejected" })).toBeNull();
		expect(second.querySelector("img")).toBeNull();
	});

	it("restores fit, isolates each gallery image's zoom, and dismisses on Esc", () => {
		const view = render(<ImagePreviewModal images={[
			{ src: "/wide.png", name: "Wide", intrinsicSize: { width: 800, height: 600 } },
			{ src: "/panorama.png", name: "Panorama", intrinsicSize: { width: 1600, height: 800 } },
		]} onClose={() => { view.unmount(); }} />);
		const load = (name: string) => {
			const image = view.getByRole("img", { name });
			Object.defineProperty(image.parentElement, "getBoundingClientRect", {
				value: () => new DOMRect(0, 0, 400, 300),
			});
			fireEvent.load(image);
			return image;
		};
		const image = load("Wide");
		expect(view.getByRole("status").textContent).toBe("50%");
		const zoomOut = view.getByRole("button", { name: tNow("components.imageZoomOut") });
		expect(zoomOut.hasAttribute("disabled")).toBe(true);
		fireEvent.wheel(image, { deltaY: -Math.log(2) / 0.002, clientX: 240, clientY: 180 });
		expect(view.getByRole("status").textContent).toBe("100%");
		fireEvent.click(view.getByRole("button", { name: tNow("components.imageZoomIn") }));
		expect(view.getByRole("status").textContent).toBe("125%");
		fireEvent.click(view.getByRole("button", { name: tNow("components.imageActualSize") }));
		expect(view.getByRole("status").textContent).toBe("100%");
		fireEvent.click(zoomOut);
		expect(view.getByRole("status").textContent).toBe("80%");
		fireEvent.click(view.getByRole("button", { name: tNow("components.imageFit") }));
		expect(view.getByRole("status").textContent).toBe("50%");
		fireEvent.doubleClick(image, { clientX: 240, clientY: 180 });
		expect(view.getByRole("status").textContent).toBe("100%");
		fireEvent.click(view.getByRole("button", { name: tNow("components.jumpToImage", { index: 2 }) }));
		expect(view.getByRole("status").textContent).toBe("—");
		load("Panorama");
		expect(view.getByRole("status").textContent).toBe("25%");
		fireEvent.keyDown(window, { key: "ArrowLeft" });
		load("Wide");
		expect(view.getByRole("status").textContent).toBe("50%");
		fireEvent.keyDown(window, { key: "Escape" });
		expect(view.queryByRole("dialog")).toBeNull();
	});

	it("waits for an interactive Tauri thumbnail before rendering an image", () => {
		vi.mocked(isTauri).mockReturnValue(true);
		const view = render(<Markdown text="![p](/Users/me/pic.png)" />);
		expect(view.queryByRole("img")).toBeNull();
		expect(useImageThumbnail).toHaveBeenLastCalledWith("/Users/me/pic.png", 640);
		vi.mocked(useImageThumbnail).mockReturnValue("/cache/thumb.webp");
		view.rerender(<Markdown text="![p](/Users/me/pic.png)" streaming />);
		expect(view.getByRole("img").getAttribute("src")).toBe("/cache/thumb.webp");
	});

	it("shows a replacement thumbnail for the same relative image in a new directory", () => {
		vi.mocked(isTauri).mockReturnValue(true);
		vi.mocked(useImageThumbnail).mockReturnValue("/cache/old.png");
		const text = "![photo](photo.png)";
		const view = render(<Markdown text={text} cwd="/old" />);
		fireEvent.error(view.getByRole("img", { name: "photo" }));
		expect(view.queryByRole("img", { name: "photo" })).toBeNull();
		expect(view.getByText(tNow("components.imageLoadFailed"))).toBeTruthy();

		vi.mocked(useImageThumbnail).mockReturnValue("/cache/current.png");
		view.rerender(<Markdown text={text} cwd="/current" />);
		expect(view.getByRole("img", { name: "photo" }).getAttribute("src")).toBe("/cache/current.png");
	});

	it("renders export images synchronously even inside Tauri", () => {
		vi.mocked(isTauri).mockReturnValue(true);
		const out = renderToStaticMarkup(<Markdown text="![p](/Users/me/pic.png)" exportMode />);
		expect(out).toContain('src="/Users/me/pic.png"');
		expect(useImageThumbnail).toHaveBeenLastCalledWith(undefined, 640);
	});

	it("still renders a data: image", () => {
		const out = html("![p](data:image/png;base64,AAAA)");
		expect(out).toContain('src="data:image/png;base64,AAAA"');
	});
});

describe("Markdown display math", () => {
	const fraction = String.raw`\frac{\text{实际使用量}}{\frac{\text{可用余额}}{\text{总额度}}}`;

	it("shows a bare, tall Chinese fraction and lets the focused action copy its TeX", async () => {
		const text = `$$\n${fraction}\n$$`;
		await pendingMarkdownAssets(text);
		const view = render(<Markdown text={text} />);
		const visual = view.container.querySelector(".katex-display .katex-html");
		expect(visual?.textContent).toContain("实际使用量");
		expect(visual?.textContent).toContain("可用余额");
		expect(visual?.textContent).toContain("总额度");
		expect(view.queryByText("LaTeX")).toBeNull();

		const copy = view.getByRole("button", { name: tNow("components.copyLatex") });
		copy.focus();
		expect(document.activeElement).toBe(copy);
		fireEvent.click(copy);
		await view.findByRole("button", { name: tNow("common.copied") });
		expect(writeText).toHaveBeenCalledWith(fraction);
	});

	it("keeps inline math inline and omits the display copy action from image exports", async () => {
		const text = `行内 $x^2$ 保留。\n\n$$\n${fraction}\n$$`;
		await pendingMarkdownAssets(text);
		const view = render(<Markdown text={text} exportMode />);
		expect(view.container.querySelector("p > .katex")).not.toBeNull();
		expect(view.container.querySelector(".katex-display .katex")).not.toBeNull();
		expect(view.queryByRole("button", { name: tNow("components.copyLatex") })).toBeNull();
	});
});

describe("Markdown mermaid fences", () => {
	it("hands a closed mermaid fence to an interactive diagram and source switch", async () => {
		const view = render(<Markdown text={"```mermaid\ngraph TD\n  A-->B\n```"} />);
		await waitFor(() => expect(view.getByRole("img").getAttribute("src")).toContain("data:image/svg+xml"));
		const svg = view.getByRole("img").getAttribute("src");
		fireEvent.click(view.getByRole("button", { name: tNow("chat.mermaid.alt") }));
		expect(view.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe(svg);
		fireEvent.keyDown(window, { key: "Escape" });
		expect(view.queryByRole("dialog")).toBeNull();
		fireEvent.click(view.getByRole("button", { name: tNow("chat.mermaid.source") }));
		expect(view.container.querySelector("pre code")?.textContent).toContain("A-->B");
		expect(view.queryByRole("img")).toBeNull();
		fireEvent.click(view.getByRole("button", { name: tNow("chat.mermaid.diagram") }));
		expect(view.getByRole("img")).toBeTruthy();
	});
	it("keeps an unclosed fence a plain code block while streaming", () => {
		const out = renderToStaticMarkup(<Markdown text={"```mermaid\ngraph TD\n  A-->B"} streaming />);
		expect(out).not.toContain("<img");
		expect(out).toContain("A--&gt;B");
	});
	it("leaves mermaid as code in static image export", () => {
		const out = renderToStaticMarkup(<Markdown text={"```mermaid\ngraph TD\n  A-->B\n```"} exportMode />);
		expect(out).not.toContain("<img");
		expect(out).toContain("A--&gt;B");
	});
});

describe("splitHeadBlocks and rehypeHighlightLite integration", () => {
	it("splits stable top-level blocks while preserving fences, math, lists, and prefix invariance", () => {
		const b1 = "# Title\n\n";
		const b2 = "First paragraph.\n\n";
		const b3 = "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n";
		const b4 = "$$\nx = 1\n\ny = 2\n$$\n\n";
		const b5 = "- item 1\n\n- item 2\n\n";

		const step1 = splitHeadBlocks(b1 + b2);
		expect(step1).toEqual([b1, b2]);
		expect(step1.join("")).toBe(b1 + b2);

		const step2 = splitHeadBlocks(b1 + b2 + b3 + b4 + b5);
		expect(step2).toEqual([b1, b2, b3, b4, b5]);
		expect(step2[0]).toBe(step1[0]);
		expect(step2[1]).toBe(step1[1]);
		expect(step2.join("")).toBe(b1 + b2 + b3 + b4 + b5);
	});

	it("keeps heads containing reference definitions intact as one block", () => {
		const doc = "See [site][ref].\n\n[ref]: https://example.com\n\n";
		expect(splitHeadBlocks(doc)).toEqual([doc]);
	});

	it("highlights fenced code blocks via rehypeHighlightLite without lowlight/common", () => {
		const out = html("```ts\nexport function demo() { return 1; }\n```");
		expect(out).toContain("hljs-keyword");
		expect(out).toContain("hljs-title");
		expect(out).toContain("function_");
	});
});
