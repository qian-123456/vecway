// Vecway Space Builder extension (installed + loaded by the Vecway app).
//
// Strictly on-demand: dormant in ordinary chat sessions (tool hidden and refused)
// until the user explicitly invokes `/space-builder [notes]` or enables Space
// Builder mode via `/space-action enable`.
//
// Inspects existing Vecway spaces (from settings.json or app.db SQLite) and
// stages interactive Space Draft Cards via the `ompws-space` status key and
// `ompws-space-state` transcript entries.
//
// Never write to stdout (JSON-RPC frames live there) and never throw out of handlers.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Entry = { type?: string; customType?: string; data?: unknown };
type Ctx = {
	cwd: string;
	ui: {
		setStatus(key: string, text: string | undefined): void;
		notify(message: string, type?: string): void;
	};
	sessionManager?: {
		getEntries?: () => Entry[];
	};
};

type ToolDef = {
	name: string;
	label: string;
	description: string;
	loadMode?: "essential" | "discoverable";
	approval?: "read" | "write" | "exec";
	parameters: unknown;
	execute: (...args: unknown[]) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
};

type ZodNode = {
	optional(): ZodNode;
	describe(d: string): ZodNode;
};

type ZodLike = {
	object(shape: Record<string, unknown>): unknown;
	string(): ZodNode;
	number(): ZodNode;
	boolean(): ZodNode;
	array(item: unknown): ZodNode;
	enum(values: readonly [string, ...string[]]): ZodNode;
	unknown(): ZodNode;
};

type Pi = {
	zod?: ZodLike;
	on(event: string, handler: (event: unknown, ctx: Ctx) => unknown): void;
	registerTool(def: ToolDef): void;
	registerCommand(
		name: string,
		def: { description: string; handler: (args: string, ctx: Ctx) => Promise<void> },
	): void;
	appendEntry(customType: string, data?: unknown): void;
	getActiveTools?: () => string[];
	setActiveTools?: (names: string[]) => Promise<void> | void;
	sendUserMessage?: (text: string) => void;
};

const STATUS_KEY = "ompws-space";
const STATE_ENTRY = "ompws-space-state";
const TOOL_NAME = "vecway_space";

const VALID_ICONS: Record<string, true> = {
	terminal: true,
	briefcase: true,
	book: true,
	flask: true,
	globe: true,
	pen: true,
	sparkles: true,
	palette: true,
	cpu: true,
	compass: true,
	layers: true,
	shield: true,
	folder: true,
};

const VALID_APPROVAL_MODES: Record<string, true> = {
	"always-ask": true,
	write: true,
	yolo: true,
};

const BUILTIN_SPACE_IDS: Record<string, true> = {
	code: true,
	work: true,
	study: true,
	research: true,
	chat: true,
};
const DEFAULT_BUILTIN_SPACES = [
	{ id: "code", name: "Code", icon: "terminal", builtin: true, hasProjects: true, engineeringFooter: true },
	{ id: "work", name: "Work", icon: "briefcase", builtin: true, hasProjects: true, engineeringFooter: false },
	{ id: "study", name: "Study", icon: "book", builtin: true, hasProjects: true, engineeringFooter: false },
	{ id: "research", name: "Research", icon: "flask", builtin: true, hasProjects: true, engineeringFooter: false },
	{ id: "chat", name: "Universal", icon: "globe", builtin: true, hasProjects: false, engineeringFooter: false },
];

type StoredSpaceDraftItem = {
	v: 1;
	draftId: string;
	status: "pending" | "saved" | "dismissed";
	draft: Record<string, unknown>;
};

type StoredState = {
	v: 1;
	mode: "active" | "idle";
	drafts: StoredSpaceDraftItem[];
};

