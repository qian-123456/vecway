/**
 * Spaces (空间): each space is a visually independent sidebar space with
 * its own projects, sessions, prompt template, and optional model/approval defaults.
 * Pure helpers shared by the sidebar, pickers, settings, and tests.
 */

import {
	BookOpen,
	Briefcase,
	Compass,
	Cpu,
	FlaskConical,
	Folder,
	Globe,
	Layers,
	PenTool,
	Shield,
	Sparkles,
	SquareTerminal,
	type LucideIcon,
} from "lucide-react";
import type {
	BuiltinSpaceMode,
	SessionMeta,
	SpaceConfig,
	SpaceMode,
	Workspace,
} from "../../lib/contracts";

export const SPACE_MODES: readonly BuiltinSpaceMode[] = [
	"code",
	"work",
	"study",
	"research",
	"chat",
];

export interface SpaceModeMeta {
	label: string;
	icon: LucideIcon;
}

export interface SpaceIconOption {
	id: string;
	icon: LucideIcon;
}

export const SPACE_ICON_OPTIONS: readonly SpaceIconOption[] = [
	{ id: "terminal", icon: SquareTerminal },
	{ id: "briefcase", icon: Briefcase },
	{ id: "book", icon: BookOpen },
	{ id: "flask", icon: FlaskConical },
	{ id: "globe", icon: Globe },
	{ id: "sparkles", icon: Sparkles },
	{ id: "pen", icon: PenTool },
	{ id: "compass", icon: Compass },
	{ id: "layers", icon: Layers },
	{ id: "shield", icon: Shield },
	{ id: "folder", icon: Folder },
	{ id: "cpu", icon: Cpu },
];

const ICON_BY_ID: Record<string, LucideIcon> = Object.fromEntries(
	SPACE_ICON_OPTIONS.map((opt) => [opt.id, opt.icon]),
);

export function resolveSpaceIcon(iconId: string | null | undefined): LucideIcon {
	return (iconId && ICON_BY_ID[iconId]) || Sparkles;
}

export const SPACE_MODE_META: Record<BuiltinSpaceMode, SpaceModeMeta> = {
	code: { label: "Code", icon: SquareTerminal },
	work: { label: "Work", icon: Briefcase },
	study: { label: "Study", icon: BookOpen },
	research: { label: "Research", icon: FlaskConical },
	chat: { label: "Universal", icon: Globe },
};

const BUILTIN_FALLBACK_SPACES: readonly SpaceConfig[] = [
	{
		id: "code",
		name: "Code",
		icon: "terminal",
		builtin: true,
		hasProjects: true,
		useDefaultPrompt: true,
		promptHeader: "",
		engineeringFooter: true,
		promptFooter: "",
		defaultModel: null,
		defaultThinking: null,
		defaultApprovalMode: null,
	},
	{
		id: "work",
		name: "Work",
		icon: "briefcase",
		builtin: true,
		hasProjects: true,
		useDefaultPrompt: false,
		promptHeader: "",
		engineeringFooter: false,
		promptFooter: "",
		defaultModel: null,
		defaultThinking: null,
		defaultApprovalMode: null,
	},
	{
		id: "study",
		name: "Study",
		icon: "book",
		builtin: true,
		hasProjects: true,
		useDefaultPrompt: false,
		promptHeader: "",
		engineeringFooter: false,
		promptFooter: "",
		defaultModel: null,
		defaultThinking: null,
		defaultApprovalMode: null,
	},
	{
		id: "research",
		name: "Research",
		icon: "flask",
		builtin: true,
		hasProjects: true,
		useDefaultPrompt: false,
		promptHeader: "",
		engineeringFooter: false,
		promptFooter: "",
		defaultModel: null,
		defaultThinking: null,
		defaultApprovalMode: null,
	},
	{
		id: "chat",
		name: "Universal",
		icon: "globe",
		builtin: true,
		hasProjects: false,
		useDefaultPrompt: false,
		promptHeader: "",
		engineeringFooter: false,
		promptFooter: "",
		defaultModel: null,
		defaultThinking: null,
		defaultApprovalMode: null,
	},
];

export function getConfiguredSpaces(
	spaces?: readonly SpaceConfig[] | null,
): readonly SpaceConfig[] {
	return spaces && spaces.length > 0 ? spaces : BUILTIN_FALLBACK_SPACES;
}

export function getSpaceMeta(
	mode: SpaceMode,
	spaces?: readonly SpaceConfig[] | null,
): SpaceModeMeta {
	const found = spaces?.find((s) => s.id === mode);
	if (found) {
		return {
			label: found.name || found.id,
			icon: resolveSpaceIcon(found.icon),
		};
	}
	if (mode in SPACE_MODE_META) {
		return SPACE_MODE_META[mode as BuiltinSpaceMode];
	}
	return { label: String(mode), icon: Sparkles };
}

