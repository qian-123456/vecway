import { ArrowDown } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { baseName } from "../../../core/lib/format";
import { useSession } from "../../../core/stores/sessions";
import { Button } from "../../../ui";
import { Markdown } from "../../../ui/Markdown";
import { useChat, useChatUi } from "../ChatContext";
import type { Item } from "../../../core/types";
import { capturePosition, readingPosition, rememberPosition, restorePosition } from "../lib/readingPosition";
import type { Block, Step, Turn } from "../lib/turns";
import { abbreviateHomePath, getCachedHomeDir } from "../../sessions/NewSessionSheet";
import { EmptyChatCanvas } from "./EmptyChatCanvas";
import { SubagentCapsule } from "../../subagents";
import { SelectionToolbar } from "./SelectionToolbar";
import { Thinking } from "./Thinking";
import { toolState, ToolCard } from "./ToolCard";
import { PendingBubble, TurnView } from "./TurnView";

/** Turns rendered initially / per 「更早」 press; the rest stay in memory only. */
export const WINDOW_STEP = 40;
const NEAR_BOTTOM_PX = 120;

/** Hosts the live row when no persisted turn can (new prompt not persisted yet, or the tail is a notice). */
const SYNTHETIC_TURN: Turn = {
	type: "turn",
	id: "turn-live",
	user: null,
	steps: [],
	answer: null,
	answerStat: null,
	start: 0,
	end: 0,
	lastAssistantId: null,
	src: [],
};

const BlockView = memo(function BlockView({
	block,
	isLast,
	isPlanHost,
	sessionId,
}: {
	block: Block;
	isLast: boolean;
	isPlanHost: boolean;
	sessionId: string;
}) {
	if (block.type === "notice") {
		return <div data-reading-id={block.id} className="m-turn px-5 py-3 text-center text-m-xs text-m-text-3">{block.text}</div>;
	}
	return (
		<div data-reading-id={block.id} className={isLast ? "m-turn-live" : "m-turn"}>
			<TurnView turn={block} isLast={isLast} isPlanHost={isPlanHost} sessionId={sessionId} />
		</div>
	);
});

/** A retained in-turn segment rendered like a finished mini turn (no live merge, no retry). */
function segmentTurn(seg: Item): Turn {
	const steps: Step[] = [];
	if (seg.thinking) steps.push({ kind: "thinking", key: `seg-th-${seg.id}`, text: seg.thinking, ms: null });
	for (const t of seg.tools) steps.push({ kind: "tool", key: `seg-tc-${t.id}`, tool: t });
	return {
		type: "turn",
		id: `segment-${seg.id}`,
		user: null,
		steps,
		answer: seg.text.trim() ? { id: seg.id, text: seg.text, images: seg.images } : null,
		answerStat: null,
		start: 0,
		end: 0,
		lastAssistantId: null,
		src: [seg],
	};
}

/** Restored half answer (中断前): clearly marked as not streaming, with a one-tap removal. */
const InterruptedView = memo(function InterruptedView({ sessionId }: { sessionId: string }) {
	const { controller } = useChatUi();
	const item = useChat((s) => s.interrupted);
	if (!item) return null;
	return (
		<div className="px-5 pt-2 pb-3" data-no-longpress>
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<span className="rounded-m-pill border border-m-border bg-m-surface px-2.5 py-1 text-m-xs text-m-text-2">未完成回答（中断前）</span>
				<Button size="sm" variant="tonal" onClick={() => controller.dismissInterrupted()}>移除</Button>
			</div>
			{item.thinking && <Thinking id="interrupted-thinking" text={item.thinking} live={false} />}
			{item.tools.map((t) => (
				<div key={t.id} className="py-0.5">
					<ToolCard id={`interrupted-tc-${t.id}`} sessionId={sessionId} tool={t} state={toolState(t, false)} />
				</div>
			))}
			{item.text && (
				<div className="m-selectable">
					<Markdown text={item.text} className="m-msg" />
				</div>
			)}
		</div>
	);
});

