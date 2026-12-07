/**
 * Right panel header: one row of Chrome-style tabs for every open panel tab.
 * Terminal instances expand inline into one tab per visible instance
 * (终端 1 / 终端 2 …), so there is never a second header row.
 * Tabs shrink equally; those that don't fit collapse into a
 * `+N` overflow menu (the active tab always stays inline). The `+` button
 * sits right after the tabs and opens the feature menu.
 */
import clsx from "clsx";
import {
	Check,
	ChevronDown,
	Clock,
	Coins,
	FileText,
	Cpu,
	Folder,
	GitBranch,
	HelpCircle,
	Maximize2,
	Minimize2,
	MessageSquare,
	Minus,
	NotebookPen,
	PanelRightClose,
	Plus,
	RotateCcw,
	Sparkles,
	SquareTerminal,
	X,
} from "lucide-react";
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "../stores/language";
import { useDrawerStore } from "../features/terminal/drawerStore";
import { useTerminalScope } from "../features/terminal/terminalTarget";
import {
	STATUS_DOT,
	STATUS_LABEL,
	addTerminalTab,
	closeTerminalTab,
	detachTerminalTab,
} from "../features/terminal/terminalTabs";
import { type RightTab, useUi } from "../stores/ui";
import { FloatingLayer } from "./FloatingLayer";
import { sessionDisplayName } from "../lib/sessionName";
import { basename } from "../lib/paths";
import { useTrafficLightsVisible } from "../lib/trafficLights";
import { toast } from "../lib/toast";
import { openNewSideChat, isBlankTab, resolveActiveTab, useSideChatView } from "../features/sidechat/viewStore";
import { sideChatTitle } from "../features/sidechat/sideChatTitle";
import { SIDE_CHAT_TAB_ACTIONS } from "../features/sidechat/sideChatActions";
import { visibleSideChatActions } from "../features/sidechat/handbackLogic";
import { useDisplayPrefs } from "../stores/displayPrefs";
import { useFilePreview } from "../stores/filePreview";
import { type ComposerFile, type ComposerImage, useComposer } from "../stores/composer";
import { useSessions } from "../stores/sessions";
import { useLive } from "../stores/live";
import { hasMeaningfulPlan } from "../features/chat/plan/usePlanPanelLifecycle";
import { useSpaceBuilder } from "../features/chat/spaceBuilder/spaceBuilderStore";
import {
	MAX_TAB_WIDTH,
	MIN_TAB_WIDTH,
	MORE_BTN_FALLBACK_WIDTH,
	PLUS_BTN_WIDTH,
	TAB_GAP,
	tabRowCapacity,
	visibleTabs,
} from "./rightPanelTabs";

interface RightPanelHeaderProps {
	activeTab: RightTab;
	tabBadges: Record<RightTab, number>;
}

type IconType = React.ComponentType<{ size?: number; className?: string }>;

const PRIMARY_TABS: { id: RightTab; icon: IconType; iconColor: string }[] = [
	{ id: "sidechat", icon: MessageSquare, iconColor: "text-sky-400" },
	{ id: "explorer", icon: Folder, iconColor: "text-amber-400" },
	{ id: "git", icon: GitBranch, iconColor: "text-orange-400" },
	{ id: "services", icon: Cpu, iconColor: "text-purple-400" },
	{ id: "heatmap", icon: Coins, iconColor: "text-amber-400" },
	{ id: "terminal", icon: SquareTerminal, iconColor: "text-emerald-400" },
	{ id: "plan", icon: NotebookPen, iconColor: "text-amber-400" },
	{ id: "automation", icon: Clock, iconColor: "text-amber-400" },
	{ id: "space", icon: Sparkles, iconColor: "text-violet-400" },
	{ id: "ask", icon: HelpCircle, iconColor: "text-amber-400" },
	{ id: "files", icon: FileText, iconColor: "text-sky-400" },
];

/** One rendered Chrome tab: a panel tab or an individual instance. */
interface HeaderTab {
	key: string;
	label: string;
	title: string;
	lead: React.ReactNode;
	badge: number;
	active: boolean;
	activate(): void;
	close(): void;
	/** Terminal instances only: fold into a background service. */
	detach?: () => void;
	/** Optional actions shown before the common tab-closing actions. */
	menu?: { key: string; label: string; run: () => void | Promise<void>; dividerBefore?: boolean }[];
}

export interface ClosedBlankSideChatDraft {
	tabId: string;
	parentId: string;
	closedAt: number;
	text: string;
	images: ComposerImage[];
	files: ComposerFile[];
}

const CLOSED_DRAFTS_STORAGE_KEY = "omp_closed_blank_sidechat_drafts";

const closedBlankDrafts = new Map<string, ClosedBlankSideChatDraft[]>();
const closedDraftListeners = new Set<() => void>();
let closedDraftsVersion = 0;
let closedDraftsHydrated = false;

function notifyClosedDrafts(): void {
	closedDraftsVersion += 1;
	for (const fn of closedDraftListeners) fn();
}

function subscribeClosedDrafts(listener: () => void): () => void {
	closedDraftListeners.add(listener);
	return () => {
		closedDraftListeners.delete(listener);
	};
}

