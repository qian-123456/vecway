import { Check, CornerDownLeft, Download, MessageCircle, MoreHorizontal, RotateCcw, Trash2, Undo2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FloatingLayer } from "../../components/FloatingLayer";
import type { IdeaPhase } from "./ideasLogic";
import { useT } from "../../stores/language";
import { PILL_ACCENT, PILL_DANGER, PILL_OUTLINE, PILL_SUCCESS } from "./ideaStyles";

const MENU_ITEM_BTN =
	"flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text)] transition-colors hover:bg-[var(--bg-hover)] whitespace-nowrap";

export interface SelectionDockProps {
	phase: IdeaPhase;
	count: number;
	allSelected: boolean;
	canFill: boolean;
	fillTitle: string;
	opening: boolean;
	onToggleAll: () => void;
	onClear: () => void;
	onDelete: () => void;
	onReopen: () => void;
	onDone: () => void;
	onFill: () => void;
	onOpenInNewSession: () => void;
	onExport: () => void;
	onRestore: () => void;
	onPurge: () => void;
}

/** Single-row floating dock at the panel bottom while ≥1 idea is checked; secondary actions live in `⋯`. */
export function SelectionDock(p: SelectionDockProps) {
	const { t } = useT();
	const [menuOpen, setMenuOpen] = useState(false);
	const moreBtnRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		setMenuOpen(false);
	}, [p.phase]);

	const isTrash = p.phase === "trash";
	const isPending = p.phase === "pending";
	const isReview = p.phase === "review";
	const showDirectExport = p.phase === "running" || p.phase === "finished";

	return (
		<div className="mt-2 flex min-w-0 shrink-0 flex-nowrap items-center justify-between gap-1.5 rounded-2xl border border-[var(--border-divider)] bg-[var(--bg-panel)] px-2 py-1.5 shadow-lg">
			<div className="flex min-w-0 items-center gap-1">
				<button
					type="button"
					onClick={p.onClear}
					className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
					title={t("backlog.exitSelectionTitle")}
					aria-label={t("backlog.exitSelectionAriaLabel")}
				>
					<X className="h-3.5 w-3.5" />
				</button>
				<span className="whitespace-nowrap text-[11px] font-medium tabular-nums text-[var(--text)]">
					{t("backlog.selectedCount", { count: p.count })}
				</span>
				<button
					type="button"
					onClick={p.onToggleAll}
					className="whitespace-nowrap rounded-md px-1 py-0.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--bg-hover)]"
					title={p.allSelected ? t("backlog.deselectAll") : t("backlog.selectAll")}
				>
					{p.allSelected ? t("backlog.deselectShort") : t("backlog.selectAll")}
				</button>
			</div>

			<div className="flex shrink-0 flex-nowrap items-center gap-1">
				{isTrash ? (
					<>
						<button type="button" onClick={p.onRestore} className={`${PILL_OUTLINE} whitespace-nowrap`}>
							<Undo2 className="h-3 w-3" />
							{t("backlog.restore")}
						</button>
						<button type="button" onClick={p.onPurge} className={`${PILL_DANGER} whitespace-nowrap`}>
							<Trash2 className="h-3 w-3" />
							{t("backlog.purge")}
						</button>
					</>
				) : (
					<>
						{isPending && (
							<>
								<button
									type="button"
									disabled={!p.canFill}
									onClick={p.onFill}
									className={`${PILL_OUTLINE} whitespace-nowrap`}
									title={p.fillTitle}
								>
									<CornerDownLeft className="h-3 w-3" />
									{t("backlog.fillCurrent")}
								</button>
								<button
									type="button"
									disabled={p.opening}
									onClick={p.onOpenInNewSession}
									className={`${PILL_ACCENT} whitespace-nowrap`}
									title={t("backlog.openInNewSessionTooltip")}
								>
									<MessageCircle className="h-3 w-3" />
									{t("backlog.openInNewSession")}
								</button>
							</>
						)}
						{isReview && (
							<button type="button" onClick={p.onDone} className={`${PILL_SUCCESS} whitespace-nowrap`}>
								<Check className="h-3 w-3" />
								{t("common.finish")}
							</button>
						)}
						{showDirectExport && (
							<button type="button" onClick={p.onExport} className={`${PILL_ACCENT} whitespace-nowrap`}>
								<Download className="h-3 w-3" />
								{t("backlog.exportShort")}
							</button>
						)}
						<button
							ref={moreBtnRef}
							type="button"
							onClick={() => setMenuOpen((v) => !v)}
							className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)] ${
								menuOpen ? "bg-[var(--bg-hover)] text-[var(--text)]" : ""
							}`}
							title={t("backlog.moreBatchActions")}
							aria-label={t("backlog.moreBatchActions")}
							aria-haspopup="menu"
							aria-expanded={menuOpen}
						>
							<MoreHorizontal className="h-3.5 w-3.5" />
						</button>
						<FloatingLayer
							open={menuOpen}
							anchor={menuOpen ? moreBtnRef.current : null}
							placement="top-end"
							offset={6}
							layer="menu"
							role="menu"
							aria-label={t("backlog.moreBatchActions")}
							onDismiss={() => setMenuOpen(false)}
							ignoreRefs={[moreBtnRef]}
							className="min-w-[164px] rounded-xl p-1 shadow-apple-modal hairline"
						>
							<div className="flex flex-col gap-0.5">
								{!showDirectExport && (
									<button
										type="button"
										role="menuitem"
										onClick={() => {
											setMenuOpen(false);
											p.onExport();
										}}
										className={MENU_ITEM_BTN}
									>
										<Download className="h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" />
										{t("backlog.exportMarkdown")}
									</button>
								)}
								{isPending && (
									<button
										type="button"
										role="menuitem"
										onClick={() => {
											setMenuOpen(false);
											p.onDone();
										}}
										className={MENU_ITEM_BTN}
									>
										<Check className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />
										{t("backlog.markDone")}
									</button>
								)}
								{(isReview || p.phase === "finished") && (
									<button
										type="button"
										role="menuitem"
										onClick={() => {
											setMenuOpen(false);
											p.onReopen();
										}}
										className={MENU_ITEM_BTN}
									>
										<RotateCcw className="h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" />
										{t("backlog.putBackToPending")}
									</button>
								)}
								{(!showDirectExport || isPending || isReview || p.phase === "finished") && (
									<div className="my-1 border-t border-[var(--border-divider)]" />
								)}
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										setMenuOpen(false);
										p.onDelete();
									}}
									className={`${MENU_ITEM_BTN} text-[var(--status-error)]`}
								>
									<Trash2 className="h-3.5 w-3.5 shrink-0" />
									{t("backlog.moveToTrash")}
								</button>
							</div>
						</FloatingLayer>
					</>
				)}
			</div>
		</div>
	);
}
