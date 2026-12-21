/**
 * Left sidebar column: complete session list grouped by workspace (§11 A).
 * - 🌐 Global workspace fixed on top (PLAN.md §67)
 * - Registered workspaces with right-click actions (Finder, remove)
 * - Worktree/branch subgrouping
 * - Unassigned ("未归入工作区") bucket collapsed by default
 * - Deleted worktree bucket ("已清理的工作树") kept visible (dimmed)
 * - Search + Archive toggle
 * - Keyboard navigation (↑/↓ to select, Enter to open, Delete to archive, Shift+Delete to delete)
 * - Accessibility: role="listbox", real button headers, aria-activedescendant
 * - Single source of truth for rendered rows via visibleRows.ts
 */

import { open } from "@tauri-apps/plugin-dialog";
import {
	ArrowDownToLine,
	Bell,
	AlertCircle,
	Archive,
	Gauge,
	Boxes,
	Check,
	ChevronDown,
	ChevronRight,
	HelpCircle,
	Clock,
	Folder,
	FolderGit2,
	FolderOpen,
	FolderPlus,
	FolderInput,
	FolderSearch,
	GitBranch,
	Laptop,
	ListFilter,
	Loader2,
	MoreHorizontal,
	Pencil,
	Pin,
	Plus,
	SquarePen,
	Search,
	Settings as SettingsIcon,
	Tag,
	Trash2,
	PanelLeftClose,
	X,
} from "lucide-react";
import React, {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import clsx from "clsx";
import type { Anchor } from "../../components/FloatingLayer";
import { FloatingLayer } from "../../components/FloatingLayer";
import { TooltipLayer, useHoverTooltip } from "../../components/InfoTip";
import { useImageCapabilityNotice } from "../providers/useImageCapabilities";
import { openSettingsTarget } from "../settings/settingsTargets";
import { LID_MODE_SECTION, supportsLidMode } from "../settings/lidModePlatform";
import { HoverScrollText } from "../../components/HoverScrollText";
import type {
	SessionGroup,
	Workspace,
	SessionMeta,
} from "../../lib/contracts";
import { confirmDialog, errMsg } from "../../lib/dialogs";
import { isInside } from "../../lib/paths";
import { isComposing } from "../../lib/hooks";
import {
	addWorkspace,
	createSessionGroup,
	deleteSessionGroup,
	lidControl,
	relocateWorkspace,
	removeWorkspace,
	renameSessionGroup,
	updateSessionMeta,
} from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { suppressRelocationToast, useSessions } from "../../stores/sessions";
import { onPromptSend } from "../../stores/promptSendEvents";
import { draftMeta, isBlankLocalDraft, isLocalDraftId, selectSessionOrDraft, usePendingSession } from "./pendingSession";
import { useComposer, type ComposerState } from "../../stores/composer";
import { useLive } from "../../stores/live";
import { tNow, useT } from "../../stores/language";
import { useIsDark } from "../../lib/theme";
import { isBlankDraft } from "../../lib/createSession";
import { useUi } from "../../stores/ui";
import { useWorktrees } from "../../stores/worktrees";
import { useAppUpdate } from "../../stores/appUpdate";
import { useSettings } from "../settings/store";
import { WorktreeHoverCard } from "../git/WorktreeHoverCard";
import { useInboxBadge, useModeActivity } from "../inbox/useInboxBadge";
import { useAutomationAttention } from "../schedules/automationAttention";
import { useSchedulesStore } from "../schedules/schedulesStore";
import { ModeActivityDot } from "./ModeActivityDot";
import { switchSpaceMode } from "./switchMode";
import { ArchiveUndoBar } from "./ArchiveUndoBar";
import { archiveSessions } from "./archiveUndo";
import { GroupHeader } from "./GroupHeader";
import { chunkSessionsByTime } from "./timeChunking";
import {
	type BranchSubgroup,
	DEFAULT_REORDER_THRESHOLD_MS,
	groupSessions,
	inferWorktreeName,
	isExternalSession,
	needsAttention,
	type PreviousSidebarOrder,
	snapshotSidebarOrder,
	sortWithThreshold,
} from "./grouping";
import { visibleCut } from "./paging";
import {
	getConfiguredSpaces,
	getSpaceMeta,
	modeGlobalWorkspace,
	modeHasProjects,
} from "./modes";
import { startNewSession, startSessionAt, startSessionInDir } from "./newSession";
import {
	requestArchive,
	requestAssign,
	requestDelete,
	requestRename,
	requestRowMenu,
} from "./sessionActions";
import { SessionDialogs } from "./SessionDialogs";
import { LoadFailed } from "../../components/LoadFailed";
import { deriveLoadState } from "../../lib/loadState";
import { SessionRow } from "./SessionRow";
import { SessionSearchDialog } from "./search/SessionSearchDialog";
import { useSearchDialog } from "./search/searchStore";
import {
	countActiveSidebarFilters,
	filterSidebarSessions,
	useSidebarStore,
} from "./sidebarStore";
import { AddProjectPopover, CloneRepoModal } from "./AddProjectMenu";
import { SidebarFilterPopover } from "./SidebarFilterPopover";
import { SIDEBAR_LIST_ATTR, getVisibleSessionIds } from "./visibleRows";
import { groupsForMode, splitSessionsByGroup, useSessionGroups } from "./sessionGroups";
import { claimEscape } from "../../lib/escapeClaim";
import { useTrafficLightsVisible } from "../../lib/trafficLights";
import { getWorkspacePalette } from "./sidebarPalette";

const RECENT_LIMIT = 3;
const RECENT_STEP = 5;
/** Projects without worktrees show more sessions up front. */
const NO_WORKTREE_RECENT_LIMIT = 5;
const EXPAND_PAGE_MIN = 25;

function normalizeCwdForSummary(cwd: string): string {
	const clean = cwd.replace(/[/\\]+$/, "") || (cwd ? "/" : "");
	return clean.startsWith("/private/") ? clean.slice("/private".length) : clean;
}

interface ActiveComposerPresence {
	activeIds: ReadonlySet<string>;
	localDraftActiveIds: ReadonlySet<string>;
}

function hasLocalDraftComposerInput(s: ComposerState, id: string): boolean {
	return Boolean(
		s.drafts[id]?.trim() ||
			(s.images[id]?.length ?? 0) > 0 ||
			(s.files[id]?.length ?? 0) > 0 ||
			(s.annotations[id]?.length ?? 0) > 0 ||
			(s.attachedIdeas[id]?.length ?? 0) > 0,
	);
}

function hasAddedLocalDraftId(
	map: Record<string, unknown>,
	existing: ReadonlySet<string>,
	s: ComposerState,
): boolean {
	for (const id in map) {
		if (isLocalDraftId(id) && !existing.has(id) && hasLocalDraftComposerInput(s, id)) {
			return true;
		}
	}
	return false;
}

function collectActiveLocalDraftIds(
	map: Record<string, unknown>,
	target: Set<string>,
	s: ComposerState,
): void {
	for (const id in map) {
		if (isLocalDraftId(id) && !target.has(id) && hasLocalDraftComposerInput(s, id)) {
			target.add(id);
		}
	}
}

/**
 * Tracks empty <-> non-empty transitions in the composer store without sorting
 * or allocating key strings on every keystroke. Returns the exact same snapshot
 * object while membership is unchanged so Zustand skips sidebar re-renders.
 */
function createActiveComposerSelector(): (s: ComposerState) => ActiveComposerPresence {
	let prevDrafts: ComposerState["drafts"] | null = null;
	let prevImages: ComposerState["images"] | null = null;
	let prevFiles: ComposerState["files"] | null = null;
	let prevAnnotations: ComposerState["annotations"] | null = null;
	let prevAttachedIdeas: ComposerState["attachedIdeas"] | null = null;
	let activeIds = new Set<string>();
	let localDraftActiveIds = new Set<string>();
	let snapshot: ActiveComposerPresence = { activeIds, localDraftActiveIds };

	return (s: ComposerState): ActiveComposerPresence => {
		if (
			s.drafts === prevDrafts &&
			s.images === prevImages &&
			s.files === prevFiles &&
			s.annotations === prevAnnotations &&
			s.attachedIdeas === prevAttachedIdeas
		) {
			return snapshot;
		}
		prevDrafts = s.drafts;
		prevImages = s.images;
		prevFiles = s.files;
		prevAnnotations = s.annotations;
		prevAttachedIdeas = s.attachedIdeas;
		let activeChanged = false;
		for (const id of activeIds) {
			if (
				!s.drafts[id]?.trim() &&
				(s.images[id]?.length ?? 0) === 0 &&
				(s.attachedIdeas[id]?.length ?? 0) === 0
			) {
				activeChanged = true;
				break;
			}
		}
		if (!activeChanged) {
			for (const id in s.drafts) {
				if (!activeIds.has(id) && s.drafts[id]?.trim()) {
					activeChanged = true;
					break;
				}
			}
		}
		if (!activeChanged) {
			for (const id in s.images) {
				if (!activeIds.has(id) && (s.images[id]?.length ?? 0) > 0) {
					activeChanged = true;
					break;
				}
			}
		}
		if (!activeChanged) {
			for (const id in s.attachedIdeas) {
				if (!activeIds.has(id) && (s.attachedIdeas[id]?.length ?? 0) > 0) {
					activeChanged = true;
					break;
				}
			}
		}
		if (activeChanged) {
			const next = new Set<string>();
			for (const id in s.drafts) {
				if (s.drafts[id]?.trim()) next.add(id);
			}
			for (const id in s.images) {
				if ((s.images[id]?.length ?? 0) > 0) next.add(id);
			}
			for (const id in s.attachedIdeas) {
				if ((s.attachedIdeas[id]?.length ?? 0) > 0) next.add(id);
			}
			activeIds = next;
		}

		let localChanged = false;
		for (const id of localDraftActiveIds) {
			if (!hasLocalDraftComposerInput(s, id)) {
				localChanged = true;
				break;
			}
		}
		if (
			!localChanged &&
			(hasAddedLocalDraftId(s.drafts, localDraftActiveIds, s) ||
				hasAddedLocalDraftId(s.images, localDraftActiveIds, s) ||
				hasAddedLocalDraftId(s.files, localDraftActiveIds, s) ||
				hasAddedLocalDraftId(s.annotations, localDraftActiveIds, s) ||
				hasAddedLocalDraftId(s.attachedIdeas, localDraftActiveIds, s))
		) {
			localChanged = true;
		}
		if (localChanged) {
			const next = new Set<string>();
			collectActiveLocalDraftIds(s.drafts, next, s);
			collectActiveLocalDraftIds(s.images, next, s);
			collectActiveLocalDraftIds(s.files, next, s);
			collectActiveLocalDraftIds(s.annotations, next, s);
			collectActiveLocalDraftIds(s.attachedIdeas, next, s);
			localDraftActiveIds = next;
		}

		if (activeChanged || localChanged) {
			snapshot = { activeIds, localDraftActiveIds };
		}
		return snapshot;
	};
}

interface PlusMenuState {
	ws: Workspace;
	anchor: Anchor;
}

interface WsMenuState {
	ws: Workspace;
	anchor: Anchor;
}
/**
 * Accessible menu container with autofocus and keyboard arrow navigation (Q08).
 */
function MenuContainer({
	children,
	ariaLabel,
	onClose,
	triggerRef,
	className,
}: {
	children: React.ReactNode;
	ariaLabel: string;
	onClose: () => void;
	triggerRef?: React.RefObject<HTMLElement | null>;
	className?: string;
}) {
	const menuRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const timer = window.setTimeout(() => {
			const items = menuRef.current?.querySelectorAll<HTMLElement>(
				'[role="menuitem"]:not([disabled])',
			);
			items?.[0]?.focus();
		}, 0);
		return () => {
			clearTimeout(timer);
			triggerRef?.current?.focus();
		};
	}, [triggerRef]);

	const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		const items = Array.from(
			menuRef.current?.querySelectorAll<HTMLElement>(
				'[role="menuitem"]:not([disabled])',
			) ?? [],
		);
		if (items.length === 0) return;
		const currentIndex = items.indexOf(document.activeElement as HTMLElement);

		if (e.key === "ArrowDown") {
			e.preventDefault();
			e.stopPropagation();
			const nextIndex = currentIndex < items.length - 1 ? currentIndex + 1 : 0;
			items[nextIndex]?.focus();
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			e.stopPropagation();
			const prevIndex = currentIndex > 0 ? currentIndex - 1 : items.length - 1;
			items[prevIndex]?.focus();
		} else if (e.key === "Home") {
			e.preventDefault();
			e.stopPropagation();
			items[0]?.focus();
		} else if (e.key === "End") {
			e.preventDefault();
			e.stopPropagation();
			items[items.length - 1]?.focus();
		} else if (e.key === "Escape") {
			claimEscape(e);
			e.stopPropagation();
			onClose();
		}
	};

	return (
		<div
			ref={menuRef}
			role="menu"
			aria-label={ariaLabel}
			onKeyDown={handleKeyDown}
			className={clsx("focus:outline-none", className)}
		>
			{children}
		</div>
	);
}

function AppUpdateButton({
	tooltipText,
	onClick,
}: {
	tooltipText: string;
	onClick: () => void;
}) {
	const btnRef = useRef<HTMLButtonElement>(null);
	const tooltip = useHoverTooltip(false);
	return (
		<>
			<button
				ref={btnRef}
				type="button"
				onClick={onClick}
				onMouseEnter={tooltip.handleMouseEnter}
				onMouseLeave={tooltip.scheduleClose}
				onFocus={tooltip.handleFocus}
				onBlur={tooltip.handleBlur}
				aria-label={tooltipText}
				className="press-scale flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-[var(--accent)] text-[var(--accent-fg)] shadow-xs transition-[background-color,opacity] duration-150 ease-[var(--ease-out)] hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
			>
				<ArrowDownToLine size={11} strokeWidth={2} className="shrink-0" />
			</button>
			<TooltipLayer text={tooltipText} anchorRef={btnRef} tooltip={tooltip} />
		</>
	);
}


