// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BacklogItem, Workspace } from "../../lib/contracts";

const ipc = vi.hoisted(() => ({
	backlogList: vi.fn<() => Promise<BacklogItem[]>>(), listWorkspaces: vi.fn<() => Promise<Workspace[]>>(),
	backlogUpdate: vi.fn(), rpcStart: vi.fn(), rpcSend: vi.fn(), dispatchPrompt: vi.fn(), backlogBuildPrompt: vi.fn(),
}));
vi.mock("../../lib/ipc", () => ipc);
vi.mock("../../lib/events", () => ({ onBacklogChanged: async () => () => {} }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => path }));
// Quick capture is independent of the real panel/row/dock handoff being exercised here.
vi.mock("./IdeaCaptureBox", () => ({ IdeaCaptureBox: () => null }));

import { useComposer } from "../../stores/composer";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { tNow } from "../../stores/language";
import { useToasts } from "../../lib/toast";
import { draftMeta, usePendingSession } from "../sessions/pendingSession";
import { useSidebarStore } from "../sessions/sidebarStore";
import { useBacklog } from "./backlogStore";
import { IdeasCapsule } from "./IdeasCapsule";
import { IdeasPanel } from "./IdeasPanel";

const idea = (id: string, projectDir: string | null): BacklogItem => ({
	id, projectDir, text: `Idea ${id}`, kind: "idea", refs: [], status: "inbox", targetSessionId: null,
	createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", deletedAt: null,
});
const initialItems = [idea("one", "/alpha"), idea("two", "/alpha")];
const latestToast = () => {
	const items = useToasts.getState().items;
	return items[items.length - 1];
};

beforeEach(() => {
	vi.clearAllMocks();
	ipc.backlogList.mockReset().mockResolvedValue(initialItems);
	ipc.listWorkspaces.mockReset().mockResolvedValue([]);
	vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
	localStorage.clear();
	window.getSelection()?.removeAllRanges();
	useComposer.setState({ drafts: {}, draftIdeas: {}, attachedIdeas: {}, images: {}, files: {}, annotations: {}, collapsed: {}, focusNonce: {} });
	usePendingSession.setState({ drafts: {}, selectedId: null });
	useSessions.setState({ sessions: {}, workspaces: [] });
	useUi.setState({ selectedSessionId: null, selectedIds: new Set(), centerView: "session" });
	useSidebarStore.setState({ activeMode: "code" });
	useBacklog.setState({ items: initialItems, editBuffer: null, captureProject: null });
	useToasts.setState({ items: [] });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	for (const forbidden of [ipc.rpcStart, ipc.rpcSend, ipc.dispatchPrompt, ipc.backlogBuildPrompt, ipc.backlogUpdate]) {
		expect(forbidden).not.toHaveBeenCalled();
	}
});

async function openPanel() {
	render(<IdeasCapsule />);
	fireEvent.click(screen.getByRole("button", { name: tNow("backlog.capsuleAriaLabel") }));
	await screen.findAllByRole("button", { name: tNow("backlog.openInNewSession") });
}

function selectRows() {
	for (const checkbox of screen.getAllByTitle(tNow("backlog.select"))) fireEvent.click(checkbox);
}

