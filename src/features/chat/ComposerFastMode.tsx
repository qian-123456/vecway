import clsx from "clsx";
import { Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { FloatingLayer } from "../../components/FloatingLayer";
import { errMsg } from "../../lib/dialogs";
import { ensureLive, isResumeCancelled } from "../../lib/ensureLive";
import { rpcSend } from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { useT } from "../../stores/language";
import { useLive } from "../../stores/live";
import { useProviders } from "../providers/store";
import { setDraftFastMode } from "../sessions/draftSession";
import { isLocalDraftId, usePendingSession } from "../sessions/pendingSession";
import {
	type FastModeChannel,
	type SpeedTier,
	fastModeChannel,
	offlineFastModeChannel,
	resolveActiveSpeedTier,
	resolveAvailableSpeedTiers,
} from "./fastMode";

export {
	fastModeChannel,
	offlineFastModeChannel,
	resolveActiveSpeedTier,
	resolveAvailableSpeedTiers,
	type FastModeChannel,
	type SpeedTier,
} from "./fastMode";

/** Refined bolt icon proportioned like SF Symbols `bolt` / `bolt.fill` with parallel diagonal edges. */
function LightningIcon({ size, filled }: { size: number; filled: boolean }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill={filled ? "currentColor" : "none"}
			stroke="currentColor"
			strokeWidth={filled ? 0.75 : 1.35}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden
		>
			<path d="M9.6 1.5L3.4 9.2h4.4l-1.4 5.3 6.2-7.7H8.2l1.4-5.3z" />
		</svg>
	);
}

/** Dual lightning icon for Ultrafast tier. */
function DoubleLightningIcon({ size }: { size: number }) {
	return (
		<svg
			width={size + 4}
			height={size}
			viewBox="0 0 22 16"
			fill="currentColor"
			stroke="currentColor"
			strokeWidth={0.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden
		>
			<path d="M8.6 1.5L2.6 9h4.1l-1.3 5.5 6-7.5H7.3l1.3-5.5z" />
			<path d="M16.4 1.5L10.4 9h4.1l-1.3 5.5 6-7.5h-4.1l1.3-5.5z" opacity={0.88} />
		</svg>
	);
}

/** Compact clock icon for Slow / Flex tier. */
function SlowIcon({ size }: { size: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.45}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden
		>
			<circle cx="8" cy="8" r="5.5" />
			<path d="M8 5v3.2l2.1 1.3" />
		</svg>
	);
}

function SpeedTierIcon({ tier, size }: { tier: SpeedTier; size: number }) {
	switch (tier) {
		case "ultrafast":
			return <DoubleLightningIcon size={size} />;
		case "fast":
			return <LightningIcon size={size} filled />;
		case "slow":
			return <SlowIcon size={size} />;
		default:
			return <LightningIcon size={size} filled={false} />;
	}
}

function speedTierColorClass(tier: SpeedTier): string {
	switch (tier) {
		case "fast":
			return "text-amber-500 dark:text-amber-400";
		case "ultrafast":
			return "text-sky-500 dark:text-sky-400";
		case "slow":
			return "text-emerald-600 dark:text-emerald-400";
		default:
			return "text-[var(--text-muted)] hover:text-[var(--text)]";
	}
}

interface SpeedControlState {
	channel: FastModeChannel | null;
	tiers: SpeedTier[];
	activeTier: SpeedTier;
	isMultiTier: boolean;
	pending: boolean;
	title: string;
	selectTier: (next: SpeedTier) => Promise<void>;
	toggleSingle: () => Promise<void>;
}