export function SessionSidebar() {
	const { t } = useT();
	const isDark = useIsDark();
	const sessions = useSessions((s) => s.sessions);
	const workspaces = useSessions((s) => s.workspaces);
	const summary = useSessions((s) => s.summary);
	const hasMoreSessions = useSessions((s) => s.hasMore);
	const loadingScopes = useSessions((s) => s.loadingScopes);
	const scopeCursors = useSessions((s) => s.scopeCursors);
	const hasLoaded = useSessions((s) => s.hasLoaded);
	const loadSessions = useSessions((s) => s.load);
	const storeLoadError = useSessions((s) => s.loadError);
	const loadState = deriveLoadState(hasLoaded, storeLoadError);

	const selectSession = selectSessionOrDraft;
	const selectedSessionId = useUi((s) => s.selectedSessionId);
	const highlightId = useUi((s) => s.highlightId);
	const setHighlightId = useUi((s) => s.setHighlightId);
	const centerView = useUi((s) => s.centerView);
	const toggleSidebar = useUi((s) => s.toggleSidebar);
	const setCenter = useUi((s) => s.setCenter);
	const openSettings = useUi((s) => s.openSettings);
	const hasImageCapabilityNotice = useImageCapabilityNotice();
	const closeSettings = useUi((s) => s.closeSettings);
	const [lidSessionActive, setLidSessionActive] = useState(false);
	useEffect(() => {
		if (!supportsLidMode) return;
		let disposed = false;
		let receivedEvent = false;
		let unlisten: UnlistenFn | undefined;
		const subscribe = async () => {
			const remove = await listen<boolean>("lid-session-active", ({ payload }) => {
				if (disposed) return;
				receivedEvent = true;
				setLidSessionActive(payload);
			});
			if (disposed) {
				remove();
				return;
			}
			unlisten = remove;
			const snapshot = await lidControl({ action: "status" });
			// A transition received while loading takes precedence over the snapshot.
			if (!disposed && !receivedEvent) setLidSessionActive(snapshot.active);
		};
		void subscribe().catch(() => {
			// Without a native snapshot, keep the last event state (hidden by default).
		});
		return () => {
			disposed = true;
			unlisten?.();
		};
	}, []);

	const inboxBadge = useInboxBadge();
	const automationAttention = useAutomationAttention();
	// Windowed macOS (overlay traffic lights visible) splits the topbar into
	// two rows; fullscreen / non-mac keeps one row. When the sidebar is narrow,
	// move inbox & search up to the first row so the mode label ("Research") never squeezes.
	const trafficLightsVisible = useTrafficLightsVisible();
	const asideRef = useRef<HTMLElement>(null);
	const compactThreshold = trafficLightsVisible ? 236 : 256;
	const [compactTopbar, setCompactTopbar] = useState<boolean>(
		() => useUi.getState().sidebarWidth < compactThreshold,
	);
	useEffect(() => {
		const el = asideRef.current;
		if (!el) return;
		const measure = () => {
			if (el.clientWidth > 0) {
				setCompactTopbar(el.clientWidth < compactThreshold);
			}
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [compactThreshold]);
	// Persistent sidebar store state (survives Cmd+B)
	const activeMode = useSidebarStore((s) => s.activeMode);
	const configuredSpaces = useSettings((s) => s.settings?.spaces);
	const spaces = useMemo(
		() => getConfiguredSpaces(configuredSpaces),
		[configuredSpaces],
	);
	const modeActivity = useModeActivity();
	const otherActivity = useMemo(() => {
		let badge = 0;
		let running = 0;
		for (const space of spaces) {
			if (space.id === activeMode) continue;
			const act = modeActivity[space.id];
			if (!act) continue;
			badge += act.badge;
			running += act.running;
		}
		return badge > 0 || running > 0 ? { badge, running } : null;
	}, [modeActivity, activeMode, spaces]);
	const appUpdateInfo = useAppUpdate((s) => s.updateInfo);
	const appLastSeenVersion = useAppUpdate((s) => s.lastSeenVersion);
	const markUpdateSeen = useAppUpdate((s) => s.markUpdateSeen);
	const hasUnreadAppUpdate =
		Boolean(appUpdateInfo?.version) && appUpdateInfo?.version !== appLastSeenVersion;
	// groupOpen subscribed selector (C1, Q02)
	const groupOpen = useSidebarStore((s) => s.groupOpen);
	const setGroupOpen = useSidebarStore((s) => s.setGroupOpen);
	const toggleGroup = useSidebarStore((s) => s.toggleGroup);
	const showArchived = useSidebarStore((s) => s.showArchived);
	const groupBy = useSidebarStore((s) => s.groupBy);
	const sessionSort = useSidebarStore((s) => s.sessionSort);
	const projectSort = useSidebarStore((s) => s.projectSort);
	const archivedOnly = useSidebarStore((s) => s.archivedOnly);
	const showUnassigned = useSidebarStore((s) => s.showUnassigned);
	const showExternalSessions = useSidebarStore((s) => s.showExternalSessions);
	const filterQuery = useSidebarStore((s) => s.filterQuery);
	const statusFilter = useSidebarStore((s) => s.statusFilter);
	const timeFilter = useSidebarStore((s) => s.timeFilter);
	const hideEmptyProjects = useSidebarStore((s) => s.hideEmptyProjects);
	const resetSidebarFilters = useSidebarStore((s) => s.resetSidebarFilters);
	const expandedSections = useSidebarStore((s) => s.expandedSections);
	const setSectionCount = useSidebarStore((s) => s.setSectionCount);
	const toggleSection = useSidebarStore((s) => s.toggleSection);
	const creatingKey = useSidebarStore((s) => s.creatingKey);

	// 无项目-area session groups (all modes; filtered per activeMode below)
	const sessionGroups = useSessionGroups((s) => s.groups);
	const loadSessionGroups = useSessionGroups((s) => s.load);
	useEffect(() => {
		void loadSessionGroups();
	}, [loadSessionGroups]);

	const isGroupOpen = useCallback(
		(key: string, defaultOpen = true) => {
			const open = groupOpen[key];
			return open !== undefined ? open : defaultOpen;
		},
		[groupOpen],
	);
	const projectsExpanded = isGroupOpen("__projects_root", true);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);

	// Dropdown and menu state
	const [modeMenuOpen, setModeMenuOpen] = useState(false);
	const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
	const [addProjectMenuOpen, setAddProjectMenuOpen] = useState(false);
	const [projectModal, setProjectModal] = useState<"clone" | null>(null);
	const [plusMenu, setPlusMenu] = useState<PlusMenuState | null>(null);
	const [wsMenu, setWsMenu] = useState<WsMenuState | null>(null);
	const wsMenuTriggerRef = useRef<HTMLElement | null>(null);

	// 无项目 area UI state: open ⋯ group menu, inline rename, inline create.
	const [grpMenu, setGrpMenu] = useState<{
		group: SessionGroup;
		anchor: Anchor;
	} | null>(null);
	const grpMenuTriggerRef = useRef<HTMLElement | null>(null);
	const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
	const [groupNameDraft, setGroupNameDraft] = useState("");
	const [newGroupOpen, setNewGroupOpen] = useState(false);
	const [newGroupName, setNewGroupName] = useState("");
	const newGroupInputRef = useRef<HTMLInputElement>(null);
	const groupRenameInputRef = useRef<HTMLInputElement>(null);
	/** Guards create/rename against the blur that follows their own commit. */
	const groupEditInFlight = useRef(false);

	// Focus the inline group-name inputs when they open
	useEffect(() => {
		if (newGroupOpen) newGroupInputRef.current?.focus();
	}, [newGroupOpen]);
	useEffect(() => {
		if (renamingGroupId) groupRenameInputRef.current?.focus();
	}, [renamingGroupId]);


	const scrollRef = useRef<HTMLDivElement>(null);
	const modeSwitcherRef = useRef<HTMLButtonElement>(null);
	const filterBtnRef = useRef<HTMLButtonElement>(null);
	const addProjectBtnRef = useRef<HTMLButtonElement>(null);

	const plusTriggerRef = useRef<HTMLElement | null>(null);
	const debounceTimerRef = useRef<number | null>(null);

	const focusList = useCallback(() => scrollRef.current?.focus(), []);

	// Initial data load (P5: record loadError for retryable inline empty state)
	useEffect(() => {
		loadSessions()
			.then(() => {
				setLoadError(null);
				setErrorMessage(null);
			})
			.catch((err) => {
				const msg = errMsg(err);
				setLoadError(msg);
				setErrorMessage(t("sessions.loadSessionsFailed", { error: msg }));
			});
	}, [loadSessions]);

	const globalWs = useMemo(
		() => modeGlobalWorkspace(workspaces, activeMode, spaces),
		[workspaces, activeMode, spaces],
	);

	const modeGroups = useMemo(
		() => groupsForMode(sessionGroups, activeMode),
		[sessionGroups, activeMode],
	);


	// Each space shows one list: project-less spaces → global sessions + groups; project
	// spaces → project directories. Search stays scoped to the active space.
	const showLoose = !modeHasProjects(activeMode, spaces);
	const showProjects = modeHasProjects(activeMode, spaces);

	useEffect(() => {
		if (!showProjects) {
			setFilterPopoverOpen(false);
			setAddProjectMenuOpen(false);
		}
	}, [showProjects]);

	useEffect(() => {
		return onPromptSend((phase, sessionId) => {
			if (phase !== "sent") return;
			if (!useSidebarStore.getState().autoPin) return;
			if (isLocalDraftId(sessionId)) return;
			const target = useSessions.getState().sessions[sessionId];
			if (!target || target.pinned) return;
			useSessions.getState().upsert([{ ...target, pinned: true }]);
			void updateSessionMeta(sessionId, { pinned: true }).catch(() => {});
		});
	}, []);

	// S10: Cancel pending arrow-key selection timer whenever selection changes or on unmount
	useEffect(() => {
		if (debounceTimerRef.current !== null) {
			clearTimeout(debounceTimerRef.current);
			debounceTimerRef.current = null;
		}
		return () => {
			if (debounceTimerRef.current !== null) {
				clearTimeout(debounceTimerRef.current);
				debounceTimerRef.current = null;
			}
		};
	}, [selectedSessionId]);

	// Worktree status sync
	const worktrees = useWorktrees((s) => s.byWorkspace);
	const visibleProjects = useMemo(
		() => workspaces.filter((ws) => ws.kind !== "global" && ws.mode === activeMode),
		[workspaces, activeMode],
	);
	const visibleProjectIds = useMemo(() => new Set(visibleProjects.map((ws) => ws.id)), [visibleProjects]);
	useEffect(() => {
		void useWorktrees.getState().refresh(visibleProjects, "join");
	}, [visibleProjects]);

	useEffect(() => {
		let mounted = true;
		const onFocus = async () => {
			await useSessions.getState().refreshWorkspaces();
			// A changed list triggers the effect above; don't query the old list too.
			if (mounted && useSessions.getState().workspaces === workspaces) {
				void useWorktrees.getState().refresh(visibleProjects, "join");
			}
		};
		window.addEventListener("focus", onFocus);
		return () => {
			mounted = false;
			window.removeEventListener("focus", onFocus);
		};
	}, [workspaces, visibleProjects]);

	// Background worktree mismatch sync (C12: ref-based debounce independent of sessions identity)
	const worktreeRefreshTimer = useRef<number | null>(null);
	const unmatchedCwdSigRef = useRef<string | null>(null);
	useEffect(() => {
		const unmatched = Object.values(sessions).filter(
			(s) =>
				s.workspaceId &&
				visibleProjectIds.has(s.workspaceId) &&
				inferWorktreeName(s.cwd) !== null &&
				worktrees[s.workspaceId] !== undefined &&
				!worktrees[s.workspaceId].some((w) => isInside(s.cwd, w.path)),
		);
		const sig = unmatched.map((s) => s.id).sort().join(",");

		if (sig.length === 0) {
			unmatchedCwdSigRef.current = "";
			clearTimeout(worktreeRefreshTimer.current ?? undefined);
			worktreeRefreshTimer.current = null;
			return;
		}

		if (sig === unmatchedCwdSigRef.current) {
			// Sig didn't change: keep any existing debounce timer running
			return;
		}

		unmatchedCwdSigRef.current = sig;

		clearTimeout(worktreeRefreshTimer.current ?? undefined);
		worktreeRefreshTimer.current = window.setTimeout(() => {
			worktreeRefreshTimer.current = null;
			const ids = new Set(unmatched.map((s) => s.workspaceId));
			void useWorktrees.getState().refresh(visibleProjects.filter((ws) => ids.has(ws.id)));
		}, 500);
	}, [sessions, worktrees, visibleProjects, visibleProjectIds]);

	useEffect(() => {
		return () => {
			clearTimeout(worktreeRefreshTimer.current ?? undefined);
			worktreeRefreshTimer.current = null;
		};
	}, []);

	// Compute grouped sessions with optional frozen order (C2: pass worktrees)
	// Blank drafts (unnamed, no transcript, nothing typed) are not listed; they
	// appear once the user types something or sends a message.
	const composerPresenceSelector = useMemo(() => createActiveComposerSelector(), []);
	const { activeIds: composerActiveIds, localDraftActiveIds } = useComposer(
		composerPresenceSelector,
	);
	// Local drafts (no process yet) are listed once they hold input; the one
	// being edited is listed too when filed under a group. A prewarmed stub is hidden behind its draft.
	const localDrafts = usePendingSession((s) => s.drafts);
	const shownDraftId = usePendingSession((s) => s.selectedId);
	const sessionsList = useMemo(() => {
		const lives = useLive.getState().sessions;
		const draftList = Object.values(localDrafts);
		const owned = new Set(draftList.map((d) => d.sessionId));
		const rows = Object.values(sessions).filter(
			(s) =>
				!owned.has(s.id) &&
				(composerActiveIds.has(s.id) ||
					!isBlankDraft(s, lives[s.id]) ||
					(selectedSessionId === s.id && s.groupId !== null)),
		);
		for (const d of draftList) {
			if ((d.id === shownDraftId && d.groupId !== null) || !isBlankLocalDraft(d)) {
				rows.push(draftMeta(d));
			}
		}
		return rows;
	}, [sessions, composerActiveIds, selectedSessionId, localDrafts, shownDraftId, localDraftActiveIds]);
	// Worktree grouping is a code-mode concept; other modes always get a flat list per project.
	const groupByWorktreeSetting = useSettings((s) => s.settings?.sessionGroupByWorktree ?? true);
	const effectiveGroupBy =
		groupBy === "none"
			? "none"
			: activeMode === "code" && groupBy === "worktree" && groupByWorktreeSetting
				? "worktree"
				: "project";
	const groupByWorktree = effectiveGroupBy === "worktree";
	const hasSessionFilterCriteria =
		filterQuery.trim() !== "" || statusFilter !== "all" || timeFilter !== "all" || archivedOnly;
	// Catalog totals include all origins. With external sessions hidden, derive
	// counts from the full filtered list, not the bounded bootstrap page.
	const needsFullCatalog =
		!showExternalSessions || showArchived || hasSessionFilterCriteria || effectiveGroupBy === "none";
	useEffect(() => {
		if (hasMoreSessions && needsFullCatalog) void useSessions.getState().loadAll();
	}, [hasMoreSessions, needsFullCatalog]);
	const unassignedOpen = showUnassigned && isGroupOpen("__unassigned", false);
	useEffect(() => {
		if (!hasMoreSessions || needsFullCatalog || !unassignedOpen) return;
		void useSessions.getState().loadMoreForScope(`${activeMode}|__unassigned`, {
			mode: activeMode,
			workspaceId: "__unassigned",
			excludePinned: true,
			offset: 0,
			limit: 200,
		});
	}, [hasMoreSessions, needsFullCatalog, unassignedOpen, activeMode]);
	const useSummaryCounts = hasMoreSessions && summary !== null && !needsFullCatalog;
	const visibleSessionsList = useMemo(() => {
		if (!hasSessionFilterCriteria) return sessionsList;
		return filterSidebarSessions(sessionsList, workspaces, {
			query: filterQuery,
			statusFilter,
			timeFilter,
		});
	}, [hasSessionFilterCriteria, sessionsList, workspaces, filterQuery, statusFilter, timeFilter]);
	// Track run-start timestamps for active sessions so multiple simultaneously
	// running sessions stay ordered by start time instead of leapfrogging.
	const runStartedAtRef = useRef<Map<string, number>>(new Map());
	const runStartedAt = useMemo(() => {
		const map = runStartedAtRef.current;
		const seen = new Set<string>();
		for (const s of sessionsList) {
			if (needsAttention(s)) {
				seen.add(s.id);
				if (!map.has(s.id)) {
					const raw = Date.parse(s.updatedAt || s.createdAt || "");
					map.set(s.id, Number.isNaN(raw) ? Date.now() : raw);
				}
			} else {
				map.delete(s.id);
			}
		}
		for (const id of map.keys()) {
			if (!seen.has(id)) map.delete(id);
		}
		return new Map(map);
	}, [sessionsList]);

	const sortConfigKey = `${activeMode}|${effectiveGroupBy}|${sessionSort}|${projectSort}|${showArchived}|${archivedOnly}`;
	const prevSortConfigKeyRef = useRef(sortConfigKey);
	const previousOrderRef = useRef<PreviousSidebarOrder | null>(null);
	const previousFlatOrderRef = useRef<Map<string, number> | null>(null);
	const [frozenSnapshot, setFrozenSnapshot] = useState<PreviousSidebarOrder | null>(null);

	if (prevSortConfigKeyRef.current !== sortConfigKey) {
		prevSortConfigKeyRef.current = sortConfigKey;
		previousOrderRef.current = null;
		previousFlatOrderRef.current = null;
	}

	useEffect(() => {
		setFrozenSnapshot(null);
	}, [sortConfigKey]);

	const grouped = useMemo(() => {
		return groupSessions(visibleSessionsList, workspaces, {
			showArchived,
			archivedOnly,
			showExternalSessions,
			mode: activeMode,
			worktrees,
			groupByWorktree,
			sessionSort,
			projectSort,
			frozenOrder: frozenSnapshot?.sessions,
			frozenProjectOrder: frozenSnapshot?.projects,
			frozenUnassignedGroupOrder: frozenSnapshot?.unassignedGroups,
			previousOrder: frozenSnapshot ? undefined : (previousOrderRef.current ?? undefined),
			reorderThresholdMs: DEFAULT_REORDER_THRESHOLD_MS,
			runStartedAt,
		});
	}, [
		visibleSessionsList,
		workspaces,
		showArchived,
		archivedOnly,
		showExternalSessions,
		activeMode,
		worktrees,
		groupByWorktree,
		sessionSort,
		projectSort,
		frozenSnapshot,
		runStartedAt,
	]);

	const latestGroupedRef = useRef(grouped);
	latestGroupedRef.current = grouped;
	useEffect(() => {
		if (!frozenSnapshot) {
			previousOrderRef.current = snapshotSidebarOrder(grouped);
		}
	}, [grouped, frozenSnapshot]);
	const activeFilterCount = countActiveSidebarFilters({
		filterQuery,
		statusFilter,
		timeFilter,
		showArchived,
		archivedOnly,
		hideEmptyProjects,
		showExternalSessions,
	});
	const flatSessions = useMemo(() => {
		if (effectiveGroupBy !== "none") return [];
		const list: SessionMeta[] = [];
		for (const wg of grouped.workspaceGroups) {
			for (const sub of wg.subgroups) list.push(...sub.sessions);
			for (const sub of wg.deletedSubgroups) list.push(...sub.sessions);
		}
		if (showUnassigned) {
			list.push(...grouped.unassigned);
		}
		list.push(...grouped.deletedSessions);
		const parseTs = (ts: string | null | undefined): number => {
			if (!ts) return 0;
			const n = Date.parse(ts);
			return Number.isNaN(n) ? 0 : n;
		};
		const useCreated = sessionSort === "created";
		const sortByTitle = sessionSort === "title";
		if (frozenSnapshot?.sessions) {
			const frozen = frozenSnapshot.sessions;
			return [...list].sort((a, b) => {
				const rA = frozen.get(a.id);
				const rB = frozen.get(b.id);
				if (rA !== undefined && rB !== undefined) return rA - rB;
				if (rA === undefined && rB !== undefined) return -1;
				if (rA !== undefined && rB === undefined) return 1;
				return parseTs(b.updatedAt || b.createdAt) - parseTs(a.updatedAt || a.createdAt);
			});
		}
		if (sessionSort === "updated") {
			const actualTs = (s: SessionMeta) => parseTs(s.updatedAt || s.createdAt);
			const sortTs = (s: SessionMeta) =>
				needsAttention(s) ? (runStartedAt.get(s.id) ?? actualTs(s)) : actualTs(s);
			return sortWithThreshold(
				list,
				(s) => s.id,
				sortTs,
				previousFlatOrderRef.current ?? undefined,
				DEFAULT_REORDER_THRESHOLD_MS,
				undefined,
				(curr, prev) => {
					if (needsAttention(curr) && needsAttention(prev)) {
						return sortTs(curr) - sortTs(prev) >= DEFAULT_REORDER_THRESHOLD_MS;
					}
					return actualTs(curr) - Math.max(actualTs(prev), sortTs(prev)) >= DEFAULT_REORDER_THRESHOLD_MS;
				},
			);
		}
		const keyed = list.map((session) => ({
			session,
			ts: parseTs(
				useCreated ? session.createdAt || session.updatedAt : session.updatedAt || session.createdAt,
			),
			title: sortByTitle ? (session.title || session.label || "").trim() : "",
		}));
		keyed.sort((a, b) => {
			if (sortByTitle) {
				const cmp = a.title.localeCompare(b.title);
				if (cmp !== 0) return cmp;
			}
			return b.ts - a.ts;
		});
		return keyed.map((entry) => entry.session);
	}, [effectiveGroupBy, grouped, sessionSort, showUnassigned, frozenSnapshot, runStartedAt]);
	useEffect(() => {
		if (!frozenSnapshot && effectiveGroupBy === "none") {
			const map = new Map<string, number>();
			flatSessions.forEach((s, i) => map.set(s.id, i));
			previousFlatOrderRef.current = map;
		}
	}, [flatSessions, frozenSnapshot, effectiveGroupBy]);
	const displayedWorkspaceGroups = useMemo(() => {
		if (!hideEmptyProjects && !hasSessionFilterCriteria) {
			return grouped.workspaceGroups;
		}
		const q = filterQuery.trim().toLowerCase();
		return grouped.workspaceGroups.filter((wg) => {
			if (wg.totalCount > 0) return true;
			if (useSummaryCounts && (summary?.byWorkspace[`${activeMode}|${wg.workspace.id}`] ?? 0) > 0) return true;
			if (wg.pinnedCount > 0 && !hasSessionFilterCriteria) return true;
			if (hideEmptyProjects) return false;
			if (statusFilter === "all" && timeFilter === "all" && q !== "") {
				return wg.workspace.name.toLowerCase().includes(q);
			}
			return false;
		});
	}, [
		grouped.workspaceGroups,
		hideEmptyProjects,
		hasSessionFilterCriteria,
		statusFilter,
		timeFilter,
		filterQuery,
		useSummaryCounts,
		summary,
		activeMode,
	]);

	// 无项目 sessions of the active mode, split into per-group buckets.
	const noProjectSplit = useMemo(() => {
		const all = grouped.globalGroup
			? grouped.globalGroup.subgroups.flatMap((g) => g.sessions)
			: [];
		return splitSessionsByGroup(all, modeGroups);
	}, [grouped.globalGroup, modeGroups]);

	// Centralized batch actions (C7, C8: stable deps, toggle pinned)
	const handleBatchAction = useCallback(
		async (action: "archive" | "pin" | "delete", ids: string[]) => {
			if (ids.length === 0) return;
			if (action === "archive") {
				await archiveSessions(ids, { title: t("sessions.batchArchiveTitle", { count: ids.length }) });
			} else if (action === "delete") {
				await requestDelete(ids);
			} else if (action === "pin") {
				const currentSessions = useSessions.getState().sessions;
				const allPinned = ids.every((id) => currentSessions[id]?.pinned);
				const nextPinned = !allPinned;
				const results = await Promise.allSettled(
					ids.map((id) => updateSessionMeta(id, { pinned: nextPinned })),
				);
				const successes: SessionMeta[] = [];
				let failCount = 0;
				results.forEach((res, idx) => {
					if (res.status === "fulfilled") {
						const meta = res.value;
						if (meta) {
							successes.push(meta);
						} else {
							const existing = useSessions.getState().sessions[ids[idx]];
							if (existing) successes.push({ ...existing, pinned: nextPinned });
						}
					} else {
						failCount++;
					}
				});
				if (successes.length > 0) {
					useSessions.getState().upsert(successes);
					toast.success(
						nextPinned
							? t("sessions.pinnedCount", { count: successes.length })
							: t("sessions.unpinnedCount", { count: successes.length }),
					);
				}
				if (failCount > 0) {
					toast.error(
						nextPinned
							? t("sessions.pinFailedCount", { count: failCount })
							: t("sessions.unpinFailedCount", { count: failCount }),
					);
				}
			}
		},
		[],
	);

	const batchArchiveSessions = async (title: string, sessionList: SessionMeta[]) => {
		if (sessionList.length === 0) return;
		const unarchived = sessionList.filter((s) => !s.archived);
		if (unarchived.length === 0) {
			toast.info(t("sessions.noSessionsToArchiveInGroup"));
			return;
		}
		const ok = await confirmDialog(
			t("sessions.confirmBatchArchiveGroup", { title, count: unarchived.length }),
			{ title: t("sessionActions.batchArchive"), danger: true, okLabel: t("sessions.confirmBatchArchiveOk", { count: unarchived.length }) },
		);
		if (!ok) return;
		await archiveSessions(unarchived.map((s) => s.id), {
			title: t("sessions.batchArchiveGroupTitle", { title }),
		});
	};


	// Q06 + reveal: when selectedSessionId changes and its row is not rendered,
	// expand the containing workspace/group and subgroup, then scroll into view.
	const prevRevealedIdRef = useRef<string | null>(null);
	// First effect run = app boot / sidebar remount: treat the restored
	// selection as already-seen and do NOT auto-scroll, otherwise every launch
	// jumps the list mid-way and hides the group headers.
	const didInitRevealRef = useRef(false);
	useEffect(() => {
		if (!selectedSessionId) {
			prevRevealedIdRef.current = null;
			return;
		}

		if (!didInitRevealRef.current) {
			didInitRevealRef.current = true;
			prevRevealedIdRef.current = selectedSessionId;
			return;
		}

		const target = sessions[selectedSessionId];
		if (!target) return;

		if (selectedSessionId === prevRevealedIdRef.current) return;
		prevRevealedIdRef.current = selectedSessionId;

		// 1. Don't expand groups for a selection hidden from this sidebar.
		if (!showExternalSessions && isExternalSession(target)) return;
		if (target.archived && !showArchived) return;
		if (target.mode !== activeMode) return;

		// 2. Identify containing group and subgroup
		let groupKeyToExpand: string | null = null;
		let subgroupKeyToExpand: string | null = null;
		let isSubgroupInGroupOpen = false;

		if (target.pinned) {
			groupKeyToExpand = "__pinned";
		} else if (globalWs && target.workspaceId === globalWs.id) {
			// 无项目 area: expand the SessionGroup holding the row (ungrouped
			// rows render directly under the always-visible area list).
			if (target.groupId) groupKeyToExpand = `grp:${target.groupId}`;
		} else if (target.workspaceId) {
			groupKeyToExpand = target.workspaceId;
			const wg = grouped.workspaceGroups.find((w) => w.workspace.id === target.workspaceId);
			if (wg) {
				const liveSub = wg.subgroups.find((sub) =>
					sub.sessions.some((s) => s.id === selectedSessionId),
				);
				if (liveSub) {
					if (wg.hasMultipleSubgroups || liveSub.kind !== "default" || !liveSub.isMain) {
						subgroupKeyToExpand = `${wg.workspace.id}|${liveSub.key}|sub`;
					}
				} else {
					const delSub = wg.deletedSubgroups.find((sub) =>
						sub.sessions.some((s) => s.id === selectedSessionId),
					);
					if (delSub) {
						const folderKey = `${wg.workspace.id}|__deleted`;
						if (!groupOpen[folderKey]) {
							setGroupOpen((prev) => ({ ...prev, [folderKey]: true }));
						}
						subgroupKeyToExpand = `${wg.workspace.id}|__deleted|${delSub.key}|sub`;
					}
				}
			}
		} else {
			// Unassigned
			const inDeleted = grouped.deletedSessions.some((s) => s.id === selectedSessionId);
			if (inDeleted) {
				groupKeyToExpand = "__deleted";
			} else {
				groupKeyToExpand = "__unassigned";
				const unassignedGrp = grouped.unassignedGroups?.find((grp) =>
					grp.sessions.some((s) => s.id === selectedSessionId),
				);
				if (unassignedGrp) {
					subgroupKeyToExpand = `__unassigned|${unassignedGrp.key}`;
					isSubgroupInGroupOpen = true;
				}
			}
		}

		// 3. Expand containing group if collapsed
		if (groupKeyToExpand) {
			const isTopLevelOpen =
				groupOpen[groupKeyToExpand] !== undefined
					? groupOpen[groupKeyToExpand]
					: groupKeyToExpand !== "__unassigned" && !groupKeyToExpand.endsWith("__deleted");
			if (!isTopLevelOpen) {
				setGroupOpen((prev) => ({ ...prev, [groupKeyToExpand!]: true }));
			}
		}

		// 4. Expand containing subgroup if collapsed
		if (subgroupKeyToExpand) {
			if (isSubgroupInGroupOpen) {
				const isSubOpen =
					groupOpen[subgroupKeyToExpand] !== undefined
						? groupOpen[subgroupKeyToExpand]
						: true;
				if (!isSubOpen) {
					setGroupOpen((prev) => ({ ...prev, [subgroupKeyToExpand!]: true }));
				}
			} else {
				const isSubOpen =
					expandedSections[subgroupKeyToExpand] !== undefined
						? expandedSections[subgroupKeyToExpand] === 1
						: true;
				if (!isSubOpen) {
					setSectionCount(subgroupKeyToExpand, 1);
				}
			}
		}

		// 5. Scroll into view on #session-row-<id>
		requestAnimationFrame(() => {
			const row = document.getElementById(`session-row-${selectedSessionId}`);
			if (row) {
				row.scrollIntoView({ block: "nearest" });
			} else {
				window.setTimeout(() => {
					const el = document.getElementById(`session-row-${selectedSessionId}`);
					el?.scrollIntoView({ block: "nearest" });
				}, 60);
			}
		});
	}, [
		selectedSessionId,
		sessions,
		grouped,
		groupOpen,
		expandedSections,
		showArchived,
		showExternalSessions,
		activeMode,
		globalWs,
		setGroupOpen,
		setSectionCount,
	]);

	// Workspace management actions — adds land in the CURRENT space mode.
	const activateAddedProject = async (selectedPath: string) => {
		const ws = await addWorkspace(selectedPath, activeMode);
		await loadSessions();
		setGroupOpen((prev) => ({ ...prev, [ws.id]: true }));
		if (
			hideEmptyProjects ||
			statusFilter !== "all" ||
			timeFilter !== "all" ||
			filterQuery.trim() !== ""
		) {
			resetSidebarFilters();
		}
		toast.success(t("sessions.addedWorkspaceNamed", { name: ws.name }));
		await startSessionInDir(ws, false);
		requestAnimationFrame(() => {
			const groupEl = scrollRef.current?.querySelector<HTMLElement>(
				`[data-group-key="${ws.id}"]`,
			);
			groupEl?.scrollIntoView({ block: "nearest" });
		});
	};

	const handleAddWorkspace = async () => {
		try {
			let selectedPath: string | null = null;
			try {
				const result = await open({
					directory: true,
					multiple: false,
					title: t("sessions.chooseWorkspaceDir"),
				});
				if (result && typeof result === "string") {
					selectedPath = result;
				}
			} catch {
				selectedPath = window.prompt(t("sessions.inputWorkspaceDirPrompt"));
			}

			if (selectedPath) {
				await activateAddedProject(selectedPath);
			}
		} catch (err) {
			toast.error(t("sessions.addWorkspaceFailed", { error: errMsg(err) }));
		}
	};

	const handleRemoveWorkspace = async (ws: Workspace) => {
		setWsMenu(null);
		if (ws.kind === "global") {
			toast.info(t("sessions.globalWorkspaceCannotRemove"));
			return;
		}
		const ok = await confirmDialog(
			t("sessions.confirmRemoveWorkspace", { name: ws.name }),
			{ title: t("sessions.removeWorkspaceTitle"), danger: true, okLabel: t("sessions.removeAction") },
		);
		if (!ok) return;
		try {
			await removeWorkspace(ws.id);
			await loadSessions();
			toast.success(t("sessions.removedWorkspace", { name: ws.name }));
		} catch (err) {
			toast.error(t("sessions.removeWorkspaceFailed", { error: errMsg(err) }));
		}
	};

	const handleRevealWorkspace = async (ws: Workspace) => {
		setWsMenu(null);
		try {
			await revealItemInDir(ws.path);
		} catch (err) {
			toast.error(t("sessions.openInFinderFailed", { error: errMsg(err) }));
		}
	};

	const handleRelocateWorkspace = async (ws: Workspace) => {
		setWsMenu(null);
		if (ws.kind === "global") return;
		try {
			let selectedPath: string | null = null;
			try {
				const result = await open({
					directory: true,
					multiple: false,
					title: t("sidebar.chooseRelocateWorkspaceDir"),
				});
				if (result && typeof result === "string") {
					selectedPath = result;
				}
			} catch {
				selectedPath = window.prompt(t("sidebar.inputRelocateWorkspaceDirPrompt"));
			}
			if (!selectedPath) return;
			suppressRelocationToast(ws.id);
			const updated = await relocateWorkspace(ws.id, selectedPath);
			await loadSessions();
			void useWorktrees.getState().refresh([updated]);
			toast.success(
				t("sidebar.workspaceRelocated", {
					oldName: ws.name,
					newName: updated.name,
				}),
			);
		} catch (err) {
			toast.error(t("sidebar.relocateWorkspaceFailed", { error: errMsg(err) }));
		}
	};

	// Popover menu opening
	const handlePlusClick = (ws: Workspace, e: React.MouseEvent) => {
		e.stopPropagation();
		e.preventDefault();
		if (ws.pathMissing) {
			void handleRelocateWorkspace(ws);
			return;
		}
		if (e.altKey || !groupByWorktree) {
			void startSessionInDir(ws, false);
			return;
		}
		const anchorEl = e.currentTarget as HTMLElement;
		plusTriggerRef.current = anchorEl;
		// S28: toggle its own menu
		setPlusMenu((prev) =>
			prev?.ws.id === ws.id ? null : { ws, anchor: anchorEl },
		);
	};

	const handleWorkspaceContextMenu = (ws: Workspace, e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		wsMenuTriggerRef.current = e.currentTarget as HTMLElement;
		setWsMenu({
			ws,
			anchor: { x: e.clientX, y: e.clientY },
		});
	};

	// ---- 无项目 area: SessionGroup CRUD ----
	const handleCreateGroup = async () => {
		const name = newGroupName.trim();
		setNewGroupName("");
		setNewGroupOpen(false);
		if (!name || groupEditInFlight.current) return;
		groupEditInFlight.current = true;
		try {
			await createSessionGroup(activeMode, name);
			await loadSessionGroups();
			toast.success(t("sessions.createdGroup", { name }));
		} catch (err) {
			toast.error(t("sessions.createGroupFailed", { error: errMsg(err) }));
		} finally {
			groupEditInFlight.current = false;
		}
	};

	const handleRenameGroup = async (group: SessionGroup) => {
		const name = groupNameDraft.trim();
		setGroupNameDraft("");
		setRenamingGroupId(null);
		if (!name || name === group.name || groupEditInFlight.current) return;
		groupEditInFlight.current = true;
		try {
			await renameSessionGroup(group.id, name);
			await loadSessionGroups();
			toast.success(t("sessions.renamedGroup"));
		} catch (err) {
			toast.error(t("sessions.renameGroupFailed", { error: errMsg(err) }));
		} finally {
			groupEditInFlight.current = false;
		}
	};

	const handleDeleteGroup = async (group: SessionGroup) => {
		setGrpMenu(null);
		const ok = await confirmDialog(
			t("sessions.confirmDeleteGroup", { name: group.name }),
			{ title: t("sessions.deleteGroupTitle"), danger: true, okLabel: t("sidebar.deleteGroup") },
		);
		if (!ok) return;
		try {
			await deleteSessionGroup(group.id);
			// Ungroup locally right away; sessions:updated may follow with the
			// backend's own view.
			const all = useSessions.getState().sessions;
			const moved = Object.values(all)
				.filter((s) => s.groupId === group.id)
				.map((s) => ({ ...s, groupId: null }));
			if (moved.length > 0) useSessions.getState().upsert(moved);
			await loadSessionGroups();
			toast.success(t("sessions.deletedGroup", { name: group.name }));
		} catch (err) {
			toast.error(t("sessions.deleteGroupFailed", { error: errMsg(err) }));
		}
	};

	const handleGroupContextMenu = (group: SessionGroup, e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		grpMenuTriggerRef.current = e.currentTarget as HTMLElement;
		setGrpMenu({ group, anchor: { x: e.clientX, y: e.clientY } });
	};

	// List container keyboard navigation (S2, S8, S10, S11, S12/G17, S21)
	const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		// S8: only handle when list container itself has focus
		if (e.target !== e.currentTarget) return;

		const container = scrollRef.current;
		if (!container) return;

		const visibleIds = getVisibleSessionIds();
		if (visibleIds.length === 0) return;

		const activeId = highlightId ?? selectedSessionId ?? "";
		const currentIndex = visibleIds.indexOf(activeId);

		if (e.key === "ArrowDown") {
			e.preventDefault();
			e.stopPropagation(); // S11
			const nextIdx =
				currentIndex < 0 ? 0 : Math.min(currentIndex + 1, visibleIds.length - 1);
			const nextId = visibleIds[nextIdx];
			setHighlightId(nextId);
			const el = document.getElementById(`session-row-${nextId}`);
			el?.scrollIntoView({ block: "nearest" });

			if (debounceTimerRef.current !== null) {
				clearTimeout(debounceTimerRef.current);
			}
			debounceTimerRef.current = window.setTimeout(() => {
				selectSession(nextId);
			}, 300);
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			e.stopPropagation(); // S11
			const prevIdx =
				currentIndex < 0 ? 0 : Math.max(currentIndex - 1, 0);
			const prevId = visibleIds[prevIdx];
			setHighlightId(prevId);
			const el = document.getElementById(`session-row-${prevId}`);
			el?.scrollIntoView({ block: "nearest" });

			if (debounceTimerRef.current !== null) {
				clearTimeout(debounceTimerRef.current);
			}
			debounceTimerRef.current = window.setTimeout(() => {
				selectSession(prevId);
			}, 300);
		} else if (e.key === "Enter") {
			const targetId = highlightId ?? selectedSessionId;
			if (targetId) {
				e.preventDefault();
				e.stopPropagation(); // S11
				if (debounceTimerRef.current !== null) {
					clearTimeout(debounceTimerRef.current);
					debounceTimerRef.current = null;
				}
				selectSession(targetId);
			}
		} else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
			// S12/G17: toggle the group the highlighted row actually lives in
			const targetId = highlightId ?? selectedSessionId;
			if (!targetId) return;

			const rowEl = document.getElementById(`session-row-${targetId}`);
			const groupEl = rowEl?.closest<HTMLElement>("[data-group-key]");
			const groupKey = groupEl?.dataset.groupKey;
			if (!groupKey) return;

			e.preventDefault();
			e.stopPropagation(); // S11

			if (groupKey.includes("|sub")) {
				// Subgroup
				const isSubOpen =
					expandedSections[groupKey] !== undefined
						? expandedSections[groupKey] === 1
						: true;
				if (e.key === "ArrowLeft" && isSubOpen) {
					setSectionCount(groupKey, 0);
				} else if (e.key === "ArrowRight" && !isSubOpen) {
					setSectionCount(groupKey, 1);
				}
			} else {
				// Group header
				const isCurrentlyOpen = isGroupOpen(
					groupKey,
					groupKey !== "__unassigned" && !groupKey.endsWith("__deleted"),
				);
				if (e.key === "ArrowLeft" && isCurrentlyOpen) {
					setGroupOpen((prev) => ({ ...prev, [groupKey]: false }));
				} else if (e.key === "ArrowRight" && !isCurrentlyOpen) {
					setGroupOpen((prev) => ({ ...prev, [groupKey]: true }));
				}
			}
		} else if (e.shiftKey && (e.key === "Delete" || e.key === "Backspace")) {
			// Shift+Delete: Permanent delete
			const targetId = highlightId ?? selectedSessionId;
			if (!targetId) return;
			e.preventDefault();
			e.stopPropagation(); // S11
			void requestDelete([targetId]);
		} else if (e.key === "Delete" || e.key === "Backspace") {
			// Delete: Archive session (S21, P12)
			const targetId = highlightId ?? selectedSessionId;
			if (!targetId) return;
			// P12: Delete/Backspace on an already archived row is a no-op
			if (sessions[targetId]?.archived) return;
			e.preventDefault();
			e.stopPropagation(); // S11
			requestArchive(targetId);
		} else if (e.key === "F2") {
			// F2: Rename (C16: only if rendered in DOM)
			const targetId = highlightId ?? selectedSessionId;
			if (!targetId) return;
			if (!document.getElementById(`session-row-${targetId}`)) return;
			e.preventDefault();
			e.stopPropagation(); // S11
			requestRename(targetId);
		} else if (
			(e.shiftKey && e.key === "F10") ||
			e.key === "ContextMenu"
		) {
			// Context menu key (C16: only if rendered in DOM)
			const targetId = highlightId ?? selectedSessionId;
			if (!targetId) return;
			if (!document.getElementById(`session-row-${targetId}`)) return;
			e.preventDefault();
			e.stopPropagation(); // S11
			requestRowMenu(targetId);
		}
	};

	// Shared header controls, rendered in one row (fullscreen / non-mac) or
	// split across two rows (windowed macOS — traffic lights need row one).
	const modeMeta = getSpaceMeta(activeMode, spaces);
	const ModeSwitcherIcon = modeMeta.icon;
	const modeSwitcherButton = (
		<button
			ref={modeSwitcherRef}
			type="button"
			aria-haspopup="menu"
			aria-expanded={modeMenuOpen}
			onClick={() => {
				setModeMenuOpen((v) => !v);
			}}
			className="group relative flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)]/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
			title={t("sidebar.modeTooltip", { mode: modeMeta.label })}
		>
			<ModeSwitcherIcon size={16} className="shrink-0 text-indigo-400" />
			<span className="whitespace-nowrap text-[17px] font-semibold leading-none tracking-[-0.01em] text-neutral-50">
				{modeMeta.label}
			</span>
			<ChevronDown
				size={14}
				strokeWidth={2}
				className={clsx(
					"shrink-0 text-neutral-500 transition-transform duration-150 ease-[var(--ease-out)] group-hover:text-neutral-300",
					modeMenuOpen && "rotate-180 text-neutral-300",
				)}
			/>
			{otherActivity && (
				<ModeActivityDot activity={otherActivity} variant="dot" className="absolute -right-0.5 top-0.5" />
			)}
		</button>
	);
	const inboxButton = (
		<button
			type="button"
			onClick={() => setCenter("inbox")}
			aria-label={t("sidebar.inbox")}
			title={t("sidebar.inbox")}
			className={clsx(
				"relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
				centerView === "inbox"
					? "bg-[var(--bg-active-fill)] text-indigo-400"
					: "text-neutral-400 hover:bg-[var(--bg-hover)] hover:text-neutral-200",
			)}
		>
			<Bell size={16} strokeWidth={1.5} />
			{inboxBadge > 0 && (
				<span className="absolute right-0.5 top-0.5 min-w-[13px] rounded-full bg-[var(--accent-strong)] px-[3px] text-center font-mono text-[8.5px] font-medium leading-[13px] text-[var(--accent-fg)]">
					{inboxBadge > 99 ? "99+" : inboxBadge}
				</span>
			)}
		</button>
	);
	const searchButton = (
		<button
			type="button"
			onClick={() => useSearchDialog.getState().openDialog()}
			aria-label={t("common.search")}
			title={`${t("sidebar.searchSessions")} (⌘F)`}
			className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] hover:text-neutral-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
		>
			<Search size={16} strokeWidth={1.5} />
		</button>
	);
	const collapseButton = (
		<button
			type="button"
			onClick={toggleSidebar}
			className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] hover:text-neutral-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
			title={t("sidebar.collapseSidebar", { shortcut: "⌘B" })}
		>
			<PanelLeftClose size={16} strokeWidth={1.5} />
		</button>
	);

	return (
		<aside ref={asideRef} className="@container flex h-full flex-col bg-transparent text-neutral-300 text-xs select-none">
			{/* Topbar: mode title + inbox/search/collapse in the draggable title-bar strip.
			    Windowed macOS splits it into two rows — row one keeps the h-10 window-chrome
			    line aligned with the center header and carries traffic lights + collapse
			    (plus inbox/search when the sidebar is narrow so the mode title never crowds). */}
			{trafficLightsVisible || compactTopbar ? (
				<>
					<div
						data-tauri-drag-region
						className="flex h-10 shrink-0 items-center border-b border-[var(--border-divider)] px-2.5 select-none"
					>
						{/* Reserves room for the overlay traffic lights on the left. */}
						{trafficLightsVisible && <div data-tauri-drag-region className="w-[64px] shrink-0" />}
						<div className="ml-auto flex shrink-0 items-center gap-0.5" data-tauri-drag-region>
							{compactTopbar && (
								<>
									{inboxButton}
									{searchButton}
								</>
							)}
							{collapseButton}
						</div>
					</div>
					<div
						data-tauri-drag-region
						className="flex h-10 shrink-0 items-center border-b border-[var(--border-divider)] px-2.5 select-none"
					>
						<div className="flex min-w-0 flex-1 items-center gap-1" data-tauri-drag-region>
							{modeSwitcherButton}
							{!compactTopbar && (
								<div className="ml-auto flex shrink-0 items-center gap-1">
									{inboxButton}
									{searchButton}
								</div>
							)}
						</div>
					</div>
				</>
			) : (
				<div
					data-tauri-drag-region
					className="flex h-10 shrink-0 items-center border-b border-[var(--border-divider)] px-2.5 select-none"
				>
					<div className="flex min-w-0 flex-1 items-center gap-1" data-tauri-drag-region>
						{modeSwitcherButton}
						<div className="ml-auto flex shrink-0 items-center gap-1">
							{inboxButton}
							{searchButton}
							{collapseButton}
						</div>
					</div>
				</div>
			)}
			<div className="relative bg-transparent px-2 pb-1 pt-1">

				{/* First-class Navigation List (S22: real accessible buttons, no button-in-button) */}
				<div className="space-y-1 pt-1.5 pb-0.5">
					{/* 1. DSH 风格明显的新建会话主操作按钮 */}
					<button
						type="button"
						onClick={() => void startNewSession()}
						className={clsx(
							"group relative flex h-9.5 w-full items-center justify-center gap-1.5 rounded-lg text-[13.5px] font-semibold transition-[background-color,border-color,box-shadow,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
							isDark
								? "border border-white/[0.10] bg-white/[0.07] text-white shadow-xs hover:border-white/[0.18] hover:bg-white/[0.12]"
								: "border border-black/[0.08] bg-white text-[var(--text)] shadow-[0_1px_3px_rgba(0,0,0,0.06),0_1px_2px_rgba(0,0,0,0.04)] hover:bg-white hover:border-black/[0.14] hover:shadow-[0_2px_6px_rgba(0,0,0,0.09),0_1px_3px_rgba(0,0,0,0.04)]",
						)}
						title={`${t("sidebar.newSession")} (⌘N)`}
					>
						<SquarePen
							size={15}
							strokeWidth={2}
							className={clsx(
								"shrink-0 transition-colors",
								isDark
									? "text-white/80 group-hover:text-white"
									: "text-[var(--text)]/85 group-hover:text-[var(--text)]",
							)}
						/>
						<span
							className={clsx(
								"truncate whitespace-nowrap tracking-tight font-semibold",
								isDark ? "text-white" : "text-[var(--text)]",
							)}
						>
							{t("sidebar.newSession")}
						</span>
					</button>

					{/* 3. 自动化 */}
					<button
						type="button"
						onClick={() => {
							useSchedulesStore.getState().openHome();
							setCenter("schedules");
						}}
						className={clsx(
							"group flex h-9 w-full items-center gap-3 rounded-lg px-2.5 text-left text-[14px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
							centerView === "schedules"
								? "bg-[var(--bg-active-fill)] font-semibold text-[var(--text)] shadow-xs hairline"
								: "font-medium text-[var(--text)] hover:bg-[var(--bg-hover)]",
						)}
						title={t("sidebar.schedules")}
					>
						<Clock
							size={17}
							strokeWidth={1.75}
							className={clsx(
								"shrink-0 transition-colors",
								centerView === "schedules"
									? "text-amber-400"
									: "text-neutral-400 group-hover:text-neutral-200",
							)}
						/>
						<span className="truncate">{t("sidebar.schedules")}</span>
						{automationAttention.totalCount > 0 && (
							<span
								className={clsx(
									"ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums",
									automationAttention.highestTone === "error"
										? "border-rose-500/35 bg-rose-500/15 text-rose-400"
										: automationAttention.highestTone === "awaiting"
											? "border-amber-500/35 bg-amber-500/15 text-amber-400"
											: "border-sky-500/35 bg-sky-500/15 text-sky-400",
								)}
							>
								<Bell size={10} className="shrink-0" />
								{automationAttention.totalCount > 99 ? "99+" : automationAttention.totalCount}
							</span>
						)}
					</button>

					{/* 4. Skills 管理 */}
					<button
						type="button"
						onClick={() => setCenter("skills")}
						className={clsx(
							"group flex h-9 w-full items-center gap-3 rounded-lg px-2.5 text-left text-[14px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
							centerView === "skills"
								? "bg-[var(--bg-active-fill)] font-semibold text-[var(--text)] shadow-xs hairline"
								: "font-medium text-[var(--text)] hover:bg-[var(--bg-hover)]",
						)}
						title={t("sidebar.skills")}
					>
						<Boxes
							size={17}
							strokeWidth={1.75}
							className={clsx(
								"shrink-0 transition-colors",
								centerView === "skills"
									? "text-emerald-400"
									: "text-neutral-400 group-hover:text-neutral-200",
							)}
						/>
						<span className="truncate">{t("sidebar.skills")}</span>
					</button>
				</div>

				{/* Space Mode Switcher Dropdown */}
				{modeMenuOpen && modeSwitcherRef.current && (
				<FloatingLayer
					anchor={modeSwitcherRef.current}
					placement="bottom-start"
					offset={4}
					layer="popover"
					ignoreRefs={[modeSwitcherRef]}
					onDismiss={() => setModeMenuOpen(false)}
					className="max-h-[70vh] w-max min-w-[160px] max-w-[230px] overflow-y-auto p-1.5 text-xs text-neutral-300"
				>
					<MenuContainer
						ariaLabel={t("sidebar.switchMode")}
						onClose={() => setModeMenuOpen(false)}
						triggerRef={modeSwitcherRef}
					>
						<div className="flex items-center justify-between gap-3 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.02em] text-neutral-500 whitespace-nowrap">
							<span>{t("sidebar.switchMode")}</span>
							<div className="flex items-center gap-1">
								<span
									title={t("sidebar.modeHelp")}
									aria-label={t("sidebar.modeHelp")}
									className="inline-flex h-5 w-5 cursor-help items-center justify-center rounded text-neutral-400/80 transition-colors hover:text-[var(--text-muted)]"
								>
									<HelpCircle size={12} />
								</span>
								<button
									type="button"
									title={t("sidebar.manageSpaces")}
									aria-label={t("sidebar.manageSpaces")}
									onClick={() => {
										setModeMenuOpen(false);
										useUi.getState().openSettings("spaces");
									}}
									className="inline-flex h-5 w-5 items-center justify-center rounded text-neutral-400/80 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
								>
									<SettingsIcon size={12} />
								</button>
							</div>
						</div>
						{spaces.map((space) => {
							const meta = getSpaceMeta(space.id, spaces);
							const ModeIcon = meta.icon;
							const isSelected = space.id === activeMode;
							return (
								<button
									key={space.id}
									type="button"
									role="menuitem"
									onClick={() => {
										switchSpaceMode(space.id);
										setModeMenuOpen(false);
									}}
									className={clsx(
										"flex w-full items-center justify-between gap-4 whitespace-nowrap rounded-md px-2 py-1.5 text-left transition-colors",
										isSelected
											? "bg-[var(--bg-hover)] font-medium text-[var(--text)]"
											: "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text)]",
									)}
								>
									<div className="flex items-center gap-2">
										<ModeIcon
											size={13}
											className={clsx(
												isSelected ? "text-indigo-400" : "text-neutral-400",
											)}
										/>
										<span>{meta.label}</span>
									</div>
									{isSelected ? (
										<Check size={13} className="text-indigo-400" />
									) : (
										<ModeActivityDot activity={modeActivity[space.id] ?? { badge: 0, running: 0 }} />
									)}
								</button>
							);
						})}
					</MenuContainer>
				</FloatingLayer>
				)}
			</div>

			{/* Visible Error Notification Banner */}
			{errorMessage && (
				<div className="flex items-center justify-between border-b border-rose-900/50 bg-rose-950/40 px-3 py-2 text-rose-200 text-xs">
					<div className="flex items-center gap-2 pr-2">
						<AlertCircle size={14} className="shrink-0 text-rose-400" />
						<span className="line-clamp-2">{errorMessage}</span>
					</div>
					<button
						type="button"
						onClick={() => setErrorMessage(null)}
						className="shrink-0 text-rose-400 hover:text-rose-200"
					>
						<X size={14} />
					</button>
				</div>
			)}

			{/* Fixed Project Header Bar (pinned above scrollable list) */}
			{showProjects && (
				<div
					data-testid="fixed-project-bar"
					className="flex shrink-0 items-center justify-between px-3 pt-2 pb-1"
				>
					<button
						type="button"
						aria-expanded={projectsExpanded}
						onClick={() => toggleGroup("__projects_root", true)}
						className="-ml-1 inline-flex min-w-0 items-center whitespace-nowrap rounded px-1 py-0.5 text-[12px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
					>
						{t("sidebar.projects")}
						{archivedOnly ? t("sidebar.projectsArchivedSuffix") : ""}
					</button>
					<div className="flex shrink-0 items-center gap-0.5">
						<button
							ref={filterBtnRef}
							type="button"
							aria-label={t("sidebar.displayOptionsTitle")}
							aria-expanded={filterPopoverOpen}
							title={t("sidebar.displayOptionsTitle")}
							onClick={() => {
								setAddProjectMenuOpen(false);
								setFilterPopoverOpen((v) => !v);
							}}
							className={clsx(
								"inline-flex h-6 w-6 items-center justify-center rounded-md transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
								activeFilterCount > 0 || filterPopoverOpen
									? "bg-[var(--accent)]/10 text-[var(--accent)]"
									: "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
							)}
						>
							<ListFilter
								size={14}
								strokeWidth={activeFilterCount > 0 ? 2.25 : 1.75}
								className="shrink-0"
							/>
						</button>
						<button
							ref={addProjectBtnRef}
							type="button"
							aria-label={t("sidebar.addProjectDir")}
							aria-expanded={addProjectMenuOpen}
							title={t("sidebar.addProjectDir")}
							onClick={() => {
								setFilterPopoverOpen(false);
								setAddProjectMenuOpen((v) => !v);
							}}
							className={clsx(
								"inline-flex h-6 w-6 items-center justify-center rounded-md transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
								addProjectMenuOpen
									? "bg-[var(--bg-hover)] text-[var(--text)]"
									: "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]",
							)}
						>
							<FolderPlus size={14} strokeWidth={1.75} className="shrink-0" />
						</button>
					</div>
				</div>
			)}

			{/* Session Groups Scroll Area: listbox with visible ring */}
			<div
				ref={scrollRef}
				tabIndex={0}
				role="listbox"
				aria-activedescendant={highlightId ? `session-row-${highlightId}` : undefined}
				{...{ [SIDEBAR_LIST_ATTR]: "true" }}
				onFocus={(e) => {
					// K2: when list container receives focus and nothing is highlighted,
					// highlight selected row or first visible row so per-row ring is the only focus indicator
					if (e.target === e.currentTarget && !useUi.getState().highlightId) {
						const currentSelected = useUi.getState().selectedSessionId;
						if (currentSelected) {
							setHighlightId(currentSelected);
						} else {
							const visibleIds = getVisibleSessionIds();
							if (visibleIds.length > 0) {
								setHighlightId(visibleIds[0]);
							}
						}
					}
				}}
				onKeyDown={handleListKeyDown}
				onPointerEnter={() => {
					setFrozenSnapshot((prev) => prev ?? snapshotSidebarOrder(latestGroupedRef.current));
				}}
				onPointerLeave={() => {
					setFrozenSnapshot(null);
				}}
				className="group/list flex-1 overflow-y-auto divide-y divide-neutral-800/40 pb-8 outline-none ring-0 focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0"
			>
				{loadState === "error" && (
					<LoadFailed what={t("sessions.sessionList")} error={storeLoadError} onRetry={() => void loadSessions().catch(() => {})} />
				)}
				{/* Cold-start skeleton rows */}
				{loadState === "loading" && (
					<div className="p-2 space-y-3 animate-pulse" role="status">
						<div className="px-1 text-[11px] text-neutral-500">{t("home.loading")}</div>
						<div className="flex items-center gap-2 mb-2 px-1">
							<div className="h-3.5 bg-neutral-800/80 rounded w-20" />
							<div className="h-3.5 bg-neutral-800/40 rounded w-5 ml-auto" />
						</div>
						{[1, 2, 3, 4, 5].map((i) => (
							<div
								key={i}
								className="flex flex-col gap-1.5 px-2 py-1.5 rounded bg-neutral-800/20"
							>
								<div className="flex items-center gap-2">
									<div className="h-2 w-2 rounded-full bg-neutral-700/80 shrink-0" />
									<div className="h-2.5 w-6 rounded bg-neutral-700/60 shrink-0" />
									<div
										className="h-2.5 rounded bg-neutral-700/50"
										style={{ width: `${60 + (i % 3) * 25}px` }}
									/>
									<div className="h-2 w-8 rounded bg-neutral-800 ml-auto shrink-0" />
								</div>
								<div className="flex items-center gap-1.5 pl-4">
									<div className="h-2 w-12 rounded bg-neutral-800/70" />
									<div className="h-2 w-14 rounded bg-neutral-800/60" />
									<div className="h-2 w-10 rounded bg-neutral-800/50" />
								</div>
							</div>
						))}
					</div>
				)}

				{hasLoaded && (
					<>
						{/* 0. 📌 Pinned Sessions: fixed on the very top */}
						{grouped.pinnedSessions.length > 0 && (
							<div className="mt-0.5">
								<GroupHeader
									groupKey="__pinned"
									title={t("sidebar.pinned")}
									icon={
										<Pin
											size={14}
											className="text-amber-500 dark:text-amber-400 fill-amber-500/30 shrink-0"
										/>
									}
									isOpen={isGroupOpen("__pinned", true)}
									onToggle={() => toggleGroup("__pinned", true)}
									statusSessions={grouped.pinnedSessions}
								/>

								{isGroupOpen("__pinned", true) && (
									<div className="pb-1" data-group-key="__pinned">
										<div className="ml-[18px] my-0.5">
											<SessionList
												sessions={grouped.pinnedSessions}
												scopeKey="__pinned"
												onSetCount={setSectionCount}
												expanded={expandedSections}
												workspaces={workspaces}
												onRowFocus={focusList}
												onBatchAction={handleBatchAction}
												withSpine
											/>
										</div>
									</div>
								)}
							</div>
						)}

						{/* 1. 无项目 area: the active mode's isolated global-workspace
						    sessions — ungrouped rows + user SessionGroups (§Spaces). */}
						{showLoose && (() => {
							const timeChunks = chunkSessionsByTime(noProjectSplit.ungrouped);
							return (
							<div className="mt-0.5">

									<div className="pb-1" data-group-key="__global">
										{/* 1. Structured Session Groups (分组与新建分组放在所有会话上方) */}
										<div className="px-2 mb-2">
											<div className="mx-1 mb-1 flex items-center justify-between rounded-md py-1">
												<span className="text-[10px] font-semibold uppercase tracking-[0.02em] text-[var(--text-dim)]">
													{t("sidebar.groups")} {modeGroups.length > 0 && `(${modeGroups.length})`}
												</span>
												<button
													type="button"
													onClick={(e) => {
														e.stopPropagation();
														setNewGroupName("");
														setNewGroupOpen(true);
													}}
													title={t("sidebar.newGroup")}
													className="rounded p-1 text-[var(--text-dim)] opacity-50 hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--accent)] shrink-0 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus:opacity-100 focus-visible:opacity-100"
												>
													<Plus size={13} />
												</button>
											</div>

											{/* User session groups of this mode */}
											{modeGroups.map((g) => {
												const grpSessions = noProjectSplit.byGroup[g.id] ?? [];
												const grpKey = `grp:${g.id}`;
												const grpOpen = isGroupOpen(grpKey, true);
												const grpCreating =
													globalWs && creatingKey === `${globalWs.id}|${globalWs.path}|${g.id}`;
												return (
													<div key={g.id} className="mt-0.5">
														{renamingGroupId === g.id ? (
															<div className="mx-1 px-1.5 py-1">
																<input
																	ref={groupRenameInputRef}
																	autoFocus
																	type="text"
																	value={groupNameDraft}
																	onClick={(e) => e.stopPropagation()}
																	onChange={(e) => setGroupNameDraft(e.target.value)}
																	onBlur={() => {
																		if (groupEditInFlight.current) return;
																		void handleRenameGroup(g);
																	}}
																	onKeyDown={(e) => {
																		if (isComposing(e)) return;
																		if (e.key === "Enter") {
																			e.preventDefault();
																			void handleRenameGroup(g);
																		} else if (e.key === "Escape") {
																			claimEscape(e);
																			// Swallow the blur that follows unmount so
																			// Escape cancels instead of committing.
																			groupEditInFlight.current = true;
																			setRenamingGroupId(null);
																			window.setTimeout(() => {
																				groupEditInFlight.current = false;
																			}, 0);
																		}
																	}}
																	className="h-6 w-full rounded border border-[var(--primary)] bg-[var(--well-bg)] px-1.5 text-xs font-bold text-[var(--text)] outline-none"
																/>
															</div>
														) : (
															<GroupHeader
																groupKey={grpKey}
																title={g.name}
																icon={
																	<Tag
																		size={13}
																		className="text-[var(--text-dim)] shrink-0"
																	/>
																}
																isOpen={grpOpen}
																onToggle={() => toggleGroup(grpKey, true)}
																statusSessions={grpSessions}
																onContextMenu={(e) => handleGroupContextMenu(g, e)}
																actionButton={
																	<div className="flex items-center shrink-0 ml-1">
																		<button
																			type="button"
																			onClick={(e) => {
																				e.stopPropagation();
																				if (globalWs)
																					void startSessionInDir(globalWs, false, g.id);
																			}}
																			title={t("sidebar.createSessionInGroup")}
																			disabled={!globalWs || creatingKey !== null}
																			className="rounded p-1 text-[var(--text-dim)] opacity-50 hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--accent)] disabled:opacity-40 shrink-0 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus:opacity-100 focus-visible:opacity-100"
																		>
																			{grpCreating ? (
																				<Loader2 size={13} className="animate-spin" />
																			) : (
																				<Plus size={13} />
																			)}
																		</button>
																		<button
																			type="button"
																			onClick={(e) => {
																				e.stopPropagation();
																				const el = e.currentTarget as HTMLElement;
																				grpMenuTriggerRef.current = el;
																				setGrpMenu((prev) =>
																					prev?.group.id === g.id
																						? null
																						: { group: g, anchor: el },
																				);
																			}}
																			title={t("sidebar.groupActions")}
																			className="rounded p-1 text-[var(--text-dim)] opacity-50 hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--text)] shrink-0 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus:opacity-100 focus-visible:opacity-100"
																		>
																			<MoreHorizontal size={13} />
																		</button>
																	</div>
																}
															/>
														)}
														{grpOpen && (
															<div className="pb-1 ml-[14px]" data-group-key={grpKey}>
																{grpSessions.length > 0 ? (
																	<div className="ml-[8px] pl-2 my-0.5">
																		<SessionList
																			sessions={grpSessions}
																			scopeKey={grpKey}
																			totalCount={
																				useSummaryCounts && !scopeCursors[grpKey]?.exhausted
																					? summary?.byGroup[`${activeMode}|grp:${g.id}`]
																					: undefined
																			}
																			loadingMore={Boolean(loadingScopes[grpKey])}
																			onExpandMore={
																				useSummaryCounts && !scopeCursors[grpKey]?.exhausted
																					? (targetCount) => {
																							const cursorOffset =
																								useSessions.getState().scopeCursors[grpKey]?.nextOffset ?? 0;
																							void useSessions.getState().loadMoreForScope(grpKey, {
																								mode: activeMode,
																								workspaceId: "global",
																								groupId: g.id,
																								excludePinned: true,
																								limit: Math.max(EXPAND_PAGE_MIN, targetCount - cursorOffset + 10),
																							});
																						}
																					: undefined
																			}
																			onSetCount={setSectionCount}
																			expanded={expandedSections}
																			workspaces={workspaces}
																			onRowFocus={focusList}
																			onBatchAction={handleBatchAction}
																			withSpine
																			large
																		/>
																	</div>
																) : (
																	<div className="ml-[22px] px-2 py-1 text-[11px] text-[var(--text-dim)] italic">
																		{t("sidebar.emptyNoSessions")}
																	</div>
																)}
															</div>
														)}
													</div>
												);
											})}

											{/* + 新建分组 inline entry */}
											{newGroupOpen ? (
												<div className="mx-1 mt-0.5 px-1.5 py-1">
													<input
														ref={newGroupInputRef}
														autoFocus
														type="text"
														value={newGroupName}
														placeholder={t("sidebar.groupName")}
														onClick={(e) => e.stopPropagation()}
														onChange={(e) => setNewGroupName(e.target.value)}
														onBlur={() => {
															if (groupEditInFlight.current) return;
															if (newGroupName.trim()) void handleCreateGroup();
															else setNewGroupOpen(false);
														}}
														onKeyDown={(e) => {
															if (isComposing(e)) return;
															if (e.key === "Enter") {
																e.preventDefault();
																void handleCreateGroup();
															} else if (e.key === "Escape") {
																claimEscape(e);
																// Swallow the blur that follows unmount so
																// Escape cancels instead of creating.
																groupEditInFlight.current = true;
																setNewGroupOpen(false);
																setNewGroupName("");
																window.setTimeout(() => {
																	groupEditInFlight.current = false;
																}, 0);
															}
														}}
														className="h-6 w-full rounded border border-[var(--primary)] bg-[var(--well-bg)] px-1.5 text-xs text-[var(--text)] outline-none"
													/>
												</div>
											) : (
												modeGroups.length === 0 && (
													<button
														type="button"
														onClick={(e) => {
															e.stopPropagation();
															setNewGroupName("");
															setNewGroupOpen(true);
														}}
														className="mt-0.5 flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
													>
														<Plus size={12} className="shrink-0" />
														<span>{t("sidebar.newGroup")}</span>
													</button>
												)
											)}
										</div>

										{/* 2. Ungrouped 无项目 sessions (Time-chunked in Universal mode with collapsible headers) */}
										{timeChunks.length > 0 && (
											<div className="space-y-2 px-2 my-0.5 pt-2 border-t border-[var(--border-divider)]/40">
												{timeChunks.map((chunk) => {
													const chunkKey = `__chunk:${chunk.key}`;
													const isChunkOpen = isGroupOpen(chunkKey, true);
													return (
														<div key={chunk.key} className="space-y-0.5">
															<button
																type="button"
																onClick={() => toggleGroup(chunkKey, true)}
																aria-expanded={isChunkOpen}
																className="group/chunk flex w-full items-center justify-between rounded-md px-1 py-1 text-left text-[11px] font-semibold text-[var(--text-dim)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-colors select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
															>
																<span className="flex items-center gap-1.5 min-w-0">
																	{isChunkOpen ? (
																		<ChevronDown
																			size={12}
																			className="text-[var(--text-dim)] group-hover/chunk:text-[var(--text)] shrink-0 transition-transform"
																		/>
																	) : (
																		<ChevronRight
																			size={12}
																			className="text-[var(--text-dim)] group-hover/chunk:text-[var(--text)] shrink-0 transition-transform"
																		/>
																	)}
																	<span className="truncate uppercase tracking-[0.02em] text-[10px]">
																		{chunk.label}
																	</span>
																</span>
																<span className="font-mono text-[9px] tabular-nums text-[var(--text-dim)]/70 pl-1 shrink-0">
																	{chunk.sessions.length}
																</span>
															</button>
															{isChunkOpen && (
																<div className="space-y-0.5">
																	<SessionList
																		sessions={chunk.sessions}
																		scopeKey={`__global_${chunk.key}`}
																		onSetCount={setSectionCount}
																		expanded={expandedSections}
																		workspaces={workspaces}
																		onRowFocus={focusList}
																		onBatchAction={handleBatchAction}
																		large
																	/>
																</div>
															)}
														</div>
													);
												})}
												{(() => {
													const scopeKey = `${activeMode}|__ungrouped`;
													const ungroupedTotal =
														useSummaryCounts && !scopeCursors[scopeKey]?.exhausted
															? (summary?.byGroup[scopeKey] ?? 0)
															: 0;
													const remainingUngrouped = Math.max(0, ungroupedTotal - noProjectSplit.ungrouped.length);
													if (remainingUngrouped <= 0) return null;
													return (
														<div className="flex items-center py-1.5 px-3 text-[11px] font-medium select-none">
															<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
															<button
																type="button"
																disabled={Boolean(loadingScopes[scopeKey])}
																onClick={() =>
																	void useSessions.getState().loadMoreForScope(scopeKey, {
																		mode: activeMode,
																		workspaceId: "global",
																		groupId: "__ungrouped",
																		excludePinned: true,
																		limit: EXPAND_PAGE_MIN,
																	})
																}
																className="flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
															>
																<Plus size={11} className="shrink-0" />
																<span>
																	{t("sidebar.expandCount", {
																		count: Math.min(RECENT_STEP, remainingUngrouped),
																	})}
																</span>
															</button>
															<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
														</div>
													);
												})()}
											</div>
										)}
										{noProjectSplit.ungrouped.length === 0 && modeGroups.length === 0 && (
											<div className="ml-[8px] px-2 py-1 text-[11px] text-[var(--text-dim)] italic">
												{t("sidebar.emptyNoSessions")}
											</div>
										)}
									</div>
							</div>
							);
						})()}

						{showProjects && effectiveGroupBy === "none" && projectsExpanded && flatSessions.length > 0 && (
							<div className="mt-0.5 px-1">
								<SessionList
									sessions={flatSessions}
									scopeKey="__flat_projects"
									recentLimit={30}
									expanded={expandedSections}
									onSetCount={setSectionCount}
									workspaces={workspaces}
									onRowFocus={focusList}
									onBatchAction={handleBatchAction}
								/>
							</div>
						)}

						{showProjects && effectiveGroupBy !== "none" && (
						<>
						{/* 3. Registered Project Workspaces */}
						{projectsExpanded &&
							displayedWorkspaceGroups.map((wg) => {
									const palette = getWorkspacePalette(
										wg.workspace.id || wg.workspace.name,
									);
									const isOpen = isGroupOpen(wg.workspace.id, true);
									const isCreatingHeader =
										creatingKey === `${wg.workspace.id}|${wg.workspace.path}`;

									return (
										<div key={wg.workspace.id} className="mt-0.5">
											<GroupHeader
												groupKey={wg.workspace.id}
												title={wg.workspace.name}
												icon={
													isOpen ? (
														<FolderOpen
															size={14}
															className={clsx("shrink-0", palette.folderColor)}
														/>
													) : (
														<Folder
															size={14}
															className={clsx("shrink-0", palette.folderColor)}
														/>
													)
												}
												titleElement={
													<HoverScrollText
														text={wg.workspace.name}
														className="font-bold text-[12.5px] text-[var(--text)] min-w-0 flex-1"
														title={wg.workspace.name}
													/>
												}
												isOpen={isOpen}
												onToggle={() => toggleGroup(wg.workspace.id, true)}
												statusSessions={wg.subgroups}
												onContextMenu={(e) =>
													handleWorkspaceContextMenu(wg.workspace, e)
												}
												actionButton={
													<div className="flex items-center gap-1">
														{wg.workspace.pathMissing && (
															<button
																type="button"
																onClick={(e) => {
																	e.stopPropagation();
																	void handleRelocateWorkspace(wg.workspace);
																}}
																title={t("sidebar.workspacePathMissingTooltip", {
																	path: wg.workspace.path,
																})}
																className="whitespace-nowrap rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300 hover:bg-amber-500/25 transition-colors shrink-0"
															>
																{t("sidebar.workspacePathMissingChip")}
															</button>
														)}
														<button
															type="button"
															onClick={(e) => handlePlusClick(wg.workspace, e)}
															title={
																wg.workspace.pathMissing
																	? t("sidebar.workspacePathMissingTooltip", {
																			path: wg.workspace.path,
																		})
																	: t("sidebar.newSessionTooltip")
															}
															disabled={creatingKey !== null}
															className="rounded p-1 text-[var(--text-dim)] opacity-50 hover:opacity-100 hover:bg-[var(--bg-hover)] hover:text-[var(--accent)] disabled:opacity-40 shrink-0 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus:opacity-100 focus-visible:opacity-100"
														>
															{isCreatingHeader ? (
																<Loader2 size={13} className="animate-spin" />
															) : (
																<Plus size={13} />
															)}
														</button>
													</div>
												}
											/>

											{/* Workspace Group Body */}
											{isOpen && (() => {
												const liveSubs = wg.subgroups.filter((s) => !s.deleted && s.sessions.length > 0);
												const emptySubs = wg.subgroups.filter((s) => !s.deleted && s.sessions.length === 0);
												const isTrulyEmpty =
													wg.totalCount === 0 &&
													(wg.pinnedCount ?? 0) === 0 &&
													liveSubs.length === 0 &&
													emptySubs.length === 0 &&
													wg.deletedSubgroups.length === 0;
												return (
												<div className="pb-1" data-group-key={wg.workspace.id}>
													{isTrulyEmpty ? (
														<div className="px-6 py-2 text-[11px] text-[var(--text-dim)] italic">
															{t("sidebar.emptyNoSessions")}
														</div>
													) : (
														<>
															{liveSubs.length > 1 ||
															(liveSubs[0] && liveSubs[0].kind !== "default" && !liveSubs[0].isMain) ? (
																liveSubs.map((sub) => {
																	const subScopeKey = `${wg.workspace.id}|${sub.key}`;
																	const subExhausted = Boolean(scopeCursors[subScopeKey]?.exhausted);
																	const subTotalCount =
																		useSummaryCounts && !subExhausted && sub.path
																			? summary?.byCwd[`${activeMode}|${wg.workspace.id}|${normalizeCwdForSummary(sub.path)}`]
																			: undefined;
																	return (
																	<CollapsibleSubgroup
																		key={sub.key}
																		sub={sub}
																		scopeKey={subScopeKey}
																		totalCount={subTotalCount}
																		loadingMore={Boolean(loadingScopes[subScopeKey])}
																		onExpandMore={
																			useSummaryCounts && !subExhausted && sub.path
																				? (targetCount) => {
																						const cursorOffset =
																							useSessions.getState().scopeCursors[subScopeKey]?.nextOffset ?? 0;
																						void useSessions.getState().loadMoreForScope(subScopeKey, {
																							mode: activeMode,
																							workspaceId: wg.workspace.id,
																							cwdPrefix: sub.path,
																							excludePinned: true,
																							limit: Math.max(EXPAND_PAGE_MIN, targetCount - cursorOffset + 10),
																						});
																					}
																				: undefined
																		}
																		onSetCount={setSectionCount}
																		expanded={expandedSections}
																		onToggle={toggleSection}
																		onBatchArchive={() =>
																			void batchArchiveSessions(
																				subgroupLabel(sub),
																				sub.sessions,
																			)
																		}
																		workspaces={workspaces}
																		onRowFocus={focusList}
																		onBatchAction={handleBatchAction}
																		ws={wg.workspace}
																		onCreateSession={startSessionAt}
																		creatingKey={creatingKey}
																	/>
																	);
																})
															) : (() => {
																const defaultScopeKey = `${wg.workspace.id}|default`;
																const defaultExhausted = Boolean(scopeCursors[defaultScopeKey]?.exhausted);
																const singleSubPath = wg.deletedSubgroups.length > 0 ? liveSubs[0]?.path : undefined;
																const defaultTotalCount =
																	useSummaryCounts && !defaultExhausted
																		? singleSubPath
																			? summary?.byCwd[`${activeMode}|${wg.workspace.id}|${normalizeCwdForSummary(singleSubPath)}`]
																			: summary?.byWorkspace[`${activeMode}|${wg.workspace.id}`]
																		: undefined;
																return (
																<div className="ml-[18px] my-0.5">
																	<SessionList
																		sessions={liveSubs[0]?.sessions ?? []}
																		scopeKey={defaultScopeKey}
																		totalCount={defaultTotalCount}
																		loadingMore={Boolean(loadingScopes[defaultScopeKey])}
																		onExpandMore={
																			useSummaryCounts && !defaultExhausted
																				? (targetCount) => {
																						const cursorOffset =
																							useSessions.getState().scopeCursors[defaultScopeKey]?.nextOffset ?? 0;
																						void useSessions.getState().loadMoreForScope(defaultScopeKey, {
																							mode: activeMode,
																							workspaceId: wg.workspace.id,
																							...(singleSubPath ? { cwdPrefix: singleSubPath } : {}),
																							excludePinned: true,
																							limit: Math.max(EXPAND_PAGE_MIN, targetCount - cursorOffset + 10),
																						});
																					}
																				: undefined
																		}
																		onSetCount={setSectionCount}
																		expanded={expandedSections}
																		workspaces={workspaces}
																		onRowFocus={focusList}
																		onBatchAction={handleBatchAction}
																		withSpine
																		recentLimit={NO_WORKTREE_RECENT_LIMIT}
																	/>
																</div>
																);
															})()}
															<EmptyWorktreesFolder
																folderKey={`${wg.workspace.id}|__empty`}
																ws={wg.workspace}
																subgroups={emptySubs}
																isOpen={isGroupOpen(
																	`${wg.workspace.id}|__empty`,
																	false,
																)}
																onToggle={() =>
																	toggleGroup(
																		`${wg.workspace.id}|__empty`,
																		false,
																	)
																}
																expanded={expandedSections}
																onToggleSection={toggleSection}
																onSetCount={setSectionCount}
																workspaces={workspaces}
																onRowFocus={focusList}
																onBatchAction={handleBatchAction}
																onCreateSession={startSessionAt}
																creatingKey={creatingKey}
															/>
															<DeletedWorktreesFolder
																folderKey={`${wg.workspace.id}|__deleted`}
																ws={wg.workspace}
																subgroups={wg.deletedSubgroups}
																isOpen={isGroupOpen(
																	`${wg.workspace.id}|__deleted`,
																	false,
																)}
																onToggle={() => {
																	const key = `${wg.workspace.id}|__deleted`;
																	const opening = !isGroupOpen(key, false);
																	toggleGroup(key, false);
																	if (opening && hasMoreSessions && !needsFullCatalog) {
																		void useSessions.getState().loadMoreForScope(key, {
																			mode: activeMode,
																			workspaceId: wg.workspace.id,
																			excludePinned: true,
																			offset: 0,
																			limit: 200,
																		});
																	}
																}}
																onBatchArchive={batchArchiveSessions}
																expanded={expandedSections}
																onToggleSection={toggleSection}
																onSetCount={setSectionCount}
																workspaces={workspaces}
																onRowFocus={focusList}
																onBatchAction={handleBatchAction}
																onCreateSession={startSessionAt}
																creatingKey={creatingKey}
															/>
														</>
													)}
												</div>
												);
											})()}
										</div>
									);
								})}

								{/* 3. Unassigned Bucket (G15: per-cwd subgroups under UNASSIGNED_LABEL) */}
								{showUnassigned &&
									(grouped.unassigned.length > 0 ||
										(grouped.unassignedGroups &&
											grouped.unassignedGroups.length > 0)) && (
									<div className="mt-0.5">
										<GroupHeader
											groupKey="__unassigned"
											title={t("sidebar.unassignedWorkspaces")}
											icon={
												<FolderSearch
													size={14}
													className="text-[var(--text-dim)] shrink-0"
												/>
											}
											isOpen={isGroupOpen("__unassigned", false)}
											onToggle={() => toggleGroup("__unassigned", false)}
											statusSessions={grouped.unassigned}
										/>

										{isGroupOpen("__unassigned", false) && (() => {
											// Cap rendered directory subgroups (user: bucket can hold
											// hundreds of sessions across dozens of directories).
											const UNASSIGNED_DIR_LIMIT = 10;
											const UNASSIGNED_DIR_STEP = 10;
											const dirMoreKey = "__unassigned|dir_more";
											const dirGroups = grouped.unassignedGroups ?? [];
											const visibleDirCount = Math.min(
												Math.max(
													expandedSections[dirMoreKey] ?? UNASSIGNED_DIR_LIMIT,
													UNASSIGNED_DIR_LIMIT,
												),
												dirGroups.length,
											);
											const hiddenDirs = dirGroups.length - visibleDirCount;
											const shownDirs = dirGroups.slice(0, visibleDirCount);
											return (
											<div className="pb-1" data-group-key="__unassigned">
												{dirGroups.length > 0 ? (
													shownDirs.map((grp) => {
														const subKey = `__unassigned|${grp.key}`;
														// Default collapsed so the bucket renders as a
														// compact list of directory headers, not a wall
														// of session rows ("线性堆叠太多").
														const isSubOpen = isGroupOpen(subKey, false);
														return (
															<UnassignedDirSubgroup
																key={grp.key}
																grp={grp}
																subKey={subKey}
																isSubOpen={isSubOpen}
																onToggle={() => toggleGroup(subKey, false)}
																onSetCount={setSectionCount}
																expanded={expandedSections}
																workspaces={workspaces}
																onRowFocus={focusList}
																onBatchAction={handleBatchAction}
																onArchive={() =>
																	void batchArchiveSessions(grp.label, grp.sessions)
																}
																onAddWorkspace={async () => {
																	try {
																		await addWorkspace(grp.cwd, activeMode);
																		await loadSessions();
																		toast.success(t("sessions.addedWorkspaceNamed", { name: grp.label }));
																	} catch (err) {
																		toast.error(t("sessions.addWorkspaceFailed", { error: errMsg(err) }));
																	}
																}}
															/>
														);
													})
												) : (
													<div className="ml-[22px] pl-2 my-0.5">
														<SessionList
															sessions={grouped.unassigned}
															scopeKey="__unassigned"
															onSetCount={setSectionCount}
															expanded={expandedSections}
															workspaces={workspaces}
															onRowFocus={focusList}
															onBatchAction={handleBatchAction}
															withSpine
														/>
													</div>
												)}
												{dirGroups.length > UNASSIGNED_DIR_LIMIT && (
													<div className="flex items-center py-1.5 px-3 ml-[14px] text-[11px] font-medium select-none">
														<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
														{hiddenDirs > 0 && (
															<button
																type="button"
																onClick={() =>
																	setSectionCount(dirMoreKey, visibleDirCount + UNASSIGNED_DIR_STEP)
																}
																className="flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
															>
																<Plus size={11} className="shrink-0" />
																<span>
																	{t("sidebar.expandDirsCount", { count: Math.min(UNASSIGNED_DIR_STEP, hiddenDirs) })}
																</span>
															</button>
														)}
														{hiddenDirs > 0 && visibleDirCount > UNASSIGNED_DIR_LIMIT && (
															<span className="mx-1.5 text-[var(--text-dim)] opacity-40">｜</span>
														)}
														{visibleDirCount > UNASSIGNED_DIR_LIMIT && (
															<button
																type="button"
																onClick={() => setSectionCount(dirMoreKey, UNASSIGNED_DIR_LIMIT)}
																className="flex items-center gap-0.5 rounded-md px-2 py-1 text-[var(--text-dim)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
															>
																<ChevronDown size={11} className="shrink-0 rotate-180" />
																<span>{t("sidebar.collapse")}</span>
															</button>
														)}
														<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
													</div>
												)}
												{/* Bucket-wide actions live in a footer instead of the
												 * header — header icons crowded the row (user feedback). */}
												<div className="flex items-center py-1.5 px-3 ml-[14px] text-[11px] font-medium select-none">
													<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
													<button
														type="button"
														onClick={() =>
															void batchArchiveSessions(
																t("sidebar.unassignedWorkspaces"),
																grouped.unassigned,
															)
														}
														className="flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-amber-300 hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
													>
														<Archive size={11} className="shrink-0" />
														<span className="whitespace-nowrap">{t("sidebar.archiveAll")} ({grouped.unassigned.length})</span>
													</button>
													<span className="mx-1.5 text-[var(--text-dim)] opacity-40">｜</span>
													<button
														type="button"
														onClick={() =>
															requestAssign(grouped.unassigned.map((s) => s.id))
														}
														className="flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
													>
														<FolderInput size={11} className="shrink-0" />
														<span className="whitespace-nowrap">{t("sidebar.assignToWorkspace")}</span>
													</button>
													<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
												</div>
											</div>
											);
										})()}
									</div>
								)}

								{/* 4. Deleted Worktrees Bucket: DELETED_LABEL */}
								{grouped.deletedSessions.length > 0 && (
									<div className="mt-0.5 opacity-60 hover:opacity-100 transition-opacity">
										<GroupHeader
											groupKey="__deleted"
											title={t("sidebar.cleanedWorktrees")}
											icon={
												<GitBranch
													size={14}
													className="text-[var(--text-dim)] shrink-0"
												/>
											}
											isOpen={isGroupOpen("__deleted", false)}
											onToggle={() => toggleGroup("__deleted", false)}
											statusSessions={grouped.deletedSessions}
											actionButton={
												<button
													type="button"
													onClick={(e) => {
														e.stopPropagation();
														void batchArchiveSessions(
															t("sidebar.cleanedWorktrees"),
															grouped.deletedSessions,
														);
													}}
													className="mr-1 rounded p-1 text-neutral-500 opacity-50 hover:opacity-100 hover:bg-neutral-700/60 hover:text-amber-300 focus:opacity-100 transition-opacity"
													title={t("sidebar.archiveCleanedWorktreesAll")}
												>
													<Archive size={12} />
												</button>
											}
										/>

										{isGroupOpen("__deleted", false) && (
											<div className="pb-1" data-group-key="__deleted">
												<div className="ml-[22px] pl-2 my-0.5">
													<SessionList
														sessions={grouped.deletedSessions}
														scopeKey="__deleted"
														onSetCount={setSectionCount}
														expanded={expandedSections}
														workspaces={workspaces}
														onRowFocus={focusList}
														onBatchAction={handleBatchAction}
														withSpine
													/>
												</div>
											</div>
										)}
									</div>
								)}

						</>
						)}
						{/* Filtered empty state */}
						{showProjects &&
							activeFilterCount > 0 &&
							grouped.pinnedSessions.length === 0 &&
							(effectiveGroupBy === "none"
								? flatSessions.length === 0
								: displayedWorkspaceGroups.length === 0 &&
									grouped.unassigned.length === 0 &&
									grouped.deletedSessions.length === 0) && (
								<div className="flex flex-col items-center justify-center gap-2.5 p-6 text-center">
									<div className="text-xs text-[var(--text-muted)]">
										{t("sessions.noMatchingFilteredSessions")}
									</div>
									<button
										type="button"
										onClick={resetSidebarFilters}
										className="whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)]/10"
									>
										{t("sessions.filterClear")}
									</button>
								</div>
							)}

						{/* Empty State (G11, S20) */}
						{grouped.totalVisible === 0 && showProjects && activeFilterCount === 0 && (
							<div className="flex flex-col items-center justify-center p-6 text-center text-neutral-500">
								{Object.keys(sessions).length === 0 && loadError ? (
									// P5: retryable inline error block when loading failed
									<div className="space-y-2">
										<AlertCircle size={24} className="mx-auto text-rose-500" />
										<div className="text-xs font-medium text-rose-300">
											{t("sessions.loadSessionsFailedTitle")}
										</div>
										<div className="text-[11px] text-neutral-400">
											{loadError}
										</div>
										<button
											type="button"
											onClick={async () => {
												setLoadError(null);
												setErrorMessage(null);
												try {
													await loadSessions();
												} catch (err) {
													const msg = errMsg(err);
													setLoadError(msg);
													setErrorMessage(t("sessions.loadSessionsFailed", { error: msg }));
												}
											}}
											className="mt-3 flex items-center gap-1.5 rounded-md border border-neutral-700/60 bg-neutral-800/90 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-700/80 transition-colors shadow-sm mx-auto"
										>
											{t("common.retry")}
										</button>
									</div>
								) : grouped.workspaceGroups.length === 0 ? (
									// S20: per-space empty state — the mode owns nothing yet
									<div className="w-full space-y-1 text-left">
										<div className="px-2 text-[12px] text-neutral-500">
											{t("sidebar.noSessionsInMode")}
										</div>
										<button
											type="button"
											onClick={() => void handleAddWorkspace()}
											className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
										>
											<FolderPlus size={15} strokeWidth={1.75} className="shrink-0" />
											<span className="truncate">{t("sidebar.addProjectDir")}</span>
										</button>
									</div>
								) : null}
							</div>
						)}
					</>
				)}
			</div>

			{/* Undo bar for recent archive (Contract 4, S25) */}
			<ArchiveUndoBar />

			{/* Settings footer (S18: single accessible button) */}
			{/* Settings footer (S18: accessible button + Qoder-style dynamic update badge) */}
			<div className="flex shrink-0 items-center gap-1.5 px-2 py-1">
				<button
					type="button"
					onClick={() => {
						if (hasUnreadAppUpdate) markUpdateSeen();
						if (centerView === "settings") closeSettings();
						else if (hasImageCapabilityNotice) openSettingsTarget("providers");
						else openSettings();
					}}
					className={clsx(
						"group flex h-[30px] flex-1 min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
						centerView === "settings"
							? "bg-[var(--bg-active-fill)] font-semibold text-[var(--text)] shadow-xs hairline"
							: "font-medium text-[var(--text)] hover:bg-[var(--bg-hover)]",
					)}
					title={hasImageCapabilityNotice ? t("providers.imageReviewNotice") : t("common.settings")}
				>
					<SettingsIcon
						size={15}
						strokeWidth={1.75}
						className={clsx(
							"shrink-0 transition-colors",
							centerView === "settings"
								? "text-neutral-100"
								: "text-neutral-400 group-hover:text-neutral-200",
						)}
					/>
					<span className="truncate">{t("common.settings")}</span>
					{hasImageCapabilityNotice && (
						<>
							<span className="size-1.5 shrink-0 rounded-full bg-amber-400" aria-hidden="true" />
							<span className="sr-only">{t("providers.imageReviewNotice")}</span>
						</>
					)}
				</button>

				{/* Fixed-width update icon button with hover tooltip (no info circle, no width reflow) */}
				{hasUnreadAppUpdate && (
					<AppUpdateButton
						tooltipText={t("sidebar.updateAvailableTooltip", {
							version: appUpdateInfo?.version ?? "",
						})}
						onClick={() => {
							markUpdateSeen();
							openSettingsTarget("about");
						}}
					/>
				)}
				{lidSessionActive && (
					<button
						type="button"
						onClick={() => openSettings(LID_MODE_SECTION)}
						aria-label={t("settings.nav.lidMode")}
						title={t("settings.nav.lidMode")}
						className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] hover:text-neutral-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
					>
						<Laptop size={15} strokeWidth={1.75} />
					</button>
				)}

				<button
					type="button"
					onClick={() => openSettingsTarget("quota")}
					aria-label={t("sidebar.quota")}
					title={t("sidebar.quota")}
					className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] hover:text-neutral-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
				>
					<Gauge size={15} strokeWidth={1.75} />
				</button>
			</div>

			{/* Popover: "+" New Session Options (S28: ignoreRefs to toggle itself) */}
			{plusMenu && (
				<FloatingLayer
					anchor={plusMenu.anchor}
					placement="bottom-start"
					offset={4}
					layer="menu"
					ignoreRefs={plusTriggerRef.current ? [plusTriggerRef] : undefined}
					onDismiss={() => setPlusMenu(null)}
					className="w-max py-1 text-xs text-neutral-300"
				>
					<MenuContainer
						ariaLabel={t("sidebar.newSessionOptions")}
						onClose={() => setPlusMenu(null)}
						triggerRef={plusTriggerRef}
					>
						<div className="px-3 py-1 text-[10px] text-neutral-500 font-semibold uppercase tracking-[0.02em] whitespace-nowrap">
							{t("sidebar.newSession")}
						</div>
						<button
							type="button"
							role="menuitem"
							onClick={() => {
								const ws = plusMenu.ws;
								setPlusMenu(null);
								void startSessionInDir(ws, false);
							}}
							disabled={creatingKey !== null}
							className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 hover:bg-neutral-800 hover:text-neutral-100 text-left disabled:opacity-40"
						>
							<Folder size={13} className="text-amber-400 shrink-0" />
							{t("sidebar.createInCurrentDir")}
						</button>

						{plusMenu.ws.kind !== "global" && groupByWorktree && (() => {
							const liveWts =
								useWorktrees.getState().byWorkspace[plusMenu.ws.id] ?? [];
							const hasGitWorktrees = liveWts.length > 0;

							return (
								<button
									type="button"
									role="menuitem"
									disabled={!hasGitWorktrees || creatingKey !== null}
									onClick={() => {
										const ws = plusMenu.ws;
										setPlusMenu(null);
										useUi.getState().openModal("new-session", {
											workspaceId: ws.id,
											cwd: ws.path,
											useWorktree: true,
										});
									}}
									className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 hover:bg-neutral-800 hover:text-neutral-100 text-left disabled:opacity-40 disabled:hover:bg-transparent"
									title={
										!hasGitWorktrees
											? t("sidebar.workspaceNoGitWorktrees")
											: undefined
									}
								>
									<FolderGit2 size={13} className="text-indigo-400 shrink-0" />
									{t("sidebar.createInIsolatedWorktree")}
								</button>
							);
						})()}
					</MenuContainer>
				</FloatingLayer>
			)}

			{/* Context menu: Workspace header */}
			{wsMenu && (
				<FloatingLayer
					anchor={wsMenu.anchor}
					placement="bottom-start"
					offset={4}
					layer="menu"
					onDismiss={() => setWsMenu(null)}
					className="w-max py-1 text-xs text-neutral-300"
				>
					<MenuContainer
						ariaLabel={t("sidebar.workspaceManagement")}
						onClose={() => setWsMenu(null)}
						triggerRef={wsMenuTriggerRef}
					>
						<button
							type="button"
							role="menuitem"
							disabled={Boolean(wsMenu.ws.pathMissing)}
							onClick={() => {
								const ws = wsMenu.ws;
								setWsMenu(null);
								void startSessionInDir(ws, false);
							}}
							className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 hover:bg-neutral-800 hover:text-neutral-100 text-left disabled:opacity-40 disabled:hover:bg-transparent"
						>
							<Plus size={13} className="shrink-0" />
							{t("sidebar.newSession")}…
						</button>

						<button
							type="button"
							role="menuitem"
							disabled={Boolean(wsMenu.ws.pathMissing)}
							onClick={() => void handleRevealWorkspace(wsMenu.ws)}
							className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 hover:bg-neutral-800 hover:text-neutral-100 text-left disabled:opacity-40 disabled:hover:bg-transparent"
						>
							<FolderOpen size={13} className="shrink-0" />
							{t("sidebar.openInFinder")}
						</button>

						{wsMenu.ws.kind !== "global" && (
							<>
								<button
									type="button"
									role="menuitem"
									onClick={() => void handleRelocateWorkspace(wsMenu.ws)}
									className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 hover:bg-neutral-800 hover:text-neutral-100 text-left"
								>
									<FolderSearch size={13} className="shrink-0" />
									{t("sidebar.relocateWorkspace")}
								</button>
								<div className="my-1 border-t border-neutral-800" />
								<button
									type="button"
									role="menuitem"
									onClick={() => void handleRemoveWorkspace(wsMenu.ws)}
									className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 text-[var(--status-error)] hover:bg-rose-500/15 text-left"
								>
									<Trash2 size={13} className="shrink-0" />
									{t("sidebar.removeFromWorkspace")}
								</button>
							</>
						)}
					</MenuContainer>
				</FloatingLayer>
			)}

			{/* Context menu: SessionGroup header (⋯ button / right-click) */}
			{grpMenu && (
				<FloatingLayer
					anchor={grpMenu.anchor}
					placement="bottom-start"
					offset={4}
					layer="menu"
					ignoreRefs={grpMenuTriggerRef.current ? [grpMenuTriggerRef] : undefined}
					onDismiss={() => setGrpMenu(null)}
					className="w-max py-1 text-xs text-neutral-300"
				>
					<MenuContainer
						ariaLabel={t("sidebar.groupActions")}
						onClose={() => setGrpMenu(null)}
						triggerRef={grpMenuTriggerRef}
					>
						<button
							type="button"
							role="menuitem"
							onClick={() => {
								const g = grpMenu.group;
								setGrpMenu(null);
								setGroupNameDraft(g.name);
								setRenamingGroupId(g.id);
							}}
							className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 hover:bg-neutral-800 hover:text-neutral-100 text-left"
						>
							<Pencil size={13} className="shrink-0" />
							{t("sidebar.rename")}
						</button>
						<button
							type="button"
							role="menuitem"
							onClick={() => void handleDeleteGroup(grpMenu.group)}
							className="flex w-full items-center gap-2 whitespace-nowrap px-3 pr-3.5 py-1.5 text-[var(--status-error)] hover:bg-rose-500/15 text-left"
						>
							<Trash2 size={13} className="shrink-0" />
							{t("sidebar.deleteGroup")}
						</button>
					</MenuContainer>
				</FloatingLayer>
			)}

			{/* Fixed Project Bar Popovers & Modals */}
			{filterPopoverOpen && showProjects && (
				<SidebarFilterPopover
					anchor={filterBtnRef.current}
					ignoreRefs={[filterBtnRef]}
					onClose={() => setFilterPopoverOpen(false)}
				/>
			)}
			{addProjectMenuOpen && showProjects && (
				<AddProjectPopover
					anchor={addProjectBtnRef.current}
					ignoreRefs={[addProjectBtnRef]}
					onClose={() => setAddProjectMenuOpen(false)}
					onOpenFolder={() => void handleAddWorkspace()}
					onCloneRepo={() => setProjectModal("clone")}
				/>
			)}
			{projectModal === "clone" && (
				<CloneRepoModal
					onClose={() => setProjectModal(null)}
					onProjectReady={activateAddedProject}
				/>
			)}

			{/* Global dialogs rendered portaled once (Contract 3, S7) */}
			<SessionDialogs />
			<SessionSearchDialog />
		</aside>
	);
}