describe("IdeasCapsule live session phases", () => {
	it("moves unaccepted completed deliveries with their own session while the panel stays open", async () => {
		const draft = usePendingSession.getState().open({ cwd: "/alpha", mode: "code" });
		const meta = draftMeta(usePendingSession.getState().drafts[draft]);
		const primary = { ...meta, id: "primary" };
		const other = { ...meta, id: "other" };
		useSessions.setState({ sessions: { primary, other } });
		const completed = {
			...idea("completed", "/alpha"), status: "dispatched" as const, targetSessionId: "primary",
			runCompletedAt: "2026-01-02T00:00:00Z",
		};
		const items: BacklogItem[] = [
			completed,
			{ ...completed, id: "other", text: "Idea other", targetSessionId: "other" },
			idea("pending", "/alpha"),
			{ ...completed, id: "finished", text: "Idea finished", status: "done" },
			{ ...completed, id: "trash", text: "Idea trash", deletedAt: "2026-01-03T00:00:00Z" },
		];
		useBacklog.setState({ items });
		ipc.backlogList.mockResolvedValue(items);
		await openPanel();

		const tab = (key: string) => screen.getByRole("tab", { name: new RegExp(`^${tNow(key)}`) });
		const counts = (pending: number, running: number, review: number) => {
			expect(tab("backlog.tabPending").textContent).toBe(`${tNow("backlog.tabPending")}${pending}`);
			expect(tab("backlog.tabRunning").textContent).toBe(`${tNow("backlog.tabRunning")}${running}`);
			expect(tab("backlog.tabReview").textContent).toBe(`${tNow("backlog.tabReview")}${review}`);
			expect(tab("backlog.tabFinished").textContent).toBe(`${tNow("backlog.tabFinished")}1`);
			expect(tab("backlog.tabTrash").textContent).toBe(`${tNow("backlog.tabTrash")}1`);
			expect(screen.getByRole("button", { name: tNow("backlog.capsuleAriaLabel") }).getAttribute("title"))
				.toBe(tNow("backlog.capsuleTitleWithCount", { count: pending + review }));
		};
		const setStatus = (id: "primary" | "other", status: "idle" | "working") => {
			act(() => useSessions.setState((state) => ({
				sessions: { ...state.sessions, [id]: { ...state.sessions[id], status } },
			})));
		};

		counts(1, 0, 2);
		expect(screen.getByText("Idea pending")).toBeTruthy();
		fireEvent.click(tab("backlog.tabReview"));
		expect(screen.getByText("Idea completed")).toBeTruthy();
		expect(screen.getByText("Idea other")).toBeTruthy();

		setStatus("other", "working");
		counts(1, 1, 1);
		expect(screen.getByText("Idea completed")).toBeTruthy();
		expect(screen.queryByText("Idea other")).toBeNull();

		setStatus("primary", "working");
		counts(1, 2, 0);
		expect(screen.queryByText("Idea completed")).toBeNull();
		fireEvent.click(tab("backlog.tabRunning"));
		expect(screen.getByText("Idea completed")).toBeTruthy();
		expect(screen.getByText("Idea other")).toBeTruthy();
		expect(screen.queryByText("Idea pending")).toBeNull();
		expect(screen.queryByText("Idea finished")).toBeNull();
		expect(screen.queryByText("Idea trash")).toBeNull();

		setStatus("primary", "idle");
		counts(1, 1, 1);
		expect(screen.queryByText("Idea completed")).toBeNull();
		expect(screen.getByText("Idea other")).toBeTruthy();
		fireEvent.click(tab("backlog.tabReview"));
		expect(screen.getByText("Idea completed")).toBeTruthy();
		expect(screen.queryByText("Idea other")).toBeNull();

		setStatus("other", "idle");
		counts(1, 0, 2);
		expect(screen.getByText("Idea completed")).toBeTruthy();
		expect(screen.getByText("Idea other")).toBeTruthy();
	});
});