const SPACE_BUILDER_MODE_CONTEXT = `<space-builder-mode>
Vecway Space Builder mode is ACTIVE for this conversation.
Use \`vecway_space\` to inspect existing configured spaces and propose interactive Space Draft Cards that the user can review, edit, and create/update with one click.

Guidelines:
1. Call \`vecway_space(action: "inspect")\` before proposing so you avoid duplicate space names and understand existing spaces (or read the current configuration when rebuilding an existing custom space).
2. If the user's goal is still vague or missing key preferences (main workflow/domain, whether project directories are needed, tone/working principles), ask 1–2 crisp, high-leverage clarifying questions first. Once you have enough context, call \`vecway_space(action: "propose", draft: ...)\` immediately instead of asking endless follow-ups.
3. System prompt language and structure:
   - Write \`promptHeader\`, \`promptFooter\`, and any optional template overrides (\`promptMiddle\`, \`promptEngineeringFooter\`, \`promptSubagentHandoff\`) in concise, direct, positive, actionable **English** (matching Vecway's underlying OMP template language).
   - Write \`rationale\` (1–3 sentences explaining the design choices) and your chat reply in the user's language.
   - Omit \`promptMiddle\`, \`promptEngineeringFooter\`, and \`promptSubagentHandoff\` unless the space genuinely needs custom tool/verification/subagent behavior. When customizing any of those Jinja template sections, preserve valid \`{{...}}\` placeholders and \`{% if ... %} ... {% endif %}\` blocks.
4. Space configuration choices:
   - \`icon\`: pick the best fit from \`terminal | briefcase | book | flask | globe | pen | sparkles | palette | cpu | compass | layers | shield | folder\`.
   - \`hasProjects\`: \`true\` for folder/project-organized work (coding, writing projects, research repos, client deliverables); \`false\` for standalone project-less spaces (daily assistant, quick Q&A, brainstorming).
   - \`engineeringFooter\`: \`true\` only when the space focuses on software engineering and automated verification; \`false\` for general/writing/study/research/product spaces.
   - \`defaultModel\`, \`defaultThinking\`, \`defaultApprovalMode\` (\`"always-ask" | "write" | "yolo"\`): set only if the user explicitly requested or clearly benefits from defaults; otherwise omit.
5. Updating an existing custom space: pass its \`id\` on \`draft.id\`. Never pass a built-in space id (\`code\`, \`work\`, \`study\`, \`research\`, \`chat\`) as \`draft.id\`.
6. When the user asks for adjustments after a draft card is staged, call \`vecway_space(action: "propose", ...)\` again with the updated draft (same \`name\` or \`id\` updates the pending card in place).
</space-builder-mode>`;

function dataDir(): string {
	const override = process.env.OMPWS_DATA_DIR?.trim();
	return override || join(homedir(), ".vecway");
}

function newId(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function summarizeSpaceRecord(raw: unknown): Record<string, unknown> | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const s = raw as Record<string, unknown>;
	const id = typeof s.id === "string" ? s.id.trim() : "";
	const name = typeof s.name === "string" ? s.name.trim() : "";
	if (!id || !name) return null;
	const header = typeof s.promptHeader === "string" ? s.promptHeader.trim() : "";
	const footer = typeof s.promptFooter === "string" ? s.promptFooter.trim() : "";
	return {
		id,
		name,
		icon: typeof s.icon === "string" ? s.icon : "sparkles",
		builtin: s.builtin === true,
		hasProjects: s.hasProjects !== false,
		useDefaultPrompt: s.useDefaultPrompt === true,
		engineeringFooter: s.engineeringFooter === true,
		defaultModel: typeof s.defaultModel === "string" && s.defaultModel.trim() ? s.defaultModel.trim() : null,
		defaultThinking: typeof s.defaultThinking === "string" && s.defaultThinking.trim() ? s.defaultThinking.trim() : null,
		defaultApprovalMode:
			typeof s.defaultApprovalMode === "string" && s.defaultApprovalMode.trim()
				? s.defaultApprovalMode.trim()
				: null,
		promptHeaderPreview: header.length > 240 ? `${header.slice(0, 240)}...` : header,
		promptFooterPreview: footer.length > 180 ? `${footer.slice(0, 180)}...` : footer,
		hasCustomMiddle: typeof s.promptMiddle === "string" && s.promptMiddle.trim().length > 0,
		hasCustomEngineeringFooter:
			typeof s.promptEngineeringFooter === "string" && s.promptEngineeringFooter.trim().length > 0,
		hasCustomSubagentHandoff:
			typeof s.promptSubagentHandoff === "string" && s.promptSubagentHandoff.trim().length > 0,
	};
}

