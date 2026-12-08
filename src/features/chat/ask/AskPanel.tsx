/** Shared UI for the agent's `ask` tool: desktop aside or resizable bottom dock.
 * omp drives ask over plain select/editor UI requests; the routing hook matches
 * those to the tool-call arguments and replays the user's answers as an RPC
 * response sequence (see askDriver.ts). */

import { Check, ChevronDown, Loader2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PendingUiRequest } from "../../../lib/contracts";
import { errMsg } from "../../../lib/dialogs";
import { isComposing } from "../../../lib/hooks";
import { rpcUiRespond } from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { tNow, useT } from "../../../stores/language";
import { useLive } from "../../../stores/live";
import { useUi } from "../../../stores/ui";
import {
	type AskAnswer,
	type AskDriverState,
	type AskMatch,
	type AskQuestion,
	type AskResolution,
	type AskSpec,
	findOpenAsks,
	initialToggledForQuestion,
	isAnswerSubmittable,
	matchRequest,
	parseAskArgs,
	resolveRequest,
	serializeFormData,
	unansweredQuestions,
} from "./askDriver";
import { claimEscape } from "../../../lib/escapeClaim";

/** Driver progress keyed `${sessionId}:${toolCallId}:${qIndex}`; module-level
 * so it survives SessionView remounts (session switch). */
const driverStates = new Map<string, AskDriverState>();
/** Stored answers for direct `method: "form"` submissions, keyed `${sessionId}:${toolCallId}`. */
const formSubmissions = new Map<string, readonly (AskAnswer | undefined)[]>();
/** Last non-final question index sent to omp per ask, keyed `${sessionId}:${toolCallId}`. */
const activeQuestionIndices = new Map<string, number>();
/** Request ids already answered by the driver, keyed `sessionId:id` (ids may be
 * reused across sessions; guards double responses). */
const respondedIds = new Set<string>();
/** Per-ask drafts and presentation survive moving between the dock and aside. */
interface AskUiState {
	current: number;
	drafts: (Draft | undefined)[];
	collapsed: boolean;
	contextExpanded: boolean;
	dockHeight?: number;
}
const askUiStates = new Map<string, AskUiState>();
const openedAskKeys = new Set<string>();
const askUiListeners = new Set<() => void>();
const routingListeners = new Set<() => void>();
const awaitingSessions = new Set<string>();
let routingVersion = 0;

function subscribeAskUi(listener: () => void) {
	askUiListeners.add(listener);
	return () => { askUiListeners.delete(listener); };
}

function subscribeRouting(listener: () => void) {
	routingListeners.add(listener);
	return () => { routingListeners.delete(listener); };
}

function bumpRouting() {
	routingVersion++;
	for (const listener of routingListeners) listener();
}
export const respondedKey = (sessionId: string, id: string): string => `${sessionId}:${id}`;

/** Forget driver progress and answered ids of removed sessions (keys are `sessionId:...`). */
export function pruneAskState(sessionIds: readonly string[]): void {
	const prefixes = sessionIds.map((sid) => `${sid}:`);
	const hit = (k: string) => prefixes.some((p) => k.startsWith(p));
	for (const k of [...driverStates.keys()]) if (hit(k)) driverStates.delete(k);
	for (const k of [...formSubmissions.keys()]) if (hit(k)) formSubmissions.delete(k);
	for (const k of [...activeQuestionIndices.keys()]) if (hit(k)) activeQuestionIndices.delete(k);
	for (const k of [...respondedIds]) if (hit(k)) respondedIds.delete(k);
	for (const k of askUiStates.keys()) if (hit(k)) askUiStates.delete(k);
	for (const k of openedAskKeys) if (hit(k)) openedAskKeys.delete(k);
	for (const sessionId of sessionIds) awaitingSessions.delete(sessionId);
	bumpRouting();
}

export interface AskRoute {
	req: PendingUiRequest;
	spec: AskSpec;
	match: AskMatch;
	resolution: AskResolution;
}

function matchSpecRequest(
	sessionId: string,
	req: PendingUiRequest,
	spec: AskSpec,
): AskRoute | null {
	const formKey = `${sessionId}:${spec.toolCallId}`;
	const match = matchRequest(spec, req.request, activeQuestionIndices.get(formKey));
	if (!match) return null;
	if (match.method === "form") {
		const submitted = formSubmissions.get(formKey);
		const resolution: AskResolution = submitted
			? { kind: "autoForm", data: serializeFormData(spec, submitted) }
			: { kind: "present" };
		return { req, spec, match, resolution };
	}
	const key = `${sessionId}:${spec.toolCallId}:${match.qIndex}`;
	const resolution = resolveRequest(
		spec.questions[match.qIndex],
		match,
		driverStates.get(key),
	);
	return resolution.kind !== "fallback" ? { req, spec, match, resolution } : null;
}

