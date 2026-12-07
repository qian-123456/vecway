import clsx from "clsx";
import { Check, ChevronDown } from "lucide-react";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
} from "react";
import { claimEscape } from "../lib/escapeClaim";
import { isComposing } from "../lib/hooks";
import { sortProjects, useProjectSortMode } from "../lib/projectSort";
import { useT } from "../stores/language";
import { FloatingLayer } from "./FloatingLayer";
import { SearchInput } from "./SearchInput";

export interface ProjectPickerSpecialOption {
	value: string;
	label: string;
	description?: string;
	badge?: string;
	disabled?: boolean;
	/** Optional compact label shown inside the trigger button (defaults to `label`). */
	triggerLabel?: string;
}

export interface ProjectPickerItem {
	value: string;
	name: string;
	path?: string;
	badge?: string;
	activityMs?: number;
	/** Pins this project first among projects and shows the 「当前」 badge. */
	isCurrent?: boolean;
	disabled?: boolean;
	/** Optional compact label shown inside the trigger button (defaults to `name`). */
	triggerLabel?: string;
}

export interface ProjectPickerProps {
	value: string;
	onChange: (value: string) => void;
	projects: ProjectPickerItem[];
	pinnedTop?: ProjectPickerSpecialOption[];
	pinnedBottom?: ProjectPickerSpecialOption[];
	placeholder?: string;
	disabled?: boolean;
	size?: "sm" | "md";
	align?: "start" | "end";
	"aria-label"?: string;
	id?: string;
	autoFocus?: boolean;
	className?: string;
	containerClassName?: string;
	menuClassName?: string;
	searchPlaceholder?: string;
	emptyText?: string;
}

type FlatOption =
	| { section: "top"; option: ProjectPickerSpecialOption }
	| { section: "project"; item: ProjectPickerItem }
	| { section: "bottom"; option: ProjectPickerSpecialOption };

function optionValue(entry: FlatOption): string {
	return entry.section === "project" ? entry.item.value : entry.option.value;
}

function optionDisabled(entry: FlatOption): boolean {
	return Boolean(entry.section === "project" ? entry.item.disabled : entry.option.disabled);
}

/**
 * Searchable + sortable project/scope dropdown picker anchored with FloatingLayer.
 */
