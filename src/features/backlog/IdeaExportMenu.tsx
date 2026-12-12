import { ChevronDown, ChevronRight, Copy, Download, FileText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FloatingLayer } from "../../components/FloatingLayer";
import { useT } from "../../stores/language";
import { IDEA_MENU_ITEM, PILL_ACCENT } from "./ideaStyles";

export type IdeaExportMode = "copy" | "markdown";

/** The same two export actions from a row overflow, batch overflow, or batch pill. */
export function IdeaExportMenu({
	parentOpen,
	onDismissParent,
	onExport,
}: {
	parentOpen?: boolean;
	onDismissParent?: () => void;
	onExport: (mode: IdeaExportMode) => void;
}) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const copyRef = useRef<HTMLButtonElement>(null);
	const markdownRef = useRef<HTMLButtonElement>(null);
	const submenu = parentOpen !== undefined;
	const shown = open && parentOpen !== false;
	const Chevron = submenu ? ChevronRight : ChevronDown;

	useEffect(() => {
		if (parentOpen === false) setOpen(false);
	}, [parentOpen]);

	const choose = (mode: IdeaExportMode) => {
		setOpen(false);
		if (!submenu) triggerRef.current?.focus();
		onDismissParent?.();
		onExport(mode);
	};

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				role={submenu ? "menuitem" : undefined}
				aria-haspopup="menu"
				aria-expanded={shown}
				onClick={(e) => {
					setOpen(!shown);
					if (!shown && e.detail === 0) requestAnimationFrame(() => copyRef.current?.focus());
				}}
				onKeyDown={(e) => {
					if (e.key !== (submenu ? "ArrowRight" : "ArrowDown")) return;
					e.preventDefault();
					setOpen(true);
					requestAnimationFrame(() => copyRef.current?.focus());
				}}
				className={submenu ? IDEA_MENU_ITEM : `${PILL_ACCENT} whitespace-nowrap`}
			>
				<Download className={submenu ? "h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" : "h-3 w-3"} />
				{t("backlog.exportShort")}
				<Chevron className={`${submenu ? "ml-auto" : ""} h-3 w-3 shrink-0`} />
			</button>
			<FloatingLayer
				open={shown}
				anchor={shown ? triggerRef.current : null}
				placement={submenu ? "right-start" : "top-end"}
				layer="menu"
				role="menu"
				aria-label={t("backlog.exportShort")}
				onDismiss={() => {
					if (copyRef.current?.parentElement?.contains(document.activeElement)) triggerRef.current?.focus();
					setOpen(false);
				}}
				ignoreRefs={[triggerRef]}
				className="min-w-[164px] rounded-xl p-1 shadow-apple-modal hairline"
			>
				<div
					className="flex flex-col gap-0.5"
					onKeyDown={(e) => {
						if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
						e.preventDefault();
						(e.target === copyRef.current ? markdownRef.current : copyRef.current)?.focus();
					}}
				>
					<button ref={copyRef} type="button" role="menuitem" onClick={() => choose("copy")} className={IDEA_MENU_ITEM}>
						<Copy className="h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" />
						{t("backlog.exportCopy")}
					</button>
					<button ref={markdownRef} type="button" role="menuitem" onClick={() => choose("markdown")} className={IDEA_MENU_ITEM}>
						<FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" />
						{t("backlog.exportMarkdown")}
					</button>
				</div>
			</FloatingLayer>
		</>
	);
}
