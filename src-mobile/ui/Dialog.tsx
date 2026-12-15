import { useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { containOverlayTab, useOverlay, usePresence } from "./overlay";

export function Dialog({
	open,
	onClose,
	title,
	children,
	actions,
}: {
	open: boolean;
	onClose: () => void;
	title?: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
}) {
	const { mounted, visible } = usePresence(open, 180);
	const isTopModal = useOverlay(open, onClose);
	const panelRef = useRef<HTMLDivElement>(null);
	const titleId = useId();
	const bodyId = useId();
	useLayoutEffect(() => {
		const panel = panelRef.current;
		if (isTopModal && mounted && panel && !panel.contains(document.activeElement)) {
			panel.focus({ preventScroll: true });
		}
	}, [isTopModal, mounted]);
	if (!mounted) return null;
	return createPortal(
		<div
			aria-hidden={!open || undefined}
			inert={!open}
			className={`fixed inset-x-0 z-(--z-modal) flex items-center justify-center ${open ? "" : "pointer-events-none"}`}
			style={{
				top: "var(--m-vv-top, 0px)",
				height: "var(--m-vh, 100dvh)",
				paddingTop: "max(16px, var(--m-safe-top))",
				paddingBottom: "max(16px, calc(var(--m-safe-bottom) - var(--m-kb, 0px)))",
				paddingLeft: "max(16px, var(--m-safe-left))",
				paddingRight: "max(16px, var(--m-safe-right))",
			}}
		>
			<div
				aria-hidden
				onClick={onClose}
				className={`absolute inset-0 bg-m-scrim transition-opacity duration-180 ease-m ${visible ? "opacity-100" : "opacity-0"}`}
			/>
			<div
				ref={panelRef}
				role="dialog"
				aria-labelledby={title != null ? titleId : bodyId}
				aria-describedby={title != null && typeof children === "string" ? bodyId : undefined}
				tabIndex={-1}
				onKeyDown={isTopModal ? containOverlayTab : undefined}
				aria-modal={isTopModal ? "true" : undefined}
				className={`relative flex max-h-full w-full max-w-sm flex-col overflow-hidden rounded-m-xl border border-m-border bg-m-bg-elev text-m-text shadow-m-pop transition-[opacity,transform,translate,scale] duration-(--m-dur-modal) ease-m motion-reduce:transform-none motion-reduce:scale-100 motion-reduce:transition-opacity ${visible ? "scale-100 opacity-100" : "scale-[0.96] opacity-0"}`}
			>
				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-5 pb-2">
					{title != null && <div id={titleId} className="mb-2 text-m-lg font-medium break-words">{title}</div>}
					<div id={bodyId} className="m-selectable text-m-sm break-words text-m-text-2">{children}</div>
				</div>
				{actions != null && <div className="flex max-h-[60%] shrink-0 flex-wrap justify-end gap-2 overflow-y-auto overscroll-contain px-4 pt-2 pb-4">{actions}</div>}
			</div>
		</div>,
		document.body,
	);
}

export interface ConfirmOptions {
	title?: string;
	message?: string;
	confirmText?: string;
	cancelText?: string;
	danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
	id: number;
	resolve: (ok: boolean) => void;
}

let queue: readonly PendingConfirm[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
	for (const l of listeners) l();
}
function subscribe(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
function getQueue(): readonly PendingConfirm[] {
	return queue;
}

/** Resolves true on confirm; false on cancel, scrim tap or back gesture. Concurrent calls queue. */
export function confirm(input: string | ConfirmOptions): Promise<boolean> {
	const opts: ConfirmOptions = typeof input === "string" ? { message: input } : input;
	return new Promise<boolean>((resolve) => {
		queue = [...queue, { ...opts, id: nextId++, resolve }];
		emit();
	});
}

function settle(id: number, ok: boolean): void {
	const head = queue[0];
	if (!head || head.id !== id) return;
	queue = queue.slice(1);
	emit();
	head.resolve(ok);
}

const BTN = "min-h-11 min-w-11 rounded-m-pill px-4 text-m-md font-medium whitespace-nowrap";

export function DialogHost() {
	const q = useSyncExternalStore(subscribe, getQueue, getQueue);
	const head = q[0];
	// Keep the last dialog's content mounted during its exit transition.
	const lastRef = useRef<PendingConfirm | undefined>(undefined);
	if (head) lastRef.current = head;
	const shown = head ?? lastRef.current;
	if (!shown) return null;
	return (
		<Dialog
			key={shown.id}
			open={head !== undefined}
			onClose={() => settle(shown.id, false)}
			title={shown.title}
			actions={
				<>
					<button type="button" className={`${BTN} m-press text-m-accent active:bg-m-surface-hover`} onClick={() => settle(shown.id, false)}>
						{shown.cancelText ?? "取消"}
					</button>
					<button
						type="button"
						className={`${BTN} m-press active:opacity-85 ${shown.danger ? "bg-m-danger-bg text-m-danger" : "bg-m-text text-m-bg"}`}
						onClick={() => settle(shown.id, true)}
					>
						{shown.confirmText ?? "确定"}
					</button>
				</>
			}
		>
			{shown.message}
		</Dialog>
	);
}
