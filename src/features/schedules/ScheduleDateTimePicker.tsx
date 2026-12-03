import clsx from "clsx";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type AriaAttributes } from "react";
import { FloatingLayer, type Placement } from "../../components/FloatingLayer";
import { useT } from "../../stores/language";
import { DEFAULT_TIME, WEEKDAY_CHIPS } from "./scheduleUtils";

type PickerProps = Pick<AriaAttributes, "aria-invalid" | "aria-describedby"> & {
	"aria-label": string;
	mode: "date" | "datetime";
	value: string;
	onChange: (value: string) => void;
	minDate?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	placement: Placement;
};

const control = "rounded-lg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hairline-strong)]";
const action = `${control} h-8 px-2.5 hover:bg-[var(--bg-hover)] disabled:opacity-40`;
const daySteps: Record<string, number | undefined> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

// Use local calendar arithmetic, not UTC dates or fixed 24-hour offsets across DST.
function dateKey(day: Date) {
	return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

function localNoon(key: string) {
	return new Date(`${key}T12:00`);
}

export function ScheduleDateTimePicker({
	mode, value, onChange, minDate, open, onOpenChange, placement, "aria-label": label, ...aria
}: PickerProps) {
	const { t, locale } = useT();
	const trigger = useRef<HTMLButtonElement>(null);
	const dialogId = useId();
	const [date, time] = value.split("T");
	const displayDate = date && localNoon(date).toLocaleDateString(locale, { dateStyle: "medium" });
	const display = time ? `${displayDate} · ${time}` : displayDate;
	function close() {
		onOpenChange(false);
		trigger.current?.focus({ preventScroll: true });
	}
	return (
		<>
			<button
				type="button" ref={trigger} {...aria}
				aria-label={display ? `${label}: ${display}` : label}
				aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? dialogId : undefined}
				onClick={() => onOpenChange(!open)}
				className={clsx(control, "inline-flex h-9 min-w-36 items-center gap-2 whitespace-nowrap border border-[var(--border-divider)] bg-[var(--bg)] px-3 text-xs tabular-nums text-[var(--text)] hover:bg-[var(--bg-hover)] aria-invalid:border-rose-500/60")}
			>
				<Calendar size={15} aria-hidden="true" className="text-[var(--text-60)]" />
				{display || t(mode === "datetime" ? "schedules.selectDateTime" : "schedules.endDatePicker")}
				<ChevronDown size={12} aria-hidden="true" className="ml-auto text-[var(--text-60)]" />
			</button>
			{open && (
				<FloatingLayer anchor={trigger.current} placement={placement} layer="popover" offset={6}
					ignoreRefs={[trigger]} onDismiss={close} className="w-72 bg-[var(--bg-panel)] p-3 text-xs text-[var(--text)]">
					<div role="dialog" id={dialogId} aria-label={label}>
						<CalendarDraft date={date} time={time} withTime={mode === "datetime"} minDate={minDate}
							onApply={(next) => { onChange(next); close(); }} />
					</div>
				</FloatingLayer>
			)}
		</>
	);
}

