// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as IpcModule from "../../lib/ipc";
import type { PendingUiRequest } from "../../lib/contracts";
import { emptySessionLive, useLive } from "../../stores/live";
import type { AskRoute } from "./ask/AskPanel";

const SID = "ask-composer-vis";

const h = vi.hoisted(() => ({
	canUseAside: true,
	route: null as AskRoute | null,
	awaiting: false,
}));

vi.mock("../../lib/ipc", async (importOriginal) => {
	const orig = await importOriginal<typeof IpcModule>();
	return {
		...orig,
		getTranscript: vi.fn(async () => ({ items: [], nextOffset: 0, reset: false })),
		gitSessionTurns: vi.fn(async () => []),
		rpcPendingUi: vi.fn(async () => []),
		rpcSend: vi.fn(async () => ({})),
	};
});
vi.mock("../../lib/events", () => ({
	onTreeNavigated: async () => () => {},
}));
vi.mock("./ChatTrace", () => ({ ChatTrace: () => null }));
vi.mock("./AnnotationMarkers", () => ({ AnnotationMarkers: () => null }));
vi.mock("./Composer", () => ({
	Composer: ({ sessionId }: { sessionId: string }) => (
		<textarea data-testid={`composer-${sessionId}`} data-composer={sessionId} />
	),
}));
vi.mock("./MessageList", () => ({ MessageList: () => null }));
vi.mock("./PendingUiCard", () => ({
	PendingUiCard: ({ req }: { req: { request?: { id?: string } } }) => (
		<div data-testid="pending-ui-card">{req.request?.id}</div>
	),
}));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));
vi.mock("./share/ShareSelectionBar", () => ({ ShareSelectionBar: () => null }));
vi.mock("./subagents/TopCapsule", () => ({ TopCapsule: () => null }));
vi.mock("./ask/AskPanel", () => ({
	AskPanel: () => <div data-testid="dock-ask-panel" />,
	useAskRouting: () => ({
		route: h.route,
		awaiting: h.awaiting,
		submit: () => {},
		cancel: () => {},
	}),
	useCanDockAskAside: () => h.canUseAside,
	useAskPanelLifecycle: () => {},
}));

import { SessionView } from "./SessionView";

const askReq: PendingUiRequest = {
	sessionId: SID,
	receivedAt: "",
	request: {
		type: "extension_ui_request",
		id: "ask-1",
		method: "select",
		title: "Pick one",
		options: ["A", "B"],
	},
};

const otherReq: PendingUiRequest = {
	sessionId: SID,
	receivedAt: "",
	request: {
		type: "extension_ui_request",
		id: "confirm-1",
		method: "confirm",
		title: "Proceed?",
	},
};

const activeRoute: AskRoute = {
	req: askReq,
	spec: {
		toolCallId: "t-ask",
		questions: [{ id: "q1", question: "Pick one", options: [{ label: "A" }, { label: "B" }], multi: false }],
	},
	match: {
		requestId: "ask-1",
		method: "select",
		qIndex: 0,
		total: 1,
		selectedCount: 0,
		optionByLabel: { A: "A", B: "B" },
		otherOption: null,
		doneOption: null,
	},
	resolution: { kind: "present" },
};

beforeEach(() => {
	h.canUseAside = true;
	h.route = activeRoute;
	h.awaiting = false;
	useLive.setState({
		sessions: {
			[SID]: { ...emptySessionLive(), pendingUi: [askReq] },
		},
	});
});

afterEach(cleanup);

describe("SessionView composer visibility during ask", () => {
	it("keeps Composer visible when canUseAside is true and an ask is active", () => {
		render(<SessionView sessionId={SID} />);
		const composerWrapper = screen.getByTestId(`composer-${SID}`).parentElement!;
		expect(composerWrapper.className).not.toContain("hidden");
		expect(screen.queryByTestId("dock-ask-panel")).toBeNull();
	});

	it("hides Composer and renders dock AskPanel when canUseAside is false", () => {
		h.canUseAside = false;
		render(<SessionView sessionId={SID} />);
		const composerWrapper = screen.getByTestId(`composer-${SID}`).parentElement!;
		expect(composerWrapper.className).toContain("hidden");
		expect(screen.getByTestId("dock-ask-panel")).toBeTruthy();
	});

	it("still hides Composer when otherPendingUi is non-empty even if canUseAside is true", () => {
		useLive.setState({
			sessions: {
				[SID]: { ...emptySessionLive(), pendingUi: [askReq, otherReq] },
			},
		});
		render(<SessionView sessionId={SID} />);
		const composerWrapper = screen.getByTestId(`composer-${SID}`).parentElement!;
		expect(composerWrapper.className).toContain("hidden");
		expect(screen.getByTestId("pending-ui-card").textContent).toBe("confirm-1");
	});
});
