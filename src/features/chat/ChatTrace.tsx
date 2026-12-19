/** [B] Chat trace gutter — ported from ZCode desktop's TurnNavigator:
 * one dash per real user query, vertically centered on the left edge of the
 * stream. The rail always renders as short stub dashes; it never expands
 * and never grows a glass capsule. Hovering or keyboard-focusing a dash
 * darkens it and grows it longer (ChatGPT-style, extending rightwards
 * inside the rail's fixed width) and opens a preview popover (user query +
 * its turn's assistant reply) immediately; click jumps to the query via
 * live store scrollToItem. The idle highlight follows the query closest
 * to the viewport top. */

import clsx from "clsx";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { TranscriptItem } from "../../lib/contracts";
import { isPartialHistoryWindow, useLive } from "../../stores/live";
import { collectChatTraceEntries, mergeChatTraceEntries, type ChatTraceEntry } from "./messageTrace";
import { tNow, useT } from "../../stores/language";

const EMPTY_ITEMS: TranscriptItem[] = [];
const ROW_PITCH_PX = 10;
const MIN_ENTRIES = 4;
const BAR_MIN_PX = 6;
const BAR_MAX_PX = 26;
// ChatGPT-style dock falloff: hovered bar is full length, neighbours ease off.
const NEIGHBOR_PROGRESS = [1, 0.7, 0.4, 0.2];
const TOOLTIP_CLOSE_DELAY_MS = 80;
const HOVER_OPEN_DELAY_MS = 220;

/** The user-query id a virtual row renders: `data-turn-id` when the row marks
 * itself, else the first `msg-<id>` anchor (on or inside it) that has a dash. */
export function traceIdOfRow(row: HTMLElement, dashIds: Set<string>): string | null {
	const marked = row.dataset.turnId;
	if (marked && dashIds.has(marked)) return marked;
	if (marked?.startsWith("turn-")) {
		const id = marked.slice(5);
		if (dashIds.has(id)) return id;
	}
	const anchors = row.id.startsWith("msg-") ? [row] : [];
	for (const node of [...anchors, ...row.querySelectorAll<HTMLElement>('[id^="msg-"]')]) {
		const id = node.id.slice(4);
		if (dashIds.has(id)) return id;
	}
	return null;
}

interface ChatTraceProps {
	sessionId: string;
	scrollRef: React.RefObject<HTMLDivElement | null>;
}

export function ChatTrace(props: ChatTraceProps) {
	return <ChatTraceRail key={props.sessionId} {...props} />;
}

