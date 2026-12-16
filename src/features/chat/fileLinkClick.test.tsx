// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";

vi.mock("@tauri-apps/plugin-opener", () => ({
	openPath: vi.fn(),
	openUrl: vi.fn(),
	revealItemInDir: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => s, isTauri: () => false }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/Users/me" }));
const FILES = new Set([
	"/Users/me/omp-workspace/AGENTS.md",
	"/Users/me/.omp/agent/AGENTS.md",
	"/repo/src/a.ts",
	"/repo/clip.mp4",
	"/repo/résumé final.pdf",
	"/repo/backup.zip",
	"/repo/untrusted.app",
	"/Users/me/CodingWiki/wiki/rules.md",
	"/Users/me/CodingWiki/wiki/指南.md",
	"/Users/me/projects/omp-workspace/AGENTS.md",
	"/Users/me/Evil.app/Contents/MacOS/Evil",
	"/Users/me/.omp/agent/sessions/proj/sess-1/local/composer-bottombar-alignment-plan.md",
	"/Users/me/.omp/agent/sessions/proj/sess-1/local/my-plan.md",
	"/tmp/alt-plan-dir/approved-plan.md",
]);
vi.mock("../../lib/toast", () => ({
	toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("../../lib/ipc", () => ({
	openLinkFile: vi.fn(),
	validatePath: async (path: string) => ({
		exists: FILES.has(path),
		isDir: false,
		size: 10,
	}),
	// The backend returns paths relative to the root.
	listWorkspaceFiles: async (root: string) =>
		[...FILES]
			.filter((f) => f.startsWith(`${root}/`))
			.map((f) => f.slice(root.length + 1)),
}));
vi.mock("../../lib/dialogs", async (importOriginal) => ({
	...(await importOriginal<typeof Dialogs>()),
	copyText: vi.fn(),
}));

import { Markdown } from "../../components/Markdown";
import { openFileLink, useFilePreview } from "../../stores/filePreview";
import { useUi } from "../../stores/ui";
import { emptySessionLive, useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import type { SessionMeta } from "../../lib/contracts";
import { copyText } from "../../lib/dialogs";
import type * as Dialogs from "../../lib/dialogs";
import { openLinkFile } from "../../lib/ipc";
import { useComposer } from "../../stores/composer";
import { tNow } from "../../stores/language";

const sessionMeta = (id: string, file: string): SessionMeta => ({
	id, tool: "omp", file, cwd: "/repo", title: "", label: "",
	createdAt: "", updatedAt: "", parentId: null, forkDepth: 0, status: "idle", unread: false,
	pending: null, live: false, externalPid: null, pinned: false, archived: false, workspaceId: null,
	repoRoot: null, git: null, result: null, lastAssistant: null, model: null, attention: null,
	mode: "code", groupId: null,
});
describe("Markdown file links", () => {
	beforeEach(() => {
		localStorage.clear();
		useFilePreview.setState({ tabs: [], activePath: null });
		useUi.setState({ selectedSessionId: null, rightTab: null, openRightTabs: [], rightOpen: false });
		useSessions.setState({ sessions: {} });
		useLive.setState({ sessions: {} });
	});

	afterEach(cleanup);

	it("opens an absolute path in the right-panel preview", async () => {
		const { container } = render(
			<Markdown text={"读取 /Users/me/CodingWiki/wiki/rules.md 后回复。"} />,
		);
		const link = container.querySelector<HTMLAnchorElement>(
			'a[href="/Users/me/CodingWiki/wiki/rules.md"]',
		);
		expect(link).not.toBeNull();
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/CodingWiki/wiki/rules.md",
			);
		});
		expect(useFilePreview.getState().tabs[0]?.mode).toBe("preview");
		expect(useUi.getState().rightTab).toBe("files");
		expect(useUi.getState().rightOpen).toBe(true);
	});

	it.each([
		"[source](file:///repo/src/a.ts)",
		"[source](src/a.ts)",
	])("opens an explicit Markdown file link through the preview handler: %s", async (text) => {
		const view = render(<Markdown text={text} cwd="/repo" />);
		fireEvent.click(view.getByRole("link", { name: "source" }));
		await waitFor(() => expect(useFilePreview.getState().activePath).toBe("/repo/src/a.ts"));
		expect(useUi.getState().rightTab).toBe("files");
		expect(openPath).not.toHaveBeenCalled();
		expect(openUrl).not.toHaveBeenCalled();
	});
	it("opens a percent-encoded Chinese Markdown link as the real file path", async () => {
		const { container } = render(
			<Markdown text="[指南](/Users/me/CodingWiki/wiki/%E6%8C%87%E5%8D%97.md)" />,
		);
		const link = container.querySelector<HTMLAnchorElement>(
			'a[href="/Users/me/CodingWiki/wiki/%E6%8C%87%E5%8D%97.md"]',
		);
		expect(link).not.toBeNull();
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/CodingWiki/wiki/指南.md",
			);
		});
	});

	it("finds a relative path under home when the cwd has no such file", async () => {
		const { container } = render(
			<Markdown text={"压缩 `omp-workspace/AGENTS.md` 即可"} cwd="/repo" />,
		);
		const link = container.querySelector<HTMLAnchorElement>(
			'a[href="omp-workspace/AGENTS.md"]',
		);
		expect(link).not.toBeNull();
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/omp-workspace/AGENTS.md",
			);
		});
	});

	it("falls back to a home/workspace search for a deeper relative path", async () => {
		const { container } = render(
			<Markdown text={"见 `wiki/rules.md`"} cwd="/repo" />,
		);
		const link = container.querySelector<HTMLAnchorElement>('a[href="wiki/rules.md"]');
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/CodingWiki/wiki/rules.md",
			);
		});
	});

	it("resolves a repo-prefixed path through a cwd ancestor", async () => {
		const { container } = render(
			<Markdown
				text={"压缩 `omp-workspace/AGENTS.md`"}
				cwd="/Users/me/projects/omp-workspace/.worktrees/fix"
			/>,
		);
		const link = container.querySelector<HTMLAnchorElement>(
			'a[href="omp-workspace/AGENTS.md"]',
		);
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/projects/omp-workspace/AGENTS.md",
			);
		});
	});

	it("does not open a tab for a file that cannot be found", async () => {
		const { container } = render(<Markdown text={"`ghost/missing.md`"} cwd="/repo" />);
		const link = container.querySelector<HTMLAnchorElement>('a[href="ghost/missing.md"]');
		fireEvent.click(link!);
		await new Promise((r) => setTimeout(r, 30));
		expect(useFilePreview.getState().tabs).toEqual([]);
	});

	it("opens a `~/…` code span as a preview tab", async () => {
		const { container } = render(<Markdown text={"`~/.omp/agent/AGENTS.md`"} />);
		const link = container.querySelector<HTMLAnchorElement>(
			'a[href="~/.omp/agent/AGENTS.md"]',
		);
		expect(link).not.toBeNull();
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/.omp/agent/AGENTS.md",
			);
		});
	});

	it("falls back to the session local/ directory when an absolute plan link points to a missing external path", async () => {
		useSessions.setState({
			sessions: {
				"sess-1": sessionMeta("sess-1", "/Users/me/.omp/agent/sessions/proj/sess-1.jsonl"),
			},
		});
		const view = render(
			<Markdown
				sessionId="sess-1"
				text="[composer-bottombar-alignment-plan.md](file:///Users/me/.local/state/magpie-agy-bridge/agy-home/antigravity-cli/brain/123/composer-bottombar-alignment-plan.md)"
			/>,
		);
		fireEvent.click(view.getByRole("link", { name: "composer-bottombar-alignment-plan.md" }));
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/.omp/agent/sessions/proj/sess-1/local/composer-bottombar-alignment-plan.md",
			);
		});
	});

	it("falls back to live planFile when an absolute link basename matches the session plan", async () => {
		useLive.setState({
			sessions: {
				"sess-1": {
					...emptySessionLive(),
					plan: {
						enabled: true, phase: "review", planFile: "/tmp/alt-plan-dir/approved-plan.md",
						planUrl: "local://approved-plan.md", title: "Approved", content: "# Plan",
						prevContent: null, version: 1, planModel: null, tiers: [], defaultRole: "default",
						contextPercent: null, keepDisabled: false,
					},
				},
			},
		});
		const view = render(
			<Markdown
				sessionId="sess-1"
				text="[approved-plan.md](file:///nonexistent/bridge/approved-plan.md)"
			/>,
		);
		fireEvent.click(view.getByRole("link", { name: "approved-plan.md" }));
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe("/tmp/alt-plan-dir/approved-plan.md");
		});
	});

	it.each([
		"[my-plan.md](local://my-plan.md)",
		"`local://my-plan.md`",
	])("resolves %s against the session local/ artifacts directory", async (text) => {
		useSessions.setState({
			sessions: {
				"sess-1": sessionMeta("sess-1", "/Users/me/.omp/agent/sessions/proj/sess-1.jsonl"),
			},
		});
		const { container } = render(<Markdown sessionId="sess-1" text={text} />);
		const link = container.querySelector<HTMLAnchorElement>("a");
		expect(link).not.toBeNull();
		fireEvent.click(link!);
		await waitFor(() => {
			expect(useFilePreview.getState().tabs[0]?.path).toBe(
				"/Users/me/.omp/agent/sessions/proj/sess-1/local/my-plan.md",
			);
		});
		expect(openUrl).not.toHaveBeenCalled();
	});
});

