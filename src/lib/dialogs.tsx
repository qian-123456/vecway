/**
 * Shared UI utilities usable by any feature (dialogs, clipboard, error text).
 * Moved out of features/git/ui.ts — features must not import across each other.
 *
 * confirmDialog is an in-app modal (the native ask() dialog can't scroll, so a
 * long message would push the buttons off screen). It blocks like the native
 * one: pending calls are serialized FIFO so at most one prompt is visible.
 */
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Z_LAYER } from "../components/FloatingLayer";
import { acquireRootInert } from "../components/Modal";
import { isComposing, useEscapeKey } from "./hooks";
import { claimEscape } from "./escapeClaim";
import { notifyCopied } from "./copyFeedback";
import { clipboardWriteMessage } from "./ipc";
import { tNow } from "../stores/language";
import { prefersReducedMotion } from "./motion";
const MODAL_EXIT_MS = 165;
const CANCEL_BTN_CLASS =
	"press-scale whitespace-nowrap rounded-lg border border-[var(--border-divider)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]";
const OK_BTN_CLASS =
	"press-scale whitespace-nowrap rounded-lg px-4 py-1.5 text-xs font-medium transition-colors";
const OK_TONE = {
	normal: "bg-[var(--accent)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]",
	danger: "bg-[var(--status-error)] text-[var(--status-error-fg)] hover:opacity-90",
};
function ConfirmDialogView({
	title,
	message,
	okLabel,
	cancelLabel,
	danger,
	onDone,
}: {
	title: string;
	message: string;
	okLabel: string;
	cancelLabel: string;
	danger: boolean;
	onDone: (ok: boolean) => void;
}) {
	const titleId = useId();
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const okRef = useRef<HTMLButtonElement | null>(null);
	const backdropPressedRef = useRef(false);
	const [exiting, setExiting] = useState(false);
	const finish = useCallback(
		(ok: boolean) => {
			if (exiting) return;
			setExiting(true);
			onDone(ok);
		},
		[exiting, onDone],
	);
	const cancel = useCallback(() => finish(false), [finish]);
	useEscapeKey(cancel, !exiting);

	useEffect(() => {
		if (exiting) return;
		const previousFocus = document.activeElement as HTMLElement | null;
		const releaseInert = acquireRootInert();
		return () => {
			// Release #root inertness before returning focus so openers inside #root can receive focus.
			releaseInert();
			if (previousFocus && previousFocus.isConnected !== false) {
				previousFocus.focus?.({ preventScroll: true });
			}
		};
	}, [exiting]);

	useEffect(() => {
		(danger ? cancelRef : okRef).current?.focus();
	}, [danger]);

	return (
		<div
			data-layer={exiting ? undefined : "modal"}
			data-exiting={exiting ? "true" : undefined}
			aria-hidden={exiting || undefined}
			inert={exiting}
			style={{ zIndex: Z_LAYER.modal }}
			className={`apple-modal-backdrop fixed inset-0 flex items-center justify-center bg-[var(--overlay)] p-6${exiting ? " pointer-events-none" : ""}`}
			onMouseDown={(e) => {
				if (exiting) return;
				backdropPressedRef.current = e.target === e.currentTarget;
			}}
			onClick={(e) => {
				if (exiting) return;
				const pressed = backdropPressedRef.current;
				backdropPressedRef.current = false;
				if (pressed && e.target === e.currentTarget) cancel();
			}}
		>
			<div
				role="dialog"
				aria-modal={exiting ? undefined : "true"}
				aria-labelledby={titleId}
				data-exiting={exiting ? "true" : undefined}
				className="apple-modal-panel apple-modal-surface w-[480px] max-w-[calc(100vw-2rem)] max-h-[min(85vh,560px)] flex flex-col rounded-2xl p-5 text-neutral-300 shadow-apple-modal hairline"
				onKeyDown={(e) => {
					if (exiting) return;
					e.stopPropagation();
					if (e.key === "Escape") {
						// stopPropagation above would keep Esc from reaching the
						// window listener, so cancel here directly.
						claimEscape(e);
						cancel();
						return;
					}
					if (e.key === "Enter" && !isComposing(e)) {
						const target = e.target as HTMLElement | null;
						if (target?.tagName === "BUTTON") return;
						e.preventDefault();
						if (!danger) finish(true);
						return;
					}
					if (e.key === "Tab") {
						const controls = Array.from(
							e.currentTarget.querySelectorAll<HTMLElement>("button:not([disabled])"),
						).filter((el) => {
							if (typeof el.checkVisibility === "function" && !el.checkVisibility()) return false;
							const style = getComputedStyle(el);
							return !el.hidden && style.display !== "none" && style.visibility !== "hidden";
						});
						if (controls.length === 0) return;
						const first = controls[0];
						const last = controls[controls.length - 1];
						if (e.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement as HTMLElement))) {
							e.preventDefault();
							last?.focus();
						} else if (!e.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement as HTMLElement))) {
							e.preventDefault();
							first?.focus();
						}
					}
				}}
			>
				<div className="mb-3 flex items-center shrink-0">
					<span id={titleId} className="flex-1 text-[15px] font-semibold tracking-tight text-[var(--text)]">
						{title}
					</span>
					<button
						type="button"
						title={tNow("components.closeEsc")}
						aria-label={tNow("shell.closeDialog")}
						onClick={cancel}
						className="press-scale rounded-lg p-1 text-neutral-400 hover:bg-[var(--bg-hover)] hover:text-neutral-100"
					>
						<X size={15} />
					</button>
				</div>
				<div className="flex-1 min-h-0 overflow-y-auto pr-1 text-[13px] leading-relaxed whitespace-pre-wrap break-words text-neutral-300">
					{message}
				</div>
				<div className="flex items-center justify-end gap-2 shrink-0 pt-3 mt-2 border-t border-[var(--border-divider)]">
					<button ref={cancelRef} type="button" onClick={cancel} className={CANCEL_BTN_CLASS}>
						{cancelLabel}
					</button>
					<button
						ref={okRef}
						type="button"
						onClick={() => finish(true)}
						className={`${OK_BTN_CLASS} ${danger ? OK_TONE.danger : OK_TONE.normal}`}
					>
						{okLabel}
					</button>
				</div>
			</div>
		</div>
	);
}

