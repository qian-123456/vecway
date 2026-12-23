import clsx from "clsx";
import { Check, ChevronDown, ChevronRight, ChevronUp, Clock, X } from "lucide-react";
import { Z_LOCAL } from "../../../components/FloatingLayer";
import { JobList, PlanList, planProgress } from "./ActivityLists";
import { useSessionPlan } from "./useSessionPlan";
import { useSessionJobs } from "./useSessionJobs";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { claimEscape, isEscapeClaimed } from "../../../lib/escapeClaim";
import { useVisibleSecond } from "../../../lib/visibleClock";
import type { SubagentInfo } from "../../../stores/live";
import { useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { useSettings } from "../../settings/store";
import { subagentCounts } from "./counts";
import { formatShortModel } from "../turnGrouping";
import type { AgentRow } from "./merge";
import { SubagentHoverCard } from "./SubagentHoverCard";
import { SubagentSheet } from "./SubagentSheet";
import {
	MAX_VISIBLE_ROWS,
	type RowState,
	type TreeNode,
	activityText,
	buildSubagentTree,
	capTree,
	elapsedMs,
	flattenTree,
	moreLabel,
	collapseTree,
	descendantStats,
	type DescendantStats,
	roleTone,
	shouldAutoExpand,
	statusSummary,
	subagentName,
	subagentTitle,
} from "./subagentTree";
import { useSessionSubagents } from "./useSessionSubagents";

const TINT = {
	running: "text-[var(--status-info)]",
	done: "text-[var(--status-success)]",
	failed: "text-[var(--status-error)]",
	queued: "text-[var(--text-60)]",
} as const;

function Spinner() {
	return (
		<span className="inline-block h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent" />
	);
}

const ROLE_TINT = {
	scout: "bg-[color-mix(in_oklab,var(--status-renamed)_18%,transparent)] text-[var(--status-renamed)]",
	task: "bg-[color-mix(in_oklab,var(--accent)_18%,transparent)] text-[var(--accent)]",
	reviewer: "bg-[color-mix(in_oklab,var(--status-warning)_18%,transparent)] text-[var(--status-warning)]",
	other: "bg-[var(--ghost-hover)] text-[var(--text-60)]",
} as const;

function FailureBadge({ count }: { count: number }) {
	return count > 0 && <span className={clsx("inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium tabular-nums", TINT.failed)}>✕ {count}</span>;
}

// Active work and failures stay visible; successful work is summarized in the progress.
function SummaryBadge({
	counts,
	showProgress = true,
}: {
	counts: { running: number; done: number; failed: number; queued?: number };
	showProgress?: boolean;
}) {
	const { t } = useT();
	const s = statusSummary(counts);
	const seg = "inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium tabular-nums";
	if (s.mode === "running" || s.mode === "queued") {
		const queued = s.queued;
		return (
			<>
				{s.mode === "running" && (
					<span className={clsx(seg, TINT.running)}>
						<Spinner />
						{t("subagents.runningCount", { count: s.running })}
					</span>
				)}
				{queued > 0 && (
					<span className={clsx(seg, TINT.queued)} title={t("subagents.queuedTitle", { count: queued })}>
						<Clock className="h-3 w-3" />
						{t("subagents.topQueuedCount", { count: queued })}
					</span>
				)}
				{showProgress && <span className="text-[11px] tabular-nums text-[var(--text-40)]">{s.progress}</span>}
				<FailureBadge count={counts.failed} />
			</>
		);
	}
	if (s.mode === "done") {
		return (
			<span className={clsx(seg, TINT.done)} title={t("subagents.allDoneTitle", { count: s.count })}>
				<Check className="h-3 w-3" strokeWidth={3} />
				{s.count}
			</span>
		);
	}
	return (
		<>
			<span className={clsx(seg, TINT.done)}>✓ {s.done}</span>
			<FailureBadge count={s.failed} />
		</>
	);
}

function StatusGlyph({ state }: { state: RowState }) {
	return (
		<span
			className={clsx(
				"grid w-3.5 shrink-0 place-items-center text-[12px] font-bold",
				state === "running" && "text-[var(--status-info)]",
				state === "done" && "text-[var(--status-success)]",
				state === "failed" && "text-[var(--status-error)]",
				state === "waiting" && "text-[var(--text-40)]",
			)}
		>
			{state === "running" ? (
				<Spinner />
			) : state === "done" ? (
				<Check className="h-3 w-3" strokeWidth={3} />
			) : state === "failed" ? (
				<X className="h-3 w-3" strokeWidth={3} />
			) : (
				<Clock className="h-3 w-3" />
			)}
		</span>
	);
}

interface RowCtx {
	subagents: Record<string, SubagentInfo>;
	rows: Record<string, AgentRow>;
	selectedId: string | null;
	now: number;
	onOpen: (id: string) => void;
	onHover: (id: string | null, el?: Element) => void;
	perRowModel: boolean;
	stats: Map<string, DescendantStats>;
	collapsed: ReadonlySet<string>;
	onToggle: (id: string) => void;
}

function TreeRows({ nodes, ctx }: { nodes: TreeNode[]; ctx: RowCtx }) {
	const { t } = useT();
	return (
		<>
			{nodes.map((n) => {
				const info = ctx.subagents[n.id];
				const row = ctx.rows[n.id];
				const act = activityText(info, row, n.state);
				const role = info.agent || row?.agent;
				const name = subagentName(n.id, role);
				const title = name || subagentTitle(n.id, info, row);
				const model = formatShortModel(row?.model ?? info.progress?.resolvedModel);
				const sub =
					n.state === "failed" ? act.text : "";
				const st = ctx.stats.get(n.id);
				const isCollapsed = ctx.collapsed.has(n.id);
				return (
					<li key={n.id}>
						<div
							role="button"
							tabIndex={0}
							data-selected={ctx.selectedId === n.id}
							data-subagent-row={n.id}
							onClick={() => ctx.onOpen(n.id)}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									ctx.onOpen(n.id);
								}
							}}
							onMouseEnter={(e) => ctx.onHover(n.id, e.currentTarget)}
							onMouseLeave={() => ctx.onHover(null)}
							className="glass-row flex min-h-7 cursor-pointer flex-wrap items-center gap-x-[7px] gap-y-1 rounded-[10px] px-2 py-[3px] text-[12px] outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent)]"
						>
							<StatusGlyph state={n.state} />
							<div className="min-w-[min(6rem,75%)] flex-1">
								<div
									className={clsx(
										"break-words",
										n.state === "done" && "text-[var(--text-60)]",
										n.state === "waiting" && "text-[var(--text-40)]",
										(n.state === "running" || n.state === "failed") && "font-semibold",
									)}
								>
									{title}
								</div>
							</div>
							{role && (
								<span
									className={clsx(
										"max-w-full rounded-md px-1.5 text-[10.5px] font-medium [overflow-wrap:anywhere]",
										ROLE_TINT[roleTone(role)],
									)}
								>
									{role}
								</span>
							)}
							{st && st.direct > 0 && (
								<button
									type="button"
									aria-expanded={!isCollapsed}
									aria-label={t("subagents.toggleSubtreeAria", {
										action: isCollapsed ? t("subagents.expand") : t("subagents.collapse"),
										title,
										count: st.direct,
									})}
									title={isCollapsed ? t("subagents.expandSubtreeTitle") : t("subagents.collapseSubtreeTitle")}
									onClick={(e) => {
										e.stopPropagation();
										ctx.onToggle(n.id);
									}}
									onKeyDown={(e) => e.stopPropagation()}
									className="flex h-[18px] shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md px-1 text-[10.5px] text-[var(--text-60)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
								>
									{isCollapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
									<span>{t("subagents.childSubagentsCount", { count: st.direct })}</span>
								</button>
							)}
							{ctx.perRowModel && model && (
								<span className="max-w-full text-[11px] text-[var(--text-40)] [overflow-wrap:anywhere]">{model}</span>
							)}
						</div>
						{sub && (
							<div
								className={clsx(
									"ml-[28px] whitespace-pre-wrap pb-1 text-[11px] [overflow-wrap:anywhere]",
									act.error ? "text-[var(--status-error)]" : "text-[var(--text-40)]",
								)}
								title={sub}
							>
								{sub}
							</div>
						)}
						{n.children.length > 0 && (
							<ul>
								<TreeRows nodes={n.children} ctx={ctx} />
							</ul>
						)}
					</li>
				);
			})}
		</>
	);
}