interface SessionListProps {
	sessions: SessionMeta[];
	scopeKey: string;
	/** Authoritative total count for this scope when backend holds unloaded older rows. */
	totalCount?: number;
	/** Called when user expands past the currently loaded rows in this scope. */
	onExpandMore?: (targetCount: number) => void;
	loadingMore?: boolean;
	expanded: Record<string, number>;
	onSetCount: (key: string, count: number) => void;
	withSpine?: boolean;
	large?: boolean;
	recentLimit?: number;
	workspaces: Workspace[];
	onRowFocus?: () => void;
	onBatchAction: (action: "archive" | "pin" | "delete", ids: string[]) => void;
}

/**
 * Renders a list of sessions with progressive disclosure and attention-row pinning (G5).
 */
/** Display label of a branch subgroup; the catch-all "default" group has no real name. */
function subgroupLabel(sub: BranchSubgroup): string {
	return sub.kind === "default" ? tNow("sessions.other") : sub.label;
}

export function SessionList({
	sessions,
	scopeKey,
	totalCount,
	onExpandMore,
	loadingMore = false,
	withSpine = false,
	large = false,
	recentLimit = RECENT_LIMIT,
	expanded,
	onSetCount,
	workspaces,
	onRowFocus,
	onBatchAction,
}: SessionListProps) {
	const { t } = useT();
	const selectedSessionId = useUi((s) => s.selectedSessionId);

	const limit = recentLimit;
	const step = RECENT_STEP;

	const moreKey = `${scopeKey}|more`;
	const effectiveTotal =
		totalCount !== undefined ? Math.max(sessions.length, totalCount) : sessions.length;
	const userCount = Math.min(
		Math.max(expanded[moreKey] ?? limit, limit),
		effectiveTotal,
	);

	const visibleCount = Math.min(
		visibleCut(sessions, userCount, selectedSessionId, needsAttention),
		sessions.length,
	);
	const hiddenCount = Math.max(0, effectiveTotal - visibleCount);
	// A live/selected row below the user's count pushed the cut down.
	const forced = visibleCount > userCount;

	// C17: 展开 N 条 label = number of not-yet-rendered rows that the click will reveal
	const nextVisibleCount = Math.min(visibleCount + step, effectiveTotal);
	const expandable = nextVisibleCount - visibleCount;
	const showExpand = hiddenCount > 0;
	// Collapsing is pointless when a forced row keeps the cut past the user's count.
	const showCollapse = userCount > limit && !forced;

	const visibleSessions = sessions.slice(0, visibleCount);

	return (
		<>
			{visibleSessions.map((session, idx) => {
				const isFirst = idx === 0;
				const isLast = idx === visibleSessions.length - 1;

				return (
					<React.Fragment key={session.id}>
						<SessionRow
							session={session}
							withSpine={withSpine}
							spineFirst={isFirst}
							spineLast={isLast}
							large={large}
							workspaces={workspaces}
							onRowFocus={onRowFocus}
							onBatchAction={onBatchAction}
						/>
					</React.Fragment>
				);
			})}
			{(showExpand || showCollapse) && (
				<div className="flex items-center py-1.5 px-3 text-[11px] font-medium select-none">
					<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
					{showExpand && (
						<button
							type="button"
							disabled={loadingMore}
							onClick={() => {
								const nextCount = visibleCount + step;
								onSetCount(moreKey, nextCount);
								if (nextCount > sessions.length && onExpandMore) {
									onExpandMore(nextCount);
								}
							}}
							className="flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
						>
							<Plus size={11} className="shrink-0" />
							<span>{t("sidebar.expandCount", { count: expandable })}</span>
						</button>
					)}
					{showExpand && showCollapse && (
						<span className="mx-1.5 text-[var(--text-dim)] opacity-40">｜</span>
					)}
					{showCollapse && (
						<button
							type="button"
							onClick={() => onSetCount(moreKey, limit)}
							className="flex items-center gap-0.5 rounded-md px-2 py-1 text-[var(--text-dim)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
						>
							<ChevronDown size={11} className="shrink-0 rotate-180" />
							<span>{t("sidebar.collapse")}</span>
						</button>
					)}
					<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
				</div>
			)}
		</>
	);
}