export function useAskRouting(sessionId: string, pendingUi: PendingUiRequest[]) {
	const tools = useLive((s) => s.sessions[sessionId]?.tools);
	const items = useLive((s) => s.sessions[sessionId]?.items);
	const dismissUi = useLive((s) => s.dismissUi);
	const version = useSyncExternalStore(subscribeRouting, () => routingVersion);
	const bump = bumpRouting;
	const awaiting = awaitingSessions.has(sessionId);
	const setAwaiting = useCallback((value: boolean) => {
		if (awaitingSessions.has(sessionId) === value) return;
		if (value) awaitingSessions.add(sessionId);
		else awaitingSessions.delete(sessionId);
		bumpRouting();
	}, [sessionId]);

	const route = useMemo<AskRoute | null>(() => {
		void version;
		if (!pendingUi.length) return null;
		const specs = findOpenAsks(Object.values(tools ?? {}), items ?? []);
		for (const req of pendingUi) {
			for (const spec of specs) {
				const found = matchSpecRequest(sessionId, req, spec);
				if (found) return found;
			}
			// Direct `method: "form"` RPC request without a matched open ask tool call.
			const raw =
				typeof req.request === "object" && req.request !== null
					? (req.request as Record<string, unknown>)
					: null;
			if (raw?.method === "form" && typeof raw.id === "string" && typeof raw.html === "string") {
				const adHoc = parseAskArgs(`form:${raw.id}`, { html: raw.html });
				if (adHoc) {
					const found = matchSpecRequest(sessionId, req, adHoc);
					if (found) return found;
				}
			}
		}
		return null;
	}, [pendingUi, tools, items, sessionId, version]);

	// Replay the stored answer one response at a time; omp re-sends the next
	// request, which re-runs this effect.
	useEffect(() => {
		if (!route) return;
		const { match, spec, resolution } = route;
		if (resolution.kind !== "auto" && resolution.kind !== "autoForm") return;
		const id = match.requestId;
		const rkey = respondedKey(sessionId, id);
		if (respondedIds.has(rkey)) return;
		respondedIds.add(rkey);
		const formKey = `${sessionId}:${spec.toolCallId}`;

		if (resolution.kind === "autoForm") {
			setAwaiting(true);
			rpcUiRespond(sessionId, { id, data: resolution.data })
				.then(() => {
					formSubmissions.delete(formKey);
					activeQuestionIndices.delete(formKey);
					setAwaiting(false);
					dismissUi(sessionId, id);
				})
				.catch((err) => {
					formSubmissions.delete(formKey);
					activeQuestionIndices.delete(formKey);
					respondedIds.delete(rkey);
					toast.error(tNow("ask.submitFailed", { error: errMsg(err) }));
					setAwaiting(false);
					bump();
				});
			return;
		}

		const key = `${sessionId}:${spec.toolCallId}:${match.qIndex}`;
		const state = driverStates.get(key);
		const q = spec.questions[match.qIndex];
		const isHtmlMultiOtherInput =
			match.isHtml === true &&
			q.multi &&
			(match.method === "input" || match.method === "editor");
		const final =
			q.kind === "text" ||
			((match.method === "editor" || match.method === "input") && !isHtmlMultiOtherInput) ||
			(match.method === "select" &&
				resolution.value !== match.otherOption &&
				(!q.multi || resolution.value === match.doneOption));
		const isLastQuestion = match.qIndex === spec.questions.length - 1;
		setAwaiting(true);
		rpcUiRespond(sessionId, { id, value: resolution.value })
			.then(() => {
				if (final) {
					driverStates.delete(key);
					activeQuestionIndices.delete(formKey);
					if (isLastQuestion) setAwaiting(false);
				} else if (state) {
					driverStates.set(key, {
						...state,
						toggled: resolution.toggled,
						...(resolution.otherSent ? { otherSent: true } : {}),
					});
					activeQuestionIndices.set(formKey, match.qIndex);
				}
				dismissUi(sessionId, id);
			})
			.catch((err) => {
				driverStates.delete(key);
				activeQuestionIndices.delete(formKey);
				respondedIds.delete(rkey);
				toast.error(tNow("ask.submitFailed", { error: errMsg(err) }));
				setAwaiting(false);
				bump();
			});
	}, [route, sessionId, dismissUi]);

	// Bridge the gap between our response and omp's next request.
	useEffect(() => {
		if (!awaiting) return;
		if (route?.resolution.kind === "present") {
			setAwaiting(false);
			return;
		}
		const timer = setTimeout(() => setAwaiting(false), 4000);
		return () => clearTimeout(timer);
	}, [awaiting, route]);

	/** Store every drafted answer; replay starts on the pending request and
	 * continues as omp sends each following question. */
	const submit = useCallback(
		(answers: readonly (AskAnswer | undefined)[]) => {
			if (!route) return;
			askUiStates.delete(`${sessionId}:${route.spec.toolCallId}`);
			if (route.match.method === "form") {
				formSubmissions.set(`${sessionId}:${route.spec.toolCallId}`, answers);
			} else {
				answers.forEach((answer, i) => {
					if (answer) {
						driverStates.set(`${sessionId}:${route.spec.toolCallId}:${i}`, {
							answer,
							toggled: initialToggledForQuestion(route.spec, route.spec.questions[i]),
						});
					}
				});
			}
			bump();
		},
		[route, sessionId],
	);

	const cancel = useCallback(async () => {
		if (!route) return;
		const id = route.match.requestId;
		respondedIds.add(respondedKey(sessionId, id));
		try {
			await rpcUiRespond(sessionId, { id, cancelled: true });
			askUiStates.delete(`${sessionId}:${route.spec.toolCallId}`);
			dismissUi(sessionId, id);
		} catch (err) {
			respondedIds.delete(respondedKey(sessionId, id));
			toast.error(tNow("ask.cancelFailed", { error: errMsg(err) }));
		}
	}, [route, sessionId, dismissUi]);

	return { route, awaiting, submit, cancel };
}

interface Draft extends AskAnswer {
	cursor: number;
}

const validRecommended = (q: AskQuestion): number | undefined =>
	q.recommended !== undefined && q.recommended >= 0 && q.recommended < q.options.length
		? q.recommended
		: undefined;

function initialDraft(q: AskQuestion): Draft {
	if (q.kind === "text") {
		return { cursor: 0, selected: [], custom: "", text: q.value ?? "" };
	}
	if (q.multi) {
		const preChecked = q.options.filter((o) => o.checked).map((o) => o.label);
		const firstChecked = q.options.findIndex((o) => o.checked);
		return {
			cursor: firstChecked >= 0 ? firstChecked : 0,
			selected: preChecked,
			custom: "",
			notes: {},
		};
	}
	const rec = validRecommended(q);
	return {
		cursor: rec ?? 0,
		selected: rec !== undefined ? [q.options[rec].label] : [],
		custom: "",
		notes: {},
	};
}

