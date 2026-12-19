import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { captureDiagnosticError } from "../lib/diagnostics";
import { useT } from "../stores/language";

const MODULE_LOAD_FAILURE = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|loading (?:css )?chunk \S+ failed|unable to preload css/i;
const JAVASCRIPT_CONTENT_TYPE = /^(?:text|application)\/(?:java|ecma)script\s*(?:;|$)/i;

function ReloadAppButton({ className }: { className: string }) {
	const { t } = useT();
	const [status, setStatus] = useState<"idle" | "checking" | "unavailable">("idle");
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => {
		request.current?.abort();
		request.current = null;
	}, []);

	async function reloadApp() {
		if (!import.meta.env.DEV) {
			window.location.reload();
			return;
		}
		if (request.current) return;
		const controller = new AbortController();
		request.current = controller;
		setStatus("checking");
		const timeout = window.setTimeout(() => controller.abort(), 3000);
		let available = false;
		try {
			// A disconnected dev server (or an HTML fallback) can't bootstrap a fresh page.
			const response = await fetch("/@vite/client", {
				method: "GET",
				cache: "no-store",
				redirect: "error",
				signal: controller.signal,
			});
			available = response.ok && JAVASCRIPT_CONTENT_TYPE.test(response.headers.get("content-type") ?? "");
		} catch {
			// Keep the current app usable if the dev server isn't serving the entrypoint.
		} finally {
			window.clearTimeout(timeout);
		}
		if (request.current !== controller) return;
		request.current = null;
		if (available && !controller.signal.aborted) window.location.reload();
		else setStatus("unavailable");
	}

	return (
		<>
			{status === "unavailable" && <span role="status" className="text-xs">{t("shell.reloadDevUnavailable")}</span>}
			<button type="button" className={className} disabled={status === "checking"} onClick={reloadApp}>
				{t("shell.reloadApp")}
			</button>
		</>
	);
}

interface Props {
	children: ReactNode;
	label: string;
	resetKey: string;
	active?: boolean;
	source?: "app_boundary" | "aside_boundary";
	onClose?: () => void;
}

interface State {
	error: { message: string; moduleLoad: boolean } | null;
	resetKey: string;
}

/** Reset a failed view on navigation without keying (and remounting) healthy children. */
export class ShellErrorBoundary extends Component<Props, State> {
	state: State = { error: null, resetKey: this.props.resetKey };

	static getDerivedStateFromError(error: unknown): Partial<State> {
		const message = error instanceof Error ? error.message : String(error);
		return { error: {
			message,
			moduleLoad: (error instanceof Error && error.name === "ChunkLoadError") || MODULE_LOAD_FAILURE.test(message),
		} };
	}

	static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
		if (props.resetKey === state.resetKey) return null;
		// Closed settings can finish a healthy overlay's exit, but must not retry failed content.
		return { resetKey: props.resetKey, error: props.active === false ? state.error : null };
	}

	componentDidCatch(error: unknown) {
		captureDiagnosticError(this.props.source ?? "app_boundary", error);
	}

	render() {
		const { error } = this.state;
		const { active, children, label, onClose } = this.props;
		if (!error) return children;
		if (active === false) return null;
		return (
			<ShellErrorFallback
				key={this.state.resetKey}
				error={error}
				label={label}
				onClose={onClose}
				onRetry={() => this.setState({ error: null })}
			/>
		);
	}
}

function ShellErrorFallback({ error, label, onClose, onRetry }: {
	error: NonNullable<State["error"]>;
	label: string;
	onClose?: () => void;
	onRetry: () => void;
}) {
	const { t } = useT();
	const actionClass = onClose
		? "whitespace-nowrap rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
		: "rounded border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-neutral-300 hover:bg-neutral-700";
	const action = error.moduleLoad ? <ReloadAppButton className={actionClass} /> : (
		<button type="button" onClick={onRetry} className={actionClass}>{t("common.retry")}</button>
	);
	const title = t("shell.renderError", { label });
	if (onClose) {
		return (
			<div
				role="alertdialog"
				aria-modal="true"
				className="fixed inset-0 z-(--z-modal) flex items-center justify-center bg-[var(--overlay)] p-6"
				onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
			>
				<div className="max-w-md rounded-2xl hairline bg-[var(--bg-elevated)] p-6 text-left shadow-apple-modal">
					<div className="text-sm font-semibold text-[var(--status-error)]">{title}</div>
					<p className="mt-2 whitespace-pre-wrap break-all font-mono text-xs text-[var(--text-muted)]">{error.message}</p>
					<div className="mt-4 flex flex-wrap items-center justify-end gap-2">
						<button
							type="button"
							onClick={onClose}
							className="whitespace-nowrap rounded-lg hairline bg-[var(--bg-active-fill)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--bg-hover)]"
						>
							{t("common.close")}
						</button>
						{action}
					</div>
				</div>
			</div>
		);
	}
	return (
		<div className="flex h-full flex-col items-center justify-center p-6 text-center text-xs text-neutral-400">
			<div className="font-medium text-red-400">{title}</div>
			<div className="mt-1 break-all font-mono text-[11px] text-neutral-500">{error.message}</div>
			<div className="mt-3 flex flex-col items-center gap-2">{action}</div>
		</div>
	);
}