interface CollapsibleSubgroupProps {
	sub: BranchSubgroup;
	scopeKey: string;
	totalCount?: number;
	onExpandMore?: (targetCount: number) => void;
	loadingMore?: boolean;
	expanded: Record<string, number>;
	onToggle: (key: string, defaultOpen?: boolean) => void;
	onSetCount: (key: string, count: number) => void;
	onBatchArchive?: () => void;
	workspaces: Workspace[];
	onRowFocus?: () => void;
	onBatchAction: (action: "archive" | "pin" | "delete", ids: string[]) => void;
	ws: Workspace;
	onCreateSession: (ws: Workspace, cwd: string) => void;
	creatingKey: string | null;
}

/**
 * A worktree/branch subgroup collapsible header (S5, S16, S22).
 */
function CollapsibleSubgroup({
	sub,
	scopeKey,
	totalCount,
	onExpandMore,
	loadingMore,
	expanded,
	onSetCount,
	onBatchArchive,
	workspaces,
	onRowFocus,
	onBatchAction,
	ws,
	onCreateSession,
	creatingKey,
}: CollapsibleSubgroupProps) {
	const { t } = useT();
	const displayLabel = subgroupLabel(sub);
	// S5: Explicit open flag (1 = open, 0 = collapsed); deleted and empty
	// subgroups start collapsed — an empty subgroup's body is always empty.
	const userExpanded = expanded[`${scopeKey}|sub`];
	const isCollapsed =
		userExpanded !== undefined
			? userExpanded === 0
			: sub.deleted || sub.sessions.length === 0;
	const open = !isCollapsed;

	const [hoverOpen, setHoverOpen] = useState(false);
	const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
	const hoverTimer = useRef<number | null>(null);
	const closeTimer = useRef<number | null>(null);

	const isCreatingSubgroup =
		creatingKey !== null && sub.createCwd
			? creatingKey === `${ws.id}|${sub.createCwd}`
			: false;

	const handleMouseEnter = (e: React.MouseEvent<HTMLElement>) => {
		clearTimeout(closeTimer.current ?? undefined);
		closeTimer.current = null;
		const el = e.currentTarget;
		hoverTimer.current = window.setTimeout(() => {
			// Measure lazily: the header may scroll during the 400ms dwell, a
			// stale rect flashes the card at the wrong spot.
			setAnchorRect(el.getBoundingClientRect());
			setHoverOpen(true);
		}, 400);
	};

	const dismissHover = () => {
		clearTimeout(hoverTimer.current ?? undefined);
		hoverTimer.current = null;
		clearTimeout(closeTimer.current ?? undefined);
		closeTimer.current = null;
		setHoverOpen(false);
		setAnchorRect(null);
	};

	const handleMouseLeave = () => {
		clearTimeout(hoverTimer.current ?? undefined);
		hoverTimer.current = null;
		closeTimer.current = window.setTimeout(() => {
			dismissHover();
		}, 150);
	};

	// Deleted worktree folder dims the whole wrapper; inside it don't re-dim
	// the subgroup itself. Empty (live) subgroups dim their header only.
	const shouldDim = sub.sessions.length === 0 && !sub.deleted;

	return (
		<div
			data-group-key={`${scopeKey}|sub`}
			className={clsx(
				"mt-0.5 ml-[14px]",
				shouldDim && "opacity-60 hover:opacity-100 transition-opacity",
			)}
		>
			<GroupHeader
				groupKey={`${scopeKey}|sub`}
				isSubgroup
				title={displayLabel}
				icon={
					sub.kind === "worktree" ? (
						<GitBranch
							size={12}
							className="text-indigo-600 dark:text-indigo-400 shrink-0"
						/>
					) : (
						<GitBranch
							size={12}
							className="text-purple-600 dark:text-purple-400 shrink-0"
						/>
					)
				}
				titleElement={
					<span
						onMouseEnter={handleMouseEnter}
						onMouseLeave={handleMouseLeave}
						className="flex min-w-0 flex-1 items-center gap-1 text-left"
					>
						<HoverScrollText
							text={displayLabel}
							className="min-w-0 flex-1 font-mono font-bold text-[var(--text)]"
							title={displayLabel}
						/>
						{sub.isMain && (
							<span className="shrink-0 rounded bg-[var(--bg-hover)] px-1 text-[9px] text-[var(--text-dim)] font-normal">
								{t("sessions.mainDir")}
							</span>
						)}
						{sub.deleted && (
							<span className="shrink-0 rounded bg-[var(--bg-hover)] px-1 text-[9px] text-[var(--text-dim)] font-normal">
								{t("sessions.cleaned")}
							</span>
						)}
						{!sub.deleted && sub.sessions.length === 0 && (
							<span className="shrink-0 text-[10px] text-[var(--text-dim)] font-normal italic">
								{t("sidebar.emptyNoSessions")}
							</span>
						)}
					</span>
				}
				isOpen={open}
				onToggle={() => {
					dismissHover();
					onSetCount(`${scopeKey}|sub`, open ? 0 : 1);
				}}
				statusSessions={sub.sessions}
				actionButton={
					<div className="flex items-center gap-0.5 shrink-0 ml-1">
						{/* 在访达中打开 removed per user: kept only on the row context
						 * menu and workspace header menu. */}
						{!sub.deleted && sub.createCwd && (
							<button
								type="button"
								disabled={creatingKey !== null}
								onClick={(e) => {
									dismissHover();
									e.stopPropagation();
									onCreateSession(ws, sub.createCwd!);
								}}
								className="shrink-0 rounded p-1 text-[var(--text-muted)] opacity-55 hover:opacity-100 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] hover:text-[var(--accent)] disabled:opacity-40 focus-visible:opacity-100"
								title={t("sidebar.createSessionInSubgroup")}
							>
								{isCreatingSubgroup ? (
									<Loader2 size={14} className="animate-spin" />
								) : (
									<Plus size={14} strokeWidth={2.4} />
								)}
							</button>
						)}
						{sub.deleted && onBatchArchive && (
							<button
								type="button"
								onClick={(e) => {
									dismissHover();
									e.stopPropagation();
									onBatchArchive();
								}}
								className="shrink-0 rounded p-0.5 text-[var(--text-dim)] opacity-50 hover:opacity-100 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-neutral-700/60 hover:text-amber-300 focus-visible:opacity-100"
								title={t("sidebar.archiveSubgroupAll")}
							>
								<Archive size={11} />
							</button>
						)}
					</div>
				}
			/>

			{open && (
				<div className="ml-[18px] my-0.5">
					<SessionList
						sessions={sub.sessions}
						scopeKey={scopeKey}
						totalCount={totalCount}
						onExpandMore={onExpandMore}
						loadingMore={loadingMore}
						expanded={expanded}
						onSetCount={onSetCount}
						workspaces={workspaces}
						onRowFocus={onRowFocus}
						onBatchAction={onBatchAction}
						withSpine
					/>
				</div>
			)}

			<WorktreeHoverCard
				title={displayLabel}
				path={sub.path ?? sub.createCwd}
				sessionCount={sub.sessions.length}
				anchorRect={anchorRect}
				open={hoverOpen && anchorRect !== null}
				side="right"
				isCurrent={sub.isMain}
				onClose={dismissHover}
			/>
		</div>
	);
}