function cleanNotes(
	selected: readonly string[],
	notes: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!notes) return undefined;
	const out: Record<string, string> = {};
	let hasAny = false;
	for (const label of selected) {
		const v = notes[label]?.trim();
		if (v) {
			out[label] = v;
			hasAny = true;
		}
	}
	return hasAny ? out : undefined;
}

/** Single-select: typed Other text replaces the option pick; per-option notes stay with chosen options. */
function answerOf(q: AskQuestion, d: Draft): AskAnswer {
	if (q.kind === "text") {
		return { selected: [], custom: "", text: d.text ?? "" };
	}
	if (q.multi) {
		const notes = cleanNotes(d.selected, d.notes);
		return notes
			? { selected: d.selected, custom: d.custom, notes }
			: { selected: d.selected, custom: d.custom };
	}
	const selected = d.custom.trim() ? [] : d.selected;
	const notes = cleanNotes(selected, d.notes);
	return notes
		? { selected, custom: d.custom, notes }
		: { selected, custom: d.custom };
}

const TEXT_INPUT_TYPES: Record<string, "text" | "number" | "email" | "url" | "date"> = {
	text: "text",
	number: "number",
	email: "email",
	url: "url",
	date: "date",
};

const MAX_AUTO_GROW_PX = 120;

function syncTextareaHeight(el: HTMLTextAreaElement | null) {
	if (!el) return;
	el.style.height = "auto";
	if (el.scrollHeight > 0) {
		el.style.height = `${Math.min(el.scrollHeight, MAX_AUTO_GROW_PX)}px`;
	}
}