function ChatTraceRail({ sessionId, scrollRef }: ChatTraceProps) {
	const { t, locale } = useT();
	const items = useLive((s) => s.sessions[sessionId]?.items ?? EMPTY_ITEMS);
	const history = useLive((s) => s.sessions[sessionId]?.historyWindow);
	const echoes = useLive((s) => s.sessions[sessionId]?.pendingUserEchoes ?? EMPTY_ITEMS);
	const streaming = useLive((s) => Boolean(s.sessions[sessionId]?.streaming));
	const partial = isPartialHistoryWindow(history);
	const stats = partial ? history?.statsItems : undefined;
	const indexing = partial && history?.statsPending;
	const entries = useMemo(() => {
		// The fast tail does not yet know the question ordinals. Never
		// number its own first question as the start of the conversation.
		if (indexing) return [];
		const current = collectChatTraceEntries(
			items, echoes, streaming ? tNow("chat.trace.thinkingOrReplying") : null,
		);
		if (!stats?.length) return current;
		let hiddenQuestions: Set<string> | undefined;
		for (const item of items) {
			if (item.kind === "user" && item.hidden) (hiddenQuestions ??= new Set()).add(item.id);
		}
		return mergeChatTraceEntries(current, stats, hiddenQuestions);
	}, [items, echoes, streaming, stats, indexing, locale]);
	const dashIds = useMemo(
		() => new Set(entries.map((e) => e.id)),
		[entries],
	);

	const [activeId, setActiveId] = useState<string | null>(null);
	const [focusId, setFocusId] = useState<string | null>(null);
	const [openId, setOpenId] = useState<string | null>(null);
	const [overflowing, setOverflowing] = useState(false);
	const rafRef = useRef(0);
	const btnRefs = useRef(new Map<string, HTMLButtonElement>());
	const stripRef = useRef<HTMLDivElement>(null);
	const railRef = useRef<HTMLDivElement>(null);
	const closeTimer = useRef(0);
	const openTimer = useRef(0);

	// Idle highlight: among rendered user-query rows intersecting the viewport,
	// the one whose start sits closest to the viewport top (NHt in the
	// original); rows rendered but hidden-toggled don't carry a dash and are
	// skipped exactly like the original skips non-query rows.
	const computeActive = useCallback(() => {
		const el = scrollRef.current;
		if (!el || dashIds.size === 0) return;
		const rect = el.getBoundingClientRect();
		const viewportH = rect.height;
		let best: { id: string; dist: number } | null = null;
		let lastAbove: string | null = null;
		let firstBelow: string | null = null;
		for (const node of el.querySelectorAll<HTMLElement>("[data-index]")) {
			// Virtual row wrappers carry no id; the user query's `msg-<id>` anchor
			// lives inside the row (or on it, when a row marks itself).
			const id = traceIdOfRow(node, dashIds);
			if (!id) continue;
			const box = node.getBoundingClientRect();
			const start = box.top - rect.top;
			const end = start + box.height;
			if (end >= 0 && start <= viewportH) {
				const dist = Math.abs(start);
				if (!best || dist < best.dist) best = { id, dist };
			} else if (end < 0) {
				lastAbove = id;
			} else if (firstBelow === null) {
				firstBelow = id;
			}
		}
		const active = best?.id ?? lastAbove ?? firstBelow;
		if (active) setActiveId(active);
	}, [dashIds, scrollRef]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const onScroll = () => {
			if (rafRef.current) return;
			rafRef.current = requestAnimationFrame(() => {
				rafRef.current = 0;
				computeActive();
			});
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		computeActive();
		return () => {
			el.removeEventListener("scroll", onScroll);
			if (rafRef.current) {
				cancelAnimationFrame(rafRef.current);
				rafRef.current = 0;
			}
		};
	}, [computeActive, scrollRef]);
	const [scrollable, setScrollable] = useState(false);

	// A short, complete chat only needs a rail when it overflows. A partial
	// chat can still scroll by jumping across pages, even if this window fits.
	const showRail = entries.length >= MIN_ENTRIES && (partial || scrollable);

	// Passive on purpose: the scroll container follows this component.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const update = () => {
			setScrollable(el.scrollHeight > el.clientHeight + 8);
		};
		const ro = new ResizeObserver(update);
		ro.observe(el);
		update();
		return () => ro.disconnect();
	}, [scrollRef]);

	// …and re-check whenever the conversation grows while the container size
	// stays the same.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el) setScrollable(el.scrollHeight > el.clientHeight + 8);
	}, [scrollRef, entries]);

	// Keep the active dash visible when the strip itself overflows (the
	// original scrolls its strip virtualizer with align:"auto").
	const activeIndex = activeId === null ? -1 : entries.findIndex((entry) => entry.id === activeId);
	useEffect(() => {
		const strip = stripRef.current;
		if (activeIndex < 0 || !strip) return;
		strip.scrollTop = Math.max(
			0,
			activeIndex * ROW_PITCH_PX + ROW_PITCH_PX / 2 - strip.clientHeight / 2,
		);
	}, [activeIndex, showRail]);

	useLayoutEffect(() => {
		const strip = stripRef.current;
		if (!strip) return;
		setOverflowing(strip.scrollHeight > strip.clientHeight + 1);
	}, [entries.length, showRail]);

	useEffect(
		() => () => {
			window.clearTimeout(closeTimer.current);
			window.clearTimeout(openTimer.current);
		},
		[],
	);

	// A text selection in progress (or made) must never be covered by the card.
	useEffect(() => {
		const onSelectionChange = () => {
			const sel = window.getSelection();
			if (sel && !sel.isCollapsed) {
				window.clearTimeout(openTimer.current);
				setOpenId(null);
			}
		};
		// A press (start of a drag-select or click) cancels a pending open and closes a visible card at once.
		const onPointerDown = () => {
			window.clearTimeout(openTimer.current);
			setOpenId(null);
		};
		document.addEventListener("selectionchange", onSelectionChange);
		window.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			document.removeEventListener("selectionchange", onSelectionChange);
			window.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, []);

	const clearHover = useCallback(() => {
		setFocusId(null);
		window.clearTimeout(openTimer.current);
		window.clearTimeout(closeTimer.current);
		closeTimer.current = window.setTimeout(
			() => setOpenId(null),
			TOOLTIP_CLOSE_DELAY_MS,
		);
	}, []);

	const hoverEntry = useCallback((id: string, pointer?: { buttons: number }) => {
		window.clearTimeout(closeTimer.current);
		window.clearTimeout(openTimer.current);
		setFocusId(id);
		if (pointer) {
			// Dragging a selection or holding a button: brushing the rail opens nothing.
			if (pointer.buttons !== 0) return;
			const sel = window.getSelection();
			if (sel && !sel.isCollapsed) return;
			openTimer.current = window.setTimeout(() => {
				const cur = window.getSelection();
				if (cur && !cur.isCollapsed) return;
				setOpenId(id);
			}, HOVER_OPEN_DELAY_MS);
			return;
		}
		setOpenId(id);
	}, []);

	useLayoutEffect(() => {
		if (focusId !== null && (!showRail || !dashIds.has(focusId))) {
			window.clearTimeout(openTimer.current);
			setFocusId(null);
		}
		if (openId !== null && (!showRail || !dashIds.has(openId))) setOpenId(null);
	}, [dashIds, focusId, openId, showRail]);

	if (!showRail) return null;

	const focusIndex = focusId === null ? -1 : entries.findIndex((entry) => entry.id === focusId);

	const jump = (entry: ChatTraceEntry) => {
		useLive.getState().scrollToItem(sessionId, entry.id);
	};

	return (
		<nav
			aria-label={t("chat.trace.navAria")}
			className="pointer-events-none hidden md:block absolute inset-y-0 left-0 z-10"
		>
			<div
				ref={railRef}
				onPointerLeave={clearHover}
				className="pointer-events-auto absolute left-3 top-1/2 flex max-h-[calc(100%-6rem)] w-[26px] -translate-y-1/2 flex-col"
			>
				<div
					ref={stripRef}
					onScroll={() => {
						clearHover();
						setOpenId(null);
					}}
					className="no-scrollbar relative min-h-0 overflow-x-hidden overflow-y-auto py-1"
					style={
						overflowing
							? {
									maskImage:
										"linear-gradient(to bottom, black calc(100% - 48px), transparent)",
									WebkitMaskImage:
										"linear-gradient(to bottom, black calc(100% - 48px), transparent)",
								}
							: undefined
					}
				>
					<div className="relative w-full" style={{ height: entries.length * ROW_PITCH_PX }}>
						{entries.map((entry, i) => {
							const isActive = entry.id === activeId;
							const focused = focusIndex === i;
							const colored = focused || (focusIndex < 0 && isActive);
							const progress =
								focusIndex < 0 ? 0 : (NEIGHBOR_PROGRESS[Math.abs(focusIndex - i)] ?? 0);
							return (
								<div
									key={entry.id}
									className="absolute left-0 top-0 h-2.5 w-full"
									style={{ transform: `translateY(${i * ROW_PITCH_PX}px)` }}
								>
									<button
										ref={(el) => {
											if (el) btnRefs.current.set(entry.id, el);
											else btnRefs.current.delete(entry.id);
										}}
										type="button"
										aria-current={isActive ? "location" : undefined}
										aria-label={t("chat.trace.jumpToQuestion", { index: i + 1 })}
										aria-posinset={i + 1}
										aria-setsize={entries.length}
										onClick={() => jump(entry)}
										onPointerEnter={(e) => hoverEntry(entry.id, e)}
										onFocus={() => hoverEntry(entry.id)}
										onBlur={clearHover}
										className="flex h-2.5 w-full items-center justify-start rounded-sm"
									>
										<span
											className={clsx(
												"block h-0.5 rounded-full transition-[width,opacity,background-color] duration-150 ease-out motion-reduce:transition-none",
												colored ? "bg-[var(--text)]" : "bg-[var(--text-30)]",
											)}
											style={{
												width: BAR_MIN_PX + (BAR_MAX_PX - BAR_MIN_PX) * progress,
												opacity: focusIndex < 0 && isActive ? 0.95 : 1,
											}}
										/>
									</button>
								</div>
							);
						})}
					</div>
				</div>
			</div>

			{openId !== null &&
				(() => {
					const entry = entries.find((entry) => entry.id === openId);
					const btn = btnRefs.current.get(openId);
					const rail = railRef.current;
					if (!entry || !btn || !rail) return null;
					const box = btn.getBoundingClientRect();
					// Anchor to the resting rail's right edge — its width never
					// changes on hover, so the popup position is stable.
					const x = rail.getBoundingClientRect().right + 8;
					const y = Math.min(
						Math.max(box.top + box.height / 2, 90),
						window.innerHeight - 90,
					);
					return createPortal(
						<div
							className="pointer-events-none fixed z-(--z-hovercard) w-80 max-w-[calc(100vw-2rem)] -translate-y-1/2 rounded-md border border-[var(--line)] bg-[var(--bg-panel)] p-3 text-[var(--text)] shadow-apple-card"
							style={{ left: x, top: y }}
						>
							<div className="space-y-2">
								<p className="line-clamp-2 whitespace-pre-line text-[13px] font-medium leading-5">
									{entry.userPreview}
								</p>
								<p
									className={clsx(
										"line-clamp-3 whitespace-pre-line text-[13px] leading-5",
										entry.assistantPreviewKind === "text"
											? "text-[var(--text-60)]"
											: "text-[var(--text-40)]",
									)}
								>
									{entry.assistantPreviewKind === "empty"
										? t("chat.trace.emptyAssistant")
										: entry.assistantPreviewKind === "running"
											? t("chat.trace.runningAssistant")
											: entry.assistantPreview}
								</p>
							</div>
						</div>,
						document.body,
					);
				})()}
		</nav>
	);
}
