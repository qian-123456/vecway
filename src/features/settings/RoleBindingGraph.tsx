/**
 * 模型角色连线图：左子代理，右 @模型角色与独立直连模型。
 * 只负责图内交互（双搜索、关联筛选、连线与离屏定位、引用者名单）；下方单一编辑器、
 * 撤销、标题与跨区跳转由父组件负责。
 */
import { LocateFixed, X } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../stores/language";
import { type AssignmentRow, matchesQuery } from "./agentModelAssignments";
import type { AssignmentContext } from "./ModelRoleTables";
import { splitRoleValue } from "./modelRoles";
import { bindingKey, bindingTarget } from "./roleBindings";
import { Button, INPUT_CLASS } from "./ui";
import "./RoleBindingGraph.css";

export interface RoleBindingGraphProps {
	rows: AssignmentRow[];
	/** External page search query. */
	query: string;
	/** `agent:名字` / `role:名字` / `model:selector` or null. */
	selected: string | null;
	onSelect: (key: string | null) => void;
	ctx: AssignmentContext;
}

type OffKey = "lt" | "lb" | "rt" | "rb";
interface OffItem {
	key: string;
	label: string;
}
type OffMap = Record<OffKey, OffItem[]>;
const OFF_KEYS: OffKey[] = ["lt", "lb", "rt", "rb"];
const EMPTY_OFF: OffMap = { lt: [], lb: [], rt: [], rb: [] };
const SVG_NS = "http://www.w3.org/2000/svg";

interface RevealReq {
	key: string;
	center: boolean;
	force: boolean;
	tries: number;
}

function sameOff(a: OffMap, b: OffMap): boolean {
	return OFF_KEYS.every((k) => {
		const x = a[k];
		const y = b[k];
		return x.length === y.length && x.every((it, i) => it.key === y[i].key);
	});
}

function roleColor(roleName: string): string {
	let h = 5381;
	for (let i = 0; i < roleName.length; i++) h = ((h << 5) + h + roleName.charCodeAt(i)) | 0;
	return `var(--rbg-role-${(Math.abs(h) % 6) + 1})`;
}

function targetColor(target: string | null): string {
	if (target?.startsWith("role:")) return roleColor(target.slice(5));
	return "var(--rbg-direct)";
}

