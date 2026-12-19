// @vitest-environment jsdom
/**
 * Composer attachment bookkeeping against the real <Composer/> in jsdom:
 * token deletion, slash sends, failed-send restore and the @ file menu.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as IpcModule from "../../lib/ipc";
import type * as EventsModule from "../../lib/events";
import type { CameraPhoto } from "../../lib/mobileCameraTypes";
import { emptySessionLive, useLive } from "../../stores/live";
import { useComposer } from "../../stores/composer";
import { useSessions } from "../../stores/sessions";
import { useHeldQueue } from "./heldQueue";
import { restoreQueuedMessageToComposer } from "./restoreQueuedMessage";
import { rpcEnsureLive } from "../../lib/ipc";
import { rejectResume, RESUME_MISSING_MODEL_MODAL } from "../../lib/ensureLive";
import { useUi } from "../../stores/ui";
import { Composer } from "./Composer";
import * as slashExecutors from "./slash/executors";
import type { AttachedIdeaItem, BacklogItem } from "../../lib/contracts";
import { tNow } from "../../stores/language";
import { fillIdeasIntoComposer } from "../backlog/fillComposer";
import { docToStored, reconcileDoc, storedToDoc } from "../backlog/ideaTokens";
import { useSettings } from "../settings/store";
import { usePendingSession } from "../sessions/pendingSession";
import { transferDraft } from "../sessions/draftSession";
import { openForkDraft } from "../sessions/forkDraft";

const SESSION = "s1";

const h = vi.hoisted(() => ({
	forkSession: vi.fn(),
	rpcSend: vi.fn(async (_sessionId: string, _command: unknown, _ideaIds?: readonly string[]) => ({}) as Record<string, unknown>),
	imageContentsFromPaths: vi.fn(async (paths: string[]) =>
		paths.map(() => ({ type: "image" as const, data: "AAAA", mimeType: "image/png" })),
	),
	listWorkspaceFiles: vi.fn(async (_cwd: string) => [] as string[]),
	cameraPhoto: null as null | ((photo: CameraPhoto, isCurrent: () => boolean) => Promise<boolean>),
}));

vi.mock("../../lib/ipc", async (importOriginal) => {
	const orig = await importOriginal<typeof IpcModule>();
	return {
		...orig,
		rpcSend: h.rpcSend,
		forkSession: h.forkSession,
		rpcStart: vi.fn(async () => ({ sessionId: "replacement", cwd: "/work" })),
		gitBadge: async () => null,
		gitRepoRoot: async () => null,
		imageContentsFromPaths: h.imageContentsFromPaths,
		rpcEnsureLive: vi.fn(async () => ({ sessionId: SESSION })),
		sessionUsage: vi.fn(async () => ({ available: false, tokens: 0 })),
		sessionSnapshot: vi.fn(async () => ({})),
		listWorkspaceFiles: h.listWorkspaceFiles,
		listModels: vi.fn(async () => ({ models: [], source: "cli", completeness: "unverified" })),
		listSessions: vi.fn(async () => []),
		skillsList: vi.fn(async () => ({ skills: [], extensions: [] })),
		listWorkspaces: vi.fn(async () => []),
		getSettings: vi.fn(async () => null),
		privacyList: vi.fn(async () => ({ entries: [], nativeStatus: "missing", nativeError: null })),
		privacySessionEntryIds: vi.fn(async () => []),
		mcpConfigList: vi.fn(async () => ({ servers: [] })),
		pluginsList: vi.fn(async () => ({ roots: [], plugins: [] })),
	};
});

vi.mock("@tauri-apps/api/webview", () => ({
	getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock("../../lib/events", async (importOriginal) => {
	const orig = await importOriginal<typeof EventsModule>();
	return { ...orig, onPrivacyChanged: async () => () => {} };
});
vi.mock("../../stores/modelCatalog", () => ({
	useModelOptions: () => null,
	useModelCatalog: Object.assign(vi.fn(() => null), {
		getState: () => ({ models: [], refresh: () => Promise.resolve() }),
	}),
}));
vi.mock("../../components/ModelSelect", () => ({
	ModelMenuContent: ({ onSelect }: { onSelect: (key: string) => void }) => (
		<div data-testid="model-menu"><button onClick={() => onSelect("available/model")}>available/model</button></div>
	),
}));
vi.mock("../../components/PhoneCameraDialog", () => ({
	PhoneCameraDialog: ({ onPhoto }: { onPhoto: typeof h.cameraPhoto }) => {
		h.cameraPhoto = onPhoto;
		return <div data-testid="phone-camera" />;
	},
}));

beforeAll(() => {
	class RO {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", RO);
	Element.prototype.scrollIntoView = () => {};
	Object.assign(window, { __TAURI_INTERNALS__: { convertFileSrc: (p: string) => `asset://${p}` } });
});

beforeEach(() => {
	localStorage.clear();
	h.rpcSend.mockReset();
	h.rpcSend.mockResolvedValue({});
	h.imageContentsFromPaths.mockReset();
	h.imageContentsFromPaths.mockImplementation(async (paths) =>
		paths.map(() => ({ type: "image" as const, data: "AAAA", mimeType: "image/png" })),
	);
	h.listWorkspaceFiles.mockReset();
	h.listWorkspaceFiles.mockResolvedValue([]);
	useComposer.setState({ drafts: {}, draftIdeas: {}, annotations: {}, images: {}, files: {}, attachedIdeas: {}, collapsed: {}, history: [] });
	useHeldQueue.setState({ queues: {}, dismissed: {} });
	useLive.setState({
		sessions: { [SESSION]: { ...emptySessionLive(), alive: true, state: {}, commands: [] } },
	});
	useSessions.setState({
		sessions: { [SESSION]: { id: SESSION, cwd: "/work" } } as never,
	});
	render(<Composer sessionId={SESSION} />);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});
const cameraPhoto: CameraPhoto = { id: "phone-1", path: "/images/phone.jpg", name: "phone.jpg", width: 20, height: 20, state: "received" };

describe("phone camera attachments", () => {
	it("adds a phone image alongside existing images without sending, then sends it manually", async () => {
		const originalImage = globalThis.Image;
		class LoadedImage {
			naturalWidth = 20;
			naturalHeight = 20;
			onload: (() => void) | null = null;
			set src(_value: string) { queueMicrotask(() => this.onload?.()); }
		}
		vi.stubGlobal("Image", LoadedImage);
		try {
			act(() => {
				useComposer.getState().setImages(SESSION, [img("existing", "/existing.png")]);
				useComposer.getState().setDraft(SESSION, "🖼️#1 ");
			});
			ta().setSelectionRange(ta().value.length, ta().value.length);
			fireEvent.click(screen.getByRole("button", { name: /添加/ }));
			fireEvent.click(screen.getByText("手机拍照"));
			await act(async () => { expect(await h.cameraPhoto!(cameraPhoto, () => true)).toBe(true); });
			expect(useComposer.getState().images[SESSION].map((image) => image.path)).toEqual(["/existing.png", cameraPhoto.path]);
			expect(draft()).toContain("🖼️#2");
			expect(prompts()).toHaveLength(0);
			fireEvent.keyDown(ta(), { key: "Enter" });
			await waitFor(() => expect(prompts()).toHaveLength(1));
			const command = h.rpcSend.mock.calls.map(([, value]) => value).find((value) => value !== null && typeof value === "object" && "type" in value && value.type === "prompt");
			expect(command && typeof command === "object" && "images" in command ? command.images : null).toHaveLength(2);
		} finally {
			vi.stubGlobal("Image", originalImage);
		}
	});

	it("discards a photo when its owner changes during dimension loading", async () => {
		const originalImage = globalThis.Image;
		let finish: (() => void) | null = null;
		class PendingImage {
			naturalWidth = 20;
			naturalHeight = 20;
			onload: (() => void) | null = null;
			set src(_value: string) { finish = () => this.onload?.(); }
		}
		vi.stubGlobal("Image", PendingImage);
		try {
			fireEvent.click(screen.getByRole("button", { name: /添加/ }));
			fireEvent.click(screen.getByText("手机拍照"));
			let current = true;
			const result = h.cameraPhoto!(cameraPhoto, () => current);
			current = false;
			await act(async () => { finish!(); expect(await result).toBe(false); });
			expect(useComposer.getState().images[SESSION] ?? []).toHaveLength(0);
		} finally {
			vi.stubGlobal("Image", originalImage);
		}
	});
});

const ta = (sessionId = SESSION): HTMLTextAreaElement => {
	const el = document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${sessionId}"]`);
	if (!el) throw new Error("composer textarea not rendered");
	return el;
};
const draft = () => useComposer.getState().drafts[SESSION] ?? "";
const prompts = () =>
	h.rpcSend.mock.calls
		.map(([, command]) => command as Record<string, unknown>)
		.filter((c) => c.type === "prompt")
		.map((c) => String(c.message));

const img = (id: string, path: string) => ({ id, path });
const file = (id: string, path: string) => ({ id, path, name: path.split("/").pop() ?? path });

interface TestImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

// ES2021 does not provide Promise.withResolvers.
const deferred = <T,>() => {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
};

function nativeTextEdit(start: number, end: number, insert: string, inputType = "insertText", isComposing = false) {
	const textarea = ta();
	const next = textarea.value.slice(0, start) + insert + textarea.value.slice(end);
	const caret = start + insert.length;
	textarea.setSelectionRange(start, end);
	fireEvent(textarea, new InputEvent("beforeinput", { bubbles: true, inputType, data: insert, isComposing }));
	fireEvent.input(textarea, { target: { value: next, selectionStart: caret, selectionEnd: caret }, inputType, data: insert, isComposing });
}

describe("native textarea idea edit provenance", () => {
	const original = "Fix billing timeout";
	const seedIdea = () => act(() => {
		useComposer.getState().setDraft(SESSION, original, [{ id: "billing", start: 0, end: original.length }]);
	});

	it.each(["insertText", "insertFromPaste", "insertReplacementText"])("drops a completely replaced idea on %s despite its shared prefix", (inputType) => {
		seedIdea();
		nativeTextEdit(0, original.length, "Fix login colors", inputType);
		expect(draft()).toBe("Fix login colors");
		expect(useComposer.getState().draftIdeas[SESSION]).toBeUndefined();
	});

	it("removes a fully selected idea when its replacement text is identical", () => {
		seedIdea();
		nativeTextEdit(0, original.length, original);
		expect(useComposer.getState().draftIdeas[SESSION]).toBeUndefined();
	});

	it.each(["deleteByCut", "deleteContentBackward"])("drops an entirely selected idea on %s", (inputType) => {
		seedIdea();
		nativeTextEdit(0, original.length, "", inputType);
		expect(draft()).toBe("");
		expect(useComposer.getState().draftIdeas[SESSION]).toBeUndefined();
	});

	it("uses paste selection when the engine does not emit beforeinput", async () => {
		seedIdea();
		ta().setSelectionRange(0, original.length);
		fireEvent.paste(ta(), { clipboardData: { items: [], types: ["text/plain"], getData: () => "Fix login colors" } });
		fireEvent.input(ta(), { target: { value: "Fix login colors", selectionStart: 16, selectionEnd: 16 }, inputType: "insertFromPaste" });
		expect(useComposer.getState().draftIdeas[SESSION]).toBeUndefined();
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		const call = h.rpcSend.mock.calls.find(([, command]) => command !== null && typeof command === "object" && "type" in command && command.type === "prompt");
		expect(call?.[2] ?? []).toEqual([]);
	});

	it("preserves partial selection replacements, including an idea boundary", () => {
		seedIdea();
		nativeTextEdit(0, 3, "Repair");
		expect(useComposer.getState().draftIdeas[SESSION]).toEqual([{ id: "billing", start: 0, end: 22 }]);
		nativeTextEdit(7, 14, "invoice");
		expect(draft()).toBe("Repair invoice timeout");
		expect(useComposer.getState().draftIdeas[SESSION]).toEqual([{ id: "billing", start: 0, end: 22 }]);
	});

	it("keeps composition edits inside an idea but drops a fully overwritten idea", () => {
		seedIdea();
		ta().setSelectionRange(4, 11);
		fireEvent.compositionStart(ta());
		nativeTextEdit(4, 11, "账", "insertCompositionText", true);
		// Some engines omit beforeinput for later preedit replacements.
		fireEvent.input(ta(), { target: { value: "Fix 账单 timeout", selectionStart: 6, selectionEnd: 6 }, inputType: "insertCompositionText", data: "账单", isComposing: true });
		fireEvent.compositionEnd(ta(), { data: "账单" });
		expect(useComposer.getState().draftIdeas[SESSION]).toEqual([{ id: "billing", start: 0, end: 14 }]);
		ta().setSelectionRange(0, draft().length);
		fireEvent.compositionStart(ta());
		nativeTextEdit(0, draft().length, "Fix 登录 colors", "insertCompositionText", true);
		fireEvent.compositionEnd(ta());
		expect(useComposer.getState().draftIdeas[SESSION]).toBeUndefined();
	});

	it("uses the browser deletion range in repeated text instead of matching a suffix", () => {
		act(() => useComposer.getState().setDraft(SESSION, "aaaa", [
			{ id: "first", start: 0, end: 2 }, { id: "second", start: 2, end: 4 },
		]));
		ta().setSelectionRange(2, 2);
		fireEvent(ta(), new InputEvent("beforeinput", { bubbles: true, inputType: "deleteWordBackward" }));
		fireEvent.input(ta(), { target: { value: "aa", selectionStart: 0, selectionEnd: 0 }, inputType: "deleteWordBackward" });
		expect(useComposer.getState().draftIdeas[SESSION]).toEqual([{ id: "second", start: 0, end: 2 }]);
	});

	it("restores only the original idea association through native undo/redo", () => {
		seedIdea();
		nativeTextEdit(0, original.length, "Fix login colors");
		fireEvent.input(ta(), { target: { value: original }, inputType: "historyUndo" });
		expect(useComposer.getState().draftIdeas[SESSION]).toEqual([{ id: "billing", start: 0, end: original.length }]);
		fireEvent.input(ta(), { target: { value: "Fix login colors" }, inputType: "historyRedo" });
		expect(useComposer.getState().draftIdeas[SESSION]).toBeUndefined();
	});

	it("keeps remaining idea ranges when attachment compaction changes token widths", () => {
		const text = "🖼️#1\n🖼️#10 Fix billing timeout\nFix login colors";
		const second = text.indexOf("Fix login");
		act(() => {
			useComposer.getState().setImages(SESSION, Array.from({ length: 10 }, (_, i) => img(String(i), `/${i}.png`)));
			useComposer.getState().setDraft(SESSION, text, [
				{ id: "billing", start: 6, end: second - 1 },
				{ id: "login", start: second, end: text.length },
			]);
		});
		nativeTextEdit(0, 6, "", "deleteByCut");
		const remaining = draft();
		expect(remaining).toBe("🖼️#1 Fix billing timeout\nFix login colors");
		expect(useComposer.getState().draftIdeas[SESSION]).toEqual([
			{ id: "billing", start: 0, end: remaining.indexOf("\n") },
			{ id: "login", start: remaining.indexOf("Fix login"), end: remaining.length },
		]);
	});
});

describe("stored backlog image delivery", () => {
	it.each(["existing session", "local draft handoff"] as const)("preserves two distinct file payloads through edit, fill and submit: %s", async (target) => {
		const dir = await mkdtemp(join(tmpdir(), "omp-backlog-images-"));
		// Real, different image bytes. Only the native conversion boundary is replaced;
		// stored-token conversion, attachment editing, handoff and sending run production code.
		const fixtures = [
			{ path: join(dir, "first.png"), mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII=" },
			{ path: join(dir, "second.gif"), mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" },
		];
		let localId: string | null = null;
		try {
			await Promise.all(fixtures.map((fixture) => writeFile(fixture.path, Buffer.from(fixture.data, "base64"))));
			h.imageContentsFromPaths.mockImplementation(async (paths) => Promise.all(paths.map(async (path) => {
				const fixture = fixtures.find((candidate) => candidate.path === path);
				if (!fixture) throw new Error(`Unexpected image path: ${path}`);
				return { type: "image" as const, data: (await readFile(path)).toString("base64"), mimeType: fixture.mimeType };
			})));
			const ideas: BacklogItem[] = fixtures.map((fixture, index) => {
				const doc = storedToDoc(`[图片: ${fixture.path}]说明 ${index + 1}`);
				const editedDoc = reconcileDoc({ ...doc, text: `补充说明 ${index + 1}\n${doc.text}` });
				return {
					id: `inline-image-${index + 1}`, kind: "idea", status: "inbox", refs: [],
					text: docToStored(editedDoc), targetSessionId: null, projectDir: null,
					createdAt: "2026-11-12T00:00:00Z", updatedAt: "2026-11-12T00:00:00Z", deletedAt: null,
				};
			});
			act(() => {
				if (target === "local draft handoff") {
					localId = usePendingSession.getState().open({ cwd: "/work", mode: "code" });
					fillIdeasIntoComposer(localId, ideas);
					usePendingSession.getState().attach(localId, SESSION);
					transferDraft(localId, SESSION);
					usePendingSession.getState().discard(localId);
				} else {
					fillIdeasIntoComposer(SESSION, ideas);
				}
			});
			expect(useComposer.getState().attachedIdeas[SESSION].map((i) => i.id)).toEqual(ideas.map((i) => i.id));
			expect(useComposer.getState().attachedIdeas[SESSION].map((i) => i.images)).toEqual(fixtures.map((f) => [f.path]));
			expect(draft()).toBe("");
			nativeTextEdit(0, 0, "请分别分析");
			expect(useComposer.getState().images[SESSION] ?? []).toHaveLength(0);
			expect(prompts()).toHaveLength(0);
			fireEvent.keyDown(ta(), { key: "Enter" });
			await waitFor(() => expect(prompts()).toHaveLength(1));
			expect(h.imageContentsFromPaths).toHaveBeenCalledWith(fixtures.map((fixture) => fixture.path));
			const [, command, ideaIds] = h.rpcSend.mock.calls.find(([, value]) =>
				value !== null && typeof value === "object" && "type" in value && value.type === "prompt",
			) ?? [];
			expect(ideaIds).toEqual(ideas.map((idea) => idea.id));
			expect(command).toMatchObject({
				type: "prompt",
				images: fixtures.map(({ data, mimeType }) => ({ type: "image", data, mimeType })),
			});
			expect(command).toHaveProperty("message", expect.stringContaining(`[Image #1: ${fixtures[0].path}]说明 1`));
			expect(command).toHaveProperty("message", expect.stringContaining(`[Image #2: ${fixtures[1].path}]说明 2`));
			expect(command).toHaveProperty("message", expect.stringContaining("请分别分析"));
			expect(fixtures[0].data).not.toBe(fixtures[1].data);
		} finally {
			if (localId) {
				usePendingSession.getState().discard(localId);
				useComposer.getState().pruneSessions([localId]);
			}
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("selection-deleted attachment tokens", () => {
	it.each([
		["first", "existing"], ["second", "existing"],
		["first", "local"], ["second", "local"],
	] as const)("restores the %s image through native undo/redo and sends both identities: %s", async (removed, target) => {
		let localId: string | null = null;
		const owner = target === "local"
			? (localId = usePendingSession.getState().open({ cwd: "/work", mode: "code" }))
			: SESSION;
		if (localId) {
			cleanup();
			render(<Composer sessionId={owner} />);
		}
		const textarea = () => document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${owner}"]`)!;
		const images = [img("a", "/a.png"), img("b", "/b.png")];
		const original = "x 🖼️#1 y 🖼️#2";
		const rawDeleted = removed === "first" ? "x  y 🖼️#2" : "x 🖼️#1 y ";
		const normalized = removed === "first" ? "x  y 🖼️#1" : rawDeleted;
		try {
			act(() => {
				useComposer.getState().setImages(owner, images);
				useComposer.getState().setDraft(owner, original);
			});
			fireEvent.input(textarea(), { target: { value: rawDeleted }, inputType: "deleteContentBackward" });
			expect(useComposer.getState().images[owner]).toEqual([images[removed === "first" ? 1 : 0]]);
			fireEvent.input(textarea(), { target: { value: normalized + "typed" }, inputType: "insertText" });
			fireEvent.input(textarea(), { target: { value: rawDeleted }, inputType: "historyUndo" });
			expect(useComposer.getState().drafts[owner]).toBe(normalized);
			fireEvent.input(textarea(), { target: { value: original }, inputType: "historyUndo" });
			expect(useComposer.getState().images[owner]).toEqual(images);
			fireEvent.input(textarea(), { target: { value: rawDeleted }, inputType: "historyRedo" });
			expect(useComposer.getState().drafts[owner]).toBe(normalized);
			expect(useComposer.getState().images[owner]).toHaveLength(1);
			fireEvent.input(textarea(), { target: { value: normalized + "typed" }, inputType: "historyRedo" });
			// A grouped native undo can jump directly over the text and token deletion.
			fireEvent.input(textarea(), { target: { value: original }, inputType: "historyUndo" });
			expect(useComposer.getState().images[owner]).toEqual(images);
			if (localId) {
				act(() => {
					usePendingSession.getState().attach(localId!, SESSION);
					transferDraft(localId!, SESSION);
					usePendingSession.getState().discard(localId!);
				});
				cleanup();
				render(<Composer sessionId={SESSION} />);
			}
			h.imageContentsFromPaths.mockImplementation(async (paths) => paths.map((path) => ({
				type: "image" as const, data: path === "/a.png" ? "AA==" : "AQ==", mimeType: "image/png",
			})));
			fireEvent.keyDown(ta(), { key: "Enter" });
			await waitFor(() => expect(prompts()).toHaveLength(1));
			expect(h.imageContentsFromPaths).toHaveBeenCalledWith(["/a.png", "/b.png"]);
			expect(prompts()[0]).toContain("[Image #1: /a.png]");
			expect(prompts()[0]).toContain("[Image #2: /b.png]");
			const command = h.rpcSend.mock.calls.find(([, value]) =>
				value !== null && typeof value === "object" && "type" in value && value.type === "prompt",
			)?.[1];
			expect(command).toMatchObject({ images: [{ data: "AA==" }, { data: "AQ==" }] });
		} finally {
			if (localId) {
				usePendingSession.getState().discard(localId);
				useComposer.getState().pruneSessions([localId]);
			}
		}
	});

	it("restores file identities with the same native history transaction", () => {
		const files = [file("a", "/a.txt"), file("b", "/b.txt")];
		act(() => {
			useComposer.getState().setFiles(SESSION, files);
			useComposer.getState().setDraft(SESSION, "📎#1 and 📎#2");
		});
		fireEvent.input(ta(), { target: { value: " and 📎#2" }, inputType: "deleteContentBackward" });
		expect(draft()).toBe(" and 📎#1");
		fireEvent.input(ta(), { target: { value: "📎#1 and 📎#2" }, inputType: "historyUndo" });
		expect(useComposer.getState().files[SESSION]).toEqual(files);
	});

	it("does not revive a deleted attachment after a new image takes its number", () => {
		act(() => {
			useComposer.getState().setImages(SESSION, [img("a", "/a.png"), img("b", "/b.png")]);
			useComposer.getState().setDraft(SESSION, "🖼️#1 and 🖼️#2");
		});
		fireEvent.input(ta(), { target: { value: "🖼️#1 and " }, inputType: "deleteContentBackward" });
		act(() => { useComposer.getState().addImage(SESSION, "/new.png"); });
		fireEvent.input(ta(), { target: { value: "🖼️#1 and 🖼️#2" }, inputType: "historyUndo" });
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/a.png", "/new.png"]);
	});

	it("does not resurrect a deleted image when undo only removes text after manually recreated tokens", () => {
		const first = img("a", "/a.png");
		const second = img("b", "/b.png");
		const original = "🖼️#1 and 🖼️#2";
		act(() => {
			useComposer.getState().setImages(SESSION, [first, second]);
			useComposer.getState().setDraft(SESSION, original);
		});
		fireEvent.input(ta(), { target: { value: "🖼️#1 and " }, inputType: "deleteContentBackward" });
		fireEvent.input(ta(), { target: { value: original }, inputType: "insertText" });
		expect(useComposer.getState().images[SESSION]).toEqual([first]);
		fireEvent.input(ta(), { target: { value: original + "x" }, inputType: "insertText" });
		fireEvent.input(ta(), { target: { value: original }, inputType: "historyUndo" });
		expect(draft()).toBe(original);
		expect(useComposer.getState().images[SESSION]).toEqual([first]);
	});

	it("clears native attachment history when the mounted composer switches sessions with identical surviving state", () => {
		cleanup();
		const view = render(<Composer sessionId={SESSION} />);
		const first = img("a", "/a.png");
		const second = img("b", "/b.png");
		const original = "🖼️#1 and 🖼️#2";
		const deleted = "🖼️#1 and ";
		const otherSession = "same-state-session";
		act(() => {
			useComposer.getState().setImages(SESSION, [first, second]);
			useComposer.getState().setDraft(SESSION, original);
		});
		fireEvent.input(ta(), { target: { value: deleted }, inputType: "deleteContentBackward" });
		expect(useComposer.getState().images[SESSION]).toEqual([first]);
		act(() => {
			// Deliberately share A's exact object: text and attachment identity alone
			// cannot distinguish this session from the old native undo boundary.
			useComposer.getState().setImages(otherSession, [first]);
			useComposer.getState().setDraft(otherSession, deleted);
		});
		view.rerender(<Composer sessionId={otherSession} />);
		const otherTextarea = view.container.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${otherSession}"]`)!;
		fireEvent.input(otherTextarea, { target: { value: original }, inputType: "historyUndo" });
		expect(useComposer.getState().drafts[otherSession]).toBe(original);
		expect(useComposer.getState().images[otherSession]).toEqual([first]);
		expect(useComposer.getState().images[SESSION]).toEqual([first]);
	});

	it("does not resurrect a consumed image when native undo belongs to an earlier send", async () => {
		act(() => {
			useComposer.getState().setImages(SESSION, [img("a", "/a.png")]);
			useComposer.getState().setDraft(SESSION, "send 🖼️#1");
		});
		fireEvent.input(ta(), { target: { value: "send " }, inputType: "deleteContentBackward" });
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(draft()).toBe(""));
		fireEvent.input(ta(), { target: { value: "send 🖼️#1" }, inputType: "historyUndo" });
		expect(useComposer.getState().images[SESSION] ?? []).toEqual([]);
	});

	it("deleting 🖼️#1 keeps the second image and renumbers its token", () => {
		act(() => {
			const s = useComposer.getState();
			s.setImages(SESSION, [img("a", "/a.png"), img("b", "/b.png")]);
			s.setDraft(SESSION, "x 🖼️#1 y 🖼️#2");
		});
		fireEvent.change(ta(), { target: { value: "x  y 🖼️#2" } });

		expect(useComposer.getState().images[SESSION]).toEqual([img("b", "/b.png")]);
		expect(draft()).toBe("x  y 🖼️#1");

		// The next keystroke must not drop the surviving image.
		fireEvent.change(ta(), { target: { value: "x  y 🖼️#1!" } });
		expect(useComposer.getState().images[SESSION]).toEqual([img("b", "/b.png")]);
	});

	it("files get the same renumbering", () => {
		act(() => {
			const s = useComposer.getState();
			s.setFiles(SESSION, [file("f1", "/a.txt"), file("f2", "/b.txt")]);
			s.setDraft(SESSION, "📎#1 and 📎#2");
		});
		fireEvent.change(ta(), { target: { value: " and 📎#2" } });

		expect(useComposer.getState().files[SESSION]?.map((f) => f.id)).toEqual(["f2"]);
		expect(draft()).toBe(" and 📎#1");
	});

	it("Backspace on 🖼️#1 leaves 🖼️#10 intact", () => {
		const images = Array.from({ length: 10 }, (_, i) => img(`i${i + 1}`, `/${i + 1}.png`));
		act(() => {
			useComposer.getState().setImages(SESSION, images);
			useComposer.getState().setDraft(SESSION, "🖼️#1 🖼️#10");
		});
		ta().setSelectionRange(5, 5);
		fireEvent.keyDown(ta(), { key: "Backspace" });

		expect(useComposer.getState().images[SESSION]).toHaveLength(9);
		expect(draft()).toContain("🖼️#9");
		expect(draft()).not.toMatch(/🖼️#\d*0\b/u);
	});
});

describe("slash-prefixed send", () => {
	it("keeps the command first and still ships annotations and files", async () => {
		act(() => {
			const s = useComposer.getState();
			s.setFiles(SESSION, [file("f1", "/tmp/a.txt")]);
			s.addAnnotation(SESSION, { source: "message", text: "quoted line" });
			s.setDraft(SESSION, "/zzunknown 看看 📎#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });

		await waitFor(() => expect(prompts()).toHaveLength(1));
		const sent = prompts()[0];
		expect(sent.startsWith("/zzunknown 看看 [文件 #1: /tmp/a.txt]")).toBe(true);
		expect(sent).toContain("> quoted line");
		await waitFor(() => expect(draft()).toBe(""));
		expect(useComposer.getState().annotations[SESSION] ?? []).toHaveLength(0);
		expect(useComposer.getState().files[SESSION] ?? []).toHaveLength(0);
	});

	it("keeps the next payload when an unknown slash prompt resolves late", async () => {
		const request = deferred<Record<string, unknown>>();
		h.rpcSend.mockImplementation((_sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? request.promise : Promise.resolve({}),
		);
		fireEvent.change(ta(), { target: { value: "/zzunknown old" } });
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		fireEvent.change(ta(), { target: { value: "next message" } });
		act(() => {
			const store = useComposer.getState();
			store.addImage(SESSION, "/next.png");
			store.addFile(SESSION, "/next.txt");
			store.addAnnotation(SESSION, { source: "message", text: "next quote" });
		});
		fireEvent.change(ta(), { target: { value: "next message 🖼️#1 📎#1" } });
		await act(async () => { request.resolve({}); });
		expect(draft()).toBe("next message 🖼️#1 📎#1");
		expect(useComposer.getState().images[SESSION]?.[0].path).toBe("/next.png");
		expect(useComposer.getState().files[SESSION]?.[0].path).toBe("/next.txt");
		expect(useComposer.getState().annotations[SESSION]?.[0].text).toBe("next quote");
	});

	it.each([
		["dispatch", "identical text", false, ""],
		["dispatch", "the same prefix", false, " next"],
		["dispatch", "identical text after remount", true, ""],
		["prompt", "identical text", false, ""],
		["prompt", "the same prefix", false, " next"],
		["prompt", "identical text after remount", true, ""],
	] as const)("keeps a replacement draft with %s pending and %s", async (stage, _label, remount, suffix) => {
		const registry = deferred<null>();
		const request = deferred<Record<string, unknown>>();
		vi.spyOn(slashExecutors, "runSlashInput").mockReturnValueOnce(registry.promise);
		h.rpcSend.mockImplementation((_sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? request.promise : Promise.resolve({}),
		);
		const submitted = "/zzunknown same 🖼️#1 📎#1";
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("old", "/old.png")]);
			store.setFiles(SESSION, [file("old", "/old.txt")]);
			store.setDraft(SESSION, submitted);
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(slashExecutors.runSlashInput).toHaveBeenCalled());
		if (stage === "prompt") {
			await act(async () => { registry.resolve(null); });
			await waitFor(() => expect(prompts()).toHaveLength(1));
		}
		if (remount) {
			cleanup();
			render(<Composer sessionId={SESSION} />);
		}
		fireEvent.change(ta(), { target: { value: "" } });
		act(() => {
			const store = useComposer.getState();
			store.addImage(SESSION, "/new.png");
			store.addFile(SESSION, "/new.txt");
			store.addAnnotation(SESSION, { source: "message", text: "new quote" });
		});
		fireEvent.change(ta(), { target: { value: submitted + suffix } });
		if (stage === "dispatch") {
			await act(async () => { registry.resolve(null); });
			await waitFor(() => expect(prompts()).toHaveLength(1));
		}
		await act(async () => { request.resolve({}); });
		expect(draft()).toBe(submitted + suffix);
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/new.png"]);
		expect(useComposer.getState().files[SESSION]?.map((attachment) => attachment.path)).toEqual(["/new.txt"]);
		expect(useComposer.getState().annotations[SESSION]?.map((annotation) => annotation.text)).toEqual(["new quote"]);
		expect(prompts()[0]).toContain("/old.png");
		expect(prompts()[0]).toContain("/old.txt");
		expect(prompts()[0]).not.toContain("/new.png");
		expect(prompts()[0]).not.toContain("/new.txt");
	});

	it.each(["keep", "reject"] as const)("restores a %s slash ahead of a retyped identical draft", async (outcome) => {
		const registry = deferred<"keep">();
		vi.spyOn(slashExecutors, "runSlashInput").mockReturnValueOnce(registry.promise);
		const submitted = "/goal same";
		fireEvent.change(ta(), { target: { value: submitted } });
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(slashExecutors.runSlashInput).toHaveBeenCalled());
		fireEvent.change(ta(), { target: { value: "" } });
		fireEvent.change(ta(), { target: { value: submitted } });
		await act(async () => {
			if (outcome === "keep") registry.resolve("keep");
			else registry.reject(new Error("boom"));
		});
		expect(draft()).toBe(`${submitted}\n${submitted}`);
	});

	it("leaves unchanged slash retry annotations and attachments intact on keep", async () => {
		const registry = deferred<"keep">();
		vi.spyOn(slashExecutors, "runSlashInput").mockReturnValueOnce(registry.promise);
		act(() => {
			const store = useComposer.getState();
			store.addAnnotation(SESSION, { source: "message", text: "retry quote" });
			store.setImages(SESSION, [img("retry-image", "/retry.png")]);
			store.setDraft(SESSION, "/goal old 🖼️#1");
		});
		const annotation = useComposer.getState().annotations[SESSION][0];
		const image = useComposer.getState().images[SESSION][0];
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(slashExecutors.runSlashInput).toHaveBeenCalled());
		await act(async () => { registry.resolve("keep"); });
		expect(draft()).toBe("/goal old 🖼️#1");
		expect(useComposer.getState().annotations[SESSION]).toEqual([annotation]);
		expect(useComposer.getState().images[SESSION]).toEqual([image]);
	});


	it("consumes only the unknown slash payload captured before registry dispatch", async () => {
		const registry = deferred<null>();
		vi.spyOn(slashExecutors, "runSlashInput").mockReturnValueOnce(registry.promise);
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("old-image", "/old.png")]);
			store.setFiles(SESSION, [file("old-file", "/old.txt")]);
			store.addAnnotation(SESSION, { source: "message", text: "old quote" });
			store.setDraft(SESSION, "/zzunknown old 🖼️#1 📎#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(slashExecutors.runSlashInput).toHaveBeenCalled());
		act(() => {
			const store = useComposer.getState();
			store.addImage(SESSION, "/new.png");
			store.addFile(SESSION, "/new.txt");
			store.addAnnotation(SESSION, { source: "message", text: "new quote" });
		});
		fireEvent.change(ta(), { target: { value: draft() + "\nnext 🖼️#2 📎#2" } });
		await act(async () => { registry.resolve(null); });
		await waitFor(() => expect(draft()).toBe("next 🖼️#1 📎#1"));
		expect(prompts()).toHaveLength(1);
		expect(prompts()[0]).toContain("/old.txt");
		expect(prompts()[0]).toContain("old quote");
		expect(prompts()[0]).not.toContain("/new.txt");
		expect(prompts()[0]).not.toContain("new quote");
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/new.png"]);
		expect(useComposer.getState().files[SESSION]?.map((attachment) => attachment.path)).toEqual(["/new.txt"]);
		expect(useComposer.getState().annotations[SESSION]?.map((annotation) => annotation.text)).toEqual(["new quote"]);
	});

	it.each(["sent", "handled"] as const)("keeps newer input and native attachments after registry outcome %s", async (outcome) => {
		const registry = deferred<typeof outcome>();
		vi.spyOn(slashExecutors, "runSlashInput").mockReturnValueOnce(registry.promise);
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("old", "/old.png")]);
			store.setFiles(SESSION, [file("old-file", "/old.txt")]);
			store.addAnnotation(SESSION, { source: "message", text: "unsent quote" });
			store.setDraft(SESSION, "/goal old 🖼️#1 📎#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(slashExecutors.runSlashInput).toHaveBeenCalled());
		act(() => {
			const store = useComposer.getState();
			store.addImage(SESSION, "/new.png");
			store.addFile(SESSION, "/new.txt");
		});
		fireEvent.change(ta(), { target: { value: draft() + "\nnext 🖼️#2 📎#2" } });
		await act(async () => { registry.resolve(outcome); });
		await waitFor(() => expect(draft()).toBe(outcome === "sent" ? "next 🖼️#1 📎#2" : "next 🖼️#2 📎#2"));
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(
			outcome === "sent" ? ["/new.png"] : ["/old.png", "/new.png"],
		);
		expect(useComposer.getState().files[SESSION]).toHaveLength(2);
		expect(useComposer.getState().annotations[SESSION]?.[0].text).toBe("unsent quote");
	});

	it("restores a rejected unknown slash with newer text and renumbered attachments", async () => {
		const request = deferred<Record<string, unknown>>();
		h.rpcSend.mockImplementation((_sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? request.promise : Promise.resolve({}),
		);
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("old-image", "/old.png")]);
			store.setFiles(SESSION, [file("old-file", "/old.txt")]);
			store.addAnnotation(SESSION, { source: "message", text: "old quote" });
			store.setDraft(SESSION, "/zzunknown old 🖼️#1 📎#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		// Replacing the submitted text also removes its attachment tokens.
		fireEvent.change(ta(), { target: { value: "next" } });
		act(() => {
			const store = useComposer.getState();
			store.addImage(SESSION, "/new.png");
			store.addFile(SESSION, "/new.txt");
			store.addAnnotation(SESSION, { source: "message", text: "new quote" });
		});
		fireEvent.change(ta(), { target: { value: "next 🖼️#1 📎#1" } });
		await act(async () => { request.reject(new Error("boom")); });
		await waitFor(() => expect(draft()).toBe("/zzunknown old 🖼️#1 📎#1\nnext 🖼️#2 📎#2"));
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/old.png", "/new.png"]);
		expect(useComposer.getState().files[SESSION]?.map((attachment) => attachment.path)).toEqual(["/old.txt", "/new.txt"]);
		expect(useComposer.getState().annotations[SESSION]?.map((annotation) => annotation.text).sort()).toEqual(["new quote", "old quote"]);
	});

	it.each(["keep", "reject"] as const)("restores the submitted slash without replacing newer input on %s", async (outcome) => {
		const registry = deferred<"keep">();
		vi.spyOn(slashExecutors, "runSlashInput").mockReturnValueOnce(registry.promise);
		fireEvent.change(ta(), { target: { value: "/goal old" } });
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(slashExecutors.runSlashInput).toHaveBeenCalled());
		fireEvent.change(ta(), { target: { value: "next message" } });
		await act(async () => {
			if (outcome === "keep") registry.resolve("keep");
			else registry.reject(new Error("boom"));
		});
		await waitFor(() => expect(draft()).toBe("/goal old\nnext message"));
	});

});

describe("held queue included in the next Composer send", () => {
	const queuedImage = { id: "queued-image", path: "/queued.png", marker: "[Image #1]" };
	const currentImage = { id: "current-image", path: "/current.png", marker: "[Image #1]" };

	it("sends held messages before the typed prompt and renumbers all attached images", async () => {
		const addUserEcho = vi.spyOn(useLive.getState(), "addUserEcho");
		act(() => {
			useHeldQueue.getState().push(SESSION, "[Image #1: /queued.png] first", [queuedImage], [{ id: "held-idea", start: 24, end: 29 }]);
			useHeldQueue.getState().push(SESSION, "[Image #1: /second.png] second", [
				{ id: "second-image", path: "/second.png", marker: "[Image #1]" },
			]);
			useComposer.getState().setImages(SESSION, [img(currentImage.id, currentImage.path)]);
			useComposer.getState().setDraft(SESSION, "current 🖼️#1", [{ id: "current-idea", start: 0, end: 7 }]);
		});

		fireEvent.keyDown(ta(), { key: "Enter" });
		const expected =
			"[Image #1: /queued.png] first\n\n---\n\n[Image #2: /second.png] second\n\n---\n\ncurrent [Image #3: /current.png]";
		await waitFor(() => expect(prompts()).toEqual([expected]));
		expect(useHeldQueue.getState().queues[SESSION]).toEqual([]);
		expect(addUserEcho).toHaveBeenCalledWith(
			SESSION,
			expected,
			[
				queuedImage,
				{ id: "second-image", path: "/second.png", marker: "[Image #2]" },
				{ ...currentImage, marker: "[Image #3]", width: undefined, height: undefined },
			],
			false,
			["held-idea", "current-idea"],
			[
				{ id: "held-idea", start: 24, end: 29 },
				{ id: "current-idea", start: expected.indexOf("current"), end: expected.indexOf("current") + 7 },
			],
		);
		expect(h.rpcSend).toHaveBeenCalledWith(SESSION, expect.objectContaining({ message: expected }), ["held-idea", "current-idea"]);
		addUserEcho.mockRestore();
	});

	it("maps mixed note and idea ranges through attachment serialization, prefix quotes and restoration", async () => {
		const idea = "idea 🖼️#1 📎#1 end";
		const raw = `my note\n${idea}\nother note`;
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("idea-image", "/idea.png"), img("unreferenced", "/other.png")]);
			store.addFile(SESSION, "/idea.txt");
			store.addFile(SESSION, "/other.txt");
			store.addAnnotation(SESSION, { source: "message", text: "quoted note", comment: "not an idea", images: ["/annotation.png"] });
			store.setDraft(SESSION, raw, [{ id: "idea", start: raw.indexOf(idea), end: raw.indexOf(idea) + idea.length }]);
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		const echo = useLive.getState().sessions[SESSION].pendingUserEchoes[0];
		expect(echo.text).toContain("quoted note");
		expect(echo.text).toContain("[Image #2: /other.png]");
		expect(echo.text).toContain("[文件 #2: /other.txt]");
		expect(echo.ideaRanges?.map((range) => echo.text!.slice(range.start, range.end))).toEqual([
			"idea [Image #1: /idea.png] [文件 #1: /idea.txt] end",
		]);
		act(() => restoreQueuedMessageToComposer(SESSION, echo));
		const store = useComposer.getState();
		expect(store.draftIdeas[SESSION].map((range) => store.drafts[SESSION].slice(range.start, range.end))).toEqual([
			"idea 🖼️#1 [文件 #1: /idea.txt] end",
		]);
		const [, command] = h.rpcSend.mock.calls.find(([, command]) => command && typeof command === "object" && "type" in command && command.type === "prompt")!;
		expect(command).not.toHaveProperty("ideaRanges");
		expect(command).not.toHaveProperty("ideaIds");
	});

	it("restores the snapshotted held messages exactly once when the combined send fails", async () => {
		h.rpcSend.mockRejectedValue(new Error("boom"));
		act(() => {
			useHeldQueue.getState().push(SESSION, "held one", undefined, [{ id: "held-idea", start: 0, end: 8 }]);
			useHeldQueue.getState().push(SESSION, "held two");
			useComposer.getState().setDraft(SESSION, "current prompt", [{ id: "current-idea", start: 0, end: 14 }]);
		});

		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(useHeldQueue.getState().queues[SESSION]).toHaveLength(2));
		expect(useHeldQueue.getState().queues[SESSION]?.map((item) => item.text)).toEqual([
			"held one",
			"held two",
		]);
		expect(draft()).toContain("current prompt");
		expect(useHeldQueue.getState().queues[SESSION]?.[0].ideaRanges).toEqual([{ id: "held-idea", start: 0, end: 8 }]);
		expect(useComposer.getState().draftIdeas[SESSION]?.map((idea) => idea.id)).toEqual(["current-idea"]);
	});
});

describe("failed send", () => {
	it.each(["stale session", "fork draft"])("restores a failed %s send beside newer edits under the live session id", async (origin) => {
		const first = deferred<Record<string, unknown>>();
		let source = SESSION;
		if (origin === "fork draft") {
			cleanup();
			source = openForkDraft(SESSION);
			h.forkSession.mockReturnValueOnce(first.promise);
			render(<Composer sessionId={source} />);
		}
		const retry = deferred<Record<string, unknown>>();
		h.rpcSend.mockImplementation((sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? (sid === source ? first : retry).promise : Promise.resolve({}),
		);
		act(() => {
			const store = useComposer.getState();
			store.setImages(source, [img("a", "/a.png")]);
			store.setDraft(source, "first 🖼️#1");
		});
		fireEvent.keyDown(ta(source), { key: "Enter" });
		await waitFor(() => expect(useComposer.getState().drafts[source]).toBe(""));
		act(() => {
			const store = useComposer.getState();
			store.setImages(source, [img("b", "/b.png")]);
			store.setDraft(source, "next 🖼️#1");
		});
		await act(async () => {
			if (origin === "fork draft") first.resolve({ sessionId: "replacement" });
			else first.reject(new Error("cannot locate session file for s1"));
		});
		await waitFor(() => expect(h.rpcSend).toHaveBeenCalledWith("replacement", expect.objectContaining({ type: "prompt" })));
		expect(useComposer.getState().drafts.replacement).toBe("next 🖼️#1");
		await act(async () => retry.reject(new Error("offline")));
		const store = useComposer.getState();
		expect(store.drafts.replacement).toBe("first 🖼️#1\nnext 🖼️#2");
		expect(store.images.replacement.map((image) => image.path)).toEqual(["/a.png", "/b.png"]);
		expect(store.drafts[source]).toBeUndefined();
		expect(useLive.getState().sessions.replacement.pendingUserEchoes).toEqual([]);
	});

	it.each(["/zzunknown", "/plan"])("consumes only the submitted %s after a stale session swap", async (name) => {
		const first = deferred<Record<string, unknown>>();
		h.rpcSend.mockImplementation((sid, command) =>
			sid === SESSION && command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? first.promise : Promise.resolve({}),
		);
		fireEvent.change(ta(), { target: { value: `${name} old` } });
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		fireEvent.change(ta(), { target: { value: `${name} old\nnext` } });
		await act(async () => first.reject(new Error("cannot locate session file for s1")));
		await waitFor(() => expect(prompts()).toHaveLength(2));
		expect(useComposer.getState().drafts.replacement).toBe("next");
		expect(useComposer.getState().drafts[SESSION]).toBeUndefined();
	});

	it("passes an explicit Composer model choice into dead-session startup", async () => {
		vi.mocked(rpcEnsureLive).mockClear();
		act(() => {
			useLive.setState({ sessions: { [SESSION]: {
				...emptySessionLive(), alive: false, state: { model: { provider: "old", id: "missing" } }, commands: [],
			} } });
		});
		fireEvent.click(await screen.findByText("missing"));
		fireEvent.click(await screen.findByText("available/model"));
		await waitFor(() => expect(rpcEnsureLive).toHaveBeenCalledWith(SESSION, undefined, "available/model"));
		expect(useUi.getState().modal).toBeNull();
	});
	it("restores draft and attachments when unavailable-model recovery is cancelled", async () => {
		vi.mocked(rpcEnsureLive).mockRejectedValueOnce("SESSION_MODEL_UNAVAILABLE:Could not restore model old/missing");
		act(() => {
			useLive.setState({ sessions: { [SESSION]: { ...emptySessionLive(), alive: false, state: {}, commands: [] } } });
			useComposer.getState().setImages(SESSION, [img("saved", "/saved.png")]);
			useComposer.getState().setDraft(SESSION, "preserve this 🖼️#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(useUi.getState().modal?.name).toBe(RESUME_MISSING_MODEL_MODAL));
		expect(draft()).toBe("");
		expect(prompts()).toEqual([]);
		act(() => {
			useComposer.getState().setDraft(SESSION, "typed while choosing");
			rejectResume(SESSION);
		});
		await waitFor(() => expect(draft()).toBe("preserve this 🖼️#1\ntyped while choosing"));
		expect(useComposer.getState().images[SESSION]?.map((i) => i.path)).toEqual(["/saved.png"]);
		expect(useLive.getState().sessions[SESSION]?.pendingUserEchoes).toEqual([]);
		expect(useSessions.getState().sessions[SESSION]?.cwd).toBe("/work");
		expect(prompts()).toEqual([]);
	});
	it("merges the original text with what was typed meanwhile", async () => {
		let reject: (e: Error) => void = () => {};
		h.rpcSend.mockImplementation((_sid, command) => {
			if ((command as { type?: string }).type !== "prompt") return Promise.resolve({});
			return new Promise((_res, rej) => {
				reject = rej;
			});
		});
		act(() => {
			const s = useComposer.getState();
			s.setImages(SESSION, [img("a", "/a.png")]);
			s.setDraft(SESSION, "first 🖼️#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });

		// Released as soon as the echo lands; the user keeps typing.
		await waitFor(() => expect(draft()).toBe(""));
		act(() => {
			const s = useComposer.getState();
			s.setImages(SESSION, [img("b", "/b.png")]);
			s.setDraft(SESSION, "second 🖼️#1");
		});
		await act(async () => {
			reject(new Error("boom"));
		});

		await waitFor(() => expect(draft()).toContain("first"));
		expect(draft()).toBe("first 🖼️#1\nsecond 🖼️#2");
		expect(useComposer.getState().images[SESSION]?.map((i) => i.id)).toEqual(["a", "b"]);
	});
});


describe("deferred image conversion", () => {
	it.each([
		["identical text", false, "", false],
		["the same prefix", false, " next", false],
		["identical text after remount", true, "", false],
		["identical text on rejection", false, "", true],
	] as const)("keeps a replacement draft with %s before the echo", async (_label, remount, suffix, reject) => {
		const conversion = deferred<TestImageContent[]>();
		const request = deferred<Record<string, unknown>>();
		h.imageContentsFromPaths.mockReturnValueOnce(conversion.promise);
		h.rpcSend.mockImplementation((_sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? request.promise : Promise.resolve({}),
		);
		const submitted = "same message 🖼️#1 📎#1";
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("old", "/old.png")]);
			store.setFiles(SESSION, [file("old", "/old.txt")]);
			store.setDraft(SESSION, submitted);
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(h.imageContentsFromPaths).toHaveBeenCalledWith(["/old.png"]));
		if (remount) {
			cleanup();
			render(<Composer sessionId={SESSION} />);
		}
		fireEvent.change(ta(), { target: { value: "" } });
		act(() => {
			const store = useComposer.getState();
			store.addImage(SESSION, "/new.png");
			store.addFile(SESSION, "/new.txt");
			store.addAnnotation(SESSION, { source: "message", text: "new quote" });
		});
		fireEvent.change(ta(), { target: { value: submitted + suffix } });
		await act(async () => { conversion.resolve([{ type: "image", data: "AAAA", mimeType: "image/png" }]); });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		expect(draft()).toBe(submitted + suffix);
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/new.png"]);
		expect(useComposer.getState().files[SESSION]?.map((attachment) => attachment.path)).toEqual(["/new.txt"]);
		expect(useComposer.getState().annotations[SESSION]?.map((annotation) => annotation.text)).toEqual(["new quote"]);
		await act(async () => {
			if (reject) request.reject(new Error("boom"));
			else request.resolve({});
		});
		expect(draft()).toBe(reject ? `${submitted}\nsame message 🖼️#2 📎#2` : submitted + suffix);
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(reject ? ["/old.png", "/new.png"] : ["/new.png"]);
		expect(useComposer.getState().files[SESSION]?.map((attachment) => attachment.path)).toEqual(reject ? ["/old.txt", "/new.txt"] : ["/new.txt"]);
		expect(prompts()[0]).toContain("/old.png");
		expect(prompts()[0]).not.toContain("/new.png");
	});

	it("keeps new quotes and edited annotations even when the submitted text is unchanged", async () => {
		const conversion = deferred<TestImageContent[]>();
		h.imageContentsFromPaths.mockReturnValueOnce(conversion.promise);
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("old", "/old.png")]);
			store.addAnnotation(SESSION, { source: "message", text: "old quote", comment: "original comment" });
			store.setDraft(SESSION, "first 🖼️#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(h.imageContentsFromPaths).toHaveBeenCalledWith(["/old.png"]));
		act(() => {
			const store = useComposer.getState();
			store.updateAnnotation(SESSION, store.annotations[SESSION][0].id, { comment: "new comment" });
			store.addAnnotation(SESSION, { source: "message", text: "new quote" });
			store.addImage(SESSION, "/new.png");
			store.addFile(SESSION, "/new.txt");
		});
		await act(async () => { conversion.resolve([{ type: "image", data: "AAAA", mimeType: "image/png" }]); });
		await waitFor(() => expect(draft()).toBe(""));
		expect(useComposer.getState().annotations[SESSION]?.map((annotation) => [annotation.text, annotation.comment])).toEqual([
			["old quote", "new comment"], ["new quote", undefined],
		]);
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/new.png"]);
		expect(useComposer.getState().files[SESSION]?.map((attachment) => attachment.path)).toEqual(["/new.txt"]);
		expect(prompts()[0]).toContain("original comment");
		expect(prompts()[0]).not.toContain("new comment");
		expect(prompts()[0]).not.toContain("new quote");
	});

	it("keeps a replacement attachment whose token reused the submitted number", async () => {
		const conversion = deferred<TestImageContent[]>();
		const request = deferred<Record<string, unknown>>();
		h.imageContentsFromPaths.mockReturnValueOnce(conversion.promise);
		h.rpcSend.mockImplementation((_sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? request.promise : Promise.resolve({}),
		);
		act(() => {
			useComposer.getState().setImages(SESSION, [img("old", "/old.png")]);
			useComposer.getState().setDraft(SESSION, "first 🖼️#1");
		});
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(h.imageContentsFromPaths).toHaveBeenCalled());
		fireEvent.change(ta(), { target: { value: "second" } });
		act(() => { useComposer.getState().addImage(SESSION, "/new.png"); });
		fireEvent.change(ta(), { target: { value: "second 🖼️#1" } });
		await act(async () => { conversion.resolve([{ type: "image", data: "AAAA", mimeType: "image/png" }]); });
		await waitFor(() => expect(prompts()).toHaveLength(1));
		expect(draft()).toBe("second 🖼️#1");
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/new.png"]);
		await act(async () => { request.reject(new Error("boom")); });
		await waitFor(() => expect(draft()).toBe("first 🖼️#1\nsecond 🖼️#2"));
		expect(useComposer.getState().images[SESSION]?.map((image) => image.path)).toEqual(["/old.png", "/new.png"]);
	});

	it("does not discard a newer identical draft when the original send fails", async () => {
		const request = deferred<Record<string, unknown>>();
		h.rpcSend.mockImplementation((_sid, command) =>
			command !== null && typeof command === "object" && "type" in command && command.type === "prompt"
				? request.promise : Promise.resolve({}),
		);
		fireEvent.change(ta(), { target: { value: "same message" } });
		fireEvent.keyDown(ta(), { key: "Enter" });
		await waitFor(() => expect(draft()).toBe(""));
		fireEvent.change(ta(), { target: { value: "same message" } });
		await act(async () => { request.reject(new Error("boom")); });
		await waitFor(() => expect(draft()).toBe("same message\nsame message"));
	});
});


describe("@ file menu", () => {
	const type = (value: string) => fireEvent.change(ta(), { target: { value } });

	it("closes on Esc and stays closed while the same @ token is edited", async () => {
		h.listWorkspaceFiles.mockResolvedValue(["src/alpha.ts", "src/beta.ts"]);
		type("@");
		await waitFor(() => expect(screen.getByText("src/alpha.ts")).toBeTruthy());

		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(screen.queryByText("src/alpha.ts")).toBeNull());

		type("@s");
		expect(screen.queryByText("src/alpha.ts")).toBeNull();
		expect(h.listWorkspaceFiles).toHaveBeenCalledTimes(1);

		// A fresh @ elsewhere reopens it.
		type("@s x @");
		await waitFor(() => expect(screen.getByText("src/alpha.ts")).toBeTruthy());
	});
});

describe("discrete attachedIdeas and whole-composer collapse", () => {
	const sampleIdea = (id: string, text: string, images: string[] = []): AttachedIdeaItem => ({
		id,
		kind: "idea",
		text,
		images,
	});

	it("sends discrete attachedIdeas alone with empty textarea, consumes them, and restores on failure", async () => {
		const idea = sampleIdea("idea-solo", "Fix sidebar scroll", ["/solo.png"]);
		act(() => {
			useComposer.getState().addAttachedIdeas(SESSION, [idea]);
		});
		expect(screen.getByText("Fix sidebar scroll")).toBeTruthy();

		const sendBtn = screen.getByRole("button", { name: tNow("composer.send") }) as HTMLButtonElement;
		expect(sendBtn.disabled).toBe(false);

		h.rpcSend.mockRejectedValueOnce(new Error("network fail"));
		fireEvent.click(sendBtn);
		await waitFor(() => expect(h.rpcSend).toHaveBeenCalled());
		// Restored after failed send
		await waitFor(() => expect(useComposer.getState().attachedIdeas[SESSION]).toEqual([idea]));

		h.rpcSend.mockResolvedValueOnce({});
		fireEvent.click(screen.getByRole("button", { name: tNow("composer.send") }));
		await waitFor(() => expect(useComposer.getState().attachedIdeas[SESSION]).toBeUndefined());
		const promptCalls = h.rpcSend.mock.calls.filter(([, cmd]) => cmd && typeof cmd === "object" && "type" in cmd && cmd.type === "prompt");
		const promptCall = promptCalls[promptCalls.length - 1];
		expect(promptCall?.[2]).toEqual(["idea-solo"]);
		expect(promptCall?.[1]).toMatchObject({
			type: "prompt",
			message: expect.stringContaining("Fix sidebar scroll"),
		});
	});

	it("queues attachedIdeas while streaming and withdraws them back as discrete editable rows", async () => {
		const idea = sampleIdea("idea-q", "Audit dark contrast", ["/dark.png"]);
		const prevSettings = useSettings.getState().settings;
		act(() => {
			useSettings.setState({ settings: { ...(prevSettings ?? {}), followUpBehavior: "queue" } as never });
			useLive.setState({
				sessions: { [SESSION]: { ...emptySessionLive(), alive: true, streaming: true, state: {}, commands: [] } },
			});
			useComposer.getState().addAttachedIdeas(SESSION, [idea]);
			useComposer.getState().setDraft(SESSION, "Please check");
		});
		try {
			fireEvent.keyDown(ta(), { key: "Enter" });
			await waitFor(() => expect(useHeldQueue.getState().queues[SESSION]).toHaveLength(1));
			const held = useHeldQueue.getState().queues[SESSION][0];
			expect(held.attachedIdeas).toEqual([idea]);
			expect(held.userText).toBe("Please check");
			expect(useComposer.getState().attachedIdeas[SESSION]).toBeUndefined();
			expect(draft()).toBe("");

			act(() => restoreQueuedMessageToComposer(SESSION, held));
			expect(useComposer.getState().attachedIdeas[SESSION]).toEqual([idea]);
			expect(draft()).toBe("Please check");
			expect(useComposer.getState().images[SESSION] ?? []).toEqual([]);
		} finally {
			useSettings.setState({ settings: prevSettings });
		}
	});

	it("renders one unified image strip above AttachedIdeasList with sequential numbering, remapped tokens, and unified removal", () => {
		const idea1 = sampleIdea("u1", "Fix header 🖼️ #1", ["/idea-1.png"]);
		const idea2 = sampleIdea("u2", "Fix footer 🖼️ #1 and 🖼️ #2", ["/idea-2a.png", "/idea-2b.png"]);
		act(() => {
			const store = useComposer.getState();
			store.setImages(SESSION, [img("base-1", "/base.png")]);
			store.addAttachedIdeas(SESSION, [idea1, idea2]);
		});

		const imgs = Array.from(document.querySelectorAll("img"));
		expect(imgs).toHaveLength(4);
		expect(imgs.map((el) => el.getAttribute("alt"))).toEqual([
			tNow("chat.imageNum", { index: 1 }),
			tNow("chat.imageNum", { index: 2 }),
			tNow("chat.imageNum", { index: 3 }),
			tNow("chat.imageNum", { index: 4 }),
		]);

		const idea1Row = screen.getByText(/Fix header/).parentElement!;
		const idea2Row = screen.getByText(/Fix footer/).parentElement!;
		// Unified strip renders before AttachedIdeasList in DOM order.
		expect(imgs[0].compareDocumentPosition(idea1Row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		// Inline tokens in attached idea rows are remapped to unified numbers #2, #3, #4.
		expect(idea1Row.textContent).toContain("#2");
		expect(idea1Row.textContent).not.toContain("#1");
		expect(idea2Row.textContent).toContain("#3");
		expect(idea2Row.textContent).toContain("#4");

		// Removing unified slot #2 (/idea-1.png) removes it from idea1 and shifts remaining slots.
		const removeBtns = screen.getAllByTitle(tNow("chat.removeImage"));
		expect(removeBtns).toHaveLength(4);
		fireEvent.click(removeBtns[1]);

		expect(useComposer.getState().images[SESSION]?.map((i) => i.path)).toEqual(["/base.png"]);
		expect(useComposer.getState().attachedIdeas[SESSION]?.[0]?.images).toEqual([]);
		expect(useComposer.getState().attachedIdeas[SESSION]?.[0]?.text).not.toContain("#1");
		const afterIdeaRemove = Array.from(document.querySelectorAll("img"));
		expect(afterIdeaRemove).toHaveLength(3);
		expect(afterIdeaRemove.map((el) => el.getAttribute("alt"))).toEqual([
			tNow("chat.imageNum", { index: 1 }),
			tNow("chat.imageNum", { index: 2 }),
			tNow("chat.imageNum", { index: 3 }),
		]);
		const footerAfterFirstRemove = screen.getByText(/Fix footer/).parentElement!;
		expect(footerAfterFirstRemove.textContent).toContain("#2");
		expect(footerAfterFirstRemove.textContent).toContain("#3");

		// Removing unified slot #1 (/base.png) removes it from composerImages and shifts idea2 to #1/#2.
		fireEvent.click(screen.getAllByTitle(tNow("chat.removeImage"))[0]);
		expect(useComposer.getState().images[SESSION] ?? []).toEqual([]);
		expect(Array.from(document.querySelectorAll("img"))).toHaveLength(2);
		const footerAfterBaseRemove = screen.getByText(/Fix footer/).parentElement!;
		expect(footerAfterBaseRemove.textContent).toContain("#1");
		expect(footerAfterBaseRemove.textContent).toContain("#2");
	});

	it("keeps textarea and toolbar visible when collapsed, summarizes top extras in one slim bar, and restores on expand", () => {
		act(() => {
			const store = useComposer.getState();
			store.setDraft(SESSION, "Hello world");
			store.setImages(SESSION, [img("i1", "/a.png")]);
			store.addAttachedIdeas(SESSION, [sampleIdea("a1", "Idea A 🖼️ #1", ["/idea-a.png"])]);
			store.addAnnotation(SESSION, { source: "message", text: "quoted" });
		});

		expect(screen.getByText(/Idea A/)).toBeTruthy();
		expect(document.querySelectorAll("img")).toHaveLength(2);
		// Bottom toolbar does not render a collapse/expand chevron button.
		expect(screen.queryByRole("button", { name: tNow("chat.composer.collapse") })).toBeNull();
		expect(screen.queryByRole("button", { name: tNow("chat.composer.expand") })).toBeNull();

		act(() => {
			useComposer.getState().setCollapsed(SESSION, true);
		});

		// Normal-height collapsed state keeps textarea & bottom toolbar controls rendered.
		expect(document.querySelector(`textarea[data-composer="${SESSION}"]`)).not.toBeNull();
		expect(ta().value).toBe("Hello world");
		expect(screen.getByRole("button", { name: tNow("composer.send") })).toBeTruthy();
		expect(screen.getByRole("button", { name: tNow("chat.addMenu.add") })).toBeTruthy();

		// Top extras are hidden and replaced by one slim summary bar (no char count).
		expect(screen.queryByText(/Idea A/)).toBeNull();
		expect(document.querySelectorAll("img")).toHaveLength(0);
		expect(screen.queryByText(tNow("chat.composer.summaryChars", { count: 11 }))).toBeNull();
		const summaryIdeas = tNow("chat.composer.summaryIdeasOne");
		const summaryImages = tNow("chat.composer.summaryImages", { count: 2 });
		const summaryAnnotations = tNow("chat.composer.summaryAnnotationsOne");
		const summaryBar = screen.getByRole("button", { name: new RegExp(summaryIdeas) });
		expect(summaryBar.textContent).toContain(summaryImages);
		expect(summaryBar.textContent).toContain(summaryAnnotations);
		expect(summaryBar.textContent).toContain(tNow("chat.pendingUi.expand"));

		// Clicking the slim summary bar restores the full strip & attached ideas.
		fireEvent.click(summaryBar);
		expect(Boolean(useComposer.getState().collapsed[SESSION])).toBe(false);
		expect(screen.getByText(/Idea A/)).toBeTruthy();
		expect(document.querySelectorAll("img")).toHaveLength(2);

		// Adding an annotation auto-expands a collapsed composer.
		act(() => {
			useComposer.getState().setCollapsed(SESSION, true);
		});
		expect(useComposer.getState().collapsed[SESSION]).toBe(true);
		act(() => {
			useComposer.getState().addAnnotation(SESSION, { source: "message", text: "second quote" });
		});
		expect(useComposer.getState().collapsed[SESSION]).toBe(false);
		expect(screen.getByText(/Idea A/)).toBeTruthy();
	});

	it("applies dispatch prompt preset override on send and opens Settings via gear button", async () => {
		const idea = sampleIdea("idea-preset", "Respect dispatch preset");
		act(() => {
			useComposer.getState().addAttachedIdeas(SESSION, [idea]);
		});

		// Default preset ("先确认再动手") wraps outgoing idea prompt.
		fireEvent.click(screen.getByRole("button", { name: /先确认再动手/ }));
		fireEvent.click(screen.getByRole("button", { name: "设置派发预设" }));
		// Verify Settings opened on general section focused on ideasDispatchPresets.
		const { useUi } = await import("../../stores/ui");
		expect(useUi.getState().centerView).toBe("settings");
		expect(useUi.getState().settingsSection).toBe("general");
		expect(useUi.getState().settingsFocus).toBe("ideasDispatchPresets");
		act(() => useUi.getState().closeSettings());

		// Switch preset to "不加要求" for this session, then send.
		fireEvent.click(screen.getByRole("button", { name: /先确认再动手/ }));
		fireEvent.click(screen.getByRole("menuitemradio", { name: /不加要求/ }));

		h.rpcSend.mockResolvedValueOnce({});
		fireEvent.click(screen.getByRole("button", { name: tNow("composer.send") }));
		await waitFor(() => expect(useComposer.getState().attachedIdeas[SESSION]).toBeUndefined());

		const promptCalls = h.rpcSend.mock.calls.filter(
			([, cmd]) => cmd && typeof cmd === "object" && "type" in cmd && cmd.type === "prompt",
		);
		const lastMsg = (promptCalls[promptCalls.length - 1]?.[1] as { message?: string })?.message;
		expect(lastMsg).toBe("[想法] Respect dispatch preset");
	});
});