function useSpeedControl(sessionId: string, modelKey: string): SpeedControlState | null {
	const { t } = useT();
	const isDraft = isLocalDraftId(sessionId);
	const state = useLive((s) => (isDraft ? undefined : s.sessions[sessionId]?.state));
	const draftFastMode = usePendingSession((s) => (isDraft ? s.drafts[sessionId]?.fastMode ?? null : null));
	const providerRows = useProviders((s) => s.rows);
	const providersLoaded = useProviders((s) => s.loaded);
	const providersError = useProviders((s) => s.error);
	const [pending, setPending] = useState(false);
	const inFlight = useRef(false);

	const maybeFirstPartyOpenAI = modelKey.startsWith("openai/") || modelKey.startsWith("openai-codex/");
	useEffect(() => {
		if (!state?.model && maybeFirstPartyOpenAI && !providersLoaded) {
			void useProviders.getState().load();
		}
	}, [state?.model, maybeFirstPartyOpenAI, providersLoaded]);

	const liveChannel = fastModeChannel(state, modelKey);
	const channel =
		liveChannel ??
		(state?.model ? null : offlineFastModeChannel(modelKey, providersLoaded && !providersError ? providerRows : null));
	const tiers = resolveAvailableSpeedTiers(state, modelKey, channel);
	if (tiers.length === 0) return null;

	const isMultiTier = tiers.length > 2;
	const activeTier = resolveActiveSpeedTier(state, tiers, isDraft, draftFastMode);
	const fastEnabled = isDraft ? draftFastMode === true : state?.fastModeEnabled === true;
	const costHint = channel === "codex" ? t("components.fastModeCodexCost") : t("components.fastModeApiCost");

	const title =
		activeTier === "fast"
			? `${t("components.fastModeOn")} · ${costHint}`
			: activeTier === "ultrafast"
				? `${t("components.speedModeUltrafast")} · ${t("components.speedUltrafastDesc")}`
				: activeTier === "slow"
					? `${t("components.speedModeSlow")} · ${t("components.speedSlowDesc")}`
					: fastEnabled && channel !== null
						? t("components.fastModeUnavailable")
						: channel !== null
							? `${t("components.fastMode")} · ${costHint}`
							: `${t("components.fastMode")} · ${t("components.speedSlowDesc")}`;

	const selectTier = async (next: SpeedTier) => {
		if (next === activeTier) return;
		if (isDraft) {
			setDraftFastMode(sessionId, next === "fast");
			return;
		}
		if (inFlight.current) return;
		inFlight.current = true;
		setPending(true);
		try {
			let live = useLive.getState().sessions[sessionId];
			let confirmed: unknown = live?.state;
			if (!live?.alive) {
				await ensureLive(sessionId);
				const response = (await rpcSend(sessionId, { type: "get_state" })) as { data?: unknown };
				confirmed = response.data;
				live = useLive.getState().sessions[sessionId];
			}
			const confirmedState = (confirmed && typeof confirmed === "object" ? confirmed : {}) as Record<string, unknown>;
			const confirmedChannel = fastModeChannel(confirmed, modelKey);
			const wasFast = confirmedState.fastModeActive === true || confirmedState.fastModeEnabled === true;
			const wasSlow = confirmedState.slowModeEnabled === true;

			if (next === "fast") {
				if (!live?.alive || confirmedChannel === null) {
					toast.error(t("components.fastModeUnavailable"));
					return;
				}
				if (wasSlow) {
					await rpcSend(sessionId, { type: "set_slow_mode", enabled: false });
				}
				await rpcSend(sessionId, { type: "set_fast_mode", enabled: true });
			} else if (next === "slow") {
				if (!live?.alive || confirmedState.slowModeSupported !== true) {
					toast.error(t("components.speedModeUnavailable"));
					return;
				}
				if (wasFast) {
					await rpcSend(sessionId, { type: "set_fast_mode", enabled: false });
				}
				await rpcSend(sessionId, { type: "set_slow_mode", enabled: true });
			} else if (next === "standard") {
				if (!live?.alive) {
					toast.error(t("components.speedModeUnavailable"));
					return;
				}
				if (wasFast || activeTier === "fast") {
					await rpcSend(sessionId, { type: "set_fast_mode", enabled: false });
				}
				if (wasSlow || activeTier === "slow") {
					await rpcSend(sessionId, { type: "set_slow_mode", enabled: false });
				}
			} else {
				toast.error(t("components.speedModeUnavailable"));
			}
		} catch (error) {
			if (!isResumeCancelled(error)) toast.error(t("components.fastModeFailed", { error: errMsg(error) }));
		} finally {
			inFlight.current = false;
			setPending(false);
		}
	};

	const toggleSingle = async () => {
		const altTier = tiers.find((tier) => tier !== "standard") ?? "fast";
		await selectTier(activeTier === altTier ? "standard" : altTier);
	};

	return { channel, tiers, activeTier, isMultiTier, pending, title, selectTier, toggleSingle };
}