function reduceMotion(): boolean {
	return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Scroll only the list container (never the surrounding page/dialog). Returns false if node is not rendered. */
function scrollNodeIntoList(list: HTMLElement, el: HTMLElement, center: boolean, force: boolean): boolean {
	const lr = list.getBoundingClientRect();
	const er = el.getBoundingClientRect();
	if (lr.height === 0) {
		// Zero-layout environment (tests / hidden container): best-effort native hook.
		try {
			el.scrollIntoView?.({ block: "nearest" });
		} catch {
			/* optional in non-browser hosts */
		}
		return true;
	}
	const out = er.bottom < lr.top + 6 || er.top > lr.bottom - 6;
	if (!out && !force) return true;
	const top = center
		? er.top - lr.top + list.scrollTop - (list.clientHeight - er.height) / 2
		: list.scrollTop + (er.top < lr.top + 6 ? er.top - lr.top - 10 : er.bottom - lr.bottom + 10);
	const maxTop = Math.max(0, list.scrollHeight - list.clientHeight);
	const clamped = Math.max(0, Math.min(maxTop, top));
	try {
		list.scrollTo({ top: clamped, behavior: reduceMotion() ? "auto" : "smooth" });
	} catch {
		list.scrollTop = clamped;
	}
	return true;
}

function listHasOutOfView(list: HTMLElement | null, el: HTMLElement | undefined): boolean {
	if (!list || !el || !el.isConnected) return true;
	const lr = list.getBoundingClientRect();
	const er = el.getBoundingClientRect();
	if (lr.height === 0) return true;
	return er.bottom < lr.top + 4 || er.top > lr.bottom - 4;
}

/** Uniform second line for role/agent nodes: selector + thinking on the left, source/usage state on the right. */
function NodeDetail({ row, ctx }: { row: AssignmentRow; ctx: AssignmentContext }) {
	const { t } = useT();
	const e = row.effective;
	const usageUsers = row.kind === "role" && row.group === "custom" ? (ctx.roleUsers.get(row.name) ?? []) : null;
	return (
		<span className="rbg-detail">
			{e.error ? (
				<span className="rbg-detail-err">{e.error}</span>
			) : e.model ? (
				<span className="rbg-sel">{splitRoleValue(e.model).selector}</span>
			) : (
				<span className="rbg-detail-dim">
					{e.level === 4
						? ctx.sessionSelected
							? t("settingsModels.followSessionUnset")
							: t("settingsModels.followSessionNoSession")
						: t("settingsModels.notSet")}
				</span>
			)}
			{row.thinking && !e.error && (
				<>
					<span className="rbg-sep" aria-hidden>
						·
					</span>
					<span className="rbg-think">{row.thinking}</span>
				</>
			)}
			{row.projectShadowed && (
				<span
					className="rbg-warn"
					title={t("settingsModels.globalShadowedBadge")}
					aria-label={t("settingsModels.globalShadowedBadge")}
				>
					!
				</span>
			)}
			{ctx.scope === "project" && e.inherited && <span className="rbg-side-note">{t("settingsModels.inheritGlobalChip")}</span>}
			{usageUsers && (
				<span
					className="rbg-side-note"
					title={
						usageUsers.length === 0
							? t("settingsModels.unreferencedRoleTitle")
							: usageUsers.join(t("settingsModels.listSep"))
					}
				>
					{usageUsers.length === 0
						? t("settingsModels.unreferencedRoleBadge")
						: t("settingsModels.usedByCountBadge", { count: usageUsers.length })}
				</span>
			)}
		</span>
	);
}

export function RoleBindingGraph({ rows, query, selected, onSelect, ctx }: RoleBindingGraphProps) {
	const { t } = useT();
	const [lq, setLq] = useState("");
	const [rq, setRq] = useState("");
	const [onlyRelated, setOnlyRelated] = useState(false);
	const [onlyUnreferenced, setOnlyUnreferenced] = useState(false);
	const [msg, setMsg] = useState("");
	const [flashKey, setFlashKey] = useState<string | null>(null);
	const [offBadges, setOffBadges] = useState<OffMap>(EMPTY_OFF);

	const rootRef = useRef<HTMLDivElement>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const svgRef = useRef<SVGSVGElement>(null);
	const leftListRef = useRef<HTMLDivElement>(null);
	const rightListRef = useRef<HTMLDivElement>(null);
	const leftEls = useRef(new Map<string, HTMLDivElement>());
	const rightEls = useRef(new Map<string, HTMLDivElement>());
	const pathPool = useRef<SVGPathElement[]>([]);
	const rafRef = useRef(0);
	const flashTimer = useRef<number | undefined>(undefined);
	const revealQueue = useRef<RevealReq[]>([]);
	const offCurrent = useRef<OffMap>(EMPTY_OFF);
	const offCursor = useRef<Record<OffKey, number>>({ lt: 0, lb: 0, rt: 0, rb: 0 });
	const navRef = useRef(0);

	// ── Derived graph model ──────────────────────────────────────────
	const agentRows = useMemo(() => rows.filter((r) => r.kind === "agent"), [rows]);
	const roleRows = useMemo(() => rows.filter((r) => r.kind === "role"), [rows]);

	const targetByAgentKey = useMemo(() => {
		const m = new Map<string, string | null>();
		for (const a of agentRows) m.set(bindingKey(a), bindingTarget(a));
		return m;
	}, [agentRows]);

	const referrersByTarget = useMemo(() => {
		const m = new Map<string, AssignmentRow[]>();
		for (const a of agentRows) {
			const tKey = targetByAgentKey.get(bindingKey(a)) ?? null;
			if (!tKey) continue;
			const arr = m.get(tKey);
			if (arr) arr.push(a);
			else m.set(tKey, [a]);
		}
		return m;
	}, [agentRows, targetByAgentKey]);

	const directTargets = useMemo(() => {
		const list = Array.from(referrersByTarget.keys()).filter((k) => k.startsWith("model:"));
		list.sort((a, b) => a.slice(6).localeCompare(b.slice(6)));
		if (selected?.startsWith("model:") && !list.includes(selected)) list.push(selected);
		return list;
	}, [referrersByTarget, selected]);

	const selectedRefs = useMemo(
		() => (selected && (selected.startsWith("role:") || selected.startsWith("model:")) ? (referrersByTarget.get(selected) ?? []) : []),
		[selected, referrersByTarget],
	);

	const relatedAgentKeys = useMemo(() => {
		const set = new Set<string>();
		if (!selected) return set;
		if (selected.startsWith("agent:")) {
			const st = targetByAgentKey.get(selected) ?? null;
			for (const a of agentRows) {
				const k = bindingKey(a);
				if (k === selected || (st !== null && targetByAgentKey.get(k) === st)) set.add(k);
			}
			set.add(selected);
		} else {
			for (const a of agentRows) {
				const k = bindingKey(a);
				if (targetByAgentKey.get(k) === selected) set.add(k);
			}
		}
		return set;
	}, [selected, agentRows, targetByAgentKey]);

	const linkedKeys = useMemo(() => {
		const set = new Set<string>();
		if (!selected) return set;
		set.add(selected);
		if (selected.startsWith("agent:")) {
			const tKey = targetByAgentKey.get(selected) ?? null;
			if (tKey) set.add(tKey);
		} else {
			for (const u of selectedRefs) set.add(bindingKey(u));
		}
		return set;
	}, [selected, targetByAgentKey, selectedRefs]);

	const leftFields = useCallback(
		(a: AssignmentRow): (string | null)[] => {
			const tKey = targetByAgentKey.get(bindingKey(a)) ?? null;
			return [
				a.name,
				a.label,
				a.effective.model,
				tKey,
				tKey?.startsWith("role:") ? `@${tKey.slice(5)}` : tKey ? tKey.slice(6) : null,
			];
		},
		[targetByAgentKey],
	);

	const roleFields = useCallback(
		(r: AssignmentRow): (string | null)[] => [r.name, `@${r.name}`, r.label, r.effective.model, ctx.roles[r.name]],
		[ctx.roles],
	);

	const onlyRelatedActive = onlyRelated && selected !== null;

	const visibleAgents = useMemo(
		() =>
			agentRows.filter(
				(a) =>
					(!onlyRelatedActive || relatedAgentKeys.has(bindingKey(a))) &&
					matchesQuery(lq, leftFields(a)) &&
					matchesQuery(query, leftFields(a)),
			),
		[agentRows, onlyRelatedActive, relatedAgentKeys, lq, query, leftFields],
	);

	const visibleRoles = useMemo(
		() =>
			roleRows.filter((r) => {
				if (onlyUnreferenced && (referrersByTarget.get(bindingKey(r))?.length ?? 0) > 0) return false;
				return matchesQuery(rq, roleFields(r)) && matchesQuery(query, roleFields(r));
			}),
		[roleRows, onlyUnreferenced, referrersByTarget, rq, query, roleFields],
	);

	const visibleModels = useMemo(
		() =>
			directTargets.filter((tKey) => {
				if (onlyUnreferenced) return false;
				const users = referrersByTarget.get(tKey) ?? [];
				const fields = [tKey, tKey.slice(6), ...users.map((u) => u.name)];
				return matchesQuery(rq, fields) && matchesQuery(query, fields);
			}),
		[directTargets, onlyUnreferenced, referrersByTarget, rq, query],
	);

	// ── Wire drawing (direct SVG DOM updates; React state only for off-screen badges) ──
	const drawDataRef = useRef({ agentRows, targetByAgentKey, selected });
	drawDataRef.current = { agentRows, targetByAgentKey, selected };

	const drawWires = useCallback(() => {
		const svg = svgRef.current;
		const stage = stageRef.current;
		const ll = leftListRef.current;
		const rl = rightListRef.current;
		if (!svg || !stage || !ll || !rl) return;
		const pool = pathPool.current;
		const S = stage.getBoundingClientRect();
		const L = ll.getBoundingClientRect();
		const R = rl.getBoundingClientRect();
		if (S.width <= 0 || S.height <= 0 || L.height <= 0 || R.height <= 0) {
			for (const p of pool) p.remove();
			pool.length = 0;
			if (!sameOff(offCurrent.current, EMPTY_OFF)) {
				offCurrent.current = EMPTY_OFF;
				setOffBadges(EMPTY_OFF);
			}
			return;
		}

		const Lt = L.top - S.top;
		const Lb = L.bottom - S.top;
		const Rt = R.top - S.top;
		const Rb = R.bottom - S.top;
		const nextOff: OffMap = { lt: [], lb: [], rt: [], rb: [] };
		const { agentRows: allAgents, targetByAgentKey: targets, selected: sel } = drawDataRef.current;
		let used = 0;

		const clampEnd = (y: number, inside: boolean, top: number, bottom: number, isLeft: boolean, active: boolean, key: string, label: string): number => {
			if (inside) return Math.round(y);
			const above = y <= top;
			const slot: OffKey = `${isLeft ? "l" : "r"}${above ? "t" : "b"}` as OffKey;
			if (sel && !active) return above ? Math.round(top + 6) : Math.round(bottom - 6);
			const arr = nextOff[slot];
			const idx = arr.length;
			arr.push({ key, label });
			return Math.round(above ? top + 8 + Math.min(idx, 22) * 2.8 : bottom - 8 - Math.min(idx, 22) * 2.8);
		};

		for (const a of allAgents) {
			const ak = bindingKey(a);
			const tKey = targets.get(ak) ?? null;
			if (!tKey) continue;
			const le = leftEls.current.get(ak);
			const re = rightEls.current.get(tKey);
			if (!le || !re || !le.isConnected || !re.isConnected) continue;
			const act = !sel || sel === ak || sel === tKey;
			const lr = le.getBoundingClientRect();
			const rr = re.getBoundingClientRect();
			const y0 = (lr.top + lr.bottom) / 2 - S.top;
			const y1 = (rr.top + rr.bottom) / 2 - S.top;
			const aI = y0 > Lt + 2 && y0 < Lb - 2;
			const bI = y1 > Rt + 2 && y1 < Rb - 2;
			if (sel && !act && (!aI || !bI)) continue;

			const Y0 = clampEnd(y0, aI, Lt, Lb, true, act, ak, a.name);
			const Y1 = clampEnd(
				y1,
				bI,
				Rt,
				Rb,
				false,
				act,
				tKey,
				tKey.startsWith("role:") ? `@${tKey.slice(5)}` : tKey.slice(6),
			);
			const x0 = Math.round(lr.right - S.left);
			const x1 = Math.round(rr.left - S.left);
			const dx = Math.max(2, Math.round((x1 - x0) * 0.45));
			const d = `M${x0} ${Y0}C${x0 + dx} ${Y0},${x1 - dx} ${Y1},${x1} ${Y1}`;

			let p = pool[used];
			if (!p) {
				p = document.createElementNS(SVG_NS, "path");
				pool[used] = p;
				svg.appendChild(p);
			}
			p.setAttribute("d", d);
			p.setAttribute("fill", "none");
			p.setAttribute("stroke", targetColor(tKey));
			p.setAttribute("stroke-width", sel ? (act ? "2" : "1") : "1.25");
			p.setAttribute("stroke-linecap", "round");
			p.setAttribute("opacity", !sel ? "0.18" : act ? "0.95" : "0.05");
			if (tKey.startsWith("model:")) p.setAttribute("stroke-dasharray", "4 3");
			else p.removeAttribute("stroke-dasharray");
			p.setAttribute("data-edge-from", ak);
			p.setAttribute("data-edge-to", tKey);
			p.setAttribute("data-binding", tKey.startsWith("role:") ? "role" : "model");
			p.setAttribute("data-active", act ? "true" : "false");
			used++;
		}
		for (let i = pool.length - 1; i >= used; i--) pool[i].remove();
		pool.length = used;

		if (!sameOff(offCurrent.current, nextOff)) {
			offCurrent.current = nextOff;
			setOffBadges(nextOff);
		}
	}, []);

	const scheduleDraw = useCallback(() => {
		if (rafRef.current) return;
		if (typeof requestAnimationFrame !== "function") {
			drawWires();
			return;
		}
		rafRef.current = requestAnimationFrame(() => {
			rafRef.current = 0;
			drawWires();
		});
	}, [drawWires]);

	// ── Reveal queue ─────────────────────────────────────────────────
	const flushReveals = useCallback(() => {
		const q = revealQueue.current;
		if (!q.length) return;
		const keep: RevealReq[] = [];
		let dropped = false;
		for (const req of q) {
			const isLeft = req.key.startsWith("agent:");
			const list = isLeft ? leftListRef.current : rightListRef.current;
			const el = isLeft ? leftEls.current.get(req.key) : rightEls.current.get(req.key);
			if (el && list && scrollNodeIntoList(list, el, req.center, req.force)) continue;
			req.tries += 1;
			if (req.tries <= 4) keep.push(req);
			else dropped = true;
		}
		revealQueue.current = keep;
		if (dropped) setMsg(t("settingsModels.graphStatusHiddenBySearch"));
		scheduleDraw();
	}, [scheduleDraw, t]);

	const requestReveal = useCallback(
		(keys: string[], opts: { center?: boolean; force?: boolean } = {}) => {
			if (!keys.length) return;
			const needLeft = keys.some((k) => k.startsWith("agent:") && !leftEls.current.get(k)?.isConnected);
			const needRight = keys.some((k) => !k.startsWith("agent:") && !rightEls.current.get(k)?.isConnected);
			if (needLeft) {
				setLq("");
				setOnlyRelated(false);
			}
			if (needRight) {
				setRq("");
				setOnlyUnreferenced(false);
			}
			const center = opts.center ?? true;
			const force = opts.force ?? false;
			revealQueue.current = [
				...revealQueue.current.filter((r) => !keys.includes(r.key)),
				...keys.map((key) => ({ key, center, force, tries: 0 })),
			];
			flushReveals();
		},
		[flushReveals],
	);

	// Keep wires and reveals in sync after every commit (filter, selection, data, badges).
	useLayoutEffect(() => {
		flushReveals();
		drawWires();
	});

	useEffect(() => {
		const onResize = () => scheduleDraw();
		window.addEventListener("resize", onResize);
		let ro: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			ro = new ResizeObserver(() => scheduleDraw());
			if (stageRef.current) ro.observe(stageRef.current);
			if (leftListRef.current) ro.observe(leftListRef.current);
			if (rightListRef.current) ro.observe(rightListRef.current);
		}
		return () => {
			window.removeEventListener("resize", onResize);
			ro?.disconnect();
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafRef.current);
			rafRef.current = 0;
			clearTimeout(flashTimer.current);
		};
	}, [scheduleDraw]);

	// External or internal selection changes: report status and reveal the node (plus its counterpart).
	const targetByAgentRef = useRef(targetByAgentKey);
	targetByAgentRef.current = targetByAgentKey;
	const referrersRef = useRef(referrersByTarget);
	referrersRef.current = referrersByTarget;

	useEffect(() => {
		navRef.current = 0;
		// Selection itself is already shown by the highlighted row and inspector strip;
		// reserve the live status line for transient locate/align feedback so text never repeats.
		setMsg("");
		if (!selected) {
			setOnlyRelated(false);
			return;
		}
		if (selected.startsWith("agent:")) {
			const target = targetByAgentRef.current.get(selected) ?? null;
			requestReveal(target ? [selected, target] : [selected], { center: true });
		} else {
			const users = referrersRef.current.get(selected) ?? [];
			const first = users[0] ? bindingKey(users[0]) : null;
			requestReveal(first ? [selected, first] : [selected], { center: true });
		}
	}, [selected, requestReveal]);

	// Clear transient locate flash when selection moves elsewhere.
	useEffect(() => {
		setFlashKey(null);
	}, [selected]);

	const handleAlign = () => {
		if (!selected) return;
		let keys: string[] = [selected];
		if (selected.startsWith("agent:")) {
			const tKey = targetByAgentKey.get(selected) ?? null;
			keys = tKey ? [selected, tKey] : [selected];
		} else {
			const first = selectedRefs[0] ? bindingKey(selectedRefs[0]) : null;
			keys = first ? [selected, first] : [selected];
		}
		requestReveal(keys, { center: true, force: true });
		setMsg(t("settingsModels.graphStatusAligned"));
	};

	const handleClear = () => {
		setOnlyRelated(false);
		onSelect(null);
	};

	const flashNode = (key: string) => {
		setFlashKey(key);
		clearTimeout(flashTimer.current);
		flashTimer.current = window.setTimeout(() => setFlashKey(null), 1100);
	};

	const handleLocateNext = () => {
		if (!selectedRefs.length || !selected) return;
		const i = navRef.current % selectedRefs.length;
		navRef.current += 1;
		const row = selectedRefs[i];
		const key = bindingKey(row);
		flashNode(key);
		requestReveal([key], { center: true });
		setMsg(t("settingsModels.graphStatusLocateStep", { index: i + 1, total: selectedRefs.length, name: row.name }));
	};

	const handleOffJump = (slot: OffKey) => {
		const arr = offCurrent.current[slot];
		if (!arr.length) return;
		const isLeft = slot[0] === "l";
		const list = isLeft ? leftListRef.current : rightListRef.current;
		const map = isLeft ? leftEls.current : rightEls.current;
		const start = offCursor.current[slot] % arr.length;
		let pickIdx = start;
		for (let n = 0; n < arr.length; n++) {
			const idx = (start + n) % arr.length;
			if (listHasOutOfView(list, map.get(arr[idx].key))) {
				pickIdx = idx;
				break;
			}
		}
		offCursor.current[slot] = (pickIdx + 1) % arr.length;
		const item = arr[pickIdx];
		requestReveal([item.key], { center: true, force: true });
		setMsg(t("settingsModels.graphStatusLocated", { name: item.label }));
	};

	const handleNodeKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		const list = e.currentTarget.closest(".rbg-list");
		if (!list) return;
		const items = Array.from(list.querySelectorAll<HTMLButtonElement>(".rbg-node"));
		const idx = items.indexOf(e.currentTarget);
		const next = items[idx + (e.key === "ArrowDown" ? 1 : -1)];
		if (next) {
			e.preventDefault();
			next.focus();
		}
	};

	const handleRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.key !== "Escape" || !selected) return;
		e.stopPropagation();
		onSelect(null);
	};

	const nodeStateProps = (key: string) => {
		const isSel = selected === key;
		const isLinked = linkedKeys.has(key);
		return {
			"data-selected": isSel ? "true" : undefined,
			"data-linked": !isSel && isLinked ? "true" : undefined,
			"data-dim": selected !== null && !isSel && !isLinked ? "true" : undefined,
			"data-flash": flashKey === key ? "true" : undefined,
		};
	};

	const renderAgentNode = (a: AssignmentRow) => {
		const key = bindingKey(a);
		const target = targetByAgentKey.get(key) ?? null;
		const isSel = selected === key;
		return (
			<div
				key={key}
				ref={(el) => {
					if (el) leftEls.current.set(key, el);
					else leftEls.current.delete(key);
				}}
				data-row-kind="agent"
				data-row-name={a.name}
				data-node-key={key}
				data-binding-target={target ?? undefined}
				className="rbg-item"
			>
				<button
					type="button"
					className="rbg-node"
					aria-expanded={isSel}
					aria-pressed={isSel}
					title={a.effective.model ? `${a.name} → ${a.effective.model}` : a.name}
					onClick={() => onSelect(isSel ? null : key)}
					onKeyDown={handleNodeKeyDown}
					{...nodeStateProps(key)}
				>
					<span className="rbg-port" style={{ background: targetColor(target) }} aria-hidden />
					<span className="rbg-nh">
						<span className="rbg-nm">{a.name}</span>
						<span className={`rbg-meta${target ? "" : " rbg-meta-dim"}`}>
							{target ? (target.startsWith("role:") ? `@${target.slice(5)}` : t("settingsModels.graphDirectTag")) : t("settingsModels.notSet")}
						</span>
					</span>
					<NodeDetail row={a} ctx={ctx} />
				</button>
			</div>
		);
	};

	const renderRoleNode = (r: AssignmentRow) => {
		const key = bindingKey(r);
		const count = referrersByTarget.get(key)?.length ?? 0;
		const isSel = selected === key;
		return (
			<div
				key={key}
				ref={(el) => {
					if (el) rightEls.current.set(key, el);
					else rightEls.current.delete(key);
				}}
				data-row-kind="role"
				data-row-name={r.name}
				data-field-id={`modelRole:${r.name}`}
				data-node-key={key}
				className="rbg-item"
			>
				<button
					type="button"
					className="rbg-node"
					aria-expanded={isSel}
					aria-pressed={isSel}
					title={r.effective.model ? `@${r.name} → ${r.effective.model}` : `@${r.name}`}
					onClick={() => onSelect(isSel ? null : key)}
					onKeyDown={handleNodeKeyDown}
					{...nodeStateProps(key)}
				>
					<span className="rbg-port" style={{ background: targetColor(key) }} aria-hidden />
					<span className="rbg-nh">
						<span className="rbg-nm">@{r.name}</span>
						<span className={`rbg-meta${count ? "" : " rbg-meta-dim"}`}>
							{count ? t("settingsModels.graphRefCount", { count }) : t("settingsModels.graphUnrefShort")}
						</span>
					</span>
					<NodeDetail row={r} ctx={ctx} />
				</button>
			</div>
		);
	};

	const renderModelNode = (tKey: string) => {
		const selector = tKey.slice(6);
		const users = referrersByTarget.get(tKey) ?? [];
		const isSel = selected === tKey;
		return (
			<div
				key={tKey}
				ref={(el) => {
					if (el) rightEls.current.set(tKey, el);
					else rightEls.current.delete(tKey);
				}}
				data-row-kind="model"
				data-row-name={selector}
				data-node-key={tKey}
				className="rbg-item"
			>
				<button
					type="button"
					className="rbg-node"
					aria-expanded={isSel}
					aria-pressed={isSel}
					title={selector}
					onClick={() => onSelect(isSel ? null : tKey)}
					onKeyDown={handleNodeKeyDown}
					{...nodeStateProps(tKey)}
				>
					<span className="rbg-port rbg-port-sq" style={{ background: "var(--rbg-direct)" }} aria-hidden />
					<span className="rbg-nh">
						<span className="rbg-nm">{selector}</span>
						<span className="rbg-meta">{t("settingsModels.graphDirectCount", { count: users.length })}</span>
					</span>
					<span className="rbg-detail">
						<span className="rbg-detail-dim rbg-users-line">
							{users.length > 0 ? users.map((u) => u.name).join(t("settingsModels.listSep")) : t("settingsModels.graphNoRefs")}
						</span>
					</span>
				</button>
			</div>
		);
	};

	const renderOffButton = (slot: OffKey, cls: string, symbol: string) => {
		const arr = offBadges[slot];
		if (!arr.length) return null;
		return (
			<button
				type="button"
				className={`rbg-off ${cls}`}
				title={t("settingsModels.graphOffscreenTitle", { count: arr.length }) + `\n${arr.slice(0, 8).map((o) => o.label).join(t("settingsModels.listSep"))}`}
				aria-label={`${symbol} ${arr.length} · ${t("settingsModels.graphOffscreenTitle", { count: arr.length })}`}
				onClick={() => handleOffJump(slot)}
			>
				{symbol} {arr.length}
			</button>
		);
	};

	const selectedAgentRow = selected?.startsWith("agent:") ? (agentRows.find((a) => bindingKey(a) === selected) ?? null) : null;
	const selectedAgentTarget = selectedAgentRow ? (targetByAgentKey.get(bindingKey(selectedAgentRow)) ?? null) : null;
	const selectedTargetLabel = selected
		? selected.startsWith("role:")
			? `@${selected.slice(5)}`
			: selected.slice(6)
		: "";

	return (
		<div ref={rootRef} className="rbg-root" data-testid="role-binding-graph" onKeyDown={handleRootKeyDown}>
			<div className="rbg-bar">
				<div className="rbg-bar-actions">
					<Button
						variant="ghost"
						size="sm"
						className="rbg-bar-btn"
						icon={LocateFixed}
						onClick={handleAlign}
						disabled={!selected}
						title={t("settingsModels.graphAlignTitle")}
					>
						{t("settingsModels.graphAlign")}
					</Button>
					<Button variant="ghost" size="sm" className="rbg-bar-btn" icon={X} onClick={handleClear} disabled={!selected}>
						{t("settingsModels.graphClear")}
					</Button>
				</div>
				<div className="rbg-legend">
					<span className="rbg-legend-item">
						<span className="rbg-sw" aria-hidden />
						{t("settingsModels.graphLegendRole")}
					</span>
					<span className="rbg-legend-item">
						<span className="rbg-sw rbg-sw-direct" aria-hidden />
						{t("settingsModels.graphLegendDirect")}
					</span>
				</div>
			</div>

			<div className="rbg-stage" ref={stageRef} role="group" aria-label={t("settingsModels.graphStageAria")}>
				<svg ref={svgRef} className="rbg-svg" fill="none" aria-hidden="true" />
				<div className="rbg-col rbg-col-left">
					<div className="rbg-col-head">
						<div className="rbg-col-top">
							<span className="rbg-col-title">{t("settingsModels.graphAgentsTitle")}</span>
							<span className="rbg-col-count">
								{visibleAgents.length}/{agentRows.length}
							</span>
						</div>
						<div className="rbg-col-tools">
							<input
								type="search"
								className={`${INPUT_CLASS} rbg-input`}
								value={lq}
								placeholder={t("settingsModels.graphSearchAgentsPlaceholder")}
								aria-label={t("settingsModels.graphSearchAgentsAria")}
								onChange={(e) => {
									setLq(e.target.value);
									if (leftListRef.current) leftListRef.current.scrollTop = 0;
								}}
								onKeyDown={(e) => {
									if (e.key === "Escape" && lq) {
										e.preventDefault();
										e.stopPropagation();
										setLq("");
									}
								}}
							/>
							<button
								type="button"
								className="rbg-toggle"
								data-on={onlyRelatedActive ? "true" : "false"}
								aria-pressed={onlyRelatedActive}
								disabled={!selected}
								title={t("settingsModels.graphOnlyRelatedTitle")}
								onClick={() => {
									setOnlyRelated((v) => !v);
									if (leftListRef.current) leftListRef.current.scrollTop = 0;
								}}
							>
								{t("settingsModels.graphOnlyRelated")}
							</button>
						</div>
					</div>
					<div className="rbg-list-wrap">
						<div ref={leftListRef} className="rbg-list" role="group" aria-label={t("settingsModels.graphLeftListAria")} onScroll={scheduleDraw}>
							{visibleAgents.length > 0 ? (
								visibleAgents.map(renderAgentNode)
							) : (
								<p className="rbg-empty">{t("settingsModels.graphNoMatchAgents")}</p>
							)}
						</div>
						{renderOffButton("lt", "rbg-off-lt", "↑")}
						{renderOffButton("lb", "rbg-off-lb", "↓")}
					</div>
				</div>

				<div className="rbg-mid" aria-hidden="true" />

				<div className="rbg-col rbg-col-right">
					<div className="rbg-col-head">
						<div className="rbg-col-top">
							<span className="rbg-col-title">{t("settingsModels.graphTargetsTitle")}</span>
							<span className="rbg-col-count">
								{visibleRoles.length + visibleModels.length}/{roleRows.length + directTargets.length}
							</span>
						</div>
						<div className="rbg-col-tools">
							<input
								type="search"
								className={`${INPUT_CLASS} rbg-input`}
								value={rq}
								placeholder={t("settingsModels.graphSearchTargetsPlaceholder")}
								aria-label={t("settingsModels.graphSearchTargetsAria")}
								onChange={(e) => {
									setRq(e.target.value);
									if (rightListRef.current) rightListRef.current.scrollTop = 0;
								}}
								onKeyDown={(e) => {
									if (e.key === "Escape" && rq) {
										e.preventDefault();
										e.stopPropagation();
										setRq("");
									}
								}}
							/>
							<button
								type="button"
								className="rbg-toggle"
								data-on={onlyUnreferenced ? "true" : "false"}
								aria-pressed={onlyUnreferenced}
								title={t("settingsModels.graphOnlyUnreferencedTitle")}
								onClick={() => {
									setOnlyUnreferenced((v) => !v);
									if (rightListRef.current) rightListRef.current.scrollTop = 0;
								}}
							>
								{t("settingsModels.graphOnlyUnreferenced")}
							</button>
						</div>
					</div>
					<div className="rbg-list-wrap">
						<div ref={rightListRef} className="rbg-list" role="group" aria-label={t("settingsModels.graphRightListAria")} onScroll={scheduleDraw}>
							{visibleRoles.map(renderRoleNode)}
							{visibleModels.length > 0 && (
								<>
									<div className="rbg-gh">{t("settingsModels.graphGroupDirect")}</div>
									{visibleModels.map(renderModelNode)}
								</>
							)}
							{visibleRoles.length === 0 && visibleModels.length === 0 && (
								<p className="rbg-empty">{t("settingsModels.graphNoMatchTargets")}</p>
							)}
						</div>
						{renderOffButton("rt", "rbg-off-rt", "↑")}
						{renderOffButton("rb", "rbg-off-rb", "↓")}
					</div>
				</div>
			</div>

			<div className="rbg-insp">
				{!selected || (selected.startsWith("agent:") && !selectedAgentRow) ? (
					<div className="rbg-insp-hint">{t("settingsModels.graphOverviewHint")}</div>
				) : selectedAgentRow ? (
					<div className="rbg-insp-row">
						<span className="rbg-insp-title">{selectedAgentRow.name}</span>
						<span className="rbg-insp-muted">{t("settingsModels.graphBoundToLabel")}:</span>
						<span className="rbg-insp-target">
							{selectedAgentTarget
								? selectedAgentTarget.startsWith("role:")
									? `@${selectedAgentTarget.slice(5)}`
									: selectedAgentTarget.slice(6)
								: t("settingsModels.graphFollowOrUnset")}
						</span>
						<div className="rbg-insp-actions">
							{selectedAgentTarget?.startsWith("role:") && (
								<Button
									variant="ghost"
									size="sm"
									className="rbg-insp-btn"
									onClick={() => {
										onSelect(selectedAgentTarget);
									}}
								>
									{t("settingsModels.graphOpenRole", { name: selectedAgentTarget.slice(5) })}
								</Button>
							)}
							{selectedAgentTarget && (
								<Button
									variant="ghost"
									size="sm"
									className="rbg-insp-btn"
									onClick={() => {
										requestReveal([selectedAgentTarget], { center: true, force: true });
										setMsg(
											t("settingsModels.graphStatusLocated", {
												name: selectedAgentTarget.startsWith("role:")
													? `@${selectedAgentTarget.slice(5)}`
													: selectedAgentTarget.slice(6),
											}),
										);
									}}
								>
									{t("settingsModels.graphLocateTarget")}
								</Button>
							)}
						</div>
					</div>
				) : (
					<>
						<div className="rbg-insp-row">
							<span className="rbg-insp-title">{selectedTargetLabel}</span>
							<span className="rbg-insp-muted">
								{selected?.startsWith("model:")
									? t("settingsModels.graphDirectRefLabel", { count: selectedRefs.length })
									: t("settingsModels.graphRefListLabel", { count: selectedRefs.length })}
							</span>
							<div className="rbg-insp-actions">
								{!visibleRoles.some((r) => bindingKey(r) === selected) && !visibleModels.includes(selected) && (
									<Button
										variant="ghost"
										size="sm"
										className="rbg-insp-btn"
										onClick={() => requestReveal([selected], { center: true, force: true })}
									>
										{t("settingsModels.graphShowHidden")}
									</Button>
								)}
								<Button
									variant="ghost"
									size="sm"
									className="rbg-insp-btn"
									icon={LocateFixed}
									onClick={handleLocateNext}
									disabled={!selectedRefs.length}
									title={t("settingsModels.graphLocateNextTitle")}
								>
									{t("settingsModels.graphLocateNext")}
								</Button>
							</div>
						</div>
						{selectedRefs.length > 0 ? (
							<div
								className="rbg-refs"
								role="group"
								aria-label={
									selected.startsWith("model:")
										? t("settingsModels.graphDirectRefLabel", { count: selectedRefs.length })
										: t("settingsModels.graphRefListLabel", { count: selectedRefs.length })
								}
							>
								{selectedRefs.map((u) => {
									const uk = bindingKey(u);
									return (
										<button
											key={uk}
											type="button"
											className="rbg-ref"
											data-active={flashKey === uk ? "true" : undefined}
											title={u.effective.model ? `${u.name} → ${u.effective.model}` : u.name}
											onClick={() => {
												onSelect(uk);
												requestReveal([uk], { center: true });
											}}
										>
											{u.name}
										</button>
									);
								})}
							</div>
						) : (
							<div className="rbg-insp-empty">{t("settingsModels.graphNoRefs")}</div>
						)}
					</>
				)}
				{msg && (
					<div className="rbg-status" aria-live="polite">
						{msg}
					</div>
				)}
			</div>
		</div>
	);
}
