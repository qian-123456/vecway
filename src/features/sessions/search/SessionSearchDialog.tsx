import clsx from "clsx";
import { Archive, Filter, Loader2, Search } from "lucide-react";
import { absoluteTime, relativeTime } from "../../../lib/format";
import type { SessionMeta, SpaceMode } from "../../../lib/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../../components/Modal";
import { SearchShortcutHint } from "../../../components/SearchInput";
import { focusAndSelect, useSlashSearch } from "../../shortcuts/searchShortcut";
import { isComposing } from "../../../lib/hooks";
import { isBlankDraft } from "../../../lib/createSession";
import { useLive } from "../../../stores/live";
import { useSessions } from "../../../stores/sessions";
import { sideChatTitle } from "../../sidechat/sideChatTitle";
import { getSpaceMeta } from "../modes";
import { useSettings } from "../../settings/store";
import { useSidebarStore } from "../sidebarStore";
import { HighlightedSnippet } from "./HighlightedSnippet";
import { openSearchRow } from "./openSearchRow";
import { useT } from "../../../stores/language";

const BUCKET_LABEL_KEYS: Record<string, string> = {
	today: "time.today",
	yesterday: "time.yesterday",
	last7Days: "time.past7Days",
	last30Days: "time.past30Days",
	earlier: "time.earlier",
};
import {
	DEFAULT_SEARCH_FILTERS,
	RECENT_LIMIT,
	bucketRecent,
	countActiveFilters,
	limitBuckets,
	matchesSearchFilters,
	mergeResults,
	metadataMatches,
	searchableSessions,
	type RecentBucket,
	type SearchRow,
} from "./searchModel";
import { SessionSearchFiltersPopover } from "./SessionSearchFiltersPopover";
import { useSearchDialog } from "./searchStore";
import { useContentSearch, useSearchIndexStatus } from "./useContentSearch";

/** Mounts the dialog only while open; query and filters persist in searchStore across reopens. */
export function SessionSearchDialog() {
	const open = useSearchDialog((s) => s.open);
	return open ? <SearchDialogBody /> : null;
}