interface DeletedWorktreesFolderProps {
	folderKey: string;
	ws: Workspace;
	subgroups: BranchSubgroup[];
	isOpen: boolean;
	onToggle: () => void;
	onBatchArchive: (title: string, sessions: SessionMeta[]) => Promise<void>;
	expanded: Record<string, number>;
	onToggleSection: (key: string, defaultOpen?: boolean) => void;
	onSetCount: (key: string, count: number) => void;
	workspaces: Workspace[];
	onRowFocus?: () => void;
	onBatchAction: (action: "archive" | "pin" | "delete", ids: string[]) => void;
	onCreateSession: (ws: Workspace, cwd: string) => void;
	creatingKey: string | null;
}

/**
 * Default-collapsed folder at the bottom of a project group for deleted worktrees (§DELETED_LABEL).
 */
function DeletedWorktreesFolder({
	folderKey,
	ws,
	subgroups,
	isOpen,
	onToggle,
	onBatchArchive,
	expanded,
	onToggleSection,
	onSetCount,
	workspaces,
	onRowFocus,
	onBatchAction,
	onCreateSession,
	creatingKey,
}: DeletedWorktreesFolderProps) {
	const { t } = useT();
	if (subgroups.length === 0) return null;
	const allDeleted = subgroups.flatMap((sg) => sg.sessions);
	const DELETED_WT_LIMIT = 5;
	const DELETED_WT_STEP = 5;
	const wtMoreKey = `${folderKey}|wt_more`;
	const visibleSubgroupsCount = Math.min(
		Math.max(expanded[wtMoreKey] ?? DELETED_WT_LIMIT, DELETED_WT_LIMIT),
		subgroups.length,
	);
	const visibleSubgroups = subgroups.slice(0, visibleSubgroupsCount);
	const hiddenSubgroups = subgroups.length - visibleSubgroupsCount;

	return (
		<div className="mt-0.5 ml-[14px] opacity-60 hover:opacity-100 transition-opacity">
			<GroupHeader
				groupKey={folderKey}
				title={`${t("sidebar.cleanedWorktrees")} (${subgroups.length})`}
				icon={
					<GitBranch
						size={12}
						className="text-[var(--text-dim)] shrink-0"
					/>
				}
				isOpen={isOpen}
				onToggle={onToggle}
				statusSessions={subgroups}
				actionButton={
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							void onBatchArchive(t("sidebar.cleanedWorktrees"), allDeleted);
						}}
						className="mr-1 shrink-0 rounded p-0.5 text-[var(--text-dim)] opacity-50 hover:opacity-100 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-neutral-700/60 hover:text-amber-300 focus-visible:opacity-100"
						title={t("sidebar.archiveCleanedWorktreesAll")}
					>
						<Archive size={11} />
					</button>
				}
			/>

			{isOpen && (
				<div className="ml-[8px]" data-group-key={folderKey}>
					{visibleSubgroups.map((sub) => (
						<CollapsibleSubgroup
							key={`${folderKey}|${sub.key}`}
							sub={sub}
							scopeKey={`${folderKey}|${sub.key}`}
							onSetCount={onSetCount}
							expanded={expanded}
							onToggle={onToggleSection}
							onBatchArchive={() => onBatchArchive(subgroupLabel(sub), sub.sessions)}
							workspaces={workspaces}
							onRowFocus={onRowFocus}
							onBatchAction={onBatchAction}
							ws={ws}
							onCreateSession={onCreateSession}
							creatingKey={creatingKey}
						/>
					))}
					{subgroups.length > DELETED_WT_LIMIT && (
						<div className="flex items-center py-1.5 px-3 text-[11px] font-medium select-none">
							<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
							{hiddenSubgroups > 0 && (
								<button
									type="button"
									onClick={() =>
										onSetCount(wtMoreKey, visibleSubgroupsCount + DELETED_WT_STEP)
									}
									className="flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
								>
									<Plus size={11} className="shrink-0" />
									<span>
										{t("sidebar.expandWorktreesCount", { count: Math.min(DELETED_WT_STEP, hiddenSubgroups) })}
									</span>
								</button>
							)}
							{hiddenSubgroups > 0 && visibleSubgroupsCount > DELETED_WT_LIMIT && (
								<span className="mx-1.5 text-[var(--text-dim)] opacity-40">｜</span>
							)}
							{visibleSubgroupsCount > DELETED_WT_LIMIT && (
								<button
									type="button"
									onClick={() => onSetCount(wtMoreKey, DELETED_WT_LIMIT)}
									className="flex items-center gap-0.5 rounded-md px-2 py-1 text-[var(--text-dim)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]"
								>
									<ChevronDown size={11} className="shrink-0 rotate-180" />
									<span>{t("sidebar.collapse")}</span>
								</button>
							)}
							<span className="h-px flex-1 bg-[var(--border-divider)] opacity-40" />
						</div>
					)}
				</div>
			)}
		</div>
	);
}

