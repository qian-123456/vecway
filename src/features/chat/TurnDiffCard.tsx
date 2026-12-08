/** [B] Codex-style Turn Diff summary card rendered directly below an assistant
 * turn's final reply whenever files were added, modified, or deleted. */

import clsx from "clsx";
import { ChevronRight, ExternalLink, FileDiff } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { DiffFileStat, ToolResultInfo, TurnCheckpoint } from "../../lib/contracts";
import { errMsg } from "../../lib/dialogs";
import { useHomeDir } from "../../lib/hooks";
import { getToolDetail, gitDiff, gitDiffStats } from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { openFileLink } from "../../stores/filePreview";
import { useT } from "../../stores/language";
import { diffCounts, DiffView, parseDiff } from "./DiffView";
import type { StepShape } from "./ExecutionDisclosure";
import {
	collectTurnDiffSummary,
	normalizeTurnFilePath,
	isLocalFilePath,
	splitToolDiffByFile,
	synthesizeAddedFileDiff,
	type TurnDiffStatus,
} from "./turnDiffs";

const STATUS_CHIP_STYLE: Record<TurnDiffStatus, string> = {
	A: "bg-[color-mix(in_oklab,var(--status-success)_14%,transparent)] text-[var(--status-success)]",
	M: "bg-[color-mix(in_oklab,var(--status-warning)_14%,transparent)] text-[var(--status-warning)]",
	D: "bg-[color-mix(in_oklab,var(--status-error)_14%,transparent)] text-[var(--status-error)]",
};

const turnDiffStatsCache = new Map<string, Record<string, DiffFileStat>>();

export function clearTurnDiffStatsCacheForTest(): void {
	turnDiffStatsCache.clear();
}

interface FetchedFileDiff {
	loading: boolean;
	diff: string | null;
	error: string | null;
	adds: number;
	dels: number;
	hasCounts: boolean;
	sourceKey: string;
}