/**
 * Isolated live streaming tail: subscribes directly to high-frequency `live` state so streaming
 * tokens do not re-render MessageList or re-run its persisted block mapping on every frame.
 */
const MobileStreamingRow = memo(function MobileStreamingRow({
	sessionId,
	needsSyntheticHost,
	loaded,
	stickRef,
	onUnread,
}: {
	sessionId: string;
	needsSyntheticHost: boolean;
	loaded: boolean;
	stickRef: RefObject<boolean>;
	onUnread: () => void;
}) {
	const live = useChat((s) => s.live);
	const working = useChat((s) => s.working);
	const segments = useChat((s) => s.segments);
	const segmentTurns = useMemo(() => segments.map(segmentTurn), [segments]);
	const showSynthetic = needsSyntheticHost && (working || live !== null || segmentTurns.length > 0);
	const prevLive = useRef(live);
	const prevSegments = useRef(segments);

	useEffect(() => {
		const liveChanged = prevLive.current !== live;
		const segmentsChanged = prevSegments.current !== segments;
		prevLive.current = live;
		prevSegments.current = segments;
		if ((liveChanged && live !== null) || (segmentsChanged && segments.length > 0)) {
			if (loaded && !stickRef.current) onUnread();
		}
	}, [live, segments, loaded, stickRef, onUnread]);

	return (
		<>
			{segmentTurns.map((t) => (
				<div key={t.id} className="m-turn">
					<TurnView turn={t} isLast={false} sessionId={sessionId} />
				</div>
			))}
			{showSynthetic && (
				<div className="m-turn-live">
					<TurnView turn={SYNTHETIC_TURN} isLast sessionId={sessionId} />
				</div>
			)}
		</>
	);
});

