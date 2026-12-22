// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta, Workspace } from "./lib/contracts";

const backend = vi.hoisted(() => ({ sessions: [] as SessionMeta[], workspaces: [] as Workspace[] }));
const notification = vi.hoisted(() => ({
	target: null as string | null,
	click: undefined as (() => void) | undefined,
}));
const overlayMounts = vi.hoisted(() => ({
	settings: 0,
	diagnose: 0,
	shareImage: 0,
	newSession: 0,
	resumeCwd: 0,
	resumeModel: 0,
}));
const settingsThrow = vi.hoisted(() => ({ message: null as string | null }));
const broken = vi.hoisted(() => ({
	session: null as string | null,
	doc: null as string | null,
	draft: null as string | null,
	fork: null as string | null,
	aside: null as string | null,
}));
const moduleFailure = "Failed to fetch dynamically imported module: /src/features/chat/SessionView.tsx";
vi.mock("@tauri-apps/api/core", () => ({
	invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
		if (cmd === "notify_take_session_target") {
			const target = notification.target;
			notification.target = null;
			return target;
		}
		if (cmd === "list_sessions") return backend.sessions;
		if (cmd === "get_session_meta") {
			const sid = args?.sessionId;
			return backend.sessions.find((s) => s.id === sid) ?? null;
		}
		if (cmd === "list_workspaces") return backend.workspaces;
		if (cmd === "get_transcript") return { sessionId: "a", items: [], nextOffset: 0, reset: true, tailId: null };
		if (cmd.startsWith("privacy")) return { entries: [], rules: [] };
		if (cmd.startsWith("list_") || cmd.endsWith("_list") || cmd.endsWith("_turns")) return [];
		return null;
	}),
	convertFileSrc: (path: string) => path,
	Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({
	listen: vi.fn(async (event: string, handler: () => void) => {
		if (event !== "notification:session-clicked") return () => {};
		notification.click = handler;
		return () => { if (notification.click === handler) notification.click = undefined; };
	}),
	emit: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
	hide: vi.fn(), onFocusChanged: async () => () => {}, onResized: async () => () => {},
	isFullscreen: async () => false, setTitle: async () => {}, label: "main",
}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("./features/settings/useStartupImageGc", () => ({ useStartupImageGc() {} }));
vi.mock("./features/heatmap/doctorStore", () => ({ useDoctorAutoScheduler() {} }));
vi.mock("./features/todos/store", () => ({ startTodos() {} }));
vi.mock("./stores/ompUpdate", () => ({
	useOmpUpdate: { getState: () => ({ checkOnStartup: async () => {} }) },
	watchOmpUpdateChecks: () => () => {}, watchOmpStaleness: () => () => {},
}));
vi.mock("./stores/appUpdate", () => ({
	useAppUpdate: { getState: () => ({ checkOnStartup: async () => {} }) },
	watchAppUpdateChecks: () => () => {},
}));
vi.mock("./stores/ompInstall", () => ({ useOmpInstall: { getState: () => ({ checkOnStartup: async () => {} }) } }));
vi.mock("./features/omp-install/OmpInstallDialog", () => ({ OmpInstallDialog: () => null }));
vi.mock("./lib/nativeShortcuts", () => ({ installNativeShortcuts: () => () => {} }));
vi.mock("./features/shortcuts/dispatcher", () => ({ installShortcutDispatcher: () => () => {} }));
vi.mock("./features/sessions/SessionSidebar", () => ({ SessionSidebar: () => <div data-testid="sidebar" /> }));
vi.mock("./features/chat/SessionView", () => ({
	SessionView: ({ sessionId }: { sessionId: string }) => {
		if (broken.session === sessionId) throw new TypeError(moduleFailure);
		return <div data-testid="session">{sessionId}</div>;
	},
}));
vi.mock("./features/chat/Composer", () => ({
	Composer: ({ sessionId }: { sessionId: string }) => {
		if (broken.draft === sessionId) throw new Error("Draft composer failed");
		return <div data-testid="composer">{sessionId}</div>;
	},
}));
vi.mock("./features/sessions/ForkDraftView", () => ({
	ForkDraftView: () => {
		const id = useForkDraft((s) => s.draft?.id);
		if (broken.fork === id) throw new Error("Fork composer failed");
		return <div data-testid="fork">{id}</div>;
	},
}));
vi.mock("./features/editor/DocView", () => ({
	DocView: ({ path }: { path: string }) => {
		if (broken.doc === path) throw new Error("Editor failed");
		return <div data-testid="doc">{path}</div>;
	},
}));
vi.mock("./features/home/StartPage", () => ({ StartPage: () => <div data-testid="home">home</div> }));
vi.mock("./features/inbox/InboxPage", () => ({ InboxPage: () => <div data-testid="inbox">inbox</div> }));
vi.mock("./features/settings/SettingsOverlay", () => ({
	SettingsOverlay: ({ open = true }: { open?: boolean }) => {
		overlayMounts.settings += 1;
		if (settingsThrow.message) {
			throw new DOMException(settingsThrow.message, "NotFoundError");
		}
		return <div data-testid="settings-overlay" data-open={String(open)} />;
	},
}));
vi.mock("./components/CenterHeader", () => ({ CenterHeader: () => null, CENTER_WITHOUT_RIGHT_PANEL: { has: (view: string) => ["inbox", "schedules", "skills"].includes(view) } }));
vi.mock("./components/BottomBar", () => ({ BottomBar: () => null }));
vi.mock("./components/RightPanelHeader", () => ({ RightPanelHeader: () => null }));
vi.mock("./components/RightPanelEmptyState", () => ({ RightPanelEmptyState: () => null }));
vi.mock("./features/sessions/useTabBadges", () => ({ useTabBadges: () => ({}) }));
vi.mock("./features/explorer/FileExplorer", () => ({
	FileExplorer: () => {
		const id = useUi((s) => s.selectedSessionId);
		if (broken.aside !== null && broken.aside === id) throw new Error("Explorer failed");
		return <div data-testid="explorer">{id}</div>;
	},
}));
vi.mock("./features/git/GitPanel", () => ({ GitPanel: () => <div data-testid="git" /> }));
vi.mock("./features/backlog/QuickCapture", () => ({ QuickCapture: () => null }));
vi.mock("./features/sidechat/HandbackDialog", () => ({ HandbackDialog: () => null }));
vi.mock("./features/diagnose/DiagnoseDialog", () => ({
	DiagnoseDialog: () => {
		overlayMounts.diagnose += 1;
		return <div data-testid="diagnose-dialog" />;
	},
}));
vi.mock("./features/chat/share/ShareImageDialog", () => ({
	ShareImageDialog: () => {
		overlayMounts.shareImage += 1;
		return <div data-testid="share-image-dialog" />;
	},
}));
vi.mock("./features/git/NewSessionDialog", () => ({
	NewSessionDialog: () => {
		overlayMounts.newSession += 1;
		return <div data-testid="new-session-dialog" />;
	},
}));
vi.mock("./features/sessions/ResumeMissingCwdDialog", () => ({
	ResumeMissingCwdDialog: () => {
		overlayMounts.resumeCwd += 1;
		return <div data-testid="resume-cwd-dialog" />;
	},
}));
vi.mock("./features/sessions/ResumeMissingModelDialog", () => ({
	ResumeMissingModelDialog: () => {
		overlayMounts.resumeModel += 1;
		return <div data-testid="resume-model-dialog" />;
	},
}));

import App from "./App";
import { useUi } from "./stores/ui";
import { useSessions } from "./stores/sessions";
import { useSidebarStore } from "./features/sessions/sidebarStore";
import { usePendingSession } from "./features/sessions/pendingSession";
import { openForkDraft, useForkDraft } from "./features/sessions/forkDraft";
import { startNewSession } from "./features/sessions/newSession";
import { tNow } from "./stores/language";

const session = (id: string, mode: SessionMeta["mode"]): SessionMeta => ({
	id, mode, cwd: `/repo/${id}`, file: `/sessions/${id}.jsonl`, title: id, label: "",
	status: "idle", updatedAt: "2026-01-02T00:00:00Z", createdAt: "2026-01-01T00:00:00Z",
	workspaceId: id, lastAssistant: "answer", live: false,
} as SessionMeta);

beforeEach(() => {
	overlayMounts.settings = 0;
	overlayMounts.diagnose = 0;
	overlayMounts.shareImage = 0;
	overlayMounts.newSession = 0;
	overlayMounts.resumeCwd = 0;
	overlayMounts.resumeModel = 0;
	localStorage.clear();
	notification.target = null;
	notification.click = undefined;
	backend.sessions = [session("a", "code"), session("b", "work")];
	backend.workspaces = [{ id: "a", path: "/repo/a", name: "A", kind: "project", mode: "code", sort: 0 }];
	useSessions.setState({ sessions: Object.fromEntries(backend.sessions.map((s) => [s.id, s])), workspaces: backend.workspaces, hasLoaded: false, loadError: null });
	useSidebarStore.setState({ activeMode: "code" });
	usePendingSession.setState({ drafts: {}, selectedId: null });
	useForkDraft.setState({ draft: null });
	useUi.setState({ centerView: "home", previousCenterView: null, selectedSessionId: null, lastSessionId: null, docPath: null, sidebarOpen: false, rightOpen: false, rightTab: null, rightMaximized: false, modal: null });
});
afterEach(() => {
	cleanup();
	broken.session = broken.doc = broken.draft = broken.fork = broken.aside = null;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("shell navigation ownership", () => {
	it("opens the notification's session instead of leaving the foreground conversation selected", async () => {
		useUi.getState().selectSession("a");
		useUi.getState().setRightTab("files");
		useUi.getState().setRightMaximized(true);
		const view = render(<App />);
		await waitFor(() => expect(notification.click).toBeDefined());

		await act(async () => {
			notification.target = "b";
			notification.click?.();
		});

		expect((await view.findByTestId("session")).textContent).toBe("b");
		expect(useSidebarStore.getState().activeMode).toBe("work");
	});

	it("opens a notification clicked before the listener started, even if the target is not in the loaded page", async () => {
		useSessions.setState({ sessions: { a: backend.sessions[0] } });
		useUi.setState({ lastSessionId: "a" });
		notification.target = "b";
		const view = render(<App />);

		expect((await view.findByTestId("session")).textContent).toBe("b");
		act(() => useSessions.setState({ hasLoaded: true }));
		expect(view.getByTestId("session").textContent).toBe("b");
	});

	it("keeps the active view when an old notification refers to a missing session", async () => {
		useUi.getState().selectSession("a");
		const view = render(<App />);
		await view.findByTestId("session");
		await act(async () => {
			notification.target = "deleted";
			notification.click?.();
		});
		expect(view.getByTestId("session").textContent).toBe("a");
	});

	it("returns from notification settings to the session that sent the test", async () => {
		useUi.getState().selectSession("a");
		useUi.getState().openSettings("notifications");
		const view = render(<App />);
		expect((await view.findByTestId("settings-overlay")).dataset.open).toBe("true");
		await act(async () => {
			notification.target = "a";
			notification.click?.();
		});
		expect((await view.findByTestId("session")).textContent).toBe("a");
		expect(view.queryByTestId("settings-overlay")?.dataset.open).not.toBe("true");
	});

	it("72: follows a cross-space selection with the sidebar unmounted", async () => {
		const view = render(<App />);
		act(() => useUi.getState().selectSession("b"));
		await waitFor(() => expect(useSidebarStore.getState().activeMode).toBe("work"));
		expect((await view.findByTestId("session")).textContent).toBe("b");
		act(() => useUi.getState().setSidebarOpen(true));
		expect(view.getByTestId("sidebar")).toBeTruthy();
		expect(useSidebarStore.getState().activeMode).toBe("work");
	});

	it("72: follows the selected session when its metadata arrives later", async () => {
		useSessions.setState({ sessions: {} });
		render(<App />);
		act(() => useUi.getState().selectSession("b"));
		act(() => useSessions.getState().upsert([session("b", "work")]));
		await waitFor(() => expect(useSidebarStore.getState().activeMode).toBe("work"));
	});

	it("74: new-session navigation replaces a fork draft in the rendered center", async () => {
		const view = render(<App />);
		act(() => openForkDraft("a"));
		expect(await view.findByTestId("fork")).toBeTruthy();
		await act(async () => { await startNewSession(); });
		const id = usePendingSession.getState().selectedId;
		expect(id).toBeTruthy();
		expect(useForkDraft.getState().draft).toBeNull();
		expect((await view.findByTestId("composer")).textContent).toBe(id);
		expect(view.queryByTestId("fork")).toBeNull();
	});

	it("74: new-session without a workspace clears fork priority and shows the launcher", async () => {
		useSessions.setState({ workspaces: [] });
		const view = render(<App />);
		act(() => openForkDraft("a"));
		await act(async () => { await startNewSession(); });
		expect(useForkDraft.getState().draft).toBeNull();
		expect(usePendingSession.getState().selectedId).toBeNull();
		expect(view.queryByTestId("fork")).toBeNull();
		expect(view.getByTestId("home")).toBeTruthy();
	});

	it.each(["settings", "inbox"] as const)("75: preserves %s opened before startup loading completes", async (page) => {
		useUi.setState({ lastSessionId: "a" });
		render(<App />);
		act(() => page === "settings" ? useUi.getState().openSettings() : useUi.getState().setCenter(page));
		act(() => useSessions.setState({ hasLoaded: true }));
		expect(useUi.getState().centerView).toBe(page);
		expect(useUi.getState().selectedSessionId).toBeNull();
	});

	it.each(["b", "missing"])("75: a last session outside the launch space (%s) cannot clear a user page", (last) => {
		useUi.setState({ lastSessionId: last });
		render(<App />);
		act(() => useUi.getState().setCenter("inbox"));
		act(() => useSessions.setState({ hasLoaded: true }));
		expect(useUi.getState().centerView).toBe("inbox");
		expect(useUi.getState().lastSessionId).toBe(last);
	});

	it("75: returning home during loading is still explicit navigation", () => {
		useUi.setState({ lastSessionId: "a" });
		const view = render(<App />);
		act(() => { useUi.getState().setCenter("inbox"); useUi.getState().setCenter("home"); });
		act(() => useSessions.setState({ hasLoaded: true }));
		expect(view.getByTestId("home")).toBeTruthy();
		expect(useUi.getState().selectedSessionId).toBeNull();
	});

	it("75: still restores the last session on an untouched launch page", async () => {
		useUi.setState({ lastSessionId: "a" });
		const view = render(<App />);
		act(() => useSessions.setState({ hasLoaded: true }));
		expect((await view.findByTestId("session")).textContent).toBe("a");
	});

	it("D5-2: restores an older lastSessionId via get_session_meta when outside the initial bootstrap slice", async () => {
		const older = session("old-code", "code");
		backend.sessions = [...backend.sessions, older];
		// Bootstrap loaded only recent sessions (does not contain `old-code`), with `hasMore: true`.
		useSessions.setState({
			sessions: { a: session("a", "code") },
			hasMore: true,
			hasLoaded: false,
		});
		useUi.setState({ lastSessionId: "old-code" });
		const view = render(<App />);
		act(() => useSessions.setState({ hasLoaded: true }));
		expect((await view.findByTestId("session")).textContent).toBe("old-code");
		expect(useSessions.getState().sessions["old-code"]).toEqual(older);
	});

	it("gates lazy overlays behind open state so closed overlays never mount on cold start", async () => {
		const view = render(<App />);
		expect(overlayMounts).toEqual({
			settings: 0,
			diagnose: 0,
			shareImage: 0,
			newSession: 0,
			resumeCwd: 0,
			resumeModel: 0,
		});

		act(() => useUi.getState().openModal("new-session", {}));
		await waitFor(() => expect(view.getByTestId("new-session-dialog")).toBeTruthy());
		expect(overlayMounts.newSession).toBeGreaterThan(0);
		expect(overlayMounts.settings).toBe(0);
		expect(overlayMounts.diagnose).toBe(0);

		act(() => useUi.getState().closeModal());
		expect(view.queryByTestId("new-session-dialog")).toBeNull();

		act(() => useUi.getState().openSettings());
		await waitFor(() => expect(view.getByTestId("settings-overlay")).toBeTruthy());
		expect(overlayMounts.settings).toBeGreaterThan(0);
		expect(view.getByTestId("settings-overlay").getAttribute("data-open")).toBe("true");

		act(() => useUi.getState().closeSettings());
		expect(view.getByTestId("settings-overlay").getAttribute("data-open")).toBe("false");
	});

	it("isolates SettingsOverlay errors in OverlayErrorBoundary without crashing the app", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		settingsThrow.message = "The object can not be found here.";
		try {
			const view = render(<App />);
			act(() => useUi.getState().openSettings());
			const dialog = await waitFor(() => view.getByRole("alertdialog"));
			expect(dialog.textContent).toContain("The object can not be found here.");
			expect(view.getByTestId("home")).toBeTruthy();

			settingsThrow.message = null;
			const closeBtn = dialog.querySelector("button");
			expect(closeBtn).toBeTruthy();
			act(() => {
				closeBtn?.click();
			});
			expect(useUi.getState().centerView).toBe("home");
			expect(view.queryByRole("alertdialog")).toBeNull();
		} finally {
			settingsThrow.message = null;
			errorSpy.mockRestore();
		}
	});
});

describe("shell render recovery", () => {
	beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

	it.each(["home", "another session"] as const)("leaves a failed session for %s without reloading", async (target) => {
		const probe = vi.fn();
		vi.stubGlobal("fetch", probe);
		broken.session = "a";
		const view = render(<App />);
		act(() => useUi.getState().selectSession("a"));
		await view.findByRole("button", { name: tNow("shell.reloadApp") });
		expect(view.queryByRole("button", { name: tNow("common.retry") })).toBeNull();
		act(() => {
			if (target === "home") useUi.getState().leaveSession();
			else useUi.getState().selectSession("b");
		});
		const content = await view.findByTestId(target === "home" ? "home" : "session");
		expect(content.textContent).toBe(target === "home" ? "home" : "b");
		expect(view.queryByText(moduleFailure)).toBeNull();
		expect(probe).not.toHaveBeenCalled();
	});

	it("clears an editor error on document navigation without remounting a healthy editor", async () => {
		broken.doc = "/broken.md";
		const view = render(<App />);
		act(() => useUi.getState().openDoc("/broken.md"));
		await view.findByText("Editor failed");
		act(() => useUi.getState().openDoc("/first.md"));
		const editor = await view.findByTestId("doc");
		expect(editor.textContent).toBe("/first.md");
		act(() => useUi.getState().openDoc("/second.md"));
		expect(view.getByTestId("doc")).toBe(editor);
		expect(editor.textContent).toBe("/second.md");
	});

	it("clears a local draft error when switching to another local draft", async () => {
		const a = usePendingSession.getState().open({ cwd: "/repo/a" });
		const b = usePendingSession.getState().open({ cwd: "/repo/b" });
		broken.draft = a;
		const view = render(<App />);
		act(() => {
			usePendingSession.getState().select(a);
			useUi.getState().setCenter("session");
		});
		await view.findByText("Draft composer failed");
		act(() => usePendingSession.getState().select(b));
		expect((await view.findByTestId("composer")).textContent).toBe(b);
	});

	it("clears a fork draft error when switching to another fork draft", async () => {
		broken.fork = openForkDraft("a");
		const view = render(<App />);
		await view.findByText("Fork composer failed");
		act(() => openForkDraft("a", "another-answer"));
		expect((await view.findByTestId("fork")).textContent).toBe(useForkDraft.getState().draft?.id);
	});

	it("retries a regular error in the current view rather than probing for reload", async () => {
		const probe = vi.fn();
		vi.stubGlobal("fetch", probe);
		broken.doc = "/current.md";
		const view = render(<App />);
		act(() => useUi.getState().openDoc("/current.md"));
		const retry = await view.findByRole("button", { name: tNow("common.retry") });
		expect(view.queryByRole("button", { name: tNow("shell.reloadApp") })).toBeNull();
		broken.doc = null;
		fireEvent.click(retry);
		expect((await view.findByTestId("doc")).textContent).toBe("/current.md");
		expect(probe).not.toHaveBeenCalled();
	});

	it("recovers the right panel on session and tab changes while keeping a healthy panel mounted", async () => {
		const view = render(<App />);
		broken.aside = "a";
		act(() => {
			// Each session remembers its own panel. Keep the same tab visible across the switch.
			useUi.getState().selectSession("b");
			useUi.getState().setRightTab("explorer");
			useUi.getState().selectSession("a");
			useUi.getState().setRightTab("explorer");
		});
		await view.findByText("Explorer failed");
		act(() => useUi.getState().selectSession("b"));
		const explorer = await view.findByTestId("explorer");
		expect(explorer.textContent).toBe("b");
		broken.aside = null;
		act(() => useUi.getState().selectSession("a"));
		expect(view.getByTestId("explorer")).toBe(explorer);
		expect(explorer.textContent).toBe("a");
		broken.aside = "b";
		act(() => useUi.getState().selectSession("b"));
		await view.findByText("Explorer failed");
		act(() => useUi.getState().setRightTab("git"));
		expect(await view.findByTestId("git")).toBeTruthy();
		expect(view.queryByText("Explorer failed")).toBeNull();
	});

	it.each(["disconnected", "HTML fallback"] as const)("preserves workbench when reload sees %s", async (failure) => {
		const probe = vi.fn(async () => {
			if (failure === "disconnected") throw new TypeError("Failed to fetch");
			return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
		});
		vi.stubGlobal("fetch", probe);
		broken.session = "a";
		const view = render(<App />);
		act(() => useUi.getState().selectSession("a"));
		const reload = await view.findByRole("button", { name: tNow("shell.reloadApp") });
		expect(probe).not.toHaveBeenCalled();
		fireEvent.click(reload);
		await view.findByText(tNow("shell.reloadDevUnavailable"));
		expect(probe).toHaveBeenCalledWith("/@vite/client", expect.objectContaining({ cache: "no-store" }));
		act(() => useUi.getState().leaveSession());
		expect(view.getByTestId("home")).toBeTruthy();
	});

	it("closes failed settings without rerendering the hidden failure", async () => {
		const view = render(<App />);
		act(() => useUi.getState().openSettings());
		await view.findByTestId("settings-overlay");
		act(() => useUi.getState().closeSettings());

		settingsThrow.message = "Importing a module script failed.";
		try {
			act(() => useUi.getState().openSettings());
			const dialog = within(await view.findByRole("alertdialog"));
			expect(dialog.getByRole("button", { name: tNow("shell.reloadApp") })).toBeTruthy();
			const beforeClose = overlayMounts.settings;
			fireEvent.click(dialog.getByRole("button", { name: tNow("common.close") }));
			expect(view.queryByRole("alertdialog")).toBeNull();
			expect(view.getByTestId("home")).toBeTruthy();
			expect(overlayMounts.settings).toBe(beforeClose);
		} finally {
			settingsThrow.message = null;
		}
	});
});