function SearchDialogBody() {
	const { t } = useT();
	const closeDialog = useSearchDialog((s) => s.closeDialog);
	const focusSeq = useSearchDialog((s) => s.focusSeq);
	const query = useSearchDialog((s) => s.query);
	const setQuery = useSearchDialog((s) => s.setQuery);
	const filters = useSearchDialog((s) => s.filters);
	const setFilters = useSearchDialog((s) => s.setFilters);
	const sessions = useSessions((s) => s.sessions);
	const workspaces = useSessions((s) => s.workspaces);
	const activeMode = useSidebarStore((s) => s.activeMode);

	const [filterOpen, setFilterOpen] = useState(false);
	const [active, setActive] = useState(0);
	const filterBtnRef = useRef<HTMLButtonElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const dialogBodyRef = useRef<HTMLDivElement>(null);
	const [searchFocused, setSearchFocused] = useState(true);
	useSlashSearch(() => focusAndSelect(inputRef.current), { tier: "modal", scopeRef: dialogBodyRef });

	const q = query.trim();
	const content = useContentSearch(query);
	const indexStatus = useSearchIndexStatus(true);
	const activeFilterCount = countActiveFilters(filters);
	// ⌘F (or the 🔍 button) while open re-focuses and selects the input.
	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, [focusSeq]);

	const workspacesById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);

	const listable = useMemo(() => {
		const lives = useLive.getState().sessions;
		const base = searchableSessions(
			Object.values(sessions),
			(s) => isBlankDraft(s, lives[s.id]),
		);
		return base.filter((s) => matchesSearchFilters(s, filters, workspacesById));
	}, [sessions, filters, workspacesById]);
	const listableById = useMemo(() => new Map(listable.map((s) => [s.id, s])), [listable]);

	const recent = useMemo(
		() => limitBuckets(bucketRecent(listable), RECENT_LIMIT),
		[listable],
	);

	const rows = useMemo<SearchRow[]>(() => {
		if (!q) return [];
		const meta = metadataMatches(listable, q, workspaces);
		return mergeResults(meta, content.hits, listableById);
	}, [q, listable, workspaces, content.hits, listableById]);

	const recentRows = useMemo<SearchRow[]>(
		() =>
			recent.flatMap((b) =>
				b.sessions.map((session) => ({
					key: session.id,
					session,
					hit: null,
					source: "meta" as const,
				})),
			),
		[recent],
	);

	const nav = q ? rows : recentRows;

	// A new query or filter change starts from the top; streamed-in results keep the highlight index.
	useEffect(() => {
		setActive(0);
	}, [q, filters]);
	const activeIdx = nav.length === 0 ? -1 : Math.min(active, nav.length - 1);

	useEffect(() => {
		if (activeIdx < 0) return;
		const el = listRef.current?.querySelector<HTMLElement>(`[data-nav-index="${activeIdx}"]`);
		el?.scrollIntoView?.({ block: "nearest" });
	}, [activeIdx]);

	const activate = useCallback(
		(row: SearchRow | undefined) => {
			if (!row) return;
			closeDialog();
			openSearchRow(row);
		},
		[closeDialog],
	);

	const workspaceNames = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces]);

	const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (isComposing(e)) return;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (nav.length === 0) return;
			const step = e.key === "ArrowDown" ? 1 : -1;
			setActive((activeIdx + step + nav.length) % nav.length);
		} else if (e.key === "Enter") {
			e.preventDefault();
			activate(nav[activeIdx]);
		}
	};

	const showEmpty =
		(q.length > 0 && !content.loading && !content.error && rows.length === 0) ||
		(!q && recent.length === 0);

	return (
		<Modal
			onClose={closeDialog}
			size="none"
			instant
			ariaLabel={t("sessions.searchDialogAria")}
			className="h-[min(560px,85vh)] w-full max-w-xl overflow-hidden"
		>
			<div ref={dialogBodyRef} className="flex shrink-0 items-center gap-2 border-b border-[var(--border-divider)] px-3 py-2.5">
				<Search size={16} strokeWidth={1.5} className="shrink-0 text-neutral-400" />
				<div className="relative min-w-0 flex-1">
					<input
						ref={inputRef}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onFocus={() => setSearchFocused(true)}
						onBlur={() => setSearchFocused(false)}
						onKeyDown={onKeyDown}
						placeholder={t("sidebar.searchSessions")}
						aria-label={t("sessions.searchDialogAria")}
						role="combobox"
						aria-expanded="true"
						aria-controls="session-search-list"
						aria-activedescendant={activeIdx >= 0 ? `session-search-opt-${activeIdx}` : undefined}
						className={clsx(
							"w-full min-w-0 bg-transparent text-[14px] text-neutral-100 outline-none placeholder:text-neutral-500",
							!searchFocused && !query && "placeholder:text-transparent",
						)}
					/>
					{!searchFocused && !query && (
						<SearchShortcutHint className="absolute inset-0" textClassName="text-[14px]" />
					)}
				</div>
				{content.loading && (
					<Loader2
						size={14}
						role="status"
						aria-label={t("sessions.searchingAria")}
						className="shrink-0 animate-spin text-neutral-400"
					/>
				)}
				<button
					ref={filterBtnRef}
					type="button"
					aria-expanded={filterOpen}
					aria-label={t("sessions.searchFilters")}
					title={t("sessions.searchFilters")}
					onClick={() => setFilterOpen((v) => !v)}
					className={clsx(
						"flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[12px] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
						activeFilterCount > 0 ? "text-[var(--text)] bg-[var(--bg-active-fill)]" : "text-neutral-400",
					)}
				>
					<Filter size={13} strokeWidth={1.6} className="shrink-0" />
					{activeFilterCount > 0 && (
						<span className="flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[9px] font-semibold leading-none text-[var(--accent-fg)]">
							{activeFilterCount}
						</span>
					)}
				</button>
				<button
					type="button"
					aria-pressed={filters.includeArchived}
					onClick={() => setFilters((f) => ({ ...f, includeArchived: !f.includeArchived }))}
					title={filters.includeArchived ? t("sessions.clickToExcludeArchived") : t("sessions.clickToIncludeArchived")}
					className={clsx(
						"flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[12px] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.97] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-active)]",
						filters.includeArchived ? "text-neutral-300" : "text-neutral-500",
					)}
				>
					<Archive size={13} strokeWidth={1.6} className="shrink-0" />
					{filters.includeArchived ? t("sessions.includedArchived") : t("sessions.excludedArchived")}
				</button>
			</div>

			{indexStatus?.building && (
				<div className="shrink-0 border-b border-[var(--border-divider)] px-3 py-1.5 text-[11px] text-amber-300/90">
					{t("sessions.indexingFullText", { indexed: indexStatus.indexed, total: indexStatus.total })}
				</div>
			)}

			{content.error && (
				<div
					role="alert"
					className="flex shrink-0 select-text flex-wrap items-start justify-between gap-2 border-b border-[var(--border-divider)] px-3 py-2 text-[11px] text-rose-300"
				>
					<div className="min-w-0 flex-1 whitespace-pre-wrap break-all">
						<div>{t("sessions.contentSearchFailed", { error: content.error })}</div>
						{rows.length > 0 && (
							<div className="mt-0.5 text-amber-300/90">
								{t("sessions.contentSearchFallbackNotice")}
							</div>
						)}
					</div>
					<button
						type="button"
						onClick={content.retry}
						className="shrink-0 whitespace-nowrap rounded-md border border-[var(--border-divider)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--bg-hover)]"
					>
						{t("sessions.retryContentSearch")}
					</button>
				</div>
			)}

			<div
				ref={listRef}
				id="session-search-list"
				role="listbox"
				className="min-h-0 flex-1 overflow-y-auto p-1.5"
			>
				{!q && recent.length > 0 && (
					<RecentList
						buckets={recent}
						activeIdx={activeIdx}
						onHover={setActive}
						onPick={(i) => activate(nav[i])}
						activeMode={activeMode}
						allSessions={sessions}
						workspaceNames={workspaceNames}
					/>
				)}
				{q &&
					rows.map((row, i) => (
						<OptionButton
							key={row.key}
							index={i}
							active={activeIdx === i}
							onHover={setActive}
							onPick={() => activate(nav[i])}
						>
							<SessionRowBody
								row={row}
								activeMode={activeMode}
								allSessions={sessions}
								workspaceNames={workspaceNames}
							/>
						</OptionButton>
					))}
				{showEmpty && (
					<div className="flex flex-col items-center gap-2.5 px-3 py-10 text-center text-[13px] text-neutral-500">
						<span>
							{activeFilterCount > 0 ? t("sessions.noMatchingFilteredSessions") : t("sessions.noMatchingSessions")}
						</span>
						{activeFilterCount > 0 && (
							<button
								type="button"
								onClick={() => setFilters(DEFAULT_SEARCH_FILTERS)}
								className="whitespace-nowrap rounded-lg border border-[var(--border-divider)] bg-[var(--bg-panel)] px-3 py-1 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--bg-hover)]"
							>
								{t("sessions.filterClear")}
							</button>
						)}
					</div>
				)}
			</div>
			<SessionSearchFiltersPopover
				anchor={filterOpen ? filterBtnRef.current : null}
				open={filterOpen}
				onClose={() => setFilterOpen(false)}
				ignoreRefs={[filterBtnRef]}
				filters={filters}
				onFiltersChange={setFilters}
				workspaces={workspaces}
			/>
		</Modal>
	);
}