function sanitizeDraftEntry(raw: unknown): ClosedBlankSideChatDraft | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.tabId !== "string" || !r.tabId || typeof r.parentId !== "string" || !r.parentId) return null;
	const text = typeof r.text === "string" ? r.text : "";
	const closedAt = typeof r.closedAt === "number" && Number.isFinite(r.closedAt) ? r.closedAt : Date.now();
	const images: ComposerImage[] = Array.isArray(r.images)
		? r.images
				.filter((img): img is ComposerImage => Boolean(img && typeof img === "object" && typeof (img as ComposerImage).id === "string" && typeof (img as ComposerImage).path === "string"))
				.map(({ id, path, name, width, height }) => ({
					id,
					path,
					...(typeof name === "string" ? { name } : {}),
					...(typeof width === "number" ? { width } : {}),
					...(typeof height === "number" ? { height } : {}),
				}))
		: [];
	const files: ComposerFile[] = Array.isArray(r.files)
		? r.files
				.filter((f): f is ComposerFile => Boolean(f && typeof f === "object" && typeof (f as ComposerFile).id === "string" && typeof (f as ComposerFile).path === "string"))
				.map(({ id, path, name }) => ({
					id,
					path,
					...(typeof name === "string" ? { name } : {}),
				}))
		: [];
	if (text.trim().length === 0 && images.length === 0 && files.length === 0) return null;
	return { tabId: r.tabId, parentId: r.parentId, closedAt, text, images, files };
}

function ensureClosedDraftsHydrated(): void {
	if (closedDraftsHydrated) return;
	closedDraftsHydrated = true;
	try {
		if (typeof sessionStorage === "undefined") return;
		const raw = sessionStorage.getItem(CLOSED_DRAFTS_STORAGE_KEY);
		if (!raw) return;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		for (const [parentId, list] of Object.entries(parsed)) {
			if (!Array.isArray(list)) continue;
			const valid = list
				.map(sanitizeDraftEntry)
				.filter((d): d is ClosedBlankSideChatDraft => d !== null && d.parentId === parentId);
			if (valid.length > 0) closedBlankDrafts.set(parentId, valid);
		}
	} catch {
		/* sessionStorage unavailable */
	}
}

function persistClosedDrafts(): void {
	try {
		if (typeof sessionStorage === "undefined") return;
		if (closedBlankDrafts.size === 0) {
			sessionStorage.removeItem(CLOSED_DRAFTS_STORAGE_KEY);
			return;
		}
		const obj: Record<string, ClosedBlankSideChatDraft[]> = {};
		for (const [parentId, list] of closedBlankDrafts.entries()) {
			if (list.length > 0) obj[parentId] = list;
		}
		sessionStorage.setItem(CLOSED_DRAFTS_STORAGE_KEY, JSON.stringify(obj));
	} catch {
		/* sessionStorage unavailable */
	}
}

function saveClosedBlankDraft(draft: ClosedBlankSideChatDraft): void {
	ensureClosedDraftsHydrated();
	const existing = closedBlankDrafts.get(draft.parentId) ?? [];
	const next = [draft, ...existing.filter((d) => d.tabId !== draft.tabId)];
	closedBlankDrafts.set(draft.parentId, next);
	persistClosedDrafts();
	notifyClosedDrafts();
}

export function getClosedBlankSideChatDrafts(parentId: string): readonly ClosedBlankSideChatDraft[] {
	ensureClosedDraftsHydrated();
	return closedBlankDrafts.get(parentId) ?? [];
}

export function getClosedBlankSideChatDraft(
	parentId: string,
	tabId?: string,
): ClosedBlankSideChatDraft | undefined {
	const list = getClosedBlankSideChatDrafts(parentId);
	return tabId ? list.find((d) => d.tabId === tabId) : list[0];
}

export function restoreClosedBlankSideChatDraft(parentId: string, tabId?: string): string | null {
	ensureClosedDraftsHydrated();
	const list = closedBlankDrafts.get(parentId);
	if (!list || list.length === 0) return null;
	const idx = tabId ? list.findIndex((d) => d.tabId === tabId) : 0;
	if (idx < 0) return null;
	const snap = list[idx];
	const remaining = list.filter((_, i) => i !== idx);
	if (remaining.length > 0) closedBlankDrafts.set(parentId, remaining);
	else closedBlankDrafts.delete(parentId);
	persistClosedDrafts();
	notifyClosedDrafts();

	const restoredId = useSideChatView.getState().openBlankTab(parentId);
	if (useUi.getState().selectedSessionId === parentId) {
		useUi.getState().setRightTab("sidechat");
	}
	const c = useComposer.getState();
	if (snap.text) c.setSideChatDraft(restoredId, snap.text);
	if (snap.images.length > 0) c.setImages(restoredId, snap.images);
	if (snap.files.length > 0) c.setFiles(restoredId, snap.files);
	return restoredId;
}