describe("IdeasCapsule draft handoff", () => {
	it("guards two rapid clicks while preparing, leaves fill available, and closes only on success", async () => {
		const source = usePendingSession.getState().open({ cwd: "/source", mode: "chat" });
		useComposer.getState().setDraft(source, "Existing source input");
		useSidebarStore.setState({ activeMode: "chat" });
		// The project targets ES2021, whose Promise type has no withResolvers().
		let finish!: (workspaces: Workspace[]) => void;
		ipc.listWorkspaces.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
		await openPanel();
		const button = screen.getAllByRole("button", { name: tNow("backlog.openInNewSession") })[0];
		act(() => {
			fireEvent.click(button);
			fireEvent.click(button);
		});
		expect((button as HTMLButtonElement).disabled).toBe(true);
		expect((screen.getAllByRole("button", { name: tNow("backlog.fillCurrent") })[0] as HTMLButtonElement).disabled).toBe(false);
		expect(ipc.listWorkspaces).toHaveBeenCalledTimes(1);
		expect(Object.keys(usePendingSession.getState().drafts)).toEqual([source]);
		await act(async () => { finish([]); });
		await waitFor(() => expect(screen.queryByRole("button", { name: tNow("backlog.openInNewSession") })).toBeNull());
		const prepared = Object.values(usePendingSession.getState().drafts).filter((draft) => draft.id !== source);
		expect(prepared).toHaveLength(1);
		expect(useComposer.getState().attachedIdeas[prepared[0].id]).toEqual([
			{ id: "one", kind: "idea", text: "Idea one", images: [] },
		]);
		expect(useComposer.getState().drafts[source]).toBe("Existing source input");
		expect(useBacklog.getState().items.every((item) => item.status === "inbox")).toBe(true);
		expect(latestToast()?.text).toBe(tNow("backlog.openedDraftSingle"));
	});

	it("preserves batch selection and the open panel after failure, then prepares every project on success", async () => {
		useSidebarStore.setState({ activeMode: "chat" });
		const items = [idea("one", "/alpha"), idea("two", "/beta")];
		useBacklog.setState({ items });
		ipc.backlogList.mockResolvedValue(items);
		ipc.listWorkspaces.mockRejectedValueOnce(new Error("Workspace unavailable\nfull failure details"));
		await openPanel();
		selectRows();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(latestToast()?.kind).toBe("error"));
		expect(screen.getByText(tNow("backlog.selectedCount", { count: 2 }))).toBeTruthy();
		expect(screen.getAllByTitle(tNow("backlog.select")).every((element) => (element as HTMLInputElement).checked)).toBe(true);
		expect(usePendingSession.getState().drafts).toEqual({});
		expect(latestToast()?.text).toContain("Workspace unavailable\nfull failure details");
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(screen.queryByRole("button", { name: tNow("backlog.openInNewSession") })).toBeNull());
		const drafts = Object.values(usePendingSession.getState().drafts);
		expect(drafts.map((draft) => draft.cwd)).toEqual(["/alpha", "/beta"]);
		expect(drafts.map((draft) => useComposer.getState().attachedIdeas[draft.id]?.map((it) => it.text))).toEqual([["Idea one"], ["Idea two"]]);
		expect(usePendingSession.getState().selectedId).toBe(drafts[0].id);
		expect(latestToast()?.text).toBe(tNow("backlog.openedDraftMultiple", { count: 2 }));
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.capsuleAriaLabel") }));
		expect(screen.queryByText(tNow("backlog.selectedCount", { count: 2 }))).toBeNull();
		expect(useBacklog.getState().items).toEqual(items);
	});

	it("uses the selected local draft's directory for global ideas without overwriting its content or attachments", async () => {
		const source = usePendingSession.getState().open({ cwd: "/local-project", mode: "code" });
		useComposer.getState().setDraft(source, "Keep local draft");
		useComposer.getState().addImage(source, "/existing.png");
		const items = [idea("global", null)];
		useBacklog.setState({ items });
		ipc.backlogList.mockResolvedValue(items);
		await openPanel();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(usePendingSession.getState().selectedId).not.toBe(source));
		const selected = usePendingSession.getState().selectedId!;
		expect(usePendingSession.getState().drafts[selected].cwd).toBe("/local-project");
		expect(useComposer.getState().attachedIdeas[selected]).toEqual([
			{ id: "global", kind: "idea", text: "Idea global", images: [] },
		]);
		expect(useComposer.getState().drafts[source]).toBe("Keep local draft");
		expect(useComposer.getState().images[source].map((image) => image.path)).toEqual(["/existing.png"]);
	});

	it("prefers the selected real session's directory over an inactive local draft", async () => {
		const local = usePendingSession.getState().open({ cwd: "/local-project", mode: "code" });
		const real = { ...draftMeta(usePendingSession.getState().drafts[local]), id: "real", cwd: "/real-project" };
		useSessions.setState({ sessions: { real } });
		useUi.setState({ selectedSessionId: "real" });
		useComposer.getState().setDraft("real", "Keep real draft");
		const items = [idea("global", null)];
		useBacklog.setState({ items });
		ipc.backlogList.mockResolvedValue(items);
		await openPanel();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(useUi.getState().selectedSessionId).toBeNull());
		const selected = usePendingSession.getState().selectedId!;
		expect(usePendingSession.getState().drafts[selected].cwd).toBe("/real-project");
		expect(useComposer.getState().drafts.real).toBe("Keep real draft");
	});

	it("keeps global ideas selected when no directory can be resolved", async () => {
		const items = [idea("global", null)];
		useBacklog.setState({ items });
		ipc.backlogList.mockResolvedValue(items);
		await openPanel();
		selectRows();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(latestToast()?.text).toContain(tNow("backlog.noProjectDirInMode")));
		expect(screen.getByText(tNow("backlog.selectedCount", { count: 1 }))).toBeTruthy();
		expect(usePendingSession.getState().drafts).toEqual({});
	});

	it("still attaches selected ideas into the current draft rather than replacing or sending it", async () => {
		const source = usePendingSession.getState().open({ cwd: "/alpha", mode: "code" });
		useComposer.getState().setDraft(source, "Existing text");
		await openPanel();
		selectRows();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.fillCurrent") }));
		expect(useComposer.getState().drafts[source]).toBe("Existing text");
		expect(useComposer.getState().attachedIdeas[source]).toEqual([
			{ id: "one", kind: "idea", text: "Idea one", images: [] },
			{ id: "two", kind: "idea", text: "Idea two", images: [] },
		]);
		expect(Object.keys(usePendingSession.getState().drafts)).toEqual([source]);
		expect(screen.queryByText(tNow("backlog.selectedCount", { count: 2 }))).toBeNull();
	});

	it("clears panel selection only when the asynchronous handoff reports full success", async () => {
		const handoff = vi.fn<(items: BacklogItem[]) => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		render(<IdeasPanel items={initialItems} currentProject="/alpha" opening={false} onOpenInNewSession={handoff} />);
		selectRows();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(handoff).toHaveBeenCalledTimes(1));
		expect(screen.getByText(tNow("backlog.selectedCount", { count: 2 }))).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.openInNewSession") }));
		await waitFor(() => expect(screen.queryByText(tNow("backlog.selectedCount", { count: 2 }))).toBeNull());
		expect(handoff).toHaveBeenNthCalledWith(1, initialItems);
		expect(handoff).toHaveBeenNthCalledWith(2, initialItems);
	});

	it("selects and deselects only the items in the project whose heading was clicked", () => {
		const items = [idea("one", "/alpha"), idea("two", "/alpha"), idea("three", "/beta")];
		render(<IdeasPanel items={items} currentProject="/alpha" opening={false} onOpenInNewSession={vi.fn(async () => true)} />);
		const alpha = within(screen.getByRole("heading", { name: /alpha/ })).getByText("alpha");
		const beta = screen.getByRole("checkbox", { name: /beta/ }) as HTMLInputElement;

		fireEvent.click(alpha);
		expect(screen.getByText(tNow("backlog.selectedCount", { count: 2 }))).toBeTruthy();
		expect(beta.checked).toBe(false);
		fireEvent.click(alpha);
		expect(screen.queryByText(tNow("backlog.selectedCount", { count: 2 }))).toBeNull();
	});
});