export function ProjectPicker({
	value,
	onChange,
	projects,
	pinnedTop = [],
	pinnedBottom = [],
	placeholder,
	disabled = false,
	size = "md",
	align = "start",
	"aria-label": ariaLabel,
	id,
	autoFocus = false,
	className,
	containerClassName,
	menuClassName,
	searchPlaceholder,
	emptyText,
}: ProjectPickerProps) {
	const { t } = useT();
	const [sortMode, setSortMode] = useProjectSortMode();
	const baseId = useId();
	const listboxId = `${baseId}-listbox`;

	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(-1);
	const [menuWidth, setMenuWidth] = useState(0);

	// Track whether dismissal was initiated by Escape so outside clicks keep natural focus transfer.
	const openRef = useRef(false);
	openRef.current = open;
	const dismissSourceRef = useRef<"escape" | "pointer" | null>(null);

	useEffect(() => {
		const onDocMouseDown = () => {
			if (openRef.current) dismissSourceRef.current = "pointer";
		};
		const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
			if (!openRef.current) return;
			if (e.key === "Escape" && !isComposing({ nativeEvent: e, key: e.key })) {
				dismissSourceRef.current = "escape";
			}
		};
		document.addEventListener("mousedown", onDocMouseDown, true);
		document.addEventListener("keydown", onDocKeyDown, true);
		return () => {
			document.removeEventListener("mousedown", onDocMouseDown, true);
			document.removeEventListener("keydown", onDocKeyDown, true);
		};
	}, []);

	const currentProjectKey = useMemo(
		() => projects.find((p) => p.isCurrent)?.value ?? null,
		[projects],
	);

	const sortedProjects = useMemo(
		() =>
			sortProjects(projects, {
				sort: sortMode,
				currentKey: currentProjectKey,
				keyOf: (p) => p.value,
				activityMs: (p) => p.activityMs ?? 0,
			}),
		[projects, sortMode, currentProjectKey],
	);

	const normalizedQuery = query.trim().toLowerCase();

	const visibleTop = useMemo(() => {
		if (!normalizedQuery) return pinnedTop;
		return pinnedTop.filter(
			(opt) =>
				opt.label.toLowerCase().includes(normalizedQuery) ||
				(opt.description?.toLowerCase().includes(normalizedQuery) ?? false) ||
				(opt.triggerLabel?.toLowerCase().includes(normalizedQuery) ?? false),
		);
	}, [pinnedTop, normalizedQuery]);

	const visibleProjects = useMemo(() => {
		if (!normalizedQuery) return sortedProjects;
		return sortedProjects.filter(
			(item) =>
				item.name.toLowerCase().includes(normalizedQuery) ||
				(item.path?.toLowerCase().includes(normalizedQuery) ?? false) ||
				(item.triggerLabel?.toLowerCase().includes(normalizedQuery) ?? false),
		);
	}, [sortedProjects, normalizedQuery]);

	const visibleBottom = useMemo(() => {
		if (!normalizedQuery) return pinnedBottom;
		return pinnedBottom.filter(
			(opt) =>
				opt.label.toLowerCase().includes(normalizedQuery) ||
				(opt.description?.toLowerCase().includes(normalizedQuery) ?? false) ||
				(opt.triggerLabel?.toLowerCase().includes(normalizedQuery) ?? false),
		);
	}, [pinnedBottom, normalizedQuery]);

	const flatItems = useMemo<FlatOption[]>(() => {
		const out: FlatOption[] = [];
		for (const option of visibleTop) out.push({ section: "top", option });
		for (const item of visibleProjects) out.push({ section: "project", item });
		for (const option of visibleBottom) out.push({ section: "bottom", option });
		return out;
	}, [visibleTop, visibleProjects, visibleBottom]);

	const allUnfilteredCount = pinnedTop.length + projects.length + pinnedBottom.length;

	const selectedDisplay = useMemo(() => {
		const topMatch = pinnedTop.find((o) => o.value === value);
		if (topMatch) {
			return {
				label: topMatch.triggerLabel ?? topMatch.label,
				title: topMatch.description ? `${topMatch.label} — ${topMatch.description}` : topMatch.label,
			};
		}
		const projectMatch = projects.find((p) => p.value === value);
		if (projectMatch) {
			return {
				label: projectMatch.triggerLabel ?? projectMatch.name,
				title: projectMatch.path ? `${projectMatch.name} — ${projectMatch.path}` : projectMatch.name,
			};
		}
		const bottomMatch = pinnedBottom.find((o) => o.value === value);
		if (bottomMatch) {
			return {
				label: bottomMatch.triggerLabel ?? bottomMatch.label,
				title: bottomMatch.description
					? `${bottomMatch.label} — ${bottomMatch.description}`
					: bottomMatch.label,
			};
		}
		return null;
	}, [pinnedTop, projects, pinnedBottom, value]);

	const isItemDisabled = useCallback(
		(idx: number) => {
			const entry = flatItems[idx];
			return !entry || optionDisabled(entry);
		},
		[flatItems],
	);

	const findFirstEnabled = useCallback(
		(items: readonly FlatOption[] = flatItems) => {
			for (let i = 0; i < items.length; i += 1) {
				if (!optionDisabled(items[i])) return i;
			}
			return -1;
		},
		[flatItems],
	);

	const findLastEnabled = useCallback(
		(items: readonly FlatOption[] = flatItems) => {
			for (let i = items.length - 1; i >= 0; i -= 1) {
				if (!optionDisabled(items[i])) return i;
			}
			return -1;
		},
		[flatItems],
	);

	const findNextEnabled = useCallback(
		(start: number, delta: 1 | -1) => {
			const len = flatItems.length;
			if (len === 0) return -1;
			for (let step = 1; step <= len; step += 1) {
				const idx = (start + delta * step + len) % len;
				if (!isItemDisabled(idx)) return idx;
			}
			return -1;
		},
		[flatItems.length, isItemDisabled],
	);

	useLayoutEffect(() => {
		if (!open) return;
		const w = triggerRef.current?.getBoundingClientRect().width ?? 0;
		setMenuWidth(w);
	}, [open]);

	useEffect(() => {
		if (!open) return;
		searchInputRef.current?.focus({ preventScroll: true });
	}, [open]);

	// Keep activeIndex valid when filtering or sorting updates visible items.
	useEffect(() => {
		if (!open) return;
		if (flatItems.length === 0) {
			setActiveIndex(-1);
			return;
		}
		if (normalizedQuery) {
			setActiveIndex(findFirstEnabled(flatItems));
			return;
		}
		setActiveIndex((prev) => {
			if (prev >= 0 && prev < flatItems.length && !optionDisabled(flatItems[prev])) {
				return prev;
			}
			const selectedIdx = flatItems.findIndex((e) => optionValue(e) === value && !optionDisabled(e));
			return selectedIdx >= 0 ? selectedIdx : findFirstEnabled(flatItems);
		});
	}, [open, normalizedQuery, flatItems, value, findFirstEnabled]);

	useEffect(() => {
		if (!open || activeIndex < 0) return;
		itemRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
	}, [open, activeIndex]);

	const openMenu = useCallback(
		(preferLast = false) => {
			if (disabled || allUnfilteredCount === 0) return;
			setQuery("");
			const unfiltered: FlatOption[] = [
				...pinnedTop.map((option): FlatOption => ({ section: "top", option })),
				...sortedProjects.map((item): FlatOption => ({ section: "project", item })),
				...pinnedBottom.map((option): FlatOption => ({ section: "bottom", option })),
			];
			const selectedIdx = unfiltered.findIndex((e) => optionValue(e) === value && !optionDisabled(e));
			const initial =
				selectedIdx >= 0
					? selectedIdx
					: preferLast
						? findLastEnabled(unfiltered)
						: findFirstEnabled(unfiltered);
			setActiveIndex(initial);
			setOpen(true);
		},
		[
			disabled,
			allUnfilteredCount,
			pinnedTop,
			sortedProjects,
			pinnedBottom,
			value,
			findLastEnabled,
			findFirstEnabled,
		],
	);

	const handleDismiss = useCallback(() => {
		const source = dismissSourceRef.current;
		dismissSourceRef.current = null;
		setOpen(false);
		setQuery("");
		if (source === "escape") {
			triggerRef.current?.focus();
		}
	}, []);

	const selectItem = useCallback(
		(idx: number) => {
			const entry = flatItems[idx];
			if (!entry || optionDisabled(entry)) return;
			const nextVal = optionValue(entry);
			setOpen(false);
			setQuery("");
			triggerRef.current?.focus();
			if (nextVal !== value) {
				onChange(nextVal);
			}
		},
		[flatItems, value, onChange],
	);

	const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
		if (isComposing(e) || disabled) return;
		if (!open) {
			if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				openMenu(false);
			} else if (e.key === "ArrowUp") {
				e.preventDefault();
				openMenu(true);
			} else if (e.key === "Home") {
				e.preventDefault();
				openMenu(false);
			} else if (e.key === "End") {
				e.preventDefault();
				openMenu(true);
			}
			return;
		}

		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActiveIndex((prev) => (prev < 0 ? findFirstEnabled() : findNextEnabled(prev, 1)));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActiveIndex((prev) => (prev < 0 ? findLastEnabled() : findNextEnabled(prev, -1)));
		} else if (e.key === "Home") {
			e.preventDefault();
			setActiveIndex(findFirstEnabled());
		} else if (e.key === "End") {
			e.preventDefault();
			setActiveIndex(findLastEnabled());
		} else if (e.key === "Enter" || e.key === " ") {
			e.preventDefault();
			if (activeIndex >= 0) selectItem(activeIndex);
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			claimEscape(e);
			setOpen(false);
			setQuery("");
		} else if (e.key === "Tab") {
			setOpen(false);
			setQuery("");
		}
	};

	const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (isComposing(e)) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActiveIndex((prev) => (prev < 0 ? findFirstEnabled() : findNextEnabled(prev, 1)));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActiveIndex((prev) => (prev < 0 ? findLastEnabled() : findNextEnabled(prev, -1)));
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (activeIndex >= 0) selectItem(activeIndex);
		} else if (e.key === "Escape") {
			if (query) {
				// Let SearchInput clear the query and claim Escape without closing the menu.
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			claimEscape(e);
			setOpen(false);
			triggerRef.current?.focus();
		} else if (e.key === "Tab") {
			setOpen(false);
			setQuery("");
		}
	};

	const activeOptionId = open && activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined;
	const placeholderText = placeholder ?? t("components.projectPickerPlaceholder");
	const resolvedSearchPlaceholder = searchPlaceholder ?? t("components.projectPickerSearchPlaceholder");
	const resolvedEmptyText = emptyText ?? t("components.projectPickerEmpty");
	const currentBadgeText = t("components.projectPickerCurrentBadge");

	const hasWidthOverride = /(^|\s)!?w-/.test(containerClassName ?? "");

	const renderRow = (entry: FlatOption, idx: number) => {
		const itemId = `${listboxId}-opt-${idx}`;
		const val = optionValue(entry);
		const isDisabled = optionDisabled(entry);
		const isActive = idx === activeIndex;
		const isSelected = val === value;

		const label = entry.section === "project" ? entry.item.name : entry.option.label;
		const description = entry.section === "project" ? entry.item.path : entry.option.description;
		const badge = entry.section === "project" ? entry.item.badge : entry.option.badge;
		const isCurrent = entry.section === "project" && Boolean(entry.item.isCurrent);

		return (
			<button
				key={`${entry.section}:${val}`}
				ref={(el) => {
					itemRefs.current[idx] = el;
				}}
				id={itemId}
				type="button"
				role="option"
				aria-selected={isSelected}
				aria-disabled={isDisabled || undefined}
				tabIndex={-1}
				onMouseDown={(e) => e.preventDefault()}
				onMouseEnter={() => {
					if (!isDisabled) setActiveIndex(idx);
				}}
				onClick={() => selectItem(idx)}
				className={clsx(
					"flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985]",
					isDisabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
					isActive && !isDisabled && "bg-[var(--bg-hover)]",
					isSelected && !isActive && "bg-[color-mix(in_srgb,var(--accent)_12%,var(--bg-selected))]",
				)}
			>
				<span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
					{isSelected && <Check className="size-3.5 text-[var(--accent)]" />}
				</span>
				<span className="min-w-0 flex-1">
					<span className="flex flex-wrap items-center gap-1.5">
						<span
							className={clsx(
								"text-xs leading-snug text-[var(--text)] break-words",
								isSelected && "font-medium",
							)}
						>
							{label}
						</span>
						{isCurrent && (
							<span className="whitespace-nowrap shrink-0 rounded-full bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] px-1.5 py-px text-[10px] font-medium text-[var(--accent)]">
								{currentBadgeText}
							</span>
						)}
						{badge && (
							<span className="whitespace-nowrap shrink-0 rounded bg-[var(--well-bg)] px-1.5 py-0.5 text-[10px] font-mono text-[var(--text-muted)]">
								{badge}
							</span>
						)}
					</span>
					{description && (
						<span className="mt-0.5 block text-[11px] leading-snug text-[var(--text-muted)] whitespace-normal break-all">
							{description}
						</span>
					)}
				</span>
			</button>
		);
	};

	const topOffset = 0;
	const projectOffset = visibleTop.length;
	const bottomOffset = visibleTop.length + visibleProjects.length;

	return (
		<div
			className={clsx(
				"relative flex items-center",
				!hasWidthOverride && "w-full",
				containerClassName,
			)}
		>
			<button
				ref={triggerRef}
				id={id}
				type="button"
				role="combobox"
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-controls={open ? listboxId : undefined}
				aria-activedescendant={activeOptionId}
				aria-label={ariaLabel}
				data-value={value}
				title={selectedDisplay?.title}
				autoFocus={autoFocus}
				disabled={disabled}
				onClick={() => {
					if (open) {
						setOpen(false);
						setQuery("");
					} else {
						openMenu(false);
					}
				}}
				onKeyDown={handleTriggerKeyDown}
				className={clsx(
					"inline-flex min-w-0 flex-1 items-center justify-between gap-2 whitespace-nowrap rounded-lg hairline bg-[var(--well-bg)] hover:bg-[var(--bg-hover)] text-xs text-[var(--text)] cursor-pointer transition-[background-color,color,border-color,box-shadow,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.985]",
					size === "sm" ? "px-2.5 py-1" : "px-3 py-1.5",
					"focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] focus:outline-none",
					"disabled:cursor-not-allowed disabled:opacity-50",
					className,
				)}
			>
				{selectedDisplay ? (
					<span className="truncate">{selectedDisplay.label}</span>
				) : (
					<span className="truncate text-[var(--text-muted)]">{placeholderText}</span>
				)}
				<ChevronDown
					className={clsx(
						"size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease-out)]",
						open && "rotate-180",
					)}
				/>
			</button>

			<FloatingLayer
				anchor={open ? triggerRef.current : null}
				layer="popover"
				placement={align === "end" ? "bottom-end" : "bottom-start"}
				offset={4}
				ignoreRefs={[triggerRef]}
				deferEscapeToEditors
				onDismiss={handleDismiss}
				className={clsx(
					"flex flex-col overflow-hidden rounded-xl hairline vibrancy-popover shadow-apple-modal max-w-[min(24rem,calc(100vw-16px))]",
					menuClassName,
				)}
				style={{ minWidth: Math.max(menuWidth, 240) }}
			>
				<div className="flex flex-col gap-1.5 border-b border-[var(--border-divider)] p-2">
					<SearchInput
						ref={searchInputRef}
						value={query}
						onChange={setQuery}
						placeholder={resolvedSearchPlaceholder}
						ariaLabel={t("components.projectPickerSearchAria")}
						iconSize={13}
						inputClassName={clsx(
							"w-full rounded-lg hairline bg-[var(--well-bg)] py-1 pl-7 text-xs text-[var(--text)] placeholder:text-[var(--text-dim)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]",
							query ? "pr-6" : "pr-2.5",
						)}
						onKeyDown={handleSearchKeyDown}
					/>
					<div className="flex items-center justify-between gap-2">
						<div
							role="group"
							aria-label={t("components.projectPickerSortAria")}
							className="inline-flex items-center rounded-lg hairline bg-[var(--well-bg)] p-0.5"
						>
							<button
								type="button"
								tabIndex={-1}
								aria-pressed={sortMode === "recent"}
								onMouseDown={(e) => e.preventDefault()}
								onClick={() => setSortMode("recent")}
								className={clsx(
									"whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
									sortMode === "recent"
										? "bg-[var(--bg-active-fill)] text-[var(--text)]"
										: "text-[var(--text-muted)] hover:text-[var(--text)]",
								)}
							>
								{t("components.projectPickerSortRecent")}
							</button>
							<button
								type="button"
								tabIndex={-1}
								aria-pressed={sortMode === "name"}
								onMouseDown={(e) => e.preventDefault()}
								onClick={() => setSortMode("name")}
								className={clsx(
									"whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
									sortMode === "name"
										? "bg-[var(--bg-active-fill)] text-[var(--text)]"
										: "text-[var(--text-muted)] hover:text-[var(--text)]",
								)}
							>
								{t("components.projectPickerSortName")}
							</button>
						</div>
					</div>
				</div>

				<div
					id={listboxId}
					role="listbox"
					aria-label={ariaLabel}
					className="max-h-72 overflow-y-auto p-1"
				>
					{flatItems.length === 0 ? (
						<div className="px-2.5 py-4 text-center text-xs text-[var(--text-dim)]">
							{resolvedEmptyText}
						</div>
					) : (
						<>
							{visibleTop.map((option, i) =>
								renderRow({ section: "top", option }, topOffset + i),
							)}
							{visibleTop.length > 0 && visibleProjects.length > 0 && (
								<div className="my-1 border-t border-[var(--border-divider)]" />
							)}
							{visibleProjects.map((item, i) =>
								renderRow({ section: "project", item }, projectOffset + i),
							)}
							{(visibleTop.length > 0 || visibleProjects.length > 0) &&
								visibleBottom.length > 0 && (
									<div className="my-1 border-t border-[var(--border-divider)]" />
								)}
							{visibleBottom.map((option, i) =>
								renderRow({ section: "bottom", option }, bottomOffset + i),
							)}
						</>
					)}
				</div>
			</FloatingLayer>
		</div>
	);
}
