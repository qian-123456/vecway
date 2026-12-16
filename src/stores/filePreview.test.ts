// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as IpcModule from "../lib/ipc";

const h = vi.hoisted(() => ({
	validatePath: vi.fn(async (_path: string) => ({ exists: false, isDir: false, size: 0 })),
	listWorkspaceFiles: vi.fn(async (_root: string) => [] as string[]),
}));

vi.mock("../lib/ipc", async (original) => ({
	...(await original<typeof IpcModule>()),
	validatePath: h.validatePath,
	listWorkspaceFiles: h.listWorkspaceFiles,
}));

import { useUi } from "./ui";
import { useExplorer } from "./explorer";
import { locateFile, openFileLink, useFilePreview } from "./filePreview";
import { useToasts } from "../lib/toast";
import { tNow } from "./language";
describe("useFilePreview", () => {
	beforeEach(() => {
		localStorage.clear();
		useFilePreview.getState().pruneSessions(["preview-a", "preview-b", ""]);
		useUi.setState({ selectedSessionId: null, centerView: "home" });
		useFilePreview.setState({ tabs: [], activePath: null });
		useUi.setState({ rightTab: null, openRightTabs: [], rightOpen: true });
	});

	it("opens a file as a preview tab and reveals the right panel", () => {
		useFilePreview.getState().openFile("/a/AGENTS.md", { cwd: "/a" });
		const s = useFilePreview.getState();
		expect(s.tabs).toEqual([{ path: "/a/AGENTS.md", cwd: "/a", mode: "preview" }]);
		expect(s.activePath).toBe("/a/AGENTS.md");
		expect(useUi.getState().rightTab).toBe("files");
		expect(useUi.getState().openRightTabs).toContain("files");
		expect(useUi.getState().rightOpen).toBe(true);
	});

	it("reuses an open tab instead of duplicating it", () => {
		const store = useFilePreview.getState();
		store.openFile("/a/x.ts");
		store.openFile("/a/y.ts");
		store.openFile("/a/x.ts", { mode: "edit" });
		const s = useFilePreview.getState();
		expect(s.tabs.map((t) => t.path)).toEqual(["/a/x.ts", "/a/y.ts"]);
		expect(s.tabs[0].mode).toBe("edit");
		expect(s.activePath).toBe("/a/x.ts");
	});

	it("activates the neighbour after closing the active tab", () => {
		const store = useFilePreview.getState();
		store.openFile("/a/x.ts");
		store.openFile("/a/y.ts");
		store.openFile("/a/z.ts");
		store.setActive("/a/y.ts");
		store.closeFile("/a/y.ts");
		expect(useFilePreview.getState().tabs.map((t) => t.path)).toEqual(["/a/x.ts", "/a/z.ts"]);
		expect(useFilePreview.getState().activePath).toBe("/a/z.ts");
	});

	it("closes the right-panel tab group with the last file", () => {
		const store = useFilePreview.getState();
		store.openFile("/a/x.ts");
		store.closeFile("/a/x.ts");
		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(useFilePreview.getState().activePath).toBeNull();
		expect(useUi.getState().openRightTabs).not.toContain("files");
	});

	it("normalizes paths so one file never opens two tabs", () => {
		const store = useFilePreview.getState();
		store.openFile("/a//x.ts");
		store.openFile("/a/./x.ts");
		store.openFile("/a/x.ts/");
		const s = useFilePreview.getState();
		expect(s.tabs.map((t) => t.path)).toEqual(["/a/x.ts"]);
		expect(s.activePath).toBe("/a/x.ts");
	});

	it("does not show session A's files in session B", () => {
		useUi.getState().selectSession("preview-a");
		useFilePreview.getState().openFile("/a/x.ts");
		useUi.getState().selectSession("preview-b");
		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(useFilePreview.getState().activePath).toBeNull();
	});

	it("restores session tabs, their modes, and the active file when switching back", () => {
		useUi.getState().selectSession("preview-a");
		const store = useFilePreview.getState();
		store.openFile("/a/x.ts", { cwd: "/a" });
		store.openFile("/a/y.ts");
		store.setMode("/a/x.ts", "edit");
		store.setActive("/a/x.ts");
		const { tabs, activePath } = useFilePreview.getState();
		useUi.getState().selectSession("preview-b");
		store.openFile("/b/z.ts");
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().tabs).toEqual(tabs);
		expect(useFilePreview.getState().activePath).toBe(activePath);
	});

	it("closing a shared file path in session B does not affect session A", () => {
		useUi.getState().selectSession("preview-a");
		useFilePreview.getState().openFile("/shared/x.ts");
		useUi.getState().selectSession("preview-b");
		useFilePreview.getState().openFile("/shared/x.ts");
		useFilePreview.getState().closeFile("/shared/x.ts");
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().tabs.map((tab) => tab.path)).toEqual(["/shared/x.ts"]);
		expect(useFilePreview.getState().activePath).toBe("/shared/x.ts");
		useUi.getState().selectSession("preview-b");
		expect(useFilePreview.getState().tabs).toEqual([]);
	});

	it("hands placeholder files to a new session and clears the placeholder", () => {
		useUi.setState({ selectedSessionId: null, centerView: "session" });
		useFilePreview.getState().openFile("/draft/x.ts", { mode: "edit" });
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().tabs).toEqual([
			{ path: "/draft/x.ts", cwd: null, mode: "edit" },
		]);
		expect(useFilePreview.getState().activePath).toBe("/draft/x.ts");
		useUi.getState().selectSession(null);
		expect(useFilePreview.getState().tabs).toEqual([]);
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().activePath).toBe("/draft/x.ts");
	});

	it("does not overwrite an existing session with placeholder files", () => {
		useUi.getState().selectSession("preview-a");
		useFilePreview.getState().openFile("/a/x.ts");
		useUi.setState({ selectedSessionId: null, centerView: "session" });
		useFilePreview.getState().openFile("/draft/x.ts");
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().activePath).toBe("/a/x.ts");
		useUi.getState().selectSession(null);
		expect(useFilePreview.getState().activePath).toBe("/draft/x.ts");
	});

	it("prunes stored sessions without clearing the current surviving session", () => {
		useUi.getState().selectSession("preview-a");
		useFilePreview.getState().openFile("/a/x.ts");
		useUi.getState().selectSession("preview-b");
		useFilePreview.getState().openFile("/b/x.ts");
		useFilePreview.getState().pruneSessions(["preview-a"]);
		expect(useFilePreview.getState().activePath).toBe("/b/x.ts");
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(useFilePreview.getState().activePath).toBeNull();
	});

	it("prunes the selected session without restoring its files on a later switch", () => {
		useUi.getState().selectSession("preview-a");
		useFilePreview.getState().openFile("/a/x.ts");
		useFilePreview.getState().pruneSessions(["preview-a"]);
		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(useFilePreview.getState().activePath).toBeNull();
		useUi.getState().selectSession("preview-b");
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().tabs).toEqual([]);
	});

	it("uses directly reset state instead of stale stored tabs", () => {
		useUi.getState().selectSession("preview-a");
		useFilePreview.getState().openFile("/a/stale.ts");
		useFilePreview.setState({ tabs: [], activePath: null });
		useFilePreview.getState().openFile("/a/current.ts");
		expect(useFilePreview.getState().tabs.map((tab) => tab.path)).toEqual(["/a/current.ts"]);
		useFilePreview.setState({ tabs: [], activePath: null });
		useFilePreview.getState().closeFile("/a/current.ts");
		useUi.getState().selectSession("preview-b");
		useUi.getState().selectSession("preview-a");
		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(useFilePreview.getState().activePath).toBeNull();
	});
});