interface EmptyWorktreesFolderProps {
	folderKey: string;
	ws: Workspace;
	subgroups: BranchSubgroup[];
	isOpen: boolean;
	onToggle: () => void;
	expanded: Record<string, number>;
	onToggleSection: (key: string, defaultOpen?: boolean) => void;
	onSetCount: (key: string, count: number) => void;
	workspaces: Workspace[];
	onRowFocus?: () => void;
	onBatchAction: (action: "archive" | "pin" | "delete", ids: string[]) => void;
	onCreateSession: (ws: Workspace, cwd: string) => void;
	creatingKey: string | null;
}

/**
 * Default-collapsed folder for empty worktree subgroups ("暂无会话") so they
 * stop occupying one row each under every project (user-reported clutter).
 * Each entry keeps its "+" create-session affordance.
 */
function EmptyWorktreesFolder({
	folderKey,
	ws,
	subgroups,
	isOpen,
	onToggle,
	expanded,
	onToggleSection,
	onSetCount,
	workspaces,
	onRowFocus,
	onBatchAction,
	onCreateSession,
	creatingKey,
}: EmptyWorktreesFolderProps) {
	const { t } = useT();
	if (subgroups.length === 0) return null;

	return (
		<div className="mt-0.5 ml-[14px] opacity-70 hover:opacity-100 transition-opacity">
			<GroupHeader
				groupKey={folderKey}
				title={t("sidebar.idleWorktreesCount", { count: subgroups.length })}
				icon={
					<GitBranch
						size={12}
						className="text-[var(--text-dim)] shrink-0"
					/>
				}
				isOpen={isOpen}
				onToggle={onToggle}
			/>

			{isOpen && (
				<div className="ml-[8px]" data-group-key={folderKey}>
					{subgroups.map((sub) => (
						<CollapsibleSubgroup
							key={`${folderKey}|${sub.key}`}
							sub={sub}
							scopeKey={`${folderKey}|${sub.key}`}
							onSetCount={onSetCount}
							expanded={expanded}
							onToggle={onToggleSection}
							workspaces={workspaces}
							onRowFocus={onRowFocus}
							onBatchAction={onBatchAction}
							ws={ws}
							onCreateSession={onCreateSession}
							creatingKey={creatingKey}
						/>
					))}
				</div>
			)}
		</div>
	);
}

