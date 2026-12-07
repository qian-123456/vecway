/**
 * Space Builder mode + draft state published by `extension/vecway-space.ts`
 * under the `ompws-space` `setStatus` key and `ompws-space-state` transcript entries.
 */

import { ensureLive } from "../../../lib/ensureLive";
import { rpcSend } from "../../../lib/ipc";
import { useLive } from "../../../stores/live";

export const SPACE_STATUS_KEY = "ompws-space";
export const SPACE_STATE_ENTRY = "ompws-space-state";
export const SPACE_TOOL_NAME = "vecway_space";

export const VALID_SPACE_ICON_IDS: readonly string[] = [
	"terminal",
	"briefcase",
	"book",
	"flask",
	"globe",
	"pen",
	"sparkles",
	"palette",
	"cpu",
	"compass",
	"layers",
	"shield",
	"folder",
];

const VALID_ICON_MAP: Record<string, true> = {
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

const VALID_APPROVAL_MAP: Record<string, true> = {
	"always-ask": true,
	write: true,
	yolo: true,
};

const BUILTIN_SPACE_ID_MAP: Record<string, true> = {
	code: true,
	work: true,
	study: true,
	research: true,
	chat: true,
};

export interface SpaceDraftData {
	/** Existing custom space id when updating; omitted when creating a new space. */
	id?: string;
	name: string;
	icon: string;
	hasProjects: boolean;
	promptHeader: string;
	engineeringFooter: boolean;
	promptFooter: string;
	promptMiddle?: string | null;
	promptEngineeringFooter?: string | null;
	promptSubagentHandoff?: string | null;
	defaultModel?: string | null;
	defaultThinking?: string | null;
	defaultApprovalMode?: string | null;
	/** Concise rationale in the user's language explaining the space design. */
	rationale?: string | null;
}

export interface SpaceDraftStatus {
	draftId: string;
	status: "pending" | "saved" | "dismissed";
	draft: SpaceDraftData;
	/** Space id created or updated once saved, enabling one-click switching. */
	savedSpaceId?: string | null;
}

export interface SpaceBuilderSessionState {
	mode: "active" | "idle";
	drafts: SpaceDraftStatus[];
	lastProposedDraftId?: string | null;
}

function asOptionalTrimmedString(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed ? trimmed : null;
}

function asIconId(raw: unknown): string {
	if (typeof raw !== "string") return "sparkles";
	const normalized = raw.trim().toLowerCase();
	return VALID_ICON_MAP[normalized] ? normalized : "sparkles";
}

function asApprovalMode(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return VALID_APPROVAL_MAP[trimmed] ? trimmed : null;
}

function parseSpaceDraftItem(obj: Record<string, unknown>): SpaceDraftStatus | null {
	if (typeof obj.draftId !== "string" || !obj.draftId.trim()) return null;
	if (!obj.draft || typeof obj.draft !== "object" || Array.isArray(obj.draft)) return null;

	const status: SpaceDraftStatus["status"] =
		obj.status === "saved" || obj.status === "dismissed" ? obj.status : "pending";
	const raw = obj.draft as Record<string, unknown>;

	const rawId = asOptionalTrimmedString(raw.id);
	const safeId = rawId && !BUILTIN_SPACE_ID_MAP[rawId] ? rawId : undefined;

	const draft: SpaceDraftData = {
		...(safeId ? { id: safeId } : {}),
		name: asOptionalTrimmedString(raw.name) ?? "Custom Space",
		icon: asIconId(raw.icon),
		hasProjects: typeof raw.hasProjects === "boolean" ? raw.hasProjects : true,
		promptHeader: typeof raw.promptHeader === "string" ? raw.promptHeader.trim() : "",
		engineeringFooter: raw.engineeringFooter === true,
		promptFooter: typeof raw.promptFooter === "string" ? raw.promptFooter.trim() : "",
		promptMiddle: asOptionalTrimmedString(raw.promptMiddle),
		promptEngineeringFooter: asOptionalTrimmedString(raw.promptEngineeringFooter),
		promptSubagentHandoff: asOptionalTrimmedString(raw.promptSubagentHandoff),
		defaultModel: asOptionalTrimmedString(raw.defaultModel),
		defaultThinking: asOptionalTrimmedString(raw.defaultThinking),
		defaultApprovalMode: asApprovalMode(raw.defaultApprovalMode),
		rationale: asOptionalTrimmedString(raw.rationale),
	};

	const savedSpaceId = asOptionalTrimmedString(obj.savedSpaceId);
	return {
		draftId: obj.draftId.trim(),
		status,
		draft,
		...(savedSpaceId ? { savedSpaceId } : {}),
	};
}

function parseStateObject(parsed: unknown): SpaceBuilderSessionState | null {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	if (obj.v !== 1) return null;

	if (Array.isArray(obj.drafts)) {
		const drafts = obj.drafts
			.filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
			.map(parseSpaceDraftItem)
			.filter((d): d is SpaceDraftStatus => d !== null);
		const mode: SpaceBuilderSessionState["mode"] = obj.mode === "active" ? "active" : "idle";
		const lastProposedDraftId = asOptionalTrimmedString(obj.lastProposedDraftId);
		return {
			mode,
			drafts,
			...(lastProposedDraftId ? { lastProposedDraftId } : {}),
		};
	}

	if (obj.mode === "active" || obj.mode === "idle") {
		return { mode: obj.mode, drafts: [] };
	}
	return null;
}

/** Parse live `setStatus` text for `ompws-space`. */
export function parseSpaceBuilderSessionState(text: unknown): SpaceBuilderSessionState | null {
	if (text === undefined || text === null || (typeof text === "string" && !text.trim())) {
		return { mode: "idle", drafts: [] };
	}
	if (typeof text !== "string") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	return parseStateObject(parsed);
}

/** Hydrate persisted `ompws-space-state` JSON object from a transcript snapshot. */
export function parseSavedSpaceBuilderState(value: unknown): SpaceBuilderSessionState | null {
	return parseStateObject(value);
}

/** Generate a unique custom space slug id that does not collide with `existingIds`. */
export function slugifySpaceId(name: string, existingIds?: Iterable<string>): string {
	const existing = new Set<string>(existingIds ?? []);
	const base = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 24);
	if (base) {
		const clean = `custom-${base}`;
		if (!existing.has(clean)) return clean;
		for (let i = 2; i < 100; i++) {
			const numbered = `${clean}-${i}`;
			if (!existing.has(numbered)) return numbered;
		}
	}
	let candidate = "";
	do {
		const suffix = Math.random().toString(36).slice(2, 7);
		candidate = base ? `custom-${base}-${suffix}` : `custom-${suffix}`;
	} while (existing.has(candidate));
	return candidate;
}