/** True when Fast or Ultrafast speed is currently active for the given session/draft and model. */
export function useFastModeActive(sessionId: string, modelKey: string): boolean {
	const isDraft = isLocalDraftId(sessionId);
	const state = useLive((s) => (isDraft ? undefined : s.sessions[sessionId]?.state));
	const draftFastMode = usePendingSession((s) => (isDraft ? s.drafts[sessionId]?.fastMode ?? null : null));
	const providerRows = useProviders((s) => s.rows);
	const providersLoaded = useProviders((s) => s.loaded);
	const providersError = useProviders((s) => s.error);
	const channel =
		fastModeChannel(state, modelKey) ??
		(state?.model ? null : offlineFastModeChannel(modelKey, providersLoaded && !providersError ? providerRows : null));
	const tiers = resolveAvailableSpeedTiers(state, modelKey, channel);
	if (tiers.length === 0) return false;
	const activeTier = resolveActiveSpeedTier(state, tiers, isDraft, draftFastMode);
	return activeTier === "fast" || activeTier === "ultrafast";
}

function tierMenuCopy(
	tier: SpeedTier,
	channel: FastModeChannel | null,
	t: (key: string) => string,
): { label: string; desc: string } {
	switch (tier) {
		case "slow":
			return { label: t("components.speedSlow"), desc: t("components.speedSlowDesc") };
		case "fast":
			return {
				label: t("components.speedFast"),
				desc: channel === "codex" ? t("components.speedFastCodexDesc") : t("components.speedFastApiDesc"),
			};
		case "ultrafast":
			return { label: t("components.speedUltrafast"), desc: t("components.speedUltrafastDesc") };
		default:
			return { label: t("components.speedStandard"), desc: t("components.speedStandardDesc") };
	}
}

// Speed control inside ThinkingLevelPicker's top-left corner:
// - Single acceleration tier (e.g. Fast only): stays a direct one-click toggle.
// - Multiple speed tiers (e.g. Slow / Standard / Fast / Ultrafast): clicking expands a compact menu above the bolt.
export function ComposerFastMode({
	sessionId,
	modelKey,
	menuOpen: controlledMenuOpen,
	onMenuOpenChange,
}: {
	sessionId: string;
	modelKey: string;
	menuOpen?: boolean;
	onMenuOpenChange?: (open: boolean) => void;
}) {
	const { t } = useT();
	const ctrl = useSpeedControl(sessionId, modelKey);
	const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
	const menuOpen = controlledMenuOpen ?? uncontrolledOpen;
	const setMenuOpen = (next: boolean) => {
		if (controlledMenuOpen === undefined) setUncontrolledOpen(next);
		onMenuOpenChange?.(next);
	};
	const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
	const btnRef = useRef<HTMLButtonElement>(null);
	const bindMenuAnchor = useCallback((button: HTMLButtonElement | null) => {
		btnRef.current = button;
		setMenuAnchor(button);
	}, []);
	const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const menuId = useId();

	useEffect(() => {
		if (!ctrl?.isMultiTier && menuOpen) {
			setMenuOpen(false);
		}
	}, [ctrl?.isMultiTier, menuOpen]);

	if (!ctrl) return null;

	if (!ctrl.isMultiTier) {
		const isActive = ctrl.activeTier !== "standard";
		return (
			<button
				type="button"
				aria-pressed={isActive}
				aria-label={ctrl.title}
				title={ctrl.title}
				disabled={ctrl.pending}
				onClick={() => void ctrl.toggleSingle()}
				className={clsx(
					"press-scale inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-[color,opacity] duration-150 ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] disabled:cursor-not-allowed disabled:opacity-50",
					isActive
						? clsx(speedTierColorClass(ctrl.activeTier), "hover:opacity-80")
						: "text-[var(--text-muted)] hover:text-[var(--text)]",
				)}
			>
				<SpeedTierIcon tier={ctrl.activeTier} size={15} />
			</button>
		);
	}

	const focusItem = (i: number) => {
		const n = ctrl.tiers.length;
		itemRefs.current[(i + n) % n]?.focus();
	};

	return (
		<>
			<button
				ref={bindMenuAnchor}
				type="button"
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				aria-controls={menuOpen ? menuId : undefined}
				aria-label={ctrl.title}
				title={ctrl.title}
				disabled={ctrl.pending}
				onClick={() => setMenuOpen(!menuOpen)}
				onKeyDown={(e) => {
					if (e.key === "ArrowUp" || e.key === "ArrowDown") {
						e.preventDefault();
						setMenuOpen(true);
					}
				}}
				className={clsx(
					"press-scale inline-flex h-6 shrink-0 cursor-pointer items-center justify-center gap-0.5 rounded-md px-1 transition-[background-color,color,opacity] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover,var(--bg-hover))] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] disabled:cursor-not-allowed disabled:opacity-50",
					speedTierColorClass(ctrl.activeTier),
				)}
			>
				<SpeedTierIcon tier={ctrl.activeTier} size={14} />
				<ChevronDown size={9} className="shrink-0 opacity-60" />
			</button>
			{menuOpen && (
				<FloatingLayer
					anchor={menuAnchor}
					placement="top-start"
					offset={6}
					layer="menu"
					role="menu"
					aria-label={t("components.speedTitle")}
					ignoreRefs={[btnRef]}
					onDismiss={() => setMenuOpen(false)}
					className="w-[232px] max-w-[calc(100vw-16px)] rounded-2xl border border-[var(--line,var(--border-divider))] !bg-[var(--bg-panel)] p-1.5 shadow-apple-modal"
				>
					<div id={menuId}>
						<div className="px-3 pb-1.5 pt-1 text-[13px] text-[var(--text-40,var(--text-dim))]">
							{t("components.speedTitle")}
						</div>
						<div className="py-0.5">
							{ctrl.tiers.map((tier, i) => {
								const opt = tierMenuCopy(tier, ctrl.channel, t);
								const active = ctrl.activeTier === tier;
								return (
									<button
										key={tier}
										ref={(el) => {
											itemRefs.current[i] = el;
										}}
										type="button"
										role="menuitemradio"
										aria-checked={active}
										onClick={() => {
											setMenuOpen(false);
											btnRef.current?.focus();
											void ctrl.selectTier(tier);
										}}
										onKeyDown={(e) => {
											if (e.key === "ArrowDown") {
												e.preventDefault();
												focusItem(i + 1);
											} else if (e.key === "ArrowUp") {
												e.preventDefault();
												focusItem(i - 1);
											} else if (e.key === "Escape") {
												e.preventDefault();
												e.stopPropagation();
												setMenuOpen(false);
												btnRef.current?.focus();
											}
										}}
										className={clsx(
											"flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-sm transition-colors",
											active
												? "bg-[var(--bg-active-fill)] text-[var(--text)]"
												: "text-[var(--text-60,var(--text-muted))] hover:bg-[var(--ghost-hover,var(--bg-hover))] hover:text-[var(--text)]",
										)}
									>
										<div className="flex min-w-0 items-center gap-2 pr-2">
											<span
												className={clsx(
													"inline-flex w-5 shrink-0 justify-center",
													tier === "standard" ? "text-[var(--text-muted)]" : speedTierColorClass(tier),
												)}
											>
												<SpeedTierIcon tier={tier} size={13} />
											</span>
											<div className="min-w-0">
												<div className="font-medium leading-tight whitespace-nowrap">{opt.label}</div>
												<div className="mt-0.5 text-xs leading-tight text-[var(--text-40,var(--text-dim))]">
													{opt.desc}
												</div>
											</div>
										</div>
										{active && <Check size={15} className="shrink-0 text-[var(--text-60,var(--text-muted))]" />}
									</button>
								);
							})}
						</div>
					</div>
				</FloatingLayer>
			)}
		</>
	);
}

