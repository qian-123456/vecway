import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../../lib/contracts";
import type { TurnStep } from "../turnGrouping";
import ompWorkspaceSpaceBuilder from "../../../../extension/vecway-space";
import {
	SPACE_STATUS_KEY,
	parseSavedSpaceBuilderState,
	parseSpaceBuilderSessionState,
	slugifySpaceId,
} from "./spaceBuilderStatus";
import {
	_resetSpaceBuilderStore,
	handleSpaceStatusFrame,
	useSpaceBuilder,
} from "./spaceBuilderStore";
import { extractTurnProposedSpaceDrafts } from "./SpaceTurnCard";

afterEach(() => {
	_resetSpaceBuilderStore();
	delete process.env.OMPWS_DATA_DIR;
});

function createFakeZod() {
	const node = () => ({
		optional: () => node(),
		describe: () => node(),
	});
	return {
		object: () => node(),
		string: () => node(),
		number: () => node(),
		boolean: () => node(),
		array: () => node(),
		enum: () => node(),
		unknown: () => node(),
	};
}

describe("spaceBuilderStatus parsers & store", () => {
	it("returns idle empty state for undefined/empty status text and rejects invalid JSON", () => {
		expect(parseSpaceBuilderSessionState(undefined)).toEqual({ mode: "idle", drafts: [] });
		expect(parseSpaceBuilderSessionState("")).toEqual({ mode: "idle", drafts: [] });
		expect(parseSpaceBuilderSessionState("not-json")).toBeNull();
		expect(parseSpaceBuilderSessionState(JSON.stringify({ v: 99, drafts: [] }))).toBeNull();
	});

	it("parses valid status payload and normalizes icons, approval modes, and built-in id guard", () => {
		const raw = JSON.stringify({
			v: 1,
			mode: "active",
			lastProposedDraftId: "space-draft-1",
			drafts: [
				{
					v: 1,
					draftId: "space-draft-1",
					status: "pending",
					draft: {
						id: "code", // built-in id must be stripped so built-ins cannot be overwritten as custom
						name: "  Technical Writing  ",
						icon: "PEN",
						hasProjects: false,
						promptHeader: "You are a concise technical editor.",
						engineeringFooter: false,
						promptFooter: "Deliver clean markdown.",
						defaultModel: "anthropic/claude-sonnet-4",
						defaultThinking: "medium",
						defaultApprovalMode: "write",
						rationale: "专为技术写作打造的无项目空间。",
					},
				},
				{
					v: 1,
					draftId: "space-draft-2",
					status: "saved",
					draft: {
						id: "custom-data",
						name: "Data Lab",
						icon: "unknown-icon",
						hasProjects: true,
						promptHeader: "Analyze data carefully.",
						engineeringFooter: true,
						defaultApprovalMode: "invalid-mode",
					},
				},
			],
		});

		const state = parseSpaceBuilderSessionState(raw);
		expect(state).not.toBeNull();
		expect(state?.mode).toBe("active");
		expect(state?.lastProposedDraftId).toBe("space-draft-1");
		expect(state?.drafts).toHaveLength(2);
		expect(state?.drafts[0].draft).toMatchObject({
			name: "Technical Writing",
			icon: "pen",
			hasProjects: false,
			engineeringFooter: false,
			defaultModel: "anthropic/claude-sonnet-4",
			defaultThinking: "medium",
			defaultApprovalMode: "write",
			rationale: "专为技术写作打造的无项目空间。",
		});
		expect(state?.drafts[0].draft.id).toBeUndefined();
		expect(state?.drafts[1].draft).toMatchObject({
			id: "custom-data",
			icon: "sparkles",
			hasProjects: true,
			engineeringFooter: true,
			defaultApprovalMode: null,
		});
	});

	it("hydrates persisted ompws-space-state and preserves savedSpaceId across subsequent status updates", () => {
		const savedObj = {
			v: 1,
			mode: "active",
			drafts: [
				{
					v: 1,
					draftId: "sd-1",
					status: "pending",
					draft: {
						name: "Product Design",
						icon: "palette",
						hasProjects: true,
						promptHeader: "Think like a product designer.",
						engineeringFooter: false,
					},
				},
			],
		};

		const parsed = parseSavedSpaceBuilderState(savedObj);
		expect(parsed?.drafts[0].draft.icon).toBe("palette");

		useSpaceBuilder.getState().hydrateState("s1", savedObj);
		useSpaceBuilder.getState().markDraftStatus("s1", "sd-1", "saved", "custom-product-design");

		// Subsequent live status frame for the same draft should preserve savedSpaceId.
		const handled = handleSpaceStatusFrame(
			"s1",
			SPACE_STATUS_KEY,
			JSON.stringify({
				v: 1,
				mode: "active",
				drafts: [{ ...savedObj.drafts[0], status: "saved" }],
			}),
		);
		expect(handled).toBe(true);
		expect(useSpaceBuilder.getState().sessions.s1?.drafts[0].savedSpaceId).toBe(
			"custom-product-design",
		);
		expect(handleSpaceStatusFrame("s1", "other-key", "{}")).toBe(false);
	});

	it("generates deduplicated custom space slug ids", () => {
		const existing = ["code", "custom-writing", "custom-writing-2"];
		expect(slugifySpaceId("Writing", existing)).toBe("custom-writing-3");
		expect(slugifySpaceId("Product Ops", existing)).toBe("custom-product-ops");
		const cjk = slugifySpaceId("中文写作", existing);
		expect(cjk).toMatch(/^custom-[a-z0-9]+$/);
		expect(existing).not.toContain(cjk);
	});

	it("extracts unique proposed space drafts from turn steps", () => {
		const baseItem: TranscriptItem = {
			id: "item-1",
			parentId: null,
			ts: "2026-01-01T00:00:00Z",
			kind: "assistant",
			text: null,
			thinking: null,
			toolCalls: [],
			toolResult: null,
			usage: null,
			model: null,
			stopReason: null,
			hidden: false,
		};
		const steps: TurnStep[] = [
			{
				id: "step-1",
				kind: "tool",
				item: baseItem,
				call: {
					id: "call-1",
					name: "vecway_space",
					args: JSON.stringify({
						action: "propose",
						draft: { name: "Writing", icon: "pen", hasProjects: false },
					}),
					intent: null,
				},
				result: {
					toolCallId: "call-1",
					toolName: "vecway_space",
					text: 'Staged Space Draft Card (space-draft-a) for "Writing".',
					isError: false,
					details: { draftId: "space-draft-a", action: "propose" },
				},
			},
			{
				id: "step-2",
				kind: "tool",
				item: baseItem,
				call: {
					id: "call-2",
					name: "vecway_space",
					args: JSON.stringify({
						action: "propose",
						draft: { name: "Writing", icon: "book", hasProjects: true },
					}),
					intent: null,
				},
				result: {
					toolCallId: "call-2",
					toolName: "vecway_space",
					text: 'Staged Space Draft Card (space-draft-b) for "Writing".',
					isError: false,
					details: { draftId: "space-draft-b", action: "propose" },
				},
			},
			{
				id: "step-3",
				kind: "tool",
				item: baseItem,
				call: {
					id: "call-3",
					name: "vecway_space",
					args: JSON.stringify({ action: "inspect" }),
					intent: null,
				},
			},
		];

		const extracted = extractTurnProposedSpaceDrafts(steps);
		expect(extracted).toHaveLength(1);
		expect(extracted[0]).toMatchObject({
			draftId: "space-draft-b",
			name: "Writing",
			icon: "book",
			hasProjects: true,
		});
	});
});

