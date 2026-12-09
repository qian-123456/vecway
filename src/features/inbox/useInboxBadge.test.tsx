// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMeta } from "../../lib/contracts";
import { useSessions } from "../../stores/sessions";
import { useTodos } from "../todos/store";
import { useSettings } from "../settings/store";
import { useInboxBadge, useModeActivity } from "./useInboxBadge";

vi.mock("../todos/store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../todos/store")>();
	return { ...actual, startTodos: vi.fn(async () => {}) };
});

function mkSession(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
	return {
		id,
		tool: "omp",
		file: `/tmp/${id}.jsonl`,
		cwd: "/repo",
		title: id,
		label: "",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		parentId: null,
		forkDepth: 0,
		status: "idle",
		unread: false,
		pending: null,
		live: false,
		externalPid: null,
		pinned: false,
		archived: false,
		workspaceId: "w1",
		repoRoot: null,
		git: null,
		result: null,
		lastAssistant: null,
		model: null,
		attention: null,
		mode: "code",
		groupId: null,
		createdByApp: true,
		...overrides,
	};
}

function Probe() {
	const badge = useInboxBadge();
	const modeActivity = useModeActivity();
	return (
		<div>
			<span data-testid="badge">{badge}</span>
			<span data-testid="work">{`${modeActivity.work?.badge ?? 0}/${modeActivity.work?.running ?? 0}`}</span>
		</div>
	);
}

describe("useInboxBadge and useModeActivity with on-demand summary", () => {
	beforeEach(() => {
		useSettings.setState({ settings: { inboxWindowHours: 24 } as never });
		useTodos.setState({ todos: [] });
		useSessions.setState({
			sessions: {},
			workspaces: [],
			summary: null,
			hasMore: false,
			summaryWindowHours: null,
		});
	});

	afterEach(cleanup);

	it("preserves cross-space badge and mode activity from Rust summary when sessions are partially loaded", () => {
		const loaded = mkSession("s1", { mode: "code", attention: "unread", unread: true });
		useSessions.setState({
			sessions: { s1: loaded },
			hasMore: true,
			summaryWindowHours: 24,
			summary: {
				totalSessions: 500,
				byWorkspace: { "code|w1": 400, "work|w2": 100 },
				byCwd: {},
				byGroup: {},
				modeActivity: {
					code: { badge: 1, running: 0 },
					work: { badge: 3, running: 2 },
				},
				inboxSessionBadge: 4,
			},
		});

		render(<Probe />);
		expect(screen.getByTestId("badge").textContent).toBe("4");
		expect(screen.getByTestId("work").textContent).toBe("3/2");
	});
});