/** Compact colored speed indicator placed between the model and thinking pickers when a non-standard speed tier is active. */
export function ComposerFastModeIndicator({
	sessionId,
	modelKey,
	speedPickerOpen,
	onToggleSpeedPicker,
}: {
	sessionId: string;
	modelKey: string;
	speedPickerOpen?: boolean;
	onToggleSpeedPicker?: () => void;
}) {
	const ctrl = useSpeedControl(sessionId, modelKey);
	if (!ctrl) return null;
	if (ctrl.activeTier === "standard") {
		return <span aria-hidden="true" className="-mx-1 inline-flex h-5 w-4 shrink-0 pointer-events-none" />;
	}

	const handleClick = () => {
		if (ctrl.isMultiTier && onToggleSpeedPicker) {
			onToggleSpeedPicker();
			return;
		}
		void ctrl.selectTier("standard");
	};

	return (
		<button
			type="button"
			aria-pressed={!ctrl.isMultiTier ? true : undefined}
			aria-expanded={ctrl.isMultiTier ? speedPickerOpen : undefined}
			aria-label={ctrl.title}
			title={ctrl.title}
			disabled={ctrl.pending}
			onClick={handleClick}
			className={clsx(
				"press-scale -mx-1 inline-flex h-5 min-w-4 shrink-0 cursor-pointer items-center justify-center rounded transition-opacity duration-150 ease-[var(--ease-out)] hover:opacity-80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] disabled:cursor-not-allowed disabled:opacity-50",
				speedTierColorClass(ctrl.activeTier),
			)}
		>
			<SpeedTierIcon tier={ctrl.activeTier} size={12} />
		</button>
	);
}