describe("file links never execute anything", () => {
	beforeEach(() => {
		localStorage.clear();
		useFilePreview.setState({ tabs: [], activePath: null });
		useUi.setState({ rightTab: null, openRightTabs: [], rightOpen: false });
	});

	afterEach(cleanup);

	it("does not link an executable path in prose or code", () => {
		const { container } = render(
			<Markdown text={"运行 /Users/me/Evil.app 或 `/Users/me/Evil.app` 再说"} />,
		);
		expect(container.querySelectorAll("a")).toHaveLength(0);
		expect(container.textContent).toContain("/Users/me/Evil.app");
	});

	it("refuses an existing non-previewable file without calling the system opener", async () => {
		await openFileLink("/Users/me/Evil.app/Contents/MacOS/Evil");
		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(openPath).not.toHaveBeenCalled();
	});

	it("opens text files as a preview tab and still never calls the system opener", async () => {
		await openFileLink("/Users/me/CodingWiki/wiki/rules.md");
		expect(useFilePreview.getState().tabs[0]?.path).toBe(
			"/Users/me/CodingWiki/wiki/rules.md",
		);
		expect(openPath).not.toHaveBeenCalled();
	});
});

describe("desktop chat link actions", () => {
	beforeEach(() => {
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		vi.clearAllMocks();
		useFilePreview.setState({ tabs: [], activePath: null });
	});
	afterEach(cleanup);
	afterEach(() => { vi.unstubAllGlobals(); });

	it("preserves resolved, relative, and line-qualified paths for an auto-linked code span", async () => {
		const view = render(<Markdown text="`src/a.ts:27:4`" cwd="/repo" sessionId="menu-session" />);
		const link = view.getByRole("link", { name: "src/a.ts:27:4" });
		for (const [key, value] of [
			["components.linkMenu.copyPath", "/repo/src/a.ts"],
			["explorer.copyRelativePath", "src/a.ts"],
			["components.linkMenu.copyLinePath", "/repo/src/a.ts:27:4"],
		]) {
			fireEvent.contextMenu(link);
			await view.findByText("/repo/src/a.ts:27:4");
			fireEvent.click(view.getByRole("menuitem", { name: tNow(key) }));
			expect(copyText).toHaveBeenLastCalledWith(value);
		}
		fireEvent.contextMenu(link);
		fireEvent.click(await view.findByRole("menuitem", { name: tNow("components.linkMenu.openEditor") }));
		expect(openLinkFile).toHaveBeenCalledWith("/repo/src/a.ts", "editor");
	});

	it("uses in-app preview for video and available Finder/player actions for its resolved file", async () => {
		const view = render(<Markdown text="[Watch](clip.mp4)" cwd="/repo" sessionId="menu-session" />);
		const link = view.getByRole("link", { name: "Watch" });
		fireEvent.contextMenu(link);
		fireEvent.click(await view.findByRole("menuitem", { name: tNow("components.linkMenu.reveal") }));
		expect(revealItemInDir).toHaveBeenCalledWith("/repo/clip.mp4");
		fireEvent.contextMenu(link);
		fireEvent.click(await view.findByRole("menuitem", { name: tNow("components.linkMenu.openPlayer") }));
		expect(openLinkFile).toHaveBeenCalledWith("/repo/clip.mp4", "video");
		fireEvent.contextMenu(link);
		fireEvent.click(view.getByRole("menuitem", { name: tNow("components.linkMenu.preview") }));
		await waitFor(() => expect(useFilePreview.getState().activePath).toBe("/repo/clip.mp4"));
	});

	it.each([
		["r%C3%A9sum%C3%A9%20final.pdf", "/repo/résumé final.pdf"],
		["backup.zip", "/repo/backup.zip"],
	])("opens %s as a document rather than offering a text preview", async (href, path) => {
		const view = render(<Markdown text={`[Download](${href})`} cwd="/repo" chatLinks />);
		fireEvent.contextMenu(view.getByRole("link"));
		const open = await view.findByRole("menuitem", { name: tNow("components.linkMenu.openDocument") });
		expect(view.queryByRole("menuitem", { name: tNow("components.linkMenu.preview") })).toBeNull();
		expect(view.queryByRole("menuitem", { name: tNow("components.linkMenu.reference") })).toBeNull();
		fireEvent.click(open);
		expect(openLinkFile).toHaveBeenCalledWith(path, "document");
	});

	it("never launches an executable or offers Finder for a missing local target", async () => {
		const view = render(<Markdown text="[App](/repo/untrusted.app) [Missing PDF](/repo/missing.pdf)" cwd="/repo" sessionId="menu-session" />);
		fireEvent.contextMenu(view.getByRole("link", { name: "App" }));
		await view.findByRole("menuitem", { name: tNow("components.linkMenu.reveal") });
		for (const key of ["openDocument", "openPlayer", "openEditor"]) {
			expect(view.queryByRole("menuitem", { name: tNow(`components.linkMenu.${key}`) })).toBeNull();
		}
		fireEvent.contextMenu(view.getByRole("link", { name: "Missing PDF" }));
		const copy = view.getByRole("menuitem", { name: tNow("components.linkMenu.copyPath") });
		await waitFor(() => expect(copy).toHaveProperty("disabled", false));
		expect(view.queryByRole("menuitem", { name: tNow("components.linkMenu.reveal") })).toBeNull();
		fireEvent.click(copy);
		expect(copyText).toHaveBeenCalledWith("/repo/missing.pdf");
		expect(openLinkFile).not.toHaveBeenCalled();
	});

	it("copies rendered link text and references Markdown that preserves brackets and parentheses", () => {
		const sessionId = "menu-reference-session";
		const text = "[**Build \\[A\\]**](<https://example.com/build_(A)>)";
		const view = render(<Markdown text={text} sessionId={sessionId} />);
		const link = view.getByRole("link", { name: "Build [A]" });
		const markdown = "[Build \\[A\\]](<https://example.com/build_(A)>)";
		for (const [key, value] of [["copyAddress", "https://example.com/build_(A)"], ["copyLabel", "Build [A]"], ["copyMarkdown", markdown]]) {
			fireEvent.contextMenu(link);
			fireEvent.click(view.getByRole("menuitem", { name: tNow(`components.linkMenu.${key}`) }));
			expect(copyText).toHaveBeenLastCalledWith(value);
		}
		useComposer.getState().setDraft(sessionId, "Existing draft");
		fireEvent.contextMenu(link);
		fireEvent.click(view.getByRole("menuitem", { name: tNow("components.linkMenu.reference") }));
		expect(useComposer.getState().drafts[sessionId]).toBe(`Existing draft\n${markdown}\n`);
		useComposer.getState().setDraft(sessionId, "");
	});
});