// Mounted per opening: navigating or editing a time never mutates the form on dismissal.
function CalendarDraft({ date, time, withTime, minDate = "", onApply }: {
	date: string;
	time?: string;
	withTime: boolean;
	minDate?: string;
	onApply: (next: string) => void;
}) {
	const { t, locale } = useT();
	const today = dateKey(new Date());
	const start = date || today;
	const [cursor, setCursor] = useState(() => localNoon(start < minDate ? minDate : start));
	const [selected, setSelected] = useState(date);
	const [clock, setClock] = useState(time || DEFAULT_TIME);
	const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock);
	const active = useRef<HTMLButtonElement>(null);
	const movingFocus = useRef(false);
	const dayLabel = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "full" }), [locale]);
	const year = cursor.getFullYear(), month = cursor.getMonth();
	const monthDate = (offset: number, day: number) => new Date(year, month + offset, day, 12);
	const dayCount = monthDate(1, 0).getDate();
	const firstColumn = (monthDate(0, 1).getDay() + 6) % 7 + 1; // Monday first, like the cadence chips.

	useEffect(() => {
		// FloatingLayer measures and reveals its portal in a layout effect.
		queueMicrotask(() => active.current?.focus({ preventScroll: true }));
	}, []);
	useLayoutEffect(() => {
		if (movingFocus.current) {
			active.current?.focus({ preventScroll: true });
			movingFocus.current = false;
		}
	}, [cursor]);

	function navigateMonth(offset: number) {
		const first = monthDate(offset, 1);
		setCursor(dateKey(first) < minDate ? localNoon(minDate) : first);
	}

	return (
		<>
			<div className="flex items-center justify-between">
				<button type="button" aria-label={t("schedules.pickerPrevMonth")} className={action}
					disabled={dateKey(monthDate(0, 0)) < minDate} onClick={() => navigateMonth(-1)}>
					<ChevronLeft size={15} />
				</button>
				<span aria-live="polite" className="font-semibold">
					{cursor.toLocaleDateString(locale, { month: "long", year: "numeric" })}
				</span>
				<button type="button" aria-label={t("schedules.pickerNextMonth")} className={action} onClick={() => navigateMonth(1)}>
					<ChevronRight size={15} />
				</button>
			</div>
			<div className="my-1 grid grid-cols-7 text-center text-[11px] text-[var(--text-60)]" aria-hidden="true">
				{WEEKDAY_CHIPS.map(w => <span key={w.id}>{locale === "en-US" ? w.labelEn : w.label}</span>)}
			</div>
			<div className="grid grid-cols-7 gap-y-0.5">
				{Array.from({ length: dayCount }, (_, i) => {
					const day = monthDate(0, i + 1);
					const key = dateKey(day);
					const focused = cursor.getDate() === i + 1;
					return (
						<button key={key} type="button" ref={focused ? active : undefined} tabIndex={focused ? 0 : -1}
							style={i === 0 ? { gridColumnStart: firstColumn } : undefined}
							aria-label={dayLabel.format(day)} aria-pressed={key === selected} aria-current={key === today ? "date" : undefined}
							disabled={key < minDate}
							className={clsx(control, "h-8 tabular-nums disabled:opacity-35", key === selected
								? "bg-[var(--text)] font-semibold text-[var(--bg)]" : "hover:enabled:bg-[var(--bg-hover)] aria-[current=date]:font-bold")}
							onKeyDown={(e) => {
								const delta = daySteps[e.key];
								if (delta === undefined) return;
								e.preventDefault();
								const next = monthDate(0, i + 1 + delta);
								if (dateKey(next) < minDate) return;
								movingFocus.current = true;
								setCursor(next);
							}}
							onClick={() => {
								if (!withTime) return onApply(key);
								setCursor(day);
								setSelected(key);
							}}
						>{i + 1}</button>
					);
				})}
			</div>
			{withTime && (
				<label className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border-divider)] pt-3">
					<span>{t("schedules.fieldTime")} <span className="text-[var(--text-60)]">(HH:mm)</span></span>
					<input type="text" maxLength={5} placeholder="HH:mm" spellCheck={false} autoComplete="off"
						value={clock} aria-invalid={!validTime} onChange={(e) => setClock(e.target.value)}
						className={clsx(control, "h-9 w-20 border border-[var(--border-divider)] bg-[var(--bg)] text-center text-sm font-medium tabular-nums aria-invalid:border-rose-500/60")} />
				</label>
			)}
			<div className="mt-2 flex items-center justify-between">
				<button type="button" className={action} onClick={() => onApply("")}>{t("schedules.pickerClear")}</button>
				{withTime && (
					<button type="button" disabled={!validTime || !selected} onClick={() => onApply(`${selected}T${clock}`)}
						className={clsx(control, "h-8 bg-[var(--text)] px-3 font-medium text-[var(--bg)] disabled:opacity-40")}>
						{t("schedules.pickerApply")}
					</button>
				)}
			</div>
		</>
	);
}