export function discardClosedBlankSideChatDraft(parentId: string, tabId: string): void {
	ensureClosedDraftsHydrated();
	const list = closedBlankDrafts.get(parentId);
	if (!list || list.length === 0) return;
	const remaining = list.filter((d) => d.tabId !== tabId);
	if (remaining.length === list.length) return;
	if (remaining.length > 0) closedBlankDrafts.set(parentId, remaining);
	else closedBlankDrafts.delete(parentId);
	persistClosedDrafts();
	notifyClosedDrafts();
}

export function _clearClosedBlankSideChatDrafts(): void {
	closedBlankDrafts.clear();
	closedDraftsHydrated = false;
	try {
		if (typeof sessionStorage !== "undefined") {
			sessionStorage.removeItem(CLOSED_DRAFTS_STORAGE_KEY);
		}
	} catch {
		/* sessionStorage unavailable */
	}
	notifyClosedDrafts();
}

export function RightPanelHeader({ activeTab, tabBadges }: RightPanelHeaderProps) {
	const { t } = useT();
	const tabLabel = (id: RightTab): string => t(`rightPanel.${id}`);
	const openRightTabs = useUi((s) => s.openRightTabs);
	const setRightTab = useUi((s) => s.setRightTab);
	const closeRightTab = useUi((s) => s.closeRightTab);
	const toggleRight = useUi((s) => s.toggleRight);
	const rightMaximized = useUi((s) => s.rightMaximized);
	const toggleRightMaximized = useUi((s) => s.toggleRightMaximized);
	const trafficLightsVisible = useTrafficLightsVisible();
	const drawerTabs = useDrawerStore((s) => s.tabs);
	const activeTerminalId = useDrawerStore((s) => s.activeTabId);
	const { scope: terminalScope } = useTerminalScope();
	const activeTerminals = useDrawerStore((s) => s.activeByScope);

	const [menuOpen, setMenuOpen] = useState(false);
	const [overflowOpen, setOverflowOpen] = useState(false);
	const [draftMenuOpen, setDraftMenuOpen] = useState(false);
	const plusBtnRef = useRef<HTMLButtonElement>(null);
	const restoreDraftBtnRef = useRef<HTMLButtonElement>(null);
	const moreBtnRef = useRef<HTMLButtonElement>(null);
	useSyncExternalStore(subscribeClosedDrafts, () => closedDraftsVersion, () => closedDraftsVersion);
	const stripRef = useRef<HTMLDivElement>(null);
	const [stripWidth, setStripWidth] = useState(0);
	const [moreWidth, setMoreWidth] = useState(MORE_BTN_FALLBACK_WIDTH);
	const [hoveredTab, setHoveredTab] = useState<string | null>(null);
	const [tabMenu, setTabMenu] = useState<{ x: number; y: number; items: NonNullable<HeaderTab["menu"]> } | null>(null);
	const [recentTabKeys, setRecentTabKeys] = useState<string[]>([]);

	// Measure the flex-1 strip that hosts [tabs, '+N', '+']. Its width is set
	// by the header flex layout, not by the tabs inside it — measuring the
	// shrink-to-fit tablist instead would feed capacity back into itself.
	useLayoutEffect(() => {
		const el = stripRef.current;
		if (!el) return;
		setStripWidth(el.clientWidth);
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => setStripWidth(el.clientWidth));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const selectedId = useUi((s) => s.selectedSessionId);
	const sessions = useSessions((s) => s.sessions);
	const plan = useLive((s) => selectedId ? s.sessions[selectedId]?.plan : undefined);
	const planAvailable = !!selectedId && hasMeaningfulPlan(plan);
	const planHasDocument = Boolean((plan?.enabled && plan.content?.trim()) || plan?.approved?.content.trim());
	const planOpen = openRightTabs.includes("plan");
	useEffect(() => {
		// Unknown may still hydrate. A revision temporarily returns to planning
		// while retaining its previous body, so keep that visible document open.
		if (planOpen && (!selectedId || (plan !== undefined && !planHasDocument)) &&
			useUi.getState().selectedSessionId === selectedId) closeRightTab("plan");
	}, [selectedId, plan, planHasDocument, planOpen, closeRightTab]);
	const automationState = useLive((s) => (selectedId ? s.sessions[selectedId]?.automationState : undefined));
	const hasAutomationDrafts = Boolean(
		selectedId &&
			(automationState?.drafts ?? []).some((d) => d.status === "pending" || d.status === "saved"),
	);
	const automationOpen = openRightTabs.includes("automation");
	useEffect(() => {
		if (
			automationOpen &&
			(!selectedId || (automationState !== undefined && !hasAutomationDrafts)) &&
			useUi.getState().selectedSessionId === selectedId
		) {
			closeRightTab("automation");
		}
	}, [selectedId, automationState, hasAutomationDrafts, automationOpen, closeRightTab]);
	const spaceState = useSpaceBuilder((s) => (selectedId ? s.sessions[selectedId] : undefined));
	const hasSpaceDrafts = Boolean(
		selectedId &&
			(spaceState?.drafts ?? []).some((d) => d.status === "pending" || d.status === "saved"),
	);
	const spaceOpen = openRightTabs.includes("space");
	useEffect(() => {
		if (
			spaceOpen &&
			(!selectedId || (spaceState !== undefined && !hasSpaceDrafts)) &&
			useUi.getState().selectedSessionId === selectedId
		) {
			closeRightTab("space");
		}
	}, [selectedId, spaceState, hasSpaceDrafts, spaceOpen, closeRightTab]);
	const hasActiveAsk = tabBadges.ask > 0;
	const askOpen = openRightTabs.includes("ask");
	useEffect(() => {
		if (askOpen && (!selectedId || !hasActiveAsk) &&
			useUi.getState().selectedSessionId === selectedId) closeRightTab("ask");
	}, [selectedId, hasActiveAsk, askOpen, closeRightTab]);
	const parentTabs = useSideChatView((s) => (selectedId ? s.openTabs[selectedId] : undefined));
	const storedSideTab = useSideChatView((s) => (selectedId ? s.openChild[selectedId] : undefined));
	const activeSideTab = resolveActiveTab(parentTabs, storedSideTab);
	const closedDrafts = selectedId ? getClosedBlankSideChatDrafts(selectedId) : [];
	const handbackMode = useDisplayPrefs((s) => s.sideChatHandback);
	const visibleTerminals = drawerTabs.filter((t) => !t.detached && t.scope === terminalScope);
	const resolvedActiveTerminalId = visibleTerminals.some((t) => t.id === activeTerminalId)
		? activeTerminalId
		: (visibleTerminals.find((t) => t.id === activeTerminals[terminalScope])?.id ?? visibleTerminals[0]?.id);
	const fileTabs = useFilePreview((s) => s.tabs);
	// A group whose instances are gone (session switched to one without side
	// chats, files closed elsewhere) must not linger as an empty ghost tab.
	const hasSideChats = !!parentTabs?.length;
	const hasFiles = fileTabs.length > 0;
	const sidechatOpen = openRightTabs.includes("sidechat");
	const filesOpen = openRightTabs.includes("files");
	useEffect(() => {
		if (sidechatOpen && !hasSideChats) closeRightTab("sidechat");
		if (filesOpen && !hasFiles) closeRightTab("files");
	}, [sidechatOpen, hasSideChats, filesOpen, hasFiles, closeRightTab]);
	const activeFilePath = useFilePreview((s) => s.activePath);
	// Groups with per-instance tabs stay in the strip whenever they have instances.
	const groupIds: RightTab[] = [...openRightTabs];
	if (parentTabs?.length && !groupIds.includes("sidechat")) groupIds.push("sidechat");
	if (fileTabs.length > 0 && !groupIds.includes("files")) groupIds.push("files");
	const items: HeaderTab[] = groupIds.flatMap((id): HeaderTab[] => {
		const info = PRIMARY_TABS.find((t) => t.id === id);
		if (!info) return [];
		if (id === "terminal" && visibleTerminals.length > 0) {
			return visibleTerminals.map((t) => ({
				key: `terminal:${t.id}`,
				label: t.title,
				title: `${t.title} · ${STATUS_LABEL[t.status]}${t.cwd ? `\n${t.cwd}` : ""}`,
				lead: <span className={clsx("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[t.status])} />,
				badge: 0,
				active: activeTab === "terminal" && t.id === resolvedActiveTerminalId,
				activate: () => {
					useDrawerStore.getState().setActive(t.id);
					setRightTab("terminal");
				},
				close: () => void closeTerminalTab(t.id),
				detach: () => detachTerminalTab(t.id),
			}));
		}
		const Icon = info.icon;
		if (id === "files") {
			// One tab per opened file; closing the last one closes the group.
			return fileTabs.map((t) => ({
				key: `files:${t.path}`,
				label: basename(t.path),
				title: t.path,
				lead: <Icon size={13} className={clsx(info.iconColor, "shrink-0")} />,
				badge: 0,
				active: id === activeTab && activeFilePath === t.path,
				activate: () => {
					useFilePreview.getState().setActive(t.path);
					setRightTab("files");
				},
				close: () => useFilePreview.getState().closeFile(t.path),
			}));
		}
		if (id === "sidechat") {
			// One tab per open side chat of the selected session; no base tab.
			if (!selectedId) return [];
			return (parentTabs ?? []).flatMap((tid): HeaderTab[] => {
				const blank = isBlankTab(tid);
				const c = blank ? undefined : sessions[tid];
				if (!blank && (!c || c.parentId !== selectedId)) return [];
				const name = c ? (sideChatTitle(tid, sessions) ?? sessionDisplayName(c)) : t("sidechat.newSideChatTitle");
				return [
					{
						key: `sidechat:${tid}`,
						label: name,
						title: name,
						lead: <Icon size={13} className={clsx(info.iconColor, "shrink-0")} />,
						badge: 0,
						active: id === activeTab && activeSideTab === tid,
						activate: () => {
							useSideChatView.getState().setOpenChild(selectedId, tid);
							setRightTab("sidechat");
						},
						close: () => {
							if (blank) {
								const composer = useComposer.getState();
								const draftText = composer.sideChatDrafts[tid] ?? "";
								const draftImages = composer.images[tid] ?? [];
								const draftFiles = composer.files[tid] ?? [];
								const hasDraft =
									draftText.trim().length > 0 ||
									draftImages.length > 0 ||
									draftFiles.length > 0;
								composer.clearSideChatDraft(tid);
								if (draftImages.length > 0) composer.clearImages(tid);
								if (draftFiles.length > 0) composer.clearFiles(tid);
								if (hasDraft) {
									const parentForRestore = selectedId;
									const closedTabId = tid;
									saveClosedBlankDraft({
										tabId: closedTabId,
										parentId: parentForRestore,
										closedAt: Date.now(),
										text: draftText,
										images: [...draftImages],
										files: [...draftFiles],
									});
									toast.info(t("rightPanel.sideChatDraftClosed"), 6000, {
										label: t("common.undo"),
										onClick: () => {
											restoreClosedBlankSideChatDraft(parentForRestore, closedTabId);
										},
									});
								}
							}
							useSideChatView.getState().closeTab(selectedId, tid);
						},
						menu: blank
							? undefined
							: visibleSideChatActions(SIDE_CHAT_TAB_ACTIONS, handbackMode).map((a) => ({
									key: a.key,
									label: a.label,
									run: () => a.run(tid),
								})),
					},
				];
			});
		}
		return [
			{
				key: id,
				label: tabLabel(info.id),
				title: tabLabel(info.id),
				lead: <Icon size={13} className={clsx(info.iconColor, "shrink-0")} />,
				badge: tabBadges[id] ?? 0,
				active: id === activeTab,
				activate: () => setRightTab(id),
				close: () => closeRightTab(id),
			},
		];
	});
	const activeTabKey = items.find((tab) => tab.active)?.key;
	const itemKeys = JSON.stringify(items.map((tab) => tab.key));
	useEffect(() => {
		const keys = new Set<string>(JSON.parse(itemKeys));
		setRecentTabKeys((recent) => {
			const next = recent.filter((key) => keys.has(key) && key !== activeTabKey);
			if (activeTabKey) next.unshift(activeTabKey);
			next.length = Math.min(next.length, 20);
			return next.length === recent.length && next.every((key, i) => key === recent[i]) ? recent : next;
		});
	}, [activeTabKey, itemKeys]);

	const openTabMenu = (e: React.MouseEvent, tab: HeaderTab) => {
		e.preventDefault();
		const menu: NonNullable<HeaderTab["menu"]> = [
			...(tab.menu ?? []),
			{ key: "close", label: t("rightPanel.closeTab"), run: () => tab.close(), dividerBefore: !!tab.menu?.length },
		];
		if (items.length > 1) {
			menu.push({
				key: "closeOthers",
				label: t("rightPanel.closeOtherTabs"),
				run: () => {
					for (const other of items) {
						if (other.key !== tab.key) other.close();
					}
				},
			});
		}
		setTabMenu({ x: e.clientX, y: e.clientY, items: menu });
	};

	// Capacity comes from the strip's real width minus the fixed controls:
	// '+' always; '+N' only when tabs actually overflow (see tabRowCapacity).
	const capacity = stripWidth > 0 ? tabRowCapacity(stripWidth, items.length, PLUS_BTN_WIDTH, moreWidth) : items.length;
	const shown = visibleTabs(items, capacity, recentTabKeys);
	const hidden = items.filter((t) => !shown.includes(t));
	const hasOverflow = hidden.length > 0;

	// The '+N' label widens with N's digit count, so track its real width.
	useLayoutEffect(() => {
		const el = moreBtnRef.current;
		if (!hasOverflow || !el) return;
		setMoreWidth(el.offsetWidth);
		const ro = new ResizeObserver(() => setMoreWidth(el.offsetWidth));
		ro.observe(el);
		return () => ro.disconnect();
	}, [hasOverflow]);


	const closeButton = (tab: HeaderTab, size: number) => (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				tab.close();
			}}
			title={t("rightPanel.closeTab")}
			aria-label={t("rightPanel.closeTab")}
			className="shrink-0 rounded p-0.5 text-neutral-400 opacity-70 transition-[background-color,color,opacity,transform] duration-150 ease-[var(--ease-out)] hover:bg-neutral-700 hover:text-neutral-100 hover:opacity-100 active:scale-[0.97]"
		>
			<X size={size} />
		</button>
	);

	const detachButton = (tab: HeaderTab, size: number) =>
		tab.detach && (
			<button
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					setOverflowOpen(false);
					tab.detach?.();
				}}
				title={t("rightPanel.collapseToService")}
				aria-label={t("rightPanel.collapseToService")}
				className="shrink-0 rounded p-0.5 text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-neutral-700 hover:text-neutral-100 active:scale-[0.97]"
			>
				<Minus size={size} />
			</button>
		);

	return (
		<div
			className={clsx(
				"relative flex h-10 shrink-0 items-center gap-1 border-b border-[var(--border-divider)] vibrancy-chrome pr-1.5 select-none",
				rightMaximized && trafficLightsVisible ? "pl-[78px]" : "pl-1.5",
			)}
		>
			<div ref={stripRef} className="flex min-w-0 flex-1 items-center gap-1 self-stretch">
				{/* flex-basis is set explicitly: a flex container's intrinsic width
				    ignores its items' flex-basis, so without it every tab would
				    collapse to its content width and clip its own label. */}
				<div
					role="tablist"
					className="-ml-1.5 flex h-10 min-w-0 shrink items-stretch self-start overflow-hidden pl-1.5 pr-1.5 -mr-1.5"
					style={{
						gap: TAB_GAP,
						flexBasis: shown.length * MAX_TAB_WIDTH + Math.max(0, shown.length - 1) * TAB_GAP,
					}}
				>
					{shown.map((tab, i) => {
						const prev = shown[i - 1];
						// Chrome hides the divider next to an active or hovered tab.
						const dimSeparator =
							!!prev &&
							(prev.active || tab.active || prev.key === hoveredTab || tab.key === hoveredTab);
						return (
							<div
								key={tab.key}
								role="tab"
								aria-selected={tab.active}
								title={tab.title}
								onClick={tab.activate}
								onContextMenu={(e) => openTabMenu(e, tab)}
								onMouseEnter={() => setHoveredTab(tab.key)}
								onMouseLeave={() => setHoveredTab((k) => (k === tab.key ? null : k))}
								onMouseDown={(e) => {
									if (e.button === 1) e.preventDefault();
								}}
								onAuxClick={(e) => {
									if (e.button === 1) tab.close();
								}}
								style={{ flexBasis: MAX_TAB_WIDTH, minWidth: MIN_TAB_WIDTH }}
								className={clsx(
									"group relative flex h-full shrink cursor-pointer items-center rounded-t-lg px-2 text-xs transition-[background-color,color] duration-150 ease-[var(--ease-out)]",
									tab.active
										? "bg-[var(--bg-panel)] text-neutral-100 before:pointer-events-none before:absolute before:bottom-0 before:-left-1.5 before:h-1.5 before:w-1.5 before:bg-[radial-gradient(circle_at_0_0,transparent_6px,var(--bg-panel)_6.5px)] after:pointer-events-none after:absolute after:bottom-0 after:-right-1.5 after:h-1.5 after:w-1.5 after:bg-[radial-gradient(circle_at_100%_0,transparent_6px,var(--bg-panel)_6.5px)]"
										: "text-neutral-400 hover:bg-neutral-800/50 hover:text-neutral-200",
								)}
							>
								{prev && (
									<span
										aria-hidden
										className={clsx(
											"pointer-events-none absolute top-1/2 left-[-1.5px] h-4 w-px -translate-y-1/2 bg-neutral-600",
											dimSeparator && "opacity-0",
										)}
									/>
								)}
								{/* Label fades out at the right edge (no ellipsis); the fade widens on
								    active/hover to leave room for the absolutely-placed close button. */}
								<span
									className={clsx(
										"flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_calc(100%-var(--tab-fade-offset)-0.5rem),transparent_calc(100%-var(--tab-fade-offset)))]",
										tab.detach
											? tab.active
												? "[--tab-fade-offset:0.75rem] group-hover:[--tab-fade-offset:1.75rem]"
												: "[--tab-fade-offset:0px] group-hover:[--tab-fade-offset:1.75rem]"
											: tab.active
												? "[--tab-fade-offset:0.75rem]"
												: "[--tab-fade-offset:0px] group-hover:[--tab-fade-offset:0.75rem]",
									)}
								>
									{tab.lead}
									<span className="shrink-0 whitespace-nowrap tracking-[-0.015em]">{tab.label}</span>
									{tab.badge > 0 && (
										<span className="shrink-0 rounded-full bg-neutral-700/80 px-1 text-[9px] font-medium leading-none tabular-nums text-neutral-300">
											{tab.badge}
										</span>
									)}
								</span>
								<div
									className={clsx(
										"absolute inset-y-0 right-1 items-center",
										tab.active ? "flex" : "hidden group-hover:flex",
									)}
								>
									<span className="hidden group-hover:flex">{detachButton(tab, 11)}</span>
									{closeButton(tab, 11)}
								</div>
							</div>
						);
					})}
				</div>

				{hasOverflow && (
					<button
						ref={moreBtnRef}
						type="button"
						onClick={() => setOverflowOpen((v) => !v)}
						title={t("rightPanel.allTabsWithHidden", { count: hidden.length })}
						aria-label={t("rightPanel.allTabs")}
						className={clsx(
							"flex h-6 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-[11px] tabular-nums transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97]",
							overflowOpen
								? "bg-neutral-800 text-neutral-100"
								: "text-neutral-400 hover:bg-neutral-800/80 hover:text-neutral-200",
						)}
					>
						+{hidden.length}
						<ChevronDown size={11} />
					</button>
				)}

				<button
					ref={plusBtnRef}
					type="button"
					onClick={() => setMenuOpen((v) => !v)}
					className={clsx(
						"flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97]",
						menuOpen
							? "bg-neutral-800 text-neutral-100"
							: "text-neutral-400 hover:bg-neutral-800/80 hover:text-neutral-200",
					)}
					title={t("rightPanel.openNewTab")}
					aria-label={t("rightPanel.openNewTab")}
				>
					<Plus size={14} />
				</button>
			</div>
			{closedDrafts.length > 0 && (
				<button
					ref={restoreDraftBtnRef}
					type="button"
					onClick={() => {
						if (closedDrafts.length === 1) {
							restoreClosedBlankSideChatDraft(selectedId!, closedDrafts[0].tabId);
							setDraftMenuOpen(false);
						} else {
							setMenuOpen(false);
							setOverflowOpen(false);
							setDraftMenuOpen((v) => !v);
						}
					}}
					title={
						closedDrafts.length > 1
							? t("rightPanel.restoreSideChatDraftCount", { count: closedDrafts.length })
							: t("rightPanel.restoreSideChatDraft")
					}
					aria-label={
						closedDrafts.length > 1
							? t("rightPanel.restoreSideChatDraftCount", { count: closedDrafts.length })
							: t("rightPanel.restoreSideChatDraft")
					}
					className={clsx(
						"flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97]",
						draftMenuOpen
							? "bg-neutral-800 text-neutral-100"
							: "text-neutral-400 hover:bg-neutral-800/80 hover:text-neutral-200",
					)}
				>
					<RotateCcw size={13} />
					{closedDrafts.length > 1 && (
						<span className="tabular-nums">{closedDrafts.length}</span>
					)}
				</button>
			)}

			<button
				type="button"
				onClick={toggleRightMaximized}
				className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-neutral-800/80 hover:text-neutral-200 active:scale-[0.97]"
				title={rightMaximized ? t("rightPanel.restorePanel") : t("rightPanel.maximizePanel")}
				aria-label={rightMaximized ? t("rightPanel.restorePanel") : t("rightPanel.maximizePanel")}
			>
				{rightMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
			</button>

			<button
				type="button"
				onClick={toggleRight}
				className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-neutral-400 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-neutral-800/80 hover:text-neutral-200 active:scale-[0.97]"
				title={t("rightPanel.collapsePanel")}
				aria-label={t("rightPanel.collapsePanel")}
			>
				<PanelRightClose size={15} />
			</button>

			{/* Tab right-click menu */}
			<FloatingLayer
				anchor={tabMenu ? { x: tabMenu.x, y: tabMenu.y } : null}
				layer="menu"
				placement="bottom-start"
				offset={2}
				onDismiss={() => setTabMenu(null)}
				className="min-w-36 py-1 text-xs"
			>
				{tabMenu?.items.map((item) => (
					<div key={item.key}>
						{item.dividerBefore && <div className="my-1 border-t border-[var(--border-divider)]" />}
						<button
							type="button"
						onClick={() => {
							setTabMenu(null);
							void item.run();
						}}
						className="flex w-full items-center whitespace-nowrap px-3 py-1.5 text-left text-neutral-300 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-neutral-800/60 hover:text-neutral-100 active:scale-[0.985]"
					>
						{item.label}
					</button>
					</div>
				))}
			</FloatingLayer>

			{/* Overflow menu: every tab, so the full list is reachable */}
			<FloatingLayer
				anchor={overflowOpen && hidden.length > 0 ? moreBtnRef.current : null}
				placement="bottom-end"
				offset={4}
				layer="popover"
				ignoreRefs={[moreBtnRef]}
				onDismiss={() => setOverflowOpen(false)}
				className="w-max min-w-[140px] max-w-[260px] overflow-y-auto p-1 text-xs text-neutral-200"
			>
				{[
					{ label: t("rightPanel.hiddenTabs"), tabs: hidden },
					...(shown.length > 0 ? [{ label: t("rightPanel.visibleTabs"), tabs: shown }] : []),
				].map((section, index) => (
					<div key={section.label}>
						{index > 0 && <div className="my-1 border-t border-[var(--border-divider)]" />}
						<div className="px-2 py-1 text-[10px] font-medium whitespace-nowrap text-neutral-500">{section.label}</div>
						{section.tabs.map((tab) => (
					<div
						key={tab.key}
						title={tab.title}
						onContextMenu={(e) => openTabMenu(e, tab)}
						onClick={() => {
							tab.activate();
							setOverflowOpen(false);
						}}
						className={clsx(
							"group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985]",
							tab.active ? "bg-neutral-800 text-neutral-100" : "text-neutral-300 hover:bg-neutral-800/60",
						)}
					>
						{tab.lead}
						<span className="min-w-0 flex-1 overflow-hidden whitespace-nowrap">{tab.label}</span>
						{tab.badge > 0 && (
							<span className="shrink-0 text-[10px] tabular-nums text-neutral-500">{tab.badge}</span>
						)}
						<div className="hidden shrink-0 items-center group-hover:flex">
							{detachButton(tab, 12)}
							{closeButton(tab, 12)}
						</div>
					</div>
				))}
					</div>
				))}
			</FloatingLayer>

			{/* Feature menu */}
			<FloatingLayer
				anchor={menuOpen ? plusBtnRef.current : null}
				placement="bottom-end"
				offset={4}
				layer="popover"
				ignoreRefs={[plusBtnRef]}
				onDismiss={() => setMenuOpen(false)}
				className="w-max p-1.5 text-xs text-neutral-200"
			>
				<div className="space-y-0.5">
					<button
						type="button"
						onClick={() => {
							// Add the tab BEFORE activating the panel: CommandTerminalPanel's mount
							// effect spawns a shell when no visible tab exists, so activating first
							// let it race this click and create two terminals.
							addTerminalTab();
							setRightTab("terminal");
							setMenuOpen(false);
						}}
						className="flex w-full items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 pr-3 py-2 text-left text-neutral-300 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-neutral-800/60 hover:text-neutral-100 active:scale-[0.985]"
					>
						<SquareTerminal size={14} className="shrink-0 text-emerald-400" />
						<span>{t("rightPanel.newTerminal")}</span>
					</button>
					<button
						type="button"
						disabled={!selectedId}
						title={!selectedId ? t("rightPanel.sideChatNeedSession") : undefined}
						onClick={() => {
							if (!selectedId) return;
							openNewSideChat(selectedId);
							setMenuOpen(false);
						}}
						className={clsx(
							"flex w-full items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 pr-3 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985]",
							!selectedId ? "cursor-not-allowed text-neutral-600" : "text-neutral-300 hover:bg-neutral-800/60 hover:text-neutral-100",
						)}
					>
						<MessageSquare size={14} className="shrink-0 text-sky-400" />
						<span>{t("rightPanel.newSideChat")}</span>
					</button>
					<div className="my-1 border-t border-[var(--border-divider)]" />
					{PRIMARY_TABS.filter((tab) => tab.id !== "files" && tab.id !== "terminal" && tab.id !== "sidechat" && (tab.id !== "plan" || planAvailable) && (tab.id !== "automation" || hasAutomationDrafts) && (tab.id !== "space" || hasSpaceDrafts) && (tab.id !== "ask" || hasActiveAsk)).map((tab) => {
						const Icon = tab.icon;
						const badge = tabBadges[tab.id] ?? 0;
						const isOpen = openRightTabs.includes(tab.id);
						return (
							<button
								key={tab.id}
								type="button"
								onClick={() => {
									setRightTab(tab.id);
									setMenuOpen(false);
								}}
								className={clsx(
									"flex w-full items-center justify-between gap-3 whitespace-nowrap rounded-lg px-2.5 py-2 text-left transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985]",
									activeTab === tab.id
											? "bg-neutral-800 text-neutral-100"
											: "text-neutral-300 hover:bg-neutral-800/60 hover:text-neutral-100",
								)}
							>
								<div className="flex items-center gap-2.5">
									<Icon size={14} className={tab.iconColor} />
									<span>{tabLabel(tab.id)}</span>
								</div>
								<div className="flex items-center gap-1.5">
									{badge > 0 && (
										<span className="rounded-full bg-neutral-700/80 px-1.5 text-[10px] font-medium leading-tight tabular-nums text-neutral-300">
											{badge}
										</span>
									)}
									{isOpen && (
										<Check size={12} className="text-neutral-400" aria-label={t("rightPanel.opened")} />
									)}
								</div>
							</button>
						);
					})}
				</div>
			</FloatingLayer>
			<FloatingLayer
				anchor={draftMenuOpen && closedDrafts.length > 0 ? restoreDraftBtnRef.current : null}
				placement="bottom-end"
				offset={4}
				layer="popover"
				ignoreRefs={[restoreDraftBtnRef]}
				onDismiss={() => setDraftMenuOpen(false)}
				className="w-max min-w-[180px] max-w-[280px] p-1 text-xs text-neutral-200"
			>
				<div className="px-2 py-1 text-[10px] font-medium text-neutral-400">
					{t("rightPanel.restoreSideChatDraft")}
				</div>
				{closedDrafts.map((d) => {
					const preview =
						d.text.trim().replace(/\s+/g, " ") ||
						t("rightPanel.attachmentOnlyDraft", { count: d.images.length + d.files.length });
					return (
						<div key={d.tabId} className="flex items-center gap-1 rounded-md hover:bg-neutral-800/60">
							<button
								type="button"
								onClick={() => {
									restoreClosedBlankSideChatDraft(selectedId!, d.tabId);
									setDraftMenuOpen(false);
								}}
								className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-neutral-300 transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:text-neutral-100 active:scale-[0.985]"
							>
								<RotateCcw size={12} className="shrink-0 text-sky-400" />
								<span className="min-w-0 flex-1 truncate">{preview}</span>
							</button>
							<button
								type="button"
								title={t("rightPanel.discardSideChatDraft")}
								aria-label={t("rightPanel.discardSideChatDraftFor", { preview })}
								onClick={() => {
									const willBeEmpty = closedDrafts.length <= 1;
									discardClosedBlankSideChatDraft(selectedId!, d.tabId);
									if (willBeEmpty) setDraftMenuOpen(false);
								}}
								className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-500 transition-colors hover:bg-neutral-700/80 hover:text-rose-300"
							>
								<X size={12} />
							</button>
						</div>
					);
				})}
			</FloatingLayer>
		</div>
	);
}