function OptionButton({
	index,
	active,
	onHover,
	onPick,
	children,
}: {
	index: number;
	active: boolean;
	onHover: (i: number) => void;
	onPick: () => void;
	children: React.ReactNode;
}) {
	return (
		<button
			type="button"
			id={`session-search-opt-${index}`}
			role="option"
			aria-selected={active}
			tabIndex={-1}
			data-nav-index={index}
			onMouseMove={() => {
				if (!active) onHover(index);
			}}
			onClick={onPick}
			className={clsx(
				"flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-none",
				active ? "bg-[var(--bg-active-fill)]" : "hover:bg-[var(--bg-hover)]",
			)}
		>
			{children}
		</button>
	);
}

function RecentList({
	buckets,
	activeIdx,
	onHover,
	onPick,
	activeMode,
	allSessions,
	workspaceNames,
}: {
	buckets: RecentBucket[];
	activeIdx: number;
	onHover: (i: number) => void;
	onPick: (i: number) => void;
	activeMode: SpaceMode;
	allSessions: Record<string, SessionMeta>;
	workspaceNames: ReadonlyMap<string, string>;
}) {
	const { t } = useT();
	let index = 0;
	return (
		<>
			{buckets.map((bucket) => (
				<div key={bucket.key} data-bucket={bucket.key}>
					<div className="px-2.5 pb-1 pt-3 text-[11px] font-medium text-neutral-500">
						{BUCKET_LABEL_KEYS[bucket.key] ? t(BUCKET_LABEL_KEYS[bucket.key]) : bucket.label}
					</div>
					{bucket.sessions.map((session) => {
						const i = index++;
						const row: SearchRow = { key: session.id, session, hit: null, source: "meta" };
						return (
							<OptionButton
								key={session.id}
								index={i}
								active={activeIdx === i}
								onHover={onHover}
								onPick={() => onPick(i)}
							>
								<SessionRowBody
									row={row}
									activeMode={activeMode}
									allSessions={allSessions}
									workspaceNames={workspaceNames}
								/>
							</OptionButton>
						);
					})}
				</div>
			))}
		</>
	);
}