export function MessageList({
	sessionId,
	onPickDirectory,
	openAtLatest = false,
}: {
	sessionId: string;
	onPickDirectory?: () => void;
	openAtLatest?: boolean;
}) {
	const { controller } = useChatUi();
	const session = useSession(sessionId);
	const blocks = useChat((s) => s.blocks);
	const optimistic = useChat((s) => s.optimistic);
	const localOut = useChat((s) => s.localOut);
	const loaded = useChat((s) => s.loaded);
	const working = useChat((s) => s.working);
	const hasLive = useChat((s) => s.live !== null);
	const hasSegments = useChat((s) => s.segments.length > 0);
	const delivery = useChat((s) => s.delivery);
	const hasMoreServer = useChat((s) => Boolean(s.transcript.hasMore));
	const loadingOlder = useChat((s) => Boolean(s.transcript.loadingOlder));
	const [limit, setLimit] = useState(WINDOW_STEP);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const contentRef = useRef<HTMLDivElement | null>(null);
	const stick = useRef(true);
	const pinnedTop = useRef<number | null>(null);
	const pendingPosition = useRef(readingPosition(sessionId));
	const lastCH = useRef(0);
	const raf = useRef(0);
	const [showJump, setShowJump] = useState(false);
	const [hasUnread, setHasUnread] = useState(false);
	const prepend = useRef<{ height: number; top: number } | null>(null);
	const previousBlockCount = useRef(blocks.length);
	const prevTailId = useRef<string | null>(null);
	const scrollToEnd = useCallback(() => {
		const sc = scrollRef.current;
		if (!sc) return;
		sc.scrollTop = sc.scrollHeight;
		pinnedTop.current = sc.scrollTop;
		setShowJump(false);
		setHasUnread(false);
	}, []);

	const onScroll = useCallback(() => {
		const sc = scrollRef.current;
		if (!sc) return;
		// A restored answer can grow the page between our pin and its queued
		// scroll event. Only ignore that exact offset; a drag must still detach.
		const ownPin = stick.current && sc.scrollTop === pinnedTop.current;
		pinnedTop.current = null;
		if (ownPin) {
			lastCH.current = sc.clientHeight;
			return;
		}
		const dist = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
		// A resize (keyboard) also fires scroll; it is not user intent.
		if (sc.clientHeight === lastCH.current) {
			stick.current = dist < NEAR_BOTTOM_PX;
			if (!stick.current) pendingPosition.current = null;
		}
		lastCH.current = sc.clientHeight;
		setShowJump(dist >= NEAR_BOTTOM_PX);
		if (dist < NEAR_BOTTOM_PX) setHasUnread(false);
	}, []);

	// Following the tail: any content or viewport (keyboard) size change re-pins to the bottom, once per frame.
	useEffect(() => {
		const sc = scrollRef.current;
		const content = contentRef.current;
		if (!sc || !content) return;
		const pin = () => {
			raf.current = 0;
			if (stick.current) scrollToEnd();
		};
		const ro = new ResizeObserver(() => {
			if (stick.current && !raf.current) raf.current = requestAnimationFrame(pin);
			else if (!stick.current) {
				const dist = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
				setShowJump(dist >= NEAR_BOTTOM_PX);
				if (dist < NEAR_BOTTOM_PX) setHasUnread(false);
			}
		});
		ro.observe(content);
		ro.observe(sc);
		lastCH.current = sc.clientHeight;
		sc.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			sc.removeEventListener("scroll", onScroll);
			ro.disconnect();
			cancelAnimationFrame(raf.current);
		};
	}, [scrollToEnd, onScroll]);

	// Route pages are keyed by session. Capture while the old DOM is still attached;
	// leaving during a failed/unfinished first fetch must not erase the bookmark.
	useLayoutEffect(() => {
		const sc = scrollRef.current;
		return () => {
			if (!sc?.clientHeight || pendingPosition.current) return;
			rememberPosition(sessionId, stick.current ? null : capturePosition(sc, prevTailId.current));
		};
	}, [sessionId]);

	useLayoutEffect(() => {
		if (openAtLatest) {
			pendingPosition.current = null;
			stick.current = true;
		}
		if (loaded && !pendingPosition.current && stick.current) scrollToEnd();
	}, [loaded, openAtLatest, scrollToEnd]);

	useLayoutEffect(() => {
		const added = blocks.length - previousBlockCount.current;
		previousBlockCount.current = blocks.length;
		// Keep the oldest visible turn mounted when new turns arrive offscreen.
		if (added > 0 && !stick.current) setLimit((n) => n + added);
	}, [blocks.length]);

	useLayoutEffect(() => {
		const before = prepend.current;
		const sc = scrollRef.current;
		if (!before || !sc) return;
		prepend.current = null;
		sc.scrollTop = before.top + sc.scrollHeight - before.height;
		// Restoring an anchor is not a user scroll back to the live tail.
		// Only a real scroll event may re-enable following.
		lastCH.current = sc.clientHeight;
		setShowJump(sc.scrollHeight - sc.scrollTop - sc.clientHeight >= NEAR_BOTTOM_PX);
	}, [limit, blocks.length]);

	const jump = () => {
		pendingPosition.current = null;
		stick.current = true;
		scrollToEnd();
	};
	const markUnread = useCallback(() => setHasUnread(true), []);
	const lastBlock = blocks[blocks.length - 1];
	// Retained segments always render as their own rows after the persisted turns: the live row
	// must not merge into the last turn while they hold content the transcript does not carry yet.
	const needsSyntheticHost = optimistic.length > 0 || !lastBlock || lastBlock.type !== "turn" || hasSegments;
	const syntheticLive = (working || hasLive || hasSegments) && needsSyntheticHost;
	const addedWhileReading = stick.current ? 0 : Math.max(0, blocks.length - previousBlockCount.current);
	const visibleLimit = limit + addedWhileReading;
	const shown = useMemo(
		() => (blocks.length > visibleLimit ? blocks.slice(-visibleLimit) : blocks),
		[blocks, visibleLimit],
	);
	const hidden = blocks.length - shown.length;
	const lastTurnId = useMemo(() => {
		for (let i = shown.length - 1; i >= 0; i--) {
			if (shown[i].type === "turn") return shown[i].id;
		}
		return null;
	}, [shown]);
	const empty = loaded && blocks.length === 0 && optimistic.length === 0 && localOut.length === 0;
	const lastTailKey = lastBlock
		? `${lastBlock.id}:${lastBlock.type === "turn" ? `${lastBlock.steps.length}:${lastBlock.answer?.text.length ?? 0}` : lastBlock.text.length}`
		: null;

	useLayoutEffect(() => {
		const position = pendingPosition.current;
		const sc = scrollRef.current;
		if (!position || !loaded || !sc || !blocks.length) return;
		// Expand the local window only. Never page the server to chase an old ID.
		const index = blocks.findIndex((block) => block.id === position.blockId);
		if (index >= 0 && index < hidden) {
			setLimit(Math.ceil((blocks.length - index) / WINDOW_STEP) * WINDOW_STEP);
			return;
		}
		// A live answer can arrive after its persisted question on reconnect.
		if (position.paragraph && working && !hasLive && lastBlock?.id === position.blockId &&
			lastBlock.type === "turn" && !lastBlock.answer) return;
		pendingPosition.current = null;
		if (index < 0 || !restorePosition(sc, position)) {
			scrollToEnd();
			return;
		}
		lastCH.current = sc.clientHeight;
		stick.current = sc.scrollHeight - sc.scrollTop - sc.clientHeight < NEAR_BOTTOM_PX;
		setShowJump(!stick.current);
		prevTailId.current = lastTailKey;
		setHasUnread(!stick.current && position.tailKey !== lastTailKey);
	}, [loaded, blocks, hidden, working, hasLive, lastBlock, lastTailKey, scrollToEnd]);

	useEffect(() => {
		const prev = prevTailId.current;
		prevTailId.current = lastTailKey;
		if (loaded && !stick.current && (prev !== lastTailKey || optimistic.length > 0 || localOut.length > 0)) {
			setHasUnread(true);
		}
	}, [loaded, lastTailKey, optimistic, localOut]);

	const handleLoadOlder = () => {
		const sc = scrollRef.current;
		if (!sc || loadingOlder) return;
		pendingPosition.current = null;
		if (hidden > 0) {
			if (prepend.current) return;
			prepend.current = { height: sc.scrollHeight, top: sc.scrollTop };
			stick.current = false;
			setLimit((n) => n + WINDOW_STEP);
			return;
		}
		if (hasMoreServer) {
			prepend.current = { height: sc.scrollHeight, top: sc.scrollTop };
			stick.current = false;
			const beforeLen = blocks.length;
			void controller.loadOlder().finally(() => {
				if (controller.store.getState().blocks.length === beforeLen) {
					prepend.current = null;
				}
			});
		}
	};

	const showLoadOlder = hidden > 0 || hasMoreServer;

	return (
		<div className="relative flex min-h-0 flex-1 flex-col ps-(--m-safe-left) pe-(--m-safe-right)">
			{/* Own row with its own height: the capsule can never sit on top of message text. */}
			<div className="flex shrink-0 justify-end px-4 py-1 empty:hidden">
				<SubagentCapsule sessionId={sessionId} />
			</div>
			<SelectionToolbar containerRef={contentRef} sessionId={sessionId} />
			{delivery?.phase === "unknown" && (
				<section role="alert" className="mx-4 mb-2 max-h-[40%] shrink-0 space-y-2 overflow-y-auto rounded-m-lg bg-m-danger-bg p-3 text-m-sm">
					<p className="font-medium">消息送达状态未知</p>
					<p>电脑可能已经收到，系统不会自动重发。请先核对会话记录，再决定是否恢复输入。</p>
					<p className="whitespace-pre-wrap break-words">{delivery.text}</p>
					{delivery.atts.map((a) => <p key={a.id} className="[overflow-wrap:anywhere]">{a.name}</p>)}
					<div className="flex flex-wrap gap-2">
						<Button size="sm" onClick={() => void controller.refresh()}>核对记录</Button>
						<Button size="sm" onClick={() => void controller.resolveDelivery(true)}>恢复输入</Button>
						<Button size="sm" onClick={() => void controller.resolveDelivery(false)}>已核对，不再重发</Button>
					</div>
				</section>
			)}
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
				<div ref={contentRef} className={`m-message-selection m-kb-pad pt-1 ${empty && !syntheticLive ? "flex min-h-full flex-col" : ""}`}>
					{showLoadOlder && (
						<div className="flex justify-center py-3">
							<Button size="sm" busy={loadingOlder} onClick={handleLoadOlder}>
								{hidden > 0
									? `加载更早的 ${Math.min(hidden, WINDOW_STEP)} 轮`
									: loadingOlder
										? "加载中..."
										: "加载更早的记录"}
							</Button>
						</div>
					)}
					{shown.map((b, i) => (
						<BlockView
							key={b.id}
							block={b}
							isLast={!syntheticLive && i === shown.length - 1}
							isPlanHost={b.type === "turn" && b.id === lastTurnId}
							sessionId={sessionId}
						/>
					))}
					<InterruptedView sessionId={sessionId} />
					{optimistic.map((o) => (
						<PendingBubble key={o.id} text={o.text} imageUrls={o.imageUrls} />
					))}
					<MobileStreamingRow
						sessionId={sessionId}
						needsSyntheticHost={needsSyntheticHost}
						loaded={loaded}
						stickRef={stick}
						onUnread={markUnread}
					/>
					{localOut.map((o) => (
						<div key={o.id} className="px-5 py-2">
							<div className="rounded-m-lg bg-m-surface p-4">
								<div className="mb-2 whitespace-nowrap text-m-xs text-m-text-3">/{o.name} · 仅本地显示</div>
								<pre className="m-selectable m-0 whitespace-pre-wrap break-words font-m-mono text-m-sm text-m-text-2">{o.text}</pre>
							</div>
						</div>
					))}
					{empty && !syntheticLive && (
						<EmptyChatCanvas
							dirName={session?.cwd ? baseName(session.cwd) : "当前对话"}
							dirSub={session?.cwd ? abbreviateHomePath(session.cwd, getCachedHomeDir()) : "在下方发送消息，开始这段对话"}
							hasDirectory={Boolean(session?.cwd)}
							directoryPath={session?.cwd ?? null}
							onPickDirectory={onPickDirectory}
						/>
					)}
				</div>
			</div>
			<div className="m-kb-dock pointer-events-none absolute inset-x-0 bottom-2 z-(--z-banner) flex justify-center">
				<button
					type="button"
					onClick={jump}
					aria-label={hasUnread ? "有新消息，回到底部" : working ? "正在生成，回到底部" : "回到底部"}
					aria-hidden={!showJump}
					tabIndex={showJump ? 0 : -1}
					disabled={!showJump}
					className={`flex h-11 w-11 items-center justify-center transition-[opacity,scale] duration-(--m-dur-fast) ease-m motion-reduce:transition-none ${showJump ? "pointer-events-auto scale-100 opacity-100" : "pointer-events-none scale-90 opacity-0"}`}
				>
					<span className={`relative flex h-10 w-10 items-center justify-center rounded-m-pill shadow-m-pop transition-[background-color,transform] duration-(--m-dur-press) ease-m active:scale-95 active:bg-m-surface-2 ${hasUnread || working ? "bg-m-accent-soft text-m-accent-soft-text" : "bg-m-surface text-m-text"}`}>
						<ArrowDown size={20} strokeWidth={1.75} />
						{(hasUnread || working) && <span aria-hidden className={`absolute right-0 top-0 size-2.5 rounded-full bg-m-accent ${working ? "animate-pulse motion-reduce:animate-none" : ""}`} />}
					</span>
				</button>
			</div>
		</div>
	);
}