export const TurnDiffCard = memo(function TurnDiffCard({
	sessionId,
	steps,
	toolResultsByCallId,
	liveTools,
	turnCheckpoint,
	sessionCwd = "",
}: {
	sessionId: string;
	steps: readonly StepShape[];
	toolResultsByCallId?: ReadonlyMap<string, ToolResultInfo>;
	liveTools?: Readonly<Record<string, { status?: string; details?: unknown; diffAdds?: number; diffDels?: number }>>;
	turnCheckpoint?: TurnCheckpoint;
	sessionCwd?: string;
	isLatestTurn?: boolean;
}) {
	const { t } = useT();
	const home = useHomeDir();
	const summary = useMemo(
		() =>
			collectTurnDiffSummary({
				steps,
				toolResultsByCallId,
				liveTools,
				turnCheckpoint,
				cwd: sessionCwd,
			}),
		[steps, toolResultsByCallId, liveTools, turnCheckpoint, sessionCwd],
	);

	const [open, setOpen] = useState(false);
	const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
	const [fetchedByPath, setFetchedByPath] = useState<Record<string, FetchedFileDiff>>({});

	const statsSource = sessionCwd && turnCheckpoint?.restorable && turnCheckpoint.before && turnCheckpoint.after
		? { sha: turnCheckpoint.after, baseSha: turnCheckpoint.before }
		: sessionCwd && turnCheckpoint?.commits?.[0]
			? { sha: turnCheckpoint.commits[0], baseSha: undefined }
			: null;
	const sha = statsSource?.sha;
	const baseSha = statsSource?.baseSha;
	const statsKey = sha ? `${sessionCwd}:${baseSha ?? ""}:${sha}` : `${sessionId}:${summary.files.flatMap((file) => file.toolCallIds ?? []).join(":")}`;
	const [statsState, setStatsState] = useState<{
		key: string;
		byPath?: Record<string, DiffFileStat>;
	}>({ key: "" });
	const statsByPath = turnDiffStatsCache.get(statsKey) ?? (statsState.key === statsKey ? statsState.byPath : undefined);
	const statsLoading = Boolean(sha && !statsByPath && statsState.key !== statsKey);

	useEffect(() => {
		if (!sha || turnDiffStatsCache.has(statsKey)) return;
		let cancelled = false;
		void gitDiffStats(sessionCwd, sha, baseSha)
			.then((stats) => {
				const byPath: Record<string, DiffFileStat> = Object.create(null);
				for (const stat of stats) {
					if (isLocalFilePath(stat.path)) byPath[normalizeTurnFilePath(stat.path, sessionCwd)] = stat;
				}
				if (turnDiffStatsCache.size >= 64) {
					const oldestKey = turnDiffStatsCache.keys().next().value;
					if (oldestKey !== undefined) turnDiffStatsCache.delete(oldestKey);
				}
				turnDiffStatsCache.set(statsKey, byPath);
				if (!cancelled) setStatsState({ key: statsKey, byPath });
			})
			.catch(() => {
				if (!cancelled) setStatsState({ key: statsKey });
			});
		return () => { cancelled = true; };
	}, [statsKey, sessionCwd, sha, baseSha]);

	const mergedFiles = summary.files.map((f) => {
		const fetched = fetchedByPath[f.path]?.sourceKey === statsKey ? fetchedByPath[f.path] : undefined;
		const stat = statsByPath?.[f.path];
		const fromAuthoritativeGit = stat !== undefined;
		return {
			...f,
			diff: statsSource ? fetched?.diff ?? null : f.diff ?? fetched?.diff ?? null,
			adds: stat ? stat.added : fetched?.hasCounts ? fetched.adds : f.adds,
			dels: stat ? stat.deleted : fetched?.hasCounts ? fetched.dels : f.dels,
			binary: stat?.binary ?? f.binary,
			hasCounts: stat ? !stat.binary : fetched?.hasCounts || f.hasCounts,
			fromAuthoritativeGit,
			loading: fetched?.loading ?? false,
			error: fetched?.error ?? null,
		};
	});

	let totalAdds = 0;
	let totalDels = 0;
	const allCountsKnown = mergedFiles.every((f) => f.binary || f.hasCounts);
	const hasTextFiles = mergedFiles.some((f) => !f.binary);
	for (const f of mergedFiles) {
		if (!f.binary && f.hasCounts) {
			totalAdds += f.adds;
			totalDels += f.dels;
		}
	}

	const loadSingleFileDiff = useCallback((path: string) => {
		if (statsByPath?.[path]?.binary) return;
		const file = summary.files.find((entry) => entry.path === path);
		if (!sha && (file?.diff || !file?.toolCallIds?.length)) return;
		const cur = fetchedByPath[path];
		if (cur?.sourceKey === statsKey) return;
		setFetchedByPath((prev) => ({
			...prev,
			[path]: {
				loading: true,
				sourceKey: statsKey,
				diff: null,
				error: null,
				adds: 0,
				dels: 0,
				hasCounts: false,
			},
		}));
		const patch = sha ? gitDiff(sessionCwd, path, sha) : Promise.all(file!.toolCallIds!.map(async (id) => {
			const detail = await getToolDetail(sessionId, id);
			const details = detail.details as { diff?: string } | null | undefined;
			if (details?.diff) {
				return splitToolDiffByFile(details.diff, [file!.openPath])
					.filter((section) => normalizeTurnFilePath(section.rawPath, sessionCwd) === path)
					.map((section) => section.diff).join("\n");
			}
			const args = detail.args as { content?: string } | null | undefined;
			return ["write", "write_file"].includes(detail.toolName) && typeof args?.content === "string" ? synthesizeAddedFileDiff(args.content) : "";
		})).then((parts) => parts.filter(Boolean).join("\n"));
		void patch
			.then((patch) => {
				const trimmed = patch.trim() ? patch : null;
				const counts = trimmed ? diffCounts(parseDiff(trimmed)) : { adds: 0, dels: 0 };
				setFetchedByPath((prev) => ({
					...prev,
					[path]: {
						sourceKey: statsKey,
						loading: false,
						diff: trimmed,
						error: null,
						adds: counts.adds,
						dels: counts.dels,
						hasCounts: trimmed !== null,
					},
				}));
			})
			.catch((e) => {
				setFetchedByPath((prev) => ({
					...prev,
					[path]: {
						sourceKey: statsKey,
						loading: false,
						diff: null,
						error: errMsg(e),
						adds: 0,
						dels: 0,
						hasCounts: false,
					},
				}));
			});
	}, [sha, statsKey, statsByPath, fetchedByPath, sessionCwd, sessionId, summary.files]);

	// Wait for binary metadata before requesting patches, including rows opened while stats load.
	useEffect(() => {
		if (statsLoading) return;
		for (const path of expandedPaths) loadSingleFileDiff(path);
	}, [expandedPaths, statsLoading, loadSingleFileDiff]);

	if (summary.files.length === 0) return null;

	const toggleCard = () => {
		const nextOpen = !open;
		setOpen(nextOpen);
		if (nextOpen && mergedFiles.length === 1 && expandedPaths.size === 0) {
			const only = mergedFiles[0];
			setExpandedPaths(new Set([only.path]));
		}
	};

	const toggleFile = (path: string) => {
		setExpandedPaths((prev) => {
			const next = new Set(prev);
			if (next.has(path)) {
				next.delete(path);
			} else {
				next.add(path);
			}
			return next;
		});
	};

	const allExpanded =
		mergedFiles.length > 0 && mergedFiles.every((f) => expandedPaths.has(f.path));

	const toggleExpandAll = () => {
		if (allExpanded) {
			setExpandedPaths(new Set());
			return;
		}
		const next = new Set<string>();
		for (const f of mergedFiles) {
			next.add(f.path);
		}
		setExpandedPaths(next);
	};

	const statusTitle = (st: TurnDiffStatus): string =>
		st === "A"
			? t("chat.turnDiff.statusAdded")
			: st === "D"
				? t("chat.turnDiff.statusDeleted")
				: t("chat.turnDiff.statusModified");

	const headerCountLabel =
		mergedFiles.length === 1
			? t("chat.turnDiff.oneFileChanged")
			: t("chat.turnDiff.filesChanged", { count: mergedFiles.length });

	return (
		<div
			data-turn-diff-card=""
			className={clsx(
				"mt-2 w-full overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--bg-panel)] transition-opacity",
				summary.undone && "opacity-65",
			)}
		>
			{/* Summary header row */}
			<div className="flex items-center justify-between gap-2 px-3 py-2">
				<button
					type="button"
					onClick={toggleCard}
					aria-expanded={open}
					title={open ? t("chat.turnDiff.collapseCard") : t("chat.turnDiff.expandCard")}
					className="flex min-w-0 flex-1 items-center gap-2 rounded text-left transition-colors hover:text-[var(--text)]"
				>
					<FileDiff size={14} className="shrink-0 text-[var(--text-40)]" aria-hidden />
					<span className="whitespace-nowrap text-[12px] font-medium text-[var(--text)]">
						{headerCountLabel}
					</span>
					{!statsLoading && allCountsKnown && hasTextFiles && (
						<span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap font-mono text-[12px] font-medium tabular-nums">
							<span className="text-[var(--status-success)]">+{totalAdds}</span>
							<span className="text-[var(--status-error)]">−{totalDels}</span>
						</span>
					)}
					{summary.undone && (
						<span
							className="shrink-0 whitespace-nowrap rounded-full border border-[var(--line)] px-2 py-0.5 text-[10px] text-[var(--text-40)]"
							title={t("chat.undo.undoneTitle")}
						>
							{t("chat.undo.undoneBadge")}
						</span>
					)}
					<ChevronRight
						size={14}
						aria-hidden
						className={clsx(
							"ml-auto shrink-0 text-[var(--text-40)] transition-transform duration-150",
							open && "rotate-90",
						)}
					/>
				</button>

				{open && mergedFiles.length > 1 && (
					<button
						type="button"
						onClick={toggleExpandAll}
						className="shrink-0 whitespace-nowrap rounded-full border border-[var(--line)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-60)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
					>
						{allExpanded ? t("chat.turnDiff.collapseAll") : t("chat.turnDiff.expandAll")}
					</button>
				)}
			</div>

			{/* Non-exclusive per-file diff rows */}
			{open && (
				<div
					role="region"
					aria-label={headerCountLabel}
					tabIndex={0}
					className="max-h-[min(40vh,320px)] overflow-y-auto divide-y divide-[var(--line)] border-t border-[var(--line)] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
				>
					{mergedFiles.map((f) => {
						const fileOpen = expandedPaths.has(f.path);
						const canOpenInEditor = isLocalFilePath(f.openPath) && f.status !== "D";
						return (
							<div key={f.path} className="flex flex-col">
								<div className="flex items-center justify-between gap-2 px-3 py-1.5 transition-colors hover:bg-[var(--ghost-hover)]">
									<button
										type="button"
										onClick={() => toggleFile(f.path)}
										aria-expanded={fileOpen}
										className="flex min-w-0 flex-1 items-center gap-2 text-left"
									>
										<ChevronRight
											size={12}
											aria-hidden
											className={clsx(
												"shrink-0 text-[var(--text-40)] transition-transform duration-150",
												fileOpen && "rotate-90",
											)}
										/>
										<span
											className={clsx(
												"shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none",
												STATUS_CHIP_STYLE[f.status],
											)}
											title={statusTitle(f.status)}
										>
											{f.status}
										</span>
										<span
											title={f.path}
											className="min-w-0 flex-1 [overflow-wrap:anywhere] font-mono text-[12px] leading-5 text-[var(--text)]"
										>
											{f.path}
										</span>
										{f.binary ? (
											<span className="whitespace-nowrap font-mono text-[11px] text-[var(--text-40)]">
												{t("chat.turnDiff.binary")}
											</span>
										) : f.hasCounts && (
											<span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap font-mono text-[11px] tabular-nums">
												<span className="text-[var(--status-success)]">+{f.adds}</span>
												<span className="text-[var(--status-error)]">−{f.dels}</span>
											</span>
										)}
									</button>

									{canOpenInEditor && (
										<button
											type="button"
											onClick={async () => {
												try {
													await openFileLink(f.openPath, {
														cwd: sessionCwd || null,
														home,
													});
												} catch (e) {
													toast.error(t("chat.openFileFailed", { error: errMsg(e) }));
												}
											}}
											className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-transparent text-[var(--text-40)] transition-colors hover:border-[var(--line)] hover:bg-[var(--bg-panel)] hover:text-[var(--text)]"
											title={t("chat.turnDiff.openFile")}
											aria-label={t("chat.turnDiff.openFile")}
										>
											<ExternalLink size={12} />
										</button>
									)}
								</div>

								{fileOpen && (
									<div className="border-t border-[var(--line)] bg-[var(--well-bg)]/50 px-3 py-2.5">
										{f.binary ? (
											<p className="text-[12px] text-[var(--text-40)]">{t("chat.turnDiff.noInlineDiff")}</p>
										) : f.diff !== null && f.diff.trim().length > 0 ? (
											<DiffView diff={f.diff} file={f.path} sessionId={sessionId} />
										) : f.loading ? (
											<p className="text-[12px] text-[var(--text-40)]">
												{t("chat.loadingShort")}
											</p>
										) : f.error ? (
											<p className="whitespace-pre-wrap break-words text-[12px] text-[var(--status-error)]">
												{f.error}
											</p>
										) : (
											<p className="text-[12px] text-[var(--text-40)]">
												{t("chat.turnDiff.noInlineDiff")}
											</p>
										)}
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
});