function AutoGrowTextarea({
	ref,
	value,
	onChange,
	className,
	...props
}: React.ComponentProps<"textarea">) {
	const innerRef = useRef<HTMLTextAreaElement | null>(null);
	const setRef = useCallback(
		(el: HTMLTextAreaElement | null) => {
			innerRef.current = el;
			if (typeof ref === "function") ref(el);
			else if (ref) ref.current = el;
		},
		[ref],
	);
	useLayoutEffect(() => {
		syncTextareaHeight(innerRef.current);
	}, [value]);
	useEffect(() => {
		const el = innerRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let lastWidth = el.clientWidth;
		const ro = new ResizeObserver(() => {
			if (el.clientWidth !== lastWidth) {
				lastWidth = el.clientWidth;
				syncTextareaHeight(el);
			}
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	return (
		<textarea
			{...props}
			ref={setRef}
			rows={1}
			value={value}
			onChange={(e) => {
				syncTextareaHeight(e.currentTarget);
				onChange?.(e);
			}}
			className={`max-h-[120px] resize-none overflow-y-auto whitespace-pre-wrap break-words ${className ?? ""}`}
		/>
	);
}

function summarizeAnswer(q: AskQuestion, a: AskAnswer, locale: string): string {
	const sep = locale === "zh-CN" ? "、" : ", ";
	if (q.kind === "text") {
		return (a.text ?? "").trim().replace(/\s+/g, " ");
	}
	const parts: string[] = [];
	for (const label of a.selected) {
		const note = a.notes?.[label]?.trim();
		parts.push(note ? `${label} (${note.replace(/\s+/g, " ")})` : label);
	}
	const custom = a.custom.trim().replace(/\s+/g, " ");
	if (custom) parts.push(custom);
	return parts.join(sep);
}

/** Compact side chats always retain their own bottom dock. */
export function useCanDockAskAside(compact = false): boolean {
	const [wide, setWide] = useState(() => window.innerWidth >= 860);
	useEffect(() => {
		if (compact) return;
		const resize = () => setWide(window.innerWidth >= 860);
		resize();
		window.addEventListener("resize", resize);
		return () => window.removeEventListener("resize", resize);
	}, [compact]);
	return !compact && wide;
}

/** Open each request once, without undoing a user's later tab switch or closure. */
export function useAskPanelLifecycle(sessionId: string, askKey: string | null | undefined, canUseAside: boolean): void {
	const selectedId = useUi((s) => s.selectedSessionId);
	useEffect(() => {
		if (!canUseAside || selectedId !== sessionId || !askKey) return;
		const key = `${sessionId}:${askKey}`;
		if (openedAskKeys.has(key)) return;
		openedAskKeys.add(key);
		useUi.getState().setRightTab("ask");
	}, [sessionId, askKey, canUseAside, selectedId]);
}

const EMPTY_PENDING_UI: PendingUiRequest[] = [];

export function RightAskPanel() {
	const sessionId = useUi((s) => s.selectedSessionId);
	const canUseAside = useCanDockAskAside();
	if (!canUseAside) return null;
	return sessionId ? <SessionAskPanel key={sessionId} sessionId={sessionId} /> : <AskEmptyState />;
}

function AskEmptyState() {
	const { t } = useT();
	return <div className="p-3.5 text-xs text-[var(--text-40)]">{t("rightPanel.ask")}: 0</div>;
}

function SessionAskPanel({ sessionId }: { sessionId: string }) {
	const { t } = useT();
	const pendingUi = useLive((s) => s.sessions[sessionId]?.pendingUi ?? EMPTY_PENDING_UI);
	const ask = useAskRouting(sessionId, pendingUi);
	if (ask.route) return (
		<AskPanel
			key={ask.route.spec.toolCallId}
			sessionId={sessionId}
			variant="aside"
			spec={ask.route.spec}
			startIndex={ask.route.match.qIndex}
			busy={ask.route.resolution.kind === "auto" || ask.route.resolution.kind === "autoForm"}
			onSubmit={ask.submit}
			onCancel={ask.cancel}
		/>
	);
	if (ask.awaiting) return (
		<div className="flex items-center gap-2 px-3.5 py-3 text-xs text-[var(--text-40)]">
			<Loader2 size={12} className="animate-spin" />
			{t("chatView.sessionView.submittingAnswer")}
		</div>
	);
	return <AskEmptyState />;
}

export function AskPanel({
	spec,
	startIndex,
	busy,
	onSubmit,
	onCancel,
	hasComposerDraft = false,
	sessionId,
	variant = "dock",
	compact = false,
}: {
	spec: AskSpec;
	/** First question omp still waits for (earlier ones are already answered). */
	startIndex: number;
	busy: boolean;
	onSubmit: (answers: readonly (AskAnswer | undefined)[]) => void;
	onCancel: () => void;
	hasComposerDraft?: boolean;
	sessionId?: string;
	variant?: "dock" | "aside";
	compact?: boolean;
}) {
	const { t, locale } = useT();
	const total = spec.questions.length;
	const stateKey = sessionId ? `${sessionId}:${spec.toolCallId}` : undefined;
	const localState = useRef<AskUiState | null>(null);
	if (!localState.current) {
		const saved = stateKey ? askUiStates.get(stateKey) : undefined;
		const drafts: (Draft | undefined)[] = [];
		if (!saved) drafts[startIndex] = initialDraft(spec.questions[startIndex]);
		localState.current = saved ?? { current: startIndex, drafts, collapsed: false, contextExpanded: false };
	}
	const uiState = useSyncExternalStore(subscribeAskUi, () =>
		(stateKey ? askUiStates.get(stateKey) : undefined) ?? localState.current!,
	);
	const setUiState = (update: (state: AskUiState) => AskUiState) => {
		const previous = (stateKey ? askUiStates.get(stateKey) : undefined) ?? localState.current!;
		const next = update(previous);
		localState.current = next;
		if (stateKey) askUiStates.set(stateKey, next);
		for (const listener of askUiListeners) listener();
	};
	const { drafts, collapsed, contextExpanded, dockHeight } = uiState;
	const current = Math.max(startIndex, uiState.current);
	const setCollapsed = (collapsed: boolean) => setUiState((s) => ({ ...s, collapsed }));
	const setDrafts = (update: (drafts: AskUiState["drafts"]) => AskUiState["drafts"]) =>
		setUiState((s) => ({ ...s, drafts: update(s.drafts) }));
	const cancel = () => {
		if (stateKey) askUiStates.delete(stateKey);
		onCancel();
	};
	const [focusNoteLabel, setFocusNoteLabel] = useState<string | null>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const dragRef = useRef<{ pointerId: number; y: number; height: number } | null>(null);
	const resizeDock = (height: number) => setUiState((s) => ({
		...s, dockHeight: Math.min(Math.max(180, height), Math.max(180, window.innerHeight * 0.85)),
	}));
	const bodyRef = useRef<HTMLDivElement>(null);
	const [bodyOverflows, setBodyOverflows] = useState(false);
	const otherInputRef = useRef<HTMLTextAreaElement>(null);
	const textInputRef = useRef<HTMLInputElement>(null);
	const textAreaRef = useRef<HTMLTextAreaElement>(null);
	const noteInputRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
	const question = spec.questions[current];
	const isText = question.kind === "text";
	const { options, multi } = question;
	const showOther = !isText && question.hasOther !== false;
	const draft = drafts[current] ?? initialDraft(question);
	const otherIdx = options.length;
	const rowCount = showOther ? options.length + 1 : options.length;
	const rec = validRecommended(question);
	const answers = spec.questions.map((q, i) => {
		const d = drafts[i];
		return d ? answerOf(q, d) : undefined;
	});
	const missing = unansweredQuestions(spec, answers, startIndex);
	const isLast = current === total - 1;

	useEffect(() => {
		if (isText) {
			if (question.multiline) textAreaRef.current?.focus();
			else textInputRef.current?.focus();
		} else {
			panelRef.current?.focus();
		}
	}, [current, isText, question.multiline]);

	useEffect(() => {
		if (!focusNoteLabel) return;
		noteInputRefs.current[focusNoteLabel]?.focus();
		setFocusNoteLabel(null);
	}, [focusNoteLabel]);

	const answeredItems = total > 1
		? spec.questions
				.map((q, i) => {
					if (i === current) return null;
					const a = answers[i];
					const done = i < startIndex || (a !== undefined && isAnswerSubmittable(q, a));
					if (!done) return null;
					const summary = a ? summarizeAnswer(q, a, locale) : "";
					if (!summary && i >= startIndex) return null;
					return { index: i, question: q, summary, disabled: busy || i < startIndex };
				})
				.filter((x): x is NonNullable<typeof x> => x !== null)
		: [];

	useEffect(() => {
		if (variant !== "aside") {
			setBodyOverflows(false);
			return;
		}
		const el = bodyRef.current;
		if (!el) return;
		const check = () => {
			setBodyOverflows(el.scrollHeight > el.clientHeight + 1);
		};
		check();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(check);
		ro.observe(el);
		return () => ro.disconnect();
	}, [variant, current, question.question, question.context, isText, draft.text, answeredItems.length]);

	const update = (patch: Partial<Draft>) =>
		setDrafts((ds) => {
			const next = [...ds];
			next[current] = { ...(ds[current] ?? initialDraft(question)), ...patch };
			return next;
		});

	const goTo = (i: number) => {
		if (i < startIndex || i >= total) return;
		setDrafts((ds) => {
			if (ds[i]) return ds;
			const next = [...ds];
			next[i] = initialDraft(spec.questions[i]);
			return next;
		});
		setUiState((s) => ({ ...s, current: i, contextExpanded: false }));
	};

	const submitAll = () => {
		if (busy) return;
		if (missing.length) goTo(missing[0]);
		else {
			if (stateKey) askUiStates.delete(stateKey);
			onSubmit(answers);
		}
	};

	const activate = (i: number) => {
		if (showOther && i === otherIdx) {
			update({ cursor: i });
			otherInputRef.current?.focus();
			return;
		}
		if (i < 0 || i >= options.length) return;
		const label = options[i].label;
		if (multi) {
			setDrafts((ds) => {
				const next = [...ds];
				const cur = ds[current] ?? initialDraft(question);
				const s = cur.selected;
				next[current] = {
					...cur,
					cursor: i,
					selected: s.includes(label) ? s.filter((l) => l !== label) : [...s, label],
				};
				return next;
			});
			return;
		}
		// Selecting a radio option never auto-advances; user confirms with 下一步 / 提交.
		update({ cursor: i, selected: [label], custom: "" });
	};

	const selectOptionForNote = (label: string, i: number) => {
		setDrafts((ds) => {
			const next = [...ds];
			const cur = ds[current] ?? initialDraft(question);
			const selected = multi
				? cur.selected.includes(label)
					? cur.selected
					: [...cur.selected, label]
				: [label];
			next[current] = {
				...cur,
				cursor: i,
				selected,
				...(multi ? {} : { custom: "" }),
			};
			return next;
		});
	};

	const updateOptionNote = (label: string, i: number, value: string) => {
		setDrafts((ds) => {
			const next = [...ds];
			const cur = ds[current] ?? initialDraft(question);
			const selected = multi
				? cur.selected.includes(label)
					? cur.selected
					: [...cur.selected, label]
				: [label];
			next[current] = {
				...cur,
				cursor: i,
				selected,
				...(multi ? {} : { custom: "" }),
				notes: { ...(cur.notes ?? {}), [label]: value },
			};
			return next;
		});
	};

	const openOptionNote = (label: string, i: number) => {
		selectOptionForNote(label, i);
		setFocusNoteLabel(label);
	};

	const onKeyDown = (e: React.KeyboardEvent) => {
		if (isComposing(e) || busy) return;
		const target = e.target as HTMLElement | null;
		const inTextarea = target?.tagName === "TEXTAREA";
		const inTextEntry =
			target?.tagName === "INPUT" || inTextarea || target?.isContentEditable === true;
		const plain = !e.metaKey && !e.ctrlKey && !e.altKey;

		if (e.key === "Escape") {
			claimEscape(e);
			if (inTextEntry) {
				target?.blur();
				panelRef.current?.focus();
			} else if (variant === "dock") {
				setCollapsed(true);
			}
			return;
		}
		if (e.key === "Enter") {
			if (inTextarea) {
				const submitOnEnter = target?.getAttribute("data-ask-enter") === "submit";
				if (submitOnEnter) {
					if (!e.shiftKey) {
						e.preventDefault();
						if (isLast) submitAll();
						else goTo(current + 1);
					}
					return;
				}
				if (e.metaKey || e.ctrlKey) {
					e.preventDefault();
					if (isLast) submitAll();
					else goTo(current + 1);
				}
				return;
			}
			if (!e.shiftKey) {
				e.preventDefault();
				if (isLast) submitAll();
				else goTo(current + 1);
				return;
			}
		}
		if (inTextEntry) return;
		if (!isText && rowCount > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
			e.preventDefault();
			const next = (draft.cursor + (e.key === "ArrowDown" ? 1 : -1) + rowCount) % rowCount;
			update({ cursor: next });
			if (showOther && next === otherIdx) otherInputRef.current?.focus();
			else panelRef.current?.focus();
			return;
		}
		if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && plain) {
			e.preventDefault();
			goTo(current + (e.key === "ArrowRight" ? 1 : -1));
			return;
		}
		if (e.key === " " && !isText && draft.cursor < options.length) {
			e.preventDefault();
			activate(draft.cursor);
			return;
		}
		if (/^[1-9]$/.test(e.key) && plain && !isText) {
			const i = Number(e.key) - 1;
			if (i < rowCount) {
				e.preventDefault();
				activate(i);
			}
			return;
		}
		// Typing while focused on choice panel jumps into the free-text Other row if available.
		if (e.key.length === 1 && plain && showOther) {
			update({ cursor: otherIdx });
			otherInputRef.current?.focus();
		}
	};

	const ghostBtn =
		"inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--line)] px-2.5 py-1 text-xs font-medium text-[var(--text-60)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] disabled:opacity-50";
	const primaryBtn =
		"inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-[var(--text)] px-2.5 py-1 text-xs font-medium text-[var(--bg)] transition-colors hover:opacity-90 disabled:opacity-50";
	const enterAction = isLast ? t("ask.hintSubmit") : t("ask.hintNext");
	const hintLine = isText
		? question.multiline
			? `${t("ask.hintMultiline", { action: enterAction })}${total > 1 ? t("ask.hintSwitch") : ""}${t("ask.hintEsc")}`
			: `${t("ask.hintText")}${total > 1 ? t("ask.hintSwitch") : ""}${t("ask.hintEnter", { action: enterAction })}${t("ask.hintEsc")}`
		: `${multi ? t("ask.hintMulti") : t("ask.hintSingle")}${total > 1 ? t("ask.hintSwitch") : ""}${t("ask.hintEnter", { action: enterAction })}${t("ask.hintEsc")}`;

	if (collapsed && variant === "dock") {
		return (
			<div className="my-2 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)] px-3 py-2 text-[var(--text)]">
				<div className="min-w-0 flex-1">
					<div className="truncate text-xs font-medium">{question.question}</div>
					<div className="text-[11px] text-[var(--text-40)]">
						{hasComposerDraft ? t("ask.draftPreservedHint") : t("ask.collapsedPrompt")}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<button type="button" disabled={busy} onClick={cancel} className={ghostBtn}>
						{t("ask.skip")}
					</button>
					<button type="button" onClick={() => setCollapsed(false)} className={primaryBtn}>
						{t("ask.expandToAnswer")}
					</button>
				</div>
			</div>
		);
	}

	const progressDots = total > 1 && (
		<span className="flex items-center gap-1">
			{spec.questions.map((q, i) => {
				const a = answers[i];
				const done = i < startIndex || (a !== undefined && isAnswerSubmittable(q, a));
				return (
					<button
						key={`${q.id}-${i}`}
						type="button"
						disabled={busy || i < startIndex}
						aria-label={t("ask.questionAria", { index: i + 1 })}
						title={t("ask.questionAria", { index: i + 1 })}
						onClick={() => goTo(i)}
						className="flex h-3 w-4 shrink-0 items-center justify-center"
					>
						<span
							style={{ transform: i === current ? "scaleX(1)" : "scaleX(0.375)" }}
							className={`block h-1.5 w-4 origin-center rounded-full transition-[transform,opacity,background-color] duration-200 ease-[var(--ease-out)] motion-reduce:transition-none ${
								i === current
									? "bg-[var(--text)] opacity-100"
									: done
										? "bg-[var(--text-60)] opacity-85"
										: "bg-[var(--line)] opacity-60"
							}`}
						/>
					</button>
				);
			})}
		</span>
	);
	const hasDistinctHeader = Boolean(question.header && question.header !== question.question);
	const hasAsideMeta = hasDistinctHeader || total > 1 || (!isText && multi) || Boolean(question.required);
	const dockHeader = (
		<div data-ask-region="header" className="shrink-0 border-b border-[var(--border-divider)] px-3.5 py-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-40)]">
			{hasDistinctHeader && (
				<span className="whitespace-nowrap rounded border border-[var(--line)] px-1.5 py-px text-[var(--text-60)]">
					{question.header}
				</span>
			)}
			<span className="whitespace-nowrap tabular-nums">
				{t("ask.questionProgress", { current: current + 1, total })}
			</span>
			{!isText && multi && <span className="whitespace-nowrap">{t("ask.multiSelect")}</span>}
			{question.required && (
				<span className="whitespace-nowrap rounded border border-[var(--line)] px-1.5 py-px text-[var(--text-60)]">
					{t("ask.required")}
				</span>
			)}
			<div className="ml-auto flex items-center gap-1">
				{progressDots}
				<button
					type="button"
					onClick={() => setCollapsed(true)}
					aria-label={t("chat.ask.collapse")}
					title={t("chat.ask.collapse")}
					className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-40)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
				>
					<ChevronDown size={14} />
				</button>
			</div>
		</div>
	);
	const asideHeader = hasAsideMeta && (
		<div data-ask-region="header" className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-40)]">
			{hasDistinctHeader && (
				<span className="whitespace-nowrap rounded border border-[var(--line)] px-1.5 py-px text-[var(--text-60)]">
					{question.header}
				</span>
			)}
			{total > 1 && (
				<span className="whitespace-nowrap tabular-nums">
					{t("ask.questionProgress", { current: current + 1, total })}
				</span>
			)}
			{!isText && multi && <span className="whitespace-nowrap">{t("ask.multiSelect")}</span>}
			{question.required && (
				<span className="whitespace-nowrap rounded border border-[var(--line)] px-1.5 py-px text-[var(--text-60)]">
					{t("ask.required")}
				</span>
			)}
			{total > 1 && <div className="ml-auto flex items-center">{progressDots}</div>}
		</div>
	);
	const longContext = Boolean(question.context && (question.context.length > 180 || question.context.split("\n").length > 3));
	const questionBody = (
		<>
			<div className={`${variant === "aside" ? "" : "mt-1.5 "}whitespace-pre-wrap text-[13px] font-medium`}>
				{question.question}
			</div>
			{question.context && (
				<div className={`mt-1 whitespace-pre-wrap text-[12px] leading-relaxed text-[var(--text-60)] ${variant === "dock" && longContext && !contextExpanded ? "line-clamp-3" : ""}`}>
					{question.context}
				</div>
			)}
			{variant === "dock" && longContext && (
				<button type="button" aria-expanded={contextExpanded} onClick={() => setUiState((s) => ({ ...s, contextExpanded: !s.contextExpanded }))} className="mt-1 text-[11px] text-[var(--text-40)] hover:text-[var(--text)]">
					{t(contextExpanded ? "ask.collapseContext" : "ask.expandContext")}
				</button>
			)}
			{isText ? (
				question.multiline ? (
					<textarea
						ref={textAreaRef}
						rows={3}
						value={draft.text ?? ""}
						disabled={busy}
						placeholder={question.placeholder ?? t("ask.textPlaceholder")}
						onChange={(e) => update({ text: e.target.value })}
						className="mt-2 max-h-[180px] w-full resize-y rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 py-2 text-[13px] text-[var(--text)] outline-none transition-colors focus:border-[var(--text-40)] placeholder:text-[var(--text-40)]"
					/>
				) : (
					<input
						ref={textInputRef}
						type={TEXT_INPUT_TYPES[question.inputType ?? "text"] ?? "text"}
						value={draft.text ?? ""}
						disabled={busy}
						placeholder={question.placeholder ?? t("ask.textPlaceholder")}
						onChange={(e) => update({ text: e.target.value })}
						className="mt-2 w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 py-1.5 text-[13px] text-[var(--text)] outline-none transition-colors focus:border-[var(--text-40)] placeholder:text-[var(--text-40)]"
					/>
				)
			) : null}
		</>
	);
	const optionsBody = (!isText || hasComposerDraft) && (
		<div data-ask-region="options" className={variant === "aside" ? "shrink-0 max-h-[55%] overflow-y-auto px-3.5 pt-1 pb-2.5" : "mt-2"}>
			{!isText && (
				<div className={variant === "aside" ? "flex flex-col gap-1" : "mt-2 flex flex-col gap-1"}>
					{options.map((o, i) => {
						const on = draft.selected.includes(o.label) && (multi || !draft.custom.trim());
						const noteVal = draft.notes?.[o.label] ?? "";
						const showNoteInput = on || noteVal.length > 0;
						return (
							<div
								key={`${o.label}-${i}`}
								onMouseEnter={() => update({ cursor: i })}
								className={`rounded-lg border transition-colors ${
									on
										? "border-[var(--text-40)] bg-[var(--ghost-hover)]"
										: draft.cursor === i
											? "border-transparent bg-[var(--ghost-hover)]"
											: "border-transparent"
								}`}
							>
								<div className="flex items-start gap-2 px-2 py-1.5">
									<button
										type="button"
										disabled={busy}
										aria-pressed={on}
										onClick={() => activate(i)}
										className="flex min-w-0 flex-1 items-start gap-2 text-left disabled:opacity-50"
									>
										<span
											className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center whitespace-nowrap rounded-md border text-[11px] font-medium tabular-nums transition-colors ${
												on
													? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]"
													: "border-[var(--line)] bg-[var(--bg)] text-[var(--text-60)]"
											}`}
										>
											{i + 1}
										</span>
										{multi && (
											<span
												className={`mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${on ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--text-40)]"}`}
											>
												{on && <Check size={10} strokeWidth={3} />}
											</span>
										)}
										<span className="min-w-0 flex-1 pt-0.5">
											<span className={`text-[13px] ${on && !multi ? "font-medium" : ""}`}>
												{o.label}
											</span>
											{i === rec && (
												<span className="ml-1.5 whitespace-nowrap rounded border border-[var(--line)] px-1 py-px text-[10px] text-[var(--text-60)]">
													{t("ask.recommended")}
												</span>
											)}
											{o.description && (
												<span className="block whitespace-pre-wrap text-[12px] text-[var(--text-40)]">
													{o.description}
												</span>
											)}
										</span>
									</button>
									{!showNoteInput && (
										<button
											type="button"
											disabled={busy}
											onClick={() => openOptionNote(o.label, i)}
											className="mt-0.5 shrink-0 whitespace-nowrap rounded border border-[var(--line)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--text-60)] transition-colors hover:border-[var(--text-40)] hover:text-[var(--text)] disabled:opacity-50"
										>
											{t("ask.addNote")}
										</button>
									)}
									{!multi && (
										<span className="mt-1.5 flex w-[13px] shrink-0 items-center justify-center" aria-hidden={!on}>
											{on && <Check size={13} className="text-[var(--text-60)]" />}
										</span>
									)}
								</div>
								{showNoteInput && (
									<div className="px-2 pb-2 pl-9">
										<AutoGrowTextarea
											ref={(el) => {
												noteInputRefs.current[o.label] = el;
											}}
											data-ask-enter="submit"
											value={noteVal}
											disabled={busy}
											aria-label={t("ask.optionNoteAria", { option: o.label })}
											placeholder={t("ask.optionNotePlaceholder")}
											onFocus={() => selectOptionForNote(o.label, i)}
											onChange={(e) => updateOptionNote(o.label, i, e.target.value)}
											className="block w-full rounded-md border border-[var(--line)] bg-[var(--bg)] px-2 py-1 text-[12px] leading-snug text-[var(--text)] outline-none transition-colors focus:border-[var(--text-40)] placeholder:text-[var(--text-40)]"
										/>
									</div>
								)}
							</div>
						);
					})}
					{showOther && (
						<div
							className={`flex w-full items-start gap-2 rounded-lg border px-2 py-1.5 transition-colors ${
								draft.custom.trim()
									? "border-[var(--text-40)] bg-[var(--ghost-hover)]"
									: draft.cursor === otherIdx
										? "border-transparent bg-[var(--ghost-hover)]"
										: "border-transparent"
							}`}
							onMouseEnter={() => update({ cursor: otherIdx })}
						>
							<span
								className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center whitespace-nowrap rounded-md border text-[11px] font-medium tabular-nums transition-colors ${
									draft.custom.trim()
										? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]"
										: "border-[var(--line)] bg-[var(--bg)] text-[var(--text-60)]"
								}`}
							>
								{otherIdx + 1}
							</span>
							<AutoGrowTextarea
								ref={otherInputRef}
								data-ask-enter="submit"
								value={draft.custom}
								disabled={busy}
								onFocus={() => update({ cursor: otherIdx })}
								onChange={(e) => update({ custom: e.target.value })}
								placeholder={multi ? t("ask.notesOptional") : t("ask.otherLabel")}
								className="block min-w-0 flex-1 bg-transparent pt-0.5 text-[13px] leading-snug outline-none placeholder:text-[var(--text-40)]"
							/>
						</div>
					)}
				</div>
			)}
			{hasComposerDraft && (
				<div className="mt-2 rounded-lg border border-[var(--line)] bg-[var(--bg)]/50 px-2.5 py-1 text-[11px] text-[var(--text-60)]">
					{t("ask.draftPreservedHint")}
				</div>
			)}
		</div>
	);
	const unansweredText = isLast && missing.length > 0
		? t("ask.unanswered", {
				questions: missing
					.map((i) => t("ask.questionAria", { index: i + 1 }))
					.join(locale === "zh-CN" ? "、" : ", "),
			})
		: null;
	const footer = variant === "aside" ? (
		<div data-ask-region="footer" className="shrink-0 border-t border-[var(--border-divider)] px-3.5 py-2.5">
			{unansweredText && (
				<div className="mb-1.5 truncate text-[11px] text-[var(--text-40)]">
					{unansweredText}
				</div>
			)}
			<div className="flex items-center gap-2">
				<button
					type="button"
					disabled={busy}
					onClick={cancel}
					className="inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 py-1 text-xs text-[var(--text-40)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] disabled:opacity-50"
				>
					{t("ask.skip")}
				</button>
				<div className="ml-auto flex shrink-0 items-center gap-1.5">
					{total > 1 && (
						<button
							type="button"
							disabled={busy || current <= startIndex}
							onClick={() => goTo(current - 1)}
							className={ghostBtn}
						>
							{t("ask.prevQuestion")}
						</button>
					)}
					{isLast ? (
						<button
							type="button"
							disabled={busy || missing.length > 0}
							onClick={submitAll}
							className={primaryBtn}
						>
							{busy && <Loader2 size={12} className="animate-spin" />}
							{t("ask.submit")}
						</button>
					) : (
						<button type="button" disabled={busy} onClick={() => goTo(current + 1)} className={primaryBtn}>
							{t("ask.nextQuestion")}
						</button>
					)}
				</div>
			</div>
		</div>
	) : (
		<div data-ask-region="footer" className="shrink-0 border-t border-[var(--border-divider)] px-3.5 py-2.5 flex flex-wrap items-center gap-2">
			<span className="min-w-0 flex-1 text-[11px] text-[var(--text-40)]">
				{unansweredText ?? hintLine}
			</span>
			<button type="button" disabled={busy} onClick={cancel} className={ghostBtn}>
				{t("ask.skip")}
			</button>
			{total > 1 && (
				<button
					type="button"
					disabled={busy || current <= startIndex}
					onClick={() => goTo(current - 1)}
					className={ghostBtn}
				>
					{t("ask.prevQuestion")}
				</button>
			)}
			{isLast ? (
				<button
					type="button"
					disabled={busy || missing.length > 0}
					onClick={submitAll}
					className={primaryBtn}
				>
					{busy && <Loader2 size={12} className="animate-spin" />}
					{t("ask.submit")}
				</button>
			) : (
				<button type="button" disabled={busy} onClick={() => goTo(current + 1)} className={primaryBtn}>
					{t("ask.nextQuestion")}
				</button>
			)}
		</div>
	);
	return (
		<div
			ref={panelRef}
			tabIndex={-1}
			onKeyDown={onKeyDown}
			data-ask-variant={variant}
			style={variant === "dock" ? {
				height: dockHeight,
				maxHeight: dockHeight ? "85vh" : compact ? "min(60vh, 460px)" : "min(68vh, 560px)",
			} : undefined}
			className={variant === "aside"
				? "flex h-full min-h-0 flex-col overflow-hidden text-[var(--text)] outline-none"
				: "my-2 flex min-h-0 flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)] text-[var(--text)] outline-none"}
		>
			{variant === "dock" && (
				<div
					role="separator"
					tabIndex={0}
					aria-orientation="horizontal"
					aria-label={t("ask.resizeHandleAria")}
					aria-valuenow={dockHeight ? Math.round(dockHeight) : undefined}
					onPointerDown={(e) => {
						if (dragRef.current || e.button !== 0) return;
						e.preventDefault();
						dragRef.current = { pointerId: e.pointerId, y: e.clientY, height: panelRef.current?.getBoundingClientRect().height ?? 300 };
						e.currentTarget.setPointerCapture?.(e.pointerId);
					}}
					onPointerMove={(e) => {
						const drag = dragRef.current;
						if (drag?.pointerId === e.pointerId) resizeDock(drag.height + drag.y - e.clientY);
					}}
					onPointerUp={() => { dragRef.current = null; }}
					onPointerCancel={() => { dragRef.current = null; }}
					onLostPointerCapture={() => { dragRef.current = null; }}
					onKeyDown={(e) => {
						if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
						e.preventDefault();
						e.stopPropagation();
						resizeDock((panelRef.current?.getBoundingClientRect().height ?? 300) + (e.key === "ArrowUp" ? 24 : -24));
					}}
					className="h-3.5 shrink-0 flex items-center justify-center cursor-ns-resize touch-none outline-none focus-visible:bg-[var(--ghost-hover)]"
				>
					<span className="h-1 w-9 rounded-full bg-[var(--text-20)]" />
				</div>
			)}
			{variant === "aside" ? (
				<div data-ask-region="flow" className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden">
					{answeredItems.length > 0 && (
						<div
							data-ask-region="answered"
							className="max-h-[24%] shrink-0 space-y-1 overflow-y-auto px-3.5 pt-2 pb-1.5"
						>
							{answeredItems.map((item) => (
								<button
									key={`${item.question.id}-${item.index}`}
									type="button"
									disabled={item.disabled}
									onClick={() => goTo(item.index)}
									title={`${item.question.question}${item.summary ? ` — ${item.summary}` : ""}`}
									className="flex w-full items-center gap-1.5 rounded-lg bg-[var(--ghost-hover)]/60 px-2.5 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--ghost-hover)] disabled:opacity-60"
								>
									<span className="shrink-0 tabular-nums text-[var(--text-40)]">
										{item.index + 1}.
									</span>
									<span className="min-w-0 flex-1 truncate text-[var(--text-60)]">
										{item.question.header || item.question.question}
									</span>
									{item.summary && (
										<span className="max-w-[55%] shrink-0 truncate font-medium text-[var(--text)]">
											{item.summary}
										</span>
									)}
								</button>
							))}
						</div>
					)}
					<div
						ref={bodyRef}
						data-ask-region="body"
						className={`min-h-0 shrink overflow-y-auto px-3.5 pt-2.5 ${optionsBody ? "pb-1.5" : "pb-2.5"} ${
							bodyOverflows && optionsBody ? "border-b border-[var(--border-divider)]" : ""
						}`}
					>
						{asideHeader}
						{questionBody}
					</div>
					{optionsBody}
				</div>
			) : (
				<>
					{dockHeader}
					<div data-ask-region="body" className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
						{questionBody}
						{optionsBody}
					</div>
				</>
			)}
			{footer}
		</div>
	);
}