function readSpacesFromSettingsJson(dir: string): Record<string, unknown>[] | null {
	try {
		const settingsPath = join(dir, "settings.json");
		if (!existsSync(settingsPath)) return null;
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { spaces?: unknown };
		if (!Array.isArray(parsed?.spaces)) return null;
		const items = parsed.spaces
			.map(summarizeSpaceRecord)
			.filter((x): x is Record<string, unknown> => x !== null);
		return items.length > 0 ? items : null;
	} catch {
		return null;
	}
}

function readSpacesFromAppDb(dir: string): Record<string, unknown>[] | null {
	try {
		const dbPath = join(dir, "app.db");
		if (!existsSync(dbPath)) return null;
		const raw = execFileSync(
			"sqlite3",
			["-readonly", dbPath, "SELECT value FROM settings WHERE key = 'settings' LIMIT 1;"],
			{ encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		if (!raw) return null;
		const parsed = JSON.parse(raw) as { spaces?: unknown };
		if (!Array.isArray(parsed?.spaces)) return null;
		const items = parsed.spaces
			.map(summarizeSpaceRecord)
			.filter((x): x is Record<string, unknown> => x !== null);
		return items.length > 0 ? items : null;
	} catch {
		return null;
	}
}

function inspectExistingSpaces(): Record<string, unknown>[] {
	const dir = dataDir();
	return (
		readSpacesFromSettingsJson(dir) ??
		readSpacesFromAppDb(dir) ??
		DEFAULT_BUILTIN_SPACES.map((s) => ({ ...s }))
	);
}

function normalizeOptionalString(val: unknown): string | undefined {
	if (typeof val !== "string") return undefined;
	const trimmed = val.trim();
	return trimmed ? trimmed : undefined;
}

function normalizeDraft(rawRecord: Record<string, unknown>): Record<string, unknown> {
	const name = normalizeOptionalString(rawRecord.name) ?? "Custom Space";
	const rawIcon = typeof rawRecord.icon === "string" ? rawRecord.icon.trim().toLowerCase() : "";
	const icon = VALID_ICONS[rawIcon] ? rawIcon : "sparkles";
	const hasProjects = typeof rawRecord.hasProjects === "boolean" ? rawRecord.hasProjects : true;
	const engineeringFooter = rawRecord.engineeringFooter === true;
	const promptHeader = typeof rawRecord.promptHeader === "string" ? rawRecord.promptHeader.trim() : "";
	const promptFooter = typeof rawRecord.promptFooter === "string" ? rawRecord.promptFooter.trim() : "";

	const out: Record<string, unknown> = {
		name,
		icon,
		hasProjects,
		promptHeader,
		engineeringFooter,
		promptFooter,
	};

	const rawId = normalizeOptionalString(rawRecord.id);
	if (rawId && !BUILTIN_SPACE_IDS[rawId]) {
		out.id = rawId;
	}
	const promptMiddle = normalizeOptionalString(rawRecord.promptMiddle);
	if (promptMiddle) out.promptMiddle = promptMiddle;
	const promptEngineeringFooter = normalizeOptionalString(rawRecord.promptEngineeringFooter);
	if (promptEngineeringFooter) out.promptEngineeringFooter = promptEngineeringFooter;
	const promptSubagentHandoff = normalizeOptionalString(rawRecord.promptSubagentHandoff);
	if (promptSubagentHandoff) out.promptSubagentHandoff = promptSubagentHandoff;
	const defaultModel = normalizeOptionalString(rawRecord.defaultModel);
	if (defaultModel) out.defaultModel = defaultModel;
	const defaultThinking = normalizeOptionalString(rawRecord.defaultThinking);
	if (defaultThinking) out.defaultThinking = defaultThinking;
	const rawApproval = normalizeOptionalString(rawRecord.defaultApprovalMode);
	if (rawApproval && VALID_APPROVAL_MODES[rawApproval]) {
		out.defaultApprovalMode = rawApproval;
	}
	const rationale = normalizeOptionalString(rawRecord.rationale);
	if (rationale) out.rationale = rationale;

	return out;
}

function publishStatus(
	ctx: Ctx | undefined,
	state: StoredState,
	newlyProposedDraftId?: string,
): void {
	try {
		if (!ctx?.ui?.setStatus) return;
		const visibleDrafts = state.drafts.filter((d) => d.status !== "dismissed");
		if (state.mode !== "active" && visibleDrafts.length === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const payload: Record<string, unknown> = {
			v: 1,
			mode: state.mode,
			drafts: visibleDrafts,
		};
		if (
			newlyProposedDraftId &&
			visibleDrafts.some((d) => d.draftId === newlyProposedDraftId && d.status === "pending")
		) {
			payload.lastProposedDraftId = newlyProposedDraftId;
		}
		ctx.ui.setStatus(STATUS_KEY, JSON.stringify(payload));
	} catch {
		// Never throw into the RPC host.
	}
}

function restoreState(ctx: Ctx | undefined): StoredState {
	try {
		const entries = ctx?.sessionManager?.getEntries?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e?.type === "custom" && e.customType === STATE_ENTRY && e.data && typeof e.data === "object") {
				const s = e.data as Partial<StoredState>;
				if (s.v === 1 && Array.isArray(s.drafts)) {
					return {
						v: 1,
						mode: s.mode === "active" ? "active" : "idle",
						drafts: s.drafts.filter(
							(d): d is StoredSpaceDraftItem =>
								Boolean(d && typeof d === "object" && d.draftId && d.draft),
						),
					};
				}
			}
		}
	} catch {
		// ignore
	}
	return { v: 1, mode: "idle", drafts: [] };
}

function resolveCtx(args: unknown[], fallback: Ctx | undefined): Ctx | undefined {
	for (let i = args.length - 1; i >= 0; i--) {
		const candidate = args[i] as Partial<Ctx> | undefined;
		if (candidate && typeof candidate === "object" && ("cwd" in candidate || "ui" in candidate)) {
			return candidate as Ctx;
		}
	}
	return fallback;
}

async function syncToolVisibility(pi: Pi, active: boolean): Promise<void> {
	try {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const current = pi.getActiveTools();
		const has = current.includes(TOOL_NAME);
		if (active && !has) {
			await pi.setActiveTools([...current, TOOL_NAME]);
		} else if (!active && has) {
			await pi.setActiveTools(current.filter((n) => n !== TOOL_NAME));
		}
	} catch {
		// ignore host incompatibilities
	}
}

export default function ompWorkspaceSpaceBuilder(pi: Pi): void {
	let lastCtx: Ctx | undefined;
	let state: StoredState = { v: 1, mode: "idle", drafts: [] };

	const persistAndPublish = (ctx: Ctx | undefined, newlyProposedDraftId?: string) => {
		try {
			pi.appendEntry(STATE_ENTRY, state);
		} catch {
			// ignore
		}
		publishStatus(ctx, state, newlyProposedDraftId);
	};

	const setMode = async (active: boolean, ctx: Ctx | undefined) => {
		state = { ...state, mode: active ? "active" : "idle" };
		await syncToolVisibility(pi, active);
		persistAndPublish(ctx);
	};

	const updateDraftStatus = (
		draftId: string,
		nextStatus: StoredSpaceDraftItem["status"],
		ctx: Ctx | undefined,
	): boolean => {
		let matched = false;
		const nextDrafts: StoredSpaceDraftItem[] = state.drafts.map((item) => {
			if (item.draftId === draftId) {
				matched = true;
				return { ...item, status: nextStatus };
			}
			return item;
		});
		if (!matched) return false;
		state = {
			v: 1,
			mode: state.mode,
			drafts: nextDrafts,
		};
		persistAndPublish(ctx);
		return true;
	};

	try {
		pi.on("session_start", (_ev, ctx) => {
			lastCtx = ctx;
			state = restoreState(ctx);
			void syncToolVisibility(pi, state.mode === "active");
			publishStatus(ctx, state);
		});
		pi.on("turn_start", (_ev, ctx) => {
			lastCtx = ctx;
		});
		pi.on("before_agent_start", (ev, ctx) => {
			lastCtx = ctx;
			if (state.mode !== "active") return undefined;
			const eventObj = (ev && typeof ev === "object" ? ev : {}) as { systemPrompt?: string };
			if (typeof eventObj.systemPrompt === "string") {
				return { systemPrompt: `${eventObj.systemPrompt}\n\n${SPACE_BUILDER_MODE_CONTEXT}` };
			}
			return { systemPrompt: SPACE_BUILDER_MODE_CONTEXT };
		});
	} catch {
		// ignore
	}

	const z = pi.zod;
	if (z && typeof pi.registerTool === "function") {
		try {
			pi.registerTool({
				name: TOOL_NAME,
				label: "Vecway Space Builder",
				description:
					"On-demand tool (active only after /space-builder or Space Builder mode is enabled): inspect existing Vecway spaces, propose interactive Space Draft Cards (create new or update custom space), or dismiss a pending space draft.",
				loadMode: "discoverable",
				approval: "read",
				parameters: z.object({
					action: z
						.enum(["inspect", "propose", "dismiss"])
						.describe(
							"inspect: read existing configured Vecway spaces; propose: stage an interactive Space Draft Card in Vecway; dismiss: mark a pending draft dismissed",
						),
					draftId: z
						.string()
						.optional()
						.describe("Draft ID to dismiss when action is 'dismiss'"),
					draft: z
						.unknown()
						.optional()
						.describe(
							"Space draft config for propose: { id?, name, icon ('terminal'|'briefcase'|'book'|'flask'|'globe'|'pen'|'sparkles'|'palette'|'cpu'|'compass'|'layers'|'shield'|'folder'), hasProjects, promptHeader, engineeringFooter, promptFooter?, promptMiddle?, promptEngineeringFooter?, promptSubagentHandoff?, defaultModel?, defaultThinking?, defaultApprovalMode? ('always-ask'|'write'|'yolo'), rationale? }",
						),
				}),
				async execute(...rawArgs) {
					try {
						const params = (rawArgs[1] ?? {}) as Record<string, unknown>;
						const ctx = resolveCtx(rawArgs, lastCtx);
						if (ctx) lastCtx = ctx;
						if (state.mode !== "active") {
							return {
								content: [
									{
										type: "text",
										text: "Space Builder mode is not active in this chat. Only use vecway_space when the user explicitly invokes /space-builder or enables Space Builder mode.",
									},
								],
							};
						}
						const action = String(params.action ?? "");

						if (action === "inspect") {
							const spaces = inspectExistingSpaces();
							return {
								content: [{ type: "text", text: JSON.stringify(spaces, null, 2) }],
								details: { action: "inspect", count: spaces.length },
							};
						}

						if (action === "dismiss") {
							const draftId = normalizeOptionalString(params.draftId);
							if (!draftId) {
								return {
									content: [{ type: "text", text: "Missing draftId for dismiss action." }],
								};
							}
							const updated = updateDraftStatus(draftId, "dismissed", ctx);
							return {
								content: [
									{
										type: "text",
										text: updated
											? `Dismissed Space Draft Card (${draftId}).`
											: `No space draft found with draftId "${draftId}".`,
									},
								],
								details: { action: "dismiss", draftId, dismissed: updated },
							};
						}

						if (action === "propose") {
							const rawDraft = params.draft;
							if (!rawDraft || typeof rawDraft !== "object" || Array.isArray(rawDraft)) {
								return {
									content: [{ type: "text", text: "Missing draft object for propose action." }],
								};
							}
							const draftObj = normalizeDraft(rawDraft as Record<string, unknown>);
							const draftId = newId("space-draft");
							const item: StoredSpaceDraftItem = {
								v: 1,
								draftId,
								status: "pending",
								draft: draftObj,
							};

							const incomingId =
								typeof draftObj.id === "string" && draftObj.id.trim() ? draftObj.id.trim() : null;
							const incomingName =
								typeof draftObj.name === "string" ? draftObj.name.trim().toLowerCase() : "";

							const existingIdx = state.drafts.findIndex((existing) => {
								if (existing.status !== "pending") return false;
								const exId =
									typeof existing.draft.id === "string" ? existing.draft.id.trim() : null;
								const exName =
									typeof existing.draft.name === "string"
										? existing.draft.name.trim().toLowerCase()
										: "";
								if (incomingId && exId && incomingId === exId) return true;
								if (!incomingId && incomingName && exName === incomingName) return true;
								return false;
							});

							const nextDrafts = [...state.drafts];
							if (existingIdx >= 0) {
								nextDrafts[existingIdx] = item;
							} else {
								nextDrafts.push(item);
							}
							state = { v: 1, mode: "active", drafts: nextDrafts };
							persistAndPublish(ctx, draftId);
							const pendingCount = nextDrafts.filter((d) => d.status === "pending").length;
							return {
								content: [
									{
										type: "text",
										text: `Staged Space Draft Card (${draftId}) for "${String(draftObj.name || "Custom Space")}". Total pending cards: ${pendingCount}. The user can review, edit, and create or update the space directly in Vecway.`,
									},
								],
								details: {
									action: "propose",
									draftId,
									...(incomingId ? { spaceId: incomingId } : {}),
									draft: draftObj,
								},
							};
						}

						return {
							content: [{ type: "text", text: `Unknown vecway_space action: ${action}` }],
						};
					} catch (e) {
						return {
							content: [{ type: "text", text: `vecway_space error: ${String(e)}` }],
						};
					}
				},
			});
		} catch {
			// ignore tool registration failure on incompatible hosts
		}
	}

	try {
		pi.registerCommand("space-builder", {
			description: "Design or rebuild a custom Vecway Space interactively with AI",
			async handler(args: string, ctx: Ctx) {
				lastCtx = ctx;
				await setMode(true, ctx);
				const trimmed = args.trim();
				if (typeof pi.sendUserMessage === "function") {
					if (trimmed) {
						pi.sendUserMessage(trimmed);
					} else {
						pi.sendUserMessage(
							"请帮我构造一个新的 Vecway 自定义空间。先简单问我 1~2 个关键问题了解我的使用场景、项目形态和偏好，或者如果信息已经足够，请直接调用 vecway_space 提出空间草案卡。",
						);
					}
				}
			},
		});

		pi.registerCommand("space-action", {
			description: "Internal host control for Vecway Space Builder mode and Draft Cards",
			async handler(args: string, ctx: Ctx) {
				lastCtx = ctx;
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const cmd = parts[0];
				if (cmd === "enable") {
					await setMode(true, ctx);
					return;
				}
				if (cmd === "disable") {
					await setMode(false, ctx);
					return;
				}
				if (cmd === "mark-saved" && parts[1]) {
					updateDraftStatus(parts[1], "saved", ctx);
					return;
				}
				if (cmd === "dismiss" && parts[1]) {
					updateDraftStatus(parts[1], "dismissed", ctx);
					return;
				}
				if (cmd === "resolve" && parts.length >= 3) {
					const nextStatus: StoredSpaceDraftItem["status"] =
						parts[2] === "saved" ? "saved" : "dismissed";
					updateDraftStatus(parts[1], nextStatus, ctx);
				}
			},
		});
	} catch {
		// ignore
	}
}