/**
 * Mounts an imperative prompt dialog in its own React root and resolves with
 * the first value passed to `resolve`; the root and host element are removed
 * afterwards. Later `resolve` calls are ignored.
 */
export function mountPromptDialog<T>(render: (resolve: (value: T) => void) => ReactNode): Promise<T> {
	return mountDialog(render);
}

function mountDialog<T>(
	render: (resolve: (value: T) => void) => ReactNode,
	cancel?: { signal: AbortSignal; value: T },
): Promise<T> {
	if (cancel?.signal.aborted) return Promise.resolve(cancel.value);
	return new Promise<T>((resolve) => {
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host);
		let settled = false;
		const done = (value: T, immediate = false) => {
			if (settled) return;
			settled = true;
			cancel?.signal.removeEventListener("abort", abort);
			if (immediate) {
				// Hide stale content now; the abort can come from another React root's cleanup.
				host.remove();
				queueMicrotask(() => {
					root.unmount();
					resolve(value);
				});
				return;
			}
			const backdrop = host.querySelector<HTMLElement>(".apple-modal-backdrop");
			const panel = host.querySelector<HTMLElement>(".apple-modal-panel");
			const dur = backdrop ? Number.parseFloat(getComputedStyle(backdrop).transitionDuration) : 0;
			if (prefersReducedMotion() || !backdrop || !Number.isFinite(dur) || dur <= 0) {
				root.unmount();
				host.remove();
				resolve(value);
				return;
			}
			resolve(value);
			backdrop.setAttribute("data-exiting", "true");
			backdrop.removeAttribute("data-layer");
			backdrop.style.pointerEvents = "none";
			backdrop.setAttribute("inert", "");
			backdrop.setAttribute("aria-hidden", "true");
			panel?.setAttribute("data-exiting", "true");
			panel?.removeAttribute("aria-modal");
			window.setTimeout(() => {
				root.unmount();
				host.remove();
			}, MODAL_EXIT_MS);
		};
		const abort = () => done(cancel!.value, true);
		cancel?.signal.addEventListener("abort", abort);
		root.render(render(done));
	});
}

