/**
 * Right-panel "空间草案" tab: dedicated review & customization workspace for
 * space drafts proposed in the active conversation. Mirrors AutomationDraftsPanel.
 */
import { Loader2, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../../stores/language";
import { useLive } from "../../../stores/live";
import { useUi } from "../../../stores/ui";
import { SelectionToolbar } from "../SelectionToolbar";
import { SpaceDraftCard } from "./SpaceDraftCard";
import { useSpaceBuilder } from "./spaceBuilderStore";
import {
	clearLatestSpaceDraftFocus,
	subscribeSpaceDraftFocus,
} from "./spaceDraftFocus";

export function SpaceDraftsPanel() {
	const { locale } = useT();
	const zh = locale === "zh-CN";
	const sessionId = useUi((s) => s.selectedSessionId);
	const spaceState = useSpaceBuilder((s) =>
		sessionId ? s.sessions[sessionId] : undefined,
	);
	const streaming = useLive((s) =>
		sessionId ? s.sessions[sessionId]?.streaming === true : false,
	);

	const visibleDrafts = useMemo(
		() =>
			(spaceState?.drafts ?? []).filter(
				(d) => d.status === "pending" || d.status === "saved",
			),
		[spaceState?.drafts],
	);

	const pendingCount = useMemo(
		() => visibleDrafts.filter((d) => d.status === "pending").length,
		[visibleDrafts],
	);
	const savedCount = useMemo(
		() => visibleDrafts.filter((d) => d.status === "saved").length,
		[visibleDrafts],
	);

	const scrollRef = useRef<HTMLDivElement>(null);
	const cardRefs = useRef(new Map<string, HTMLDivElement>());
	const [highlightedId, setHighlightedId] = useState<string | null>(null);
	useEffect(() => {
		if (!sessionId) return;
		let clearTimer: number | undefined;
		const unsub = subscribeSpaceDraftFocus((req) => {
			if (req.sessionId !== sessionId) return;
			const target = visibleDrafts.find(
				(d) =>
					(req.draftId && d.draftId === req.draftId) ||
					(req.name && d.draft.name.trim() === req.name.trim()),
			);
			if (!target) return;
			clearLatestSpaceDraftFocus(req.nonce);
			const el = cardRefs.current.get(target.draftId);
			if (el) {
				el.scrollIntoView({ block: "nearest", behavior: "smooth" });
			}
			setHighlightedId(target.draftId);
			window.clearTimeout(clearTimer);
			clearTimer = window.setTimeout(() => {
				setHighlightedId((cur) => (cur === target.draftId ? null : cur));
			}, 1800);
		});
		return () => {
			unsub();
			window.clearTimeout(clearTimer);
		};
	}, [sessionId, visibleDrafts]);

	if (!sessionId || visibleDrafts.length === 0) {
		return (
			<div className="flex h-full flex-col items-center justify-center px-6 text-center">
				<div className="flex h-10 w-10 items-center justify-center rounded-2xl border border-[var(--border-divider)] bg-[var(--bg-panel)] text-violet-400">
					<Sparkles size={18} />
				</div>
				<p className="mt-3 text-[13px] font-medium text-[var(--text)]">
					{zh ? "暂无待确认的空间草案" : "No pending space drafts"}
				</p>
				<p className="mt-1.5 max-w-[260px] text-[12px] leading-relaxed text-[var(--text-dim)]">
					{zh
						? "输入 /space-builder 或从「设置 ▸ 空间」启动 AI 构造，AI 提出的空间方案会集中展示在这里。"
						: "Run /space-builder or start from Settings ▸ Spaces to review AI-proposed space drafts here."}
				</p>
			</div>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col">
			{/* Compact sticky header summarizing current space draft statuses */}
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-divider)] px-3.5 py-2">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] font-semibold text-[var(--text)]">
						<Sparkles size={13} className="shrink-0 text-violet-400" />
						<span>{zh ? "空间草案" : "Space Drafts"}</span>
					</span>
					{pendingCount > 0 && (
						<span className="inline-flex shrink-0 whitespace-nowrap rounded-full bg-violet-500/15 px-2 py-0.5 text-[10.5px] font-medium text-violet-300">
							{zh ? `${pendingCount} 待确认` : `${pendingCount} pending`}
						</span>
					)}
					{savedCount > 0 && (
						<span className="inline-flex shrink-0 whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-400">
							{zh ? `${savedCount} 已创建` : `${savedCount} saved`}
						</span>
					)}
				</div>
				{streaming && (
					<span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10.5px] font-medium text-sky-400">
						<Loader2 size={10} className="shrink-0 animate-spin" />
						<span>{zh ? "生成中" : "Drafting"}</span>
					</span>
				)}
			</div>

			{/* Full-height scrollable cards list with native text selection & annotation */}
			<div
				ref={scrollRef}
				data-space-drafts-scroll=""
				className="relative min-h-0 flex-1 space-y-2.5 overflow-y-auto overflow-x-clip px-3 py-3 select-text"
			>
				{visibleDrafts.map((draftStatus) => (
					<div
						key={draftStatus.draftId}
						ref={(el) => {
							if (el) cardRefs.current.set(draftStatus.draftId, el);
							else cardRefs.current.delete(draftStatus.draftId);
						}}
					>
						<SpaceDraftCard
							sessionId={sessionId}
							status={draftStatus}
							embedded
							highlighted={highlightedId === draftStatus.draftId}
						/>
					</div>
				))}
				<SelectionToolbar sessionId={sessionId} containerRef={scrollRef} compact />
			</div>
		</div>
	);
}