export async function setSpaceBuilderModeAction(
	sessionId: string,
	enabled: boolean,
): Promise<void> {
	try {
		if (!useLive.getState().sessions[sessionId]?.alive) {
			await ensureLive(sessionId);
		}
		await rpcSend(sessionId, {
			type: "prompt",
			message: `/space-action ${enabled ? "enable" : "disable"}`,
		});
	} catch {
		// Best-effort RPC toggle.
	}
}

export async function markSpaceDraftSavedAction(
	sessionId: string,
	draftId: string,
): Promise<void> {
	try {
		if (!useLive.getState().sessions[sessionId]?.alive) {
			await ensureLive(sessionId);
		}
		await rpcSend(sessionId, {
			type: "prompt",
			message: `/space-action mark-saved ${draftId}`,
		});
	} catch {
		// Best-effort persistence back into session transcript.
	}
}

export async function dismissSpaceDraftAction(
	sessionId: string,
	draftId: string,
): Promise<void> {
	try {
		if (!useLive.getState().sessions[sessionId]?.alive) {
			await ensureLive(sessionId);
		}
		await rpcSend(sessionId, {
			type: "prompt",
			message: `/space-action dismiss ${draftId}`,
		});
	} catch {
		// Best-effort persistence back into session transcript.
	}
}