describe("openFileLink directory routing and security guard", () => {
	beforeEach(() => {
		localStorage.clear();
		vi.clearAllMocks();
		useFilePreview.setState({ tabs: [], activePath: null });
		useExplorer.setState({
			workspaceId: null,
			customRootPath: null,
			pendingRevealPath: null,
			revealNonce: 0,
		});
		useUi.setState({ rightTab: null, openRightTabs: [], rightOpen: false });
		useToasts.setState({ items: [] });
	});

	it("routes workspace-relative and home directory links to File Explorer", async () => {
		const dirs: Record<string, true> = {
			"/project/.cache": true,
			"/project/docs/statecharts": true,
			"/Users/me/.omp/agent/managed-skills": true,
		};
		h.validatePath.mockImplementation(async (p: string) => ({
			exists: Boolean(dirs[p]),
			isDir: Boolean(dirs[p]),
			size: 0,
		}));

		await openFileLink(".cache/", { cwd: "/project", home: "/Users/me" });
		expect(useExplorer.getState().pendingRevealPath).toBe("/project/.cache");
		expect(useExplorer.getState().revealNonce).toBe(1);
		expect(useUi.getState().rightTab).toBe("explorer");
		expect(useUi.getState().rightOpen).toBe(true);
		expect(useFilePreview.getState().tabs).toEqual([]);

		await openFileLink("docs/statecharts/", { cwd: "/project", home: "/Users/me" });
		expect(useExplorer.getState().pendingRevealPath).toBe("/project/docs/statecharts");
		expect(useExplorer.getState().revealNonce).toBe(2);

		await openFileLink("~/.omp/agent/managed-skills/", { cwd: "/project", home: "/Users/me" });
		expect(useExplorer.getState().pendingRevealPath).toBe("/Users/me/.omp/agent/managed-skills");
		expect(useExplorer.getState().revealNonce).toBe(3);
		expect(useToasts.getState().items).toEqual([]);
	});

	it("still blocks binary and non-previewable files (.app, .command, .bin)", async () => {
		h.validatePath.mockImplementation(async (p: string) => ({
			exists: true,
			isDir: p.endsWith(".app"),
			size: p.endsWith(".app") ? 0 : 100,
		}));

		for (const blocked of [
			"/Applications/Evil.app",
			"/Users/me/run.command",
			"/project/tool.bin",
		]) {
			await openFileLink(blocked, { cwd: "/project", home: "/Users/me" });
		}

		expect(useFilePreview.getState().tabs).toEqual([]);
		expect(useExplorer.getState().pendingRevealPath).toBeNull();
		expect(useUi.getState().rightTab).toBeNull();
		const toasts = useToasts.getState().items;
		expect(toasts).toHaveLength(3);
		expect(toasts[0]).toMatchObject({
			kind: "error",
			text: tNow("shell.blockedPreviewNonTextOrImage", { name: "Evil.app" }),
		});
		expect(toasts[1]).toMatchObject({
			kind: "error",
			text: tNow("shell.blockedPreviewNonTextOrImage", { name: "run.command" }),
		});
		expect(toasts[2]).toMatchObject({
			kind: "error",
			text: tNow("shell.blockedPreviewNonTextOrImage", { name: "tool.bin" }),
		});
	});

	it("keeps a missing recording address copyable without offering external actions", async () => {
		h.validatePath.mockResolvedValue({ exists: false, isDir: false, size: 0 });
		const path = "/tmp/expired.mp4";
		expect(await locateFile(path, {}, true)).toMatchObject({ path, found: false });
	});

	it("opens extensionless image blobs when validatePath detects image magic bytes", async () => {
		h.validatePath.mockImplementation(async () => ({
			exists: true,
			isDir: false,
			size: 54100,
			isImage: true,
		}));
		await openFileLink("/Users/me/.omp/cache/362de34b6d6060e375bdab3063dde0c6");
		expect(useFilePreview.getState().tabs).toEqual([
			{
				path: "/Users/me/.omp/cache/362de34b6d6060e375bdab3063dde0c6",
				cwd: null,
				mode: "preview",
				isImage: true,
			},
		]);
		expect(useToasts.getState().items).toEqual([]);
	});

	it("caps per-session file preview tab snapshots with LRU eviction", () => {
		for (let i = 0; i < 40; i++) {
			useUi.setState({ selectedSessionId: `fp-sess-${i}` });
			useFilePreview.getState().openFile(`/tmp/file-${i}.md`);
		}
		useUi.setState({ selectedSessionId: "fp-sess-39" });
		expect(useFilePreview.getState().tabs.map((t) => t.path)).toEqual(["/tmp/file-39.md"]);
		useUi.setState({ selectedSessionId: "fp-sess-0" });
		expect(useFilePreview.getState().tabs).toEqual([]);
	});
});