type Section = "plan" | "subagents" | "jobs";

export function TopCapsule() {
	const { t } = useT();
	const settings = useSettings((s) => s.settings);
	const loadSettings = useSettings((s) => s.load);
	const selectedSessionId = useUi((s) => s.selectedSessionId);

	const { parentFile, subagents, rows } = useSessionSubagents(selectedSessionId);
	const phases = useSessionPlan();
	const { jobs, stop } = useSessionJobs();
	const plan = useMemo(() => planProgress(phases), [phases]);
	const [section, setSection] = useState<Section | null>(null);
	const [sheetId, setSheetId] = useState<string | null>(null);
	const [open, setOpen] = useState(false);
	const [showAll, setShowAll] = useState(false);
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
	const [hover, setHover] = useState<{ id: string; el: Element } | null>(null);
	const anchorRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const seenRef = useRef<Set<string>>(new Set());
	const lastSheetRowRef = useRef<AgentRow | undefined>(undefined);

	useEffect(() => {
		void loadSettings();
	}, [loadSettings]);

	// Fresh session: collapse everything and forget which subagents were seen.
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the session id on purpose
	useEffect(() => {
		setOpen(false);
		setSection(null);
		setSheetId(null);
		setShowAll(false);
		setHover(null);
		seenRef.current = new Set();
		lastSheetRowRef.current = undefined;
		setCollapsed(new Set());
	}, [selectedSessionId]);

	// A new unfinished subagent re-expands the panel.
	useEffect(() => {
		if (shouldAutoExpand(seenRef.current, subagents)) setOpen(true);
		for (const id of Object.keys(subagents)) seenRef.current.add(id);
	}, [subagents]);

	const counts = subagentCounts(subagents);
	const total = counts.running + counts.queued + counts.done + counts.failed;
	const tabs: Section[] = [];
	if (plan.total) tabs.push("plan");
	if (total) tabs.push("subagents");
	if (jobs.length) tabs.push("jobs");
	const active = section && tabs.includes(section) ? section : tabs[0];
	// Keep the visible section when another data source arrives later.
	useEffect(() => {
		if (open && active) setSection(active);
	}, [open, active]);

	const now = useVisibleSecond(open && counts.running > 0);

	const tree = useMemo(() => buildSubagentTree(subagents, rows), [subagents, rows]);
	const stats = useMemo(() => descendantStats(tree), [tree]);
	// Collapsed parents hide their descendants before the row cap is applied,
	// so hidden rows never count toward the "还有 N 个" overflow.
	const visibleTree = useMemo(() => collapseTree(tree, collapsed), [tree, collapsed]);
	const capped = useMemo(
		() => (showAll ? { roots: visibleTree, hidden: 0, hiddenAllDone: true } : capTree(visibleTree, MAX_VISIBLE_ROWS)),
		[visibleTree, showAll],
	);
	const visibleIds = useMemo(() => flattenTree(capped.roots).map((n) => n.id), [capped]);
	const toggleCollapsed = (id: string) =>
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	const parentName = useMemo(() => {
		const m: Record<string, string> = {};
		for (const n of flattenTree(tree)) {
			for (const c of n.children) m[c.id] = n.id;
		}
		return m;
	}, [tree, subagents]);

	// ↑ / ↓ move the open detail between rows, in the order the tree shows them.
	useEffect(() => {
		if (!open || !sheetId) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
			const t = e.target as Node | null;
			if (t !== document.body && !(t && panelRef.current?.contains(t))) return;
			const i = visibleIds.indexOf(sheetId);
			if (i < 0) return;
			const next = visibleIds[i + (e.key === "ArrowDown" ? 1 : -1)];
			if (!next) return;
			e.preventDefault();
			setSheetId(next);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [open, sheetId, visibleIds]);
	// Escape / outside click collapses the panel (not while a detail sheet is open).
	useEffect(() => {
		if (!open || sheetId) return;
		const onDown = (e: MouseEvent) => {
			const t = e.target as Node;
			if (anchorRef.current?.contains(t)) return;
			if (t instanceof Element && t.closest('[data-layer]')) return;
			setOpen(false);
		};
		// Bubble phase: surfaces that own Esc (ask panel, approval card,
		// composer menus) claim it first; only act on unclaimed Esc pressed
		// from the panel itself or from nowhere in particular.
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || isEscapeClaimed(e)) return;
			if (document.querySelector('[data-layer="lightbox"], [data-layer="modal"], [aria-modal="true"]')) return;
			const active = document.activeElement;
			if (
				active &&
				active !== document.body &&
				!anchorRef.current?.contains(active)
			) {
				return;
			}
			claimEscape(e);
			setOpen(false);
		};
		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown, true);
			document.removeEventListener("keydown", onKey);
		};
	}, [open, sheetId]);

	if (settings && !settings.capsuleVisible) {
		return null;
	}
	if (!active) {
		return null;
	}
	const summary = { ...counts };
	let observing = 0;
	for (const job of jobs) {
		if (job.observeOnly && job.status === "running") observing++;
		else if (job.status === "running") summary.running++;
		else if (job.status === "failed") summary.failed++;
		else summary.done++;
	}
	const labels = { plan: t("subagents.plan"), subagents: t("subagents.subagents"), jobs: t("subagents.jobs") };
	const values = { plan: `${plan.done}/${plan.total}`, subagents: total, jobs: jobs.length };
	const busy = summary.running + summary.queued > 0;

	const modelOf = (id: string) =>
		formatShortModel(rows[id]?.model ?? subagents[id]?.progress?.resolvedModel);
	const modelSet = new Set(Object.keys(subagents).map(modelOf).filter(Boolean));
	const sharedModel = modelSet.size === 1 ? [...modelSet][0] : "";
	const perRowModel = modelSet.size > 1;
	const ctx: RowCtx = {
		stats,
		collapsed,
		onToggle: toggleCollapsed,
		subagents,
		rows,
		selectedId: sheetId,
		now,
		onOpen: (id) => setSheetId(id),
		onHover: (id, el) => setHover(id && el ? { id, el } : null),
		perRowModel,
	};
	const hoverInfo = hover ? subagents[hover.id] : undefined;
	const hoverState = hover ? flattenTree(tree).find((n) => n.id === hover.id)?.state : undefined;
	const activeSheetRow = sheetId ? rows[sheetId] : undefined;
	if (activeSheetRow) lastSheetRowRef.current = activeSheetRow;
	const sheetRow = activeSheetRow ?? lastSheetRowRef.current;
	return (
		<div ref={anchorRef} style={{ zIndex: Z_LOCAL.chrome }} className="pointer-events-none absolute right-4 top-3 flex max-w-[calc(100%-2rem)] justify-end">
			{!open && (
				<button
					type="button"
					onClick={() => setOpen(true)}
					aria-expanded={false}
					style={{ "--glass-radius": "999px" } as CSSProperties}
					className="liquid-glass press-scale pointer-events-auto relative inline-flex min-h-8 max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 py-1 pl-2.5 pr-2 text-[12px] text-[var(--text)]"
					title={t("subagents.expandPanelTitle")}
				>
					{plan.total > 0 && <span className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
						<svg width="14" height="14" viewBox="0 0 16 16" fill="none" strokeWidth="2" aria-hidden="true">
							<circle cx="8" cy="8" r="6" stroke="var(--border)" />
							<circle cx="8" cy="8" r="6" pathLength="1" strokeDasharray={`${plan.done / plan.total} 1`} transform="rotate(-90 8 8)" stroke="var(--accent)" />
						</svg>
						{labels.plan} {values.plan}
					</span>}
					{tabs.length === 1 && !plan.total && <span className="whitespace-nowrap font-medium">{labels[active]}</span>}
					{(busy || summary.failed > 0 || (!plan.total && summary.done > 0)) && (
						<SummaryBadge counts={summary} showProgress={!plan.total} />
					)}
					{observing > 0 && !busy && <span className="whitespace-nowrap">{t("subagents.observing", { count: observing })}</span>}
					<ChevronDown className="-ml-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-60)]" />
				</button>
			)}
			{open && (
				<div
					role="region"
					aria-label={t("subagents.panelAria")}
					className="liquid-glass pointer-events-auto w-[326px] max-w-full p-2 text-[12px] text-[var(--text)]"
				>
					<div ref={panelRef} className="outline-none">
					<div className="flex items-center gap-1 border-b border-[var(--border-divider)] pb-1">
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1">
							{tabs.length === 1 ? <>
								<span className="px-1 font-semibold">{labels[active]}</span>
								{active === "subagents" ? <SummaryBadge counts={counts} /> : <span className="tabular-nums">{values[active]}</span>}
							</> : tabs.map((tab) => (
								<button key={tab} type="button" aria-pressed={tab === active}
									onClick={() => { setSection(tab); setHover(null); }}
									className={clsx("whitespace-nowrap border-b-2 px-1 py-1 hover:text-[var(--text)]", tab === active
										? "border-[var(--accent)] font-semibold" : "border-transparent text-[var(--text-60)]")}>
									{labels[tab]} <span className="text-[11px] font-normal tabular-nums">{values[tab]}</span>
								</button>
							))}
							{(tabs.length > 1 || active === "jobs") && <FailureBadge count={summary.failed} />}
						</div>
						<button
							type="button"
							onClick={() => setOpen(false)}
							className="press-scale grid h-[22px] w-[22px] place-items-center rounded-full text-[var(--text-60)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
							title={t("subagents.collapseToCapsuleTitle")}
							aria-label={t("subagents.collapsePanelAria")}
						>
							<ChevronUp className="h-3.5 w-3.5" />
						</button>
					</div>
					<div key={active} className="max-h-[min(35vh,208px)] overflow-y-auto overscroll-contain pt-1" data-subagent-scroll>
					{active === "plan" ? <PlanList phases={phases} /> : active === "jobs" ? (
						<JobList jobs={jobs} stop={stop} />
					) : <>
					{sharedModel && (
						<div className="pb-1 pl-[27px] text-[11px] text-[var(--text-40)]" title={t("subagents.sharedModelTitle")}>
							{t("subagents.allUseModel", { model: sharedModel })}
						</div>
					)}

						<ul className="sa-tree sa-tree-root">
							<TreeRows nodes={capped.roots} ctx={ctx} />
						</ul>
					{(capped.hidden > 0 || (showAll && flattenTree(visibleTree).length > MAX_VISIBLE_ROWS)) && (
						<button
							type="button"
							onClick={() => setShowAll(!showAll)}
							className="mt-1 ml-[15px] flex h-[26px] w-[calc(100%-15px)] items-center gap-1 rounded-[10px] px-2 text-left text-[12px] text-[var(--text-60)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
						>
							{showAll ? t("subagents.collapseExtraRows") : moreLabel(capped.hidden, capped.hiddenAllDone)}
							<ChevronDown className={clsx("h-3 w-3 transition-transform duration-150 ease-[var(--ease-out)]", showAll && "rotate-180")} />
						</button>
					)}
					</>}
					</div>
					</div>
				</div>
			)}

			{hover && hoverInfo && hoverState && open && active === "subagents" && (
				<SubagentHoverCard
					id={hover.id}
					info={hoverInfo}
					row={rows[hover.id]}
					state={hoverState}
					elapsed={elapsedMs(hoverInfo, rows[hover.id], hoverState, now)}
					parentName={parentName[hover.id]}
					anchor={hover.el}
				/>
			)}

			{sheetRow && (
				<SubagentSheet
					open={Boolean(activeSheetRow)}
					parentFile={parentFile}
					row={sheetRow}
					onClose={() => setSheetId(null)}
					onPrev={visibleIds.indexOf(sheetRow.id) > 0 ? () => setSheetId(visibleIds[visibleIds.indexOf(sheetRow.id) - 1]) : undefined}
					onNext={
						visibleIds.indexOf(sheetRow.id) >= 0 && visibleIds.indexOf(sheetRow.id) < visibleIds.length - 1
							? () => setSheetId(visibleIds[visibleIds.indexOf(sheetRow.id) + 1])
							: undefined
					}
				/>
			)}
		</div>
	);
}