export function isSpaceMode(
	value: unknown,
	spaces?: readonly SpaceConfig[] | null,
): value is SpaceMode {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (!trimmed) return false;
	if (spaces && spaces.length > 0) {
		return spaces.some((s) => s.id === trimmed);
	}
	return (
		(SPACE_MODES as readonly string[]).includes(trimmed) ||
		/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)
	);
}

/** Id of the single global (project-less) workspace; it belongs to `chat`. */
export const GLOBAL_WORKSPACE_ID = "global";

/** Whether a space holds project directories (everything except project-less spaces). */
export function modeHasProjects(
	mode: SpaceMode,
	spaces?: readonly SpaceConfig[] | null,
): boolean {
	const found = spaces?.find((s) => s.id === mode);
	if (found) return found.hasProjects;
	return mode !== "chat";
}

/** A workspace id is the global (通用对话) workspace row. */
export function isGlobalWorkspaceId(id: string): boolean {
	return id === GLOBAL_WORKSPACE_ID;
}

/**
 * The global workspace row — project-less spaces (`chat` and any custom
 * `hasProjects === false` space) resolve to the global workspace row; project
 * spaces return null.
 */
export function modeGlobalWorkspace(
	workspaces: readonly Workspace[],
	mode: SpaceMode,
	spaces?: readonly SpaceConfig[] | null,
): Workspace | null {
	if (modeHasProjects(mode, spaces)) return null;
	return (
		workspaces.find(
			(w) => w.kind === "global" && (w.mode === "chat" || w.id === GLOBAL_WORKSPACE_ID),
		) ?? null
	);
}

/** Project workspaces of one space, sidebar sort order. */
export function modeProjectWorkspaces(
	workspaces: readonly Workspace[],
	mode: SpaceMode,
): Workspace[] {
	return workspaces
		.filter((w) => w.kind !== "global" && w.mode === mode)
		.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
}

/**
 * Workspace that best owns `repoRoot ?? cwd` inside `mode` — deepest project
 * path wins, then the space's global when cwd sits under its dir. Mirrors the
 * backend's same-space resolution so stubs never escape their space.
 */
export function resolveWorkspaceIdForMode(
	workspaces: readonly Workspace[],
	repoRoot: string | null,
	cwd: string,
	mode: SpaceMode,
	spaces?: readonly SpaceConfig[] | null,
): string | null {
	const within = (path: string, root: string): boolean => {
		const r = root.replace(/\/+$/, "");
		return path === r || path.startsWith(`${r}/`);
	};
	for (const target of [repoRoot, cwd]) {
		if (!target) continue;
		const best = workspaces
			.filter(
				(w) => w.kind === "project" && w.mode === mode && within(target, w.path),
			)
			.sort((a, b) => b.path.length - a.path.length)[0];
		if (best) return best.id;
	}
	const global = modeGlobalWorkspace(workspaces, mode, spaces);
	return global && within(cwd, global.path) ? global.id : null;
}

/**
 * Pick the workspace a new session should target inside `mode`:
 * Project-less space → the global workspace. Project spaces → the project of the
 * currently selected session (same space), else the most recently updated
 * session's project in the space, else the space's first project, else null (the
 * launcher asks for a directory).
 */
export function resolveNewSessionTargetWorkspace(
	mode: SpaceMode,
	selectedSessionId: string | null,
	sessions: Record<string, SessionMeta> | readonly SessionMeta[],
	workspaces: readonly Workspace[],
	spaces?: readonly SpaceConfig[] | null,
): Workspace | null {
	if (!modeHasProjects(mode, spaces)) {
		return modeGlobalWorkspace(workspaces, mode, spaces);
	}
	const projects = modeProjectWorkspaces(workspaces, mode);
	const byId: Record<string, Workspace> = Object.fromEntries(
		projects.map((w) => [w.id, w]),
	);

	const list = Array.isArray(sessions) ? sessions : Object.values(sessions);
	const selected = selectedSessionId
		? list.find((s) => s.id === selectedSessionId)
		: undefined;
	if (selected?.workspaceId && byId[selected.workspaceId]) {
		return byId[selected.workspaceId];
	}

	let best: Workspace | null = null;
	let bestTime = -Infinity;
	for (const s of list) {
		const ws = s.workspaceId ? byId[s.workspaceId] : undefined;
		if (!ws) continue;
		const t = Date.parse(s.updatedAt || s.createdAt || "") || 0;
		if (t >= bestTime) {
			bestTime = t;
			best = ws;
		}
	}
	return best ?? projects[0] ?? null;
}
