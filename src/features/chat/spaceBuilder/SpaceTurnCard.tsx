/**
 * Compact inline reference card rendered inside an assistant turn whenever
 * that turn called `vecway_space` (`action: "propose"`). Mirrors AutomationTurnCard:
 * keeps the chat stream clean while linking directly to the full editable card
 * in the right-hand "空间草案" panel.
 */
import clsx from "clsx";
import { ArrowUpRight, Check, Sparkles, X } from "lucide-react";
import { useMemo } from "react";
import type { ToolResultInfo } from "../../../lib/contracts";
import { useT } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { resolveSpaceIcon } from "../../sessions/modes";
import type { TurnStep } from "../turnGrouping";
import {
	SPACE_TOOL_NAME,
	type SpaceDraftStatus,
} from "./spaceBuilderStatus";
import { useSpaceBuilder } from "./spaceBuilderStore";
import { openSpaceDraftsPanel } from "./spaceDraftFocus";

export interface TurnProposedSpaceDraftRef {
	key: string;
	draftId: string | null;
	spaceId: string | null;
	name: string;
	icon: string;
	hasProjects: boolean;
}

function parseArgs(raw: unknown): Record<string, unknown> | null {
	if (!raw) return null;
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	if (typeof raw === "object" && !Array.isArray(raw)) {
		return raw as Record<string, unknown>;
	}
	return null;
}

function extractDraftIdFromResult(result: ToolResultInfo | undefined): string | null {
	if (!result) return null;
	if (result.details && typeof result.details === "object" && !Array.isArray(result.details)) {
		const rawId = (result.details as Record<string, unknown>).draftId;
		if (typeof rawId === "string" && rawId.trim()) return rawId.trim();
	}
	const text = result.text ?? "";
	const match = text.match(/Staged Space Draft Card \(([^)]+)\)/);
	return match?.[1]?.trim() || null;
}

/** Extract unique `vecway_space` propose calls from a turn's intermediate steps. */
export function extractTurnProposedSpaceDrafts(
	steps: readonly TurnStep[],
	toolResultsByCallId?: Map<string, ToolResultInfo>,
): TurnProposedSpaceDraftRef[] {
	const list: TurnProposedSpaceDraftRef[] = [];
	const byKey = new Map<string, number>();

	for (const step of steps) {
		if (step.kind !== "tool" || step.call.name !== SPACE_TOOL_NAME) continue;
		const args = parseArgs(step.call.args);
		if (!args || args.action !== "propose") continue;
		const draft = parseArgs(args.draft);
		if (!draft) continue;

		const name =
			typeof draft.name === "string" && draft.name.trim()
				? draft.name.trim()
				: "Custom Space";
		const spaceId =
			typeof draft.id === "string" && draft.id.trim() ? draft.id.trim() : null;
		const icon =
			typeof draft.icon === "string" && draft.icon.trim()
				? draft.icon.trim().toLowerCase()
				: "sparkles";
		const hasProjects = typeof draft.hasProjects === "boolean" ? draft.hasProjects : true;
		const result = step.result ?? toolResultsByCallId?.get(step.call.id);
		const draftId = extractDraftIdFromResult(result);
		const dedupKey = spaceId ? `id:${spaceId}` : `name:${name.toLowerCase()}`;
		const entry: TurnProposedSpaceDraftRef = {
			key: draftId ?? dedupKey,
			draftId,
			spaceId,
			name,
			icon,
			hasProjects,
		};

		const existingIdx = byKey.get(dedupKey);
		if (existingIdx !== undefined) {
			list[existingIdx] = entry;
		} else {
			byKey.set(dedupKey, list.length);
			list.push(entry);
		}
	}

	return list;
}

function matchLiveSpaceDraft(
	ref: TurnProposedSpaceDraftRef,
	liveDrafts: readonly SpaceDraftStatus[],
): SpaceDraftStatus | undefined {
	if (ref.draftId) {
		const exact = liveDrafts.find((d) => d.draftId === ref.draftId);
		if (exact) return exact;
	}
	if (ref.spaceId) {
		const bySpace = liveDrafts.find((d) => d.draft.id === ref.spaceId);
		if (bySpace) return bySpace;
	}
	return liveDrafts.find(
		(d) => d.draft.name.trim().toLowerCase() === ref.name.trim().toLowerCase(),
	);
}