describe("extension/vecway-space.ts lifecycle", () => {
	it("stays dormant until enabled, inspects settings.json, proposes, updates, and marks saved", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "vecway-space-ext-"));
		process.env.OMPWS_DATA_DIR = tmpDir;
		writeFileSync(
			join(tmpDir, "settings.json"),
			JSON.stringify({
				spaces: [
					{
						id: "code",
						name: "Code",
						icon: "terminal",
						builtin: true,
						hasProjects: true,
						promptHeader: "Engineering assistant",
					},
					{
						id: "custom-notes",
						name: "Notes",
						icon: "book",
						builtin: false,
						hasProjects: false,
						promptHeader: "Personal notes",
					},
				],
			}),
			"utf8",
		);

		try {
			const handlers: Record<string, (ev: unknown, ctx: never) => unknown> = {};
			const commands: Record<string, (args: string, ctx: never) => Promise<void>> = {};
			let tool: { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details?: unknown }> } | null = null;
			let activeTools = ["read", "vecway_space"];
			const appendedEntries: Array<{ customType: string; data: unknown }> = [];
			let lastStatus: string | undefined;
			const sentMessages: string[] = [];

			const ctx = {
				cwd: tmpDir,
				ui: {
					setStatus: (_key: string, text: string | undefined) => {
						lastStatus = text;
					},
					notify: vi.fn(),
				},
				sessionManager: {
					getEntries: () =>
						appendedEntries.map((e) => ({
							type: "custom",
							customType: e.customType,
							data: e.data,
						})),
				},
			};

			ompWorkspaceSpaceBuilder({
				zod: createFakeZod(),
				on: (ev, fn) => {
					handlers[ev] = fn;
				},
				registerTool: (def) => {
					tool = def;
				},
				registerCommand: (name, def) => {
					commands[name] = def.handler;
				},
				appendEntry: (customType, data) => {
					appendedEntries.push({ customType, data });
				},
				getActiveTools: () => activeTools,
				setActiveTools: (names) => {
					activeTools = names;
				},
				sendUserMessage: (text) => {
					sentMessages.push(text);
				},
			});

			// Dormant on session_start: hides tool and refuses execution
			handlers.session_start?.({}, ctx as never);
			expect(activeTools).not.toContain("vecway_space");
			expect(handlers.before_agent_start?.({ systemPrompt: "base" }, ctx as never)).toBeUndefined();
			const refused = await tool!.execute("c0", { action: "inspect" }, undefined, undefined, ctx);
			expect(refused.content[0].text).toContain("Space Builder mode is not active");

			// Activate via /space-builder
			await commands["space-builder"]("帮我做一个写作空间", ctx as never);
			expect(activeTools).toContain("vecway_space");
			expect(sentMessages).toEqual(["帮我做一个写作空间"]);
			const injected = handlers.before_agent_start?.({ systemPrompt: "base" }, ctx as never) as {
				systemPrompt: string;
			};
			expect(injected.systemPrompt).toContain("<space-builder-mode>");

			// Inspect returns spaces from settings.json
			const inspected = await tool!.execute("c1", { action: "inspect" }, undefined, undefined, ctx);
			const parsedSpaces = JSON.parse(inspected.content[0].text) as Array<{ id: string }>;
			expect(parsedSpaces.map((s) => s.id)).toEqual(["code", "custom-notes"]);

			// Propose stages a pending draft card and publishes ompws-space status
			const proposed = await tool!.execute(
				"c2",
				{
					action: "propose",
					draft: {
						name: "Writing Studio",
						icon: "pen",
						hasProjects: true,
						promptHeader: "You are a sharp editorial collaborator.",
						engineeringFooter: false,
						promptFooter: "Keep drafts crisp and structured.",
						rationale: "适合长文与专栏写作。",
					},
				},
				undefined,
				undefined,
				ctx,
			);
			const details = proposed.details;
			const draftId =
				details &&
				typeof details === "object" &&
				"draftId" in details &&
				typeof details.draftId === "string"
					? details.draftId
					: "";
			expect(draftId).toMatch(/^space-draft-/);

			const liveState = parseSpaceBuilderSessionState(lastStatus);
			expect(liveState?.drafts).toHaveLength(1);
			expect(liveState?.drafts[0]).toMatchObject({
				draftId,
				status: "pending",
				draft: {
					name: "Writing Studio",
					icon: "pen",
					hasProjects: true,
				},
			});

			// Mark saved via /space-action mark-saved
			await commands["space-action"](`mark-saved ${draftId}`, ctx as never);
			const afterSave = parseSpaceBuilderSessionState(lastStatus);
			expect(afterSave?.drafts[0].status).toBe("saved");
			expect(afterSave?.mode).toBe("active");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