function showConfirmDialog(
	message: string,
	opts: { title: string; danger: boolean; okLabel: string; cancelLabel: string; signal?: AbortSignal },
): Promise<boolean> {
	return mountDialog<boolean>((done) => (
		<ConfirmDialogView
			title={opts.title}
			message={message}
			okLabel={opts.okLabel}
			cancelLabel={opts.cancelLabel}
			danger={opts.danger}
			onDone={done}
		/>
	), opts.signal ? { signal: opts.signal, value: false } : undefined);
}

let dialogQueue: Promise<unknown> = Promise.resolve();

/** In-app yes/no dialog; falls back to window.confirm when there's no DOM. */
export function confirmDialog(
	message: string,
	opts: { title?: string; danger?: boolean; okLabel?: string; cancelLabel?: string; signal?: AbortSignal } = {},
): Promise<boolean> {
	try {
		const result = dialogQueue.then(() =>
			showConfirmDialog(message, {
				title: opts.title ?? tNow("shell.confirmTitle"),
				danger: opts.danger ?? false,
				okLabel: opts.okLabel ?? tNow("shell.confirmOk"),
				cancelLabel: opts.cancelLabel ?? tNow("common.cancel"),
				signal: opts.signal,
			}),
		);
		dialogQueue = result.catch(() => {});
		return result;
	} catch {
		return Promise.resolve(window.confirm(message));
	}
}

export async function copyText(text: string, opts?: { label?: string }): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		await writeText(text);
	}
	notifyCopied({ label: opts?.label });
}

let lastMessageCopy: { text: string; raw: string; paths: string[]; files: string[] } | null = null;

/**
 * The last in-app message copy when `pastedText` is exactly that message's
 * text, else null. WKWebView does not reliably surface the pasteboard's file
 * items to `paste` events next to a text item, so the composer rebuilds the
 * message (text + images + files in order) from this record instead.
 */
export function copiedMessageFor(
	pastedText: string,
): { raw: string; paths: string[]; files: string[] } | null {
	if (!lastMessageCopy || lastMessageCopy.paths.length + lastMessageCopy.files.length === 0) {
		return null;
	}
	return pastedText.trim() === lastMessageCopy.text.trim() ? lastMessageCopy : null;
}

/**
 * Copy a message's text together with its attachments. Images and other files
 * (video, pdf, zip, ...) go through the native pasteboard as file URLs
 * (WKWebView's async clipboard API silently fails for ClipboardItem writes),
 * one item per file plus the text. `raw` is the message with its inline
 * markers, used to restore attachment positions.
 */
export async function copyTextWithImages(
	text: string,
	imagePaths: string[],
	raw: string = text,
	filePaths: string[] = [],
): Promise<void> {
	if (imagePaths.length === 0 && filePaths.length === 0) {
		lastMessageCopy = null;
		await copyText(text);
		return;
	}
	await clipboardWriteMessage(text, [...imagePaths, ...filePaths]);
	lastMessageCopy = { text, raw, paths: imagePaths, files: filePaths };
	notifyCopied();
}

/** Mirrors `rpc::SESSION_HELD_PREFIX` (src-tauri/src/rpc/mod.rs). */
export const SESSION_HELD_PREFIX = "SESSION_HELD:";

export function errMsg(err: unknown): string {
	const raw =
		typeof err === "string"
			? err
			: err instanceof Error
				? err.message
				: String(err);
	if (raw.startsWith(SESSION_HELD_PREFIX)) {
		const pid = raw.slice(SESSION_HELD_PREFIX.length);
		return tNow("shell.sessionLockedByPid", { pid });
	}
	// The transport prefix is for diagnostics, not part of the readable error.
	return raw.replace(/^(?:IO_NOT_FOUND|IO_PERMISSION_DENIED|IO_OTHER|IMAGE_DECODE_FAILED|IMAGE_ENCODE_FAILED):\s*/, "");
}