export function SpaceTurnCard({
	sessionId,
	steps,
	toolResultsByCallId,
}: {
	sessionId: string;
	steps: readonly TurnStep[];
	toolResultsByCallId?: Map<string, ToolResultInfo>;
}) {
	const { locale } = useT();
	const zh = locale === "zh-CN";
	const proposed = useMemo(
		() => extractTurnProposedSpaceDrafts(steps, toolResultsByCallId),
		[steps, toolResultsByCallId],
	);
	const liveDrafts = useSpaceBuilder((s) => s.sessions[sessionId]?.drafts);
	const panelAlreadyOpen = useUi(
		(s) => s.rightOpen && s.rightTab === "space" && s.selectedSessionId === sessionId,
	);

	if (proposed.length === 0) return null;

	const resolvedItems = proposed.map((ref) => ({
		ref,
		live: liveDrafts ? matchLiveSpaceDraft(ref, liveDrafts) : undefined,
	}));
	const pendingCount = resolvedItems.filter(
		(item) => (item.live?.status ?? "pending") === "pending",
	).length;
	const savedCount = resolvedItems.filter(
		(item) => item.live?.status === "saved",
	).length;
	const hasOpenableDraft =
		!liveDrafts ||
		liveDrafts.some((d) => d.status === "pending" || d.status === "saved");

	const firstOpenable =
		resolvedItems.find((i) => (i.live?.status ?? "pending") !== "dismissed") ??
		resolvedItems[0];

	return (
		<div
			data-space-turn-card=""
			className="my-2 rounded-xl border border-[var(--border-divider)] bg-[var(--bg-panel)] px-3 py-2.5 text-xs select-text"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					<span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap font-semibold text-[var(--text)]">
						<Sparkles size={12} className="shrink-0 text-violet-400" />
						<span>
							{proposed.length === 1
								? zh
									? "空间草案"
									: "Space Draft"
								: zh
									? `空间草案（${proposed.length} 个）`
									: `Space Drafts (${proposed.length})`}
						</span>
					</span>
					{pendingCount > 0 && (
						<span className="inline-flex shrink-0 whitespace-nowrap rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-300">
							{zh ? `${pendingCount} 待确认` : `${pendingCount} pending`}
						</span>
					)}
					{savedCount > 0 && (
						<span className="inline-flex shrink-0 whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
							{zh ? `${savedCount} 已创建` : `${savedCount} saved`}
						</span>
					)}
				</div>
				{hasOpenableDraft && (
					<button
						type="button"
						onClick={() =>
							openSpaceDraftsPanel(sessionId, {
								draftId: firstOpenable?.live?.draftId ?? firstOpenable?.ref.draftId,
								name: firstOpenable?.ref.name,
							})
						}
						className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-violet-500/35 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-300 transition-colors hover:bg-violet-500/20 select-none"
					>
						<span>
							{panelAlreadyOpen
								? zh
									? "定位草案"
									: "Focus Draft"
								: zh
									? "打开草案面板"
									: "Open Drafts"}
						</span>
						<ArrowUpRight size={11} className="shrink-0" />
					</button>
				)}
			</div>

			<div className="mt-2 space-y-1">
				{resolvedItems.map(({ ref, live }) => {
					const status = live?.status ?? "pending";
					const iconId = live?.draft.icon ?? ref.icon;
					const IconComp = resolveSpaceIcon(iconId);
					const hasProjects = live?.draft.hasProjects ?? ref.hasProjects;
					const clickable = status !== "dismissed" && hasOpenableDraft;
					return (
						<button
							key={ref.key}
							type="button"
							disabled={!clickable}
							onClick={() => {
								if (!clickable) return;
								openSpaceDraftsPanel(sessionId, {
									draftId: live?.draftId ?? ref.draftId,
									name: ref.name,
								});
							}}
							className={clsx(
								"flex w-full items-center justify-between gap-2 rounded-lg border border-transparent px-2 py-1 text-left transition-colors",
								clickable
									? "cursor-pointer hover:border-[var(--border-divider)] hover:bg-[var(--bg-hover)]"
									: "cursor-default opacity-60",
							)}
						>
							<div className="flex min-w-0 items-center gap-2">
								<IconComp size={13} className="shrink-0 text-violet-400" />
								<span className="truncate font-medium text-[var(--text)]">
									{live?.draft.name ?? ref.name}
								</span>
								<span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
									{hasProjects
										? zh
											? "含项目"
											: "Projects"
										: zh
											? "无项目"
											: "No Projects"}
								</span>
							</div>
							<span
								className={clsx(
									"inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[10.5px] font-medium",
									status === "saved"
										? "text-emerald-400"
										: status === "dismissed"
											? "text-[var(--text-dim)]"
											: "text-violet-300",
								)}
							>
								{status === "saved" ? (
									<>
										<Check size={11} className="shrink-0" />
										<span>{zh ? "已创建" : "Saved"}</span>
									</>
								) : status === "dismissed" ? (
									<>
										<X size={11} className="shrink-0" />
										<span>{zh ? "已忽略" : "Dismissed"}</span>
									</>
								) : (
									<span>{zh ? "待确认" : "Pending"}</span>
								)}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