function SessionRowBody({
	row,
	activeMode,
	allSessions,
	workspaceNames,
}: {
	row: SearchRow;
	activeMode: SpaceMode;
	allSessions: Record<string, SessionMeta>;
	workspaceNames: ReadonlyMap<string, string>;
}) {
	const { t } = useT();
	const { session, hit } = row;
	const title =
		session.title?.trim() ||
		(session.kind === "side" ? sideChatTitle(session.id, allSessions) : null) ||
		session.label ||
		t("sessions.untitledSession");
	const wsName = session.workspaceId ? workspaceNames.get(session.workspaceId) : undefined;
	const place = [wsName, session.git?.branch].filter(Boolean).join(" · ");
	return (
		<div className="flex min-w-0 flex-1 flex-col gap-0.5">
			<div className="flex items-start gap-1.5">
				<span className="min-w-0 flex-1 break-words text-[13px] font-medium text-neutral-100">
					{title}
				</span>
				{session.archived && (
					<span className="shrink-0 whitespace-nowrap rounded bg-neutral-500/20 px-1.5 text-[10px] leading-4 text-neutral-300">
						{t("sessionActions.archived")}
					</span>
				)}
				{session.mode !== activeMode && (
					<span className="shrink-0 whitespace-nowrap rounded bg-indigo-500/15 px-1.5 text-[10px] leading-4 text-indigo-300">
						{getSpaceMeta(session.mode, useSettings.getState().settings?.spaces).label}
					</span>
				)}
				<span
					className="shrink-0 whitespace-nowrap text-[11px] leading-5 tabular-nums text-neutral-500"
					title={absoluteTime(session.updatedAt || session.createdAt)}
				>
					{relativeTime(session.updatedAt || session.createdAt)}
				</span>
			</div>
			{place && (
				<div className="break-all text-[11px] leading-4 text-neutral-500" data-session-place>
					{place}
				</div>
			)}
			{hit && (
				<div className="flex items-start gap-1.5 text-[12px] leading-5 text-neutral-400">
					<span className="shrink-0 whitespace-nowrap text-neutral-500">
						{hit.role === "user" ? t("sessions.roleYou") : t("sessions.roleAssistant")}
					</span>
					<HighlightedSnippet
						segments={hit.segments}
						truncatedStart={hit.truncatedStart}
						truncatedEnd={hit.truncatedEnd}
					/>
				</div>
			)}
		</div>
	);
}