interface UnassignedDirSubgroupProps {
	grp: { key: string; cwd: string; label: string; sessions: SessionMeta[] };
	subKey: string;
	isSubOpen: boolean;
	onToggle: () => void;
	onSetCount: (key: string, count: number) => void;
	expanded: Record<string, number>;
	workspaces: Workspace[];
	onRowFocus?: () => void;
	onBatchAction: (action: "archive" | "pin" | "delete", ids: string[]) => void;
	onArchive: () => void;
	onAddWorkspace: () => void | Promise<void>;
}

/**
 * One directory subgroup under 未归入工作区: default-collapsed header with a
 * hover-scroll title, archive + add-as-workspace icon buttons, and the same
 * floating hover card used by worktree subgroups (400ms dwell, lazy rect).
 */
function UnassignedDirSubgroup({
	grp,
	subKey,
	isSubOpen,
	onToggle,
	onSetCount,
	expanded,
	workspaces,
	onRowFocus,
	onBatchAction,
	onArchive,
	onAddWorkspace,
}: UnassignedDirSubgroupProps) {
	const { t } = useT();
	const [hoverOpen, setHoverOpen] = useState(false);
	const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
	const hoverTimer = useRef<number | null>(null);
	const closeTimer = useRef<number | null>(null);

	const dismissHover = () => {
		clearTimeout(hoverTimer.current ?? undefined);
		hoverTimer.current = null;
		clearTimeout(closeTimer.current ?? undefined);
		closeTimer.current = null;
		setHoverOpen(false);
		setAnchorRect(null);
	};

	return (
		<div className="mt-0.5 ml-[14px]" data-group-key={subKey}>
			<GroupHeader
				groupKey={subKey}
				isSubgroup
				title={grp.label}
				icon={<Folder size={12} className="text-neutral-400 shrink-0" />}
				titleElement={
					<span
						onMouseEnter={(e) => {
							clearTimeout(closeTimer.current ?? undefined);
							closeTimer.current = null;
							const el = e.currentTarget;
							hoverTimer.current = window.setTimeout(() => {
								// Measure lazily: the row may scroll during the dwell.
								setAnchorRect(el.getBoundingClientRect());
								setHoverOpen(true);
							}, 400);
						}}
						onMouseLeave={() => {
							clearTimeout(hoverTimer.current ?? undefined);
							hoverTimer.current = null;
							closeTimer.current = window.setTimeout(dismissHover, 150);
						}}
						className="flex min-w-0 flex-1 items-center gap-1 text-left"
					>
						<HoverScrollText
							text={grp.label}
							className="min-w-0 flex-1 font-mono font-bold text-[11px] text-[var(--text)]"
							title={grp.label}
						/>
					</span>
				}
				isOpen={isSubOpen}
				onToggle={onToggle}
				statusSessions={grp.sessions}
				actionButton={
					<div className="flex items-center gap-1 opacity-70 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								dismissHover();
								onArchive();
							}}
							className="rounded p-0.5 text-[var(--text-dim)] opacity-60 hover:opacity-100 hover:bg-neutral-700/60 hover:text-amber-300 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97]"
							title={t("sidebar.archiveDirAll")}
						>
							<Archive size={11} />
						</button>
						<button
							type="button"
							onClick={async (e) => {
								e.stopPropagation();
								dismissHover();
								await onAddWorkspace();
							}}
							className="rounded p-0.5 text-indigo-400 hover:bg-indigo-950/50 hover:text-indigo-300 transition-colors"
							title={t("sidebar.addDirAsWorkspace", { dir: grp.cwd })}
						>
							<FolderPlus size={12} />
						</button>
					</div>
				}
			/>
			{isSubOpen && (
				<div className="ml-[18px] my-0.5">
					<SessionList
						sessions={grp.sessions}
						scopeKey={subKey}
						onSetCount={onSetCount}
						expanded={expanded}
						workspaces={workspaces}
						onRowFocus={onRowFocus}
						onBatchAction={onBatchAction}
						withSpine
					/>
				</div>
			)}

			<WorktreeHoverCard
				title={grp.label}
				path={grp.cwd}
				sessionCount={grp.sessions.length}
				anchorRect={anchorRect}
				open={hoverOpen && anchorRect !== null}
				side="right"
				onClose={dismissHover}
			/>
		</div>
	);
}
