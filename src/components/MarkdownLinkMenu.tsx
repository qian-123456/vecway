import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { copyText, errMsg } from "../lib/dialogs";
import { decodeFilePath, looksLikeDirPath, looksLikeFilePath, previewKind, stripLineSuffix } from "../lib/fileLinks";
import { useHomeDir } from "../lib/hooks";
import { openLinkFile } from "../lib/ipc";
import { insertLinkReference } from "../lib/linkReference";
import { isInside, trimTrailingSlash } from "../lib/paths";
import { toast } from "../lib/toast";
import { locateFile, openFileLink } from "../stores/filePreview";
import { useT } from "../stores/language";
import { useSessions } from "../stores/sessions";
import { FloatingLayer, type Anchor } from "./FloatingLayer";

const DOCUMENT_EXT = /\.(?:pdf|zip)$/i;
const LINE_FRAGMENT = /#L\d+(?:-L?\d+)?$/i;

export function chatLinkKind(raw: string): "web" | "local" | undefined {
	if (/^https?:\/\/[^/?#\s]/i.test(raw)) return "web";
	if (/^(?:file|local):\/\//i.test(raw)) return "local";
	if (/^(?:#|\/\/)/.test(raw)) return;
	const token = stripLineSuffix(raw).replace(/[?#].*$/, "");
	if (/^[a-z][a-z0-9+.-]*:/i.test(token)) return;
	if (
		looksLikeFilePath(token, { allowRelative: true, allowBare: true }) ||
		looksLikeDirPath(token, { allowRelative: true }) ||
		(/^(?:\/)?[^/\s*?{}<>"`'|\\$\0]+$/.test(token) &&
			(DOCUMENT_EXT.test(token) || previewKind(token) !== "external"))
	) return "local";
}

export interface ChatLinkTarget {
	anchor: Anchor;
	trigger: HTMLElement;
	raw: string;
	label: string;
	kind: "web" | "local";
	keyboard: boolean;
}

function toMarkdown(label: string, raw: string): string {
	const text = (label || raw).replace(/\s+/g, " ").replace(/[\\\[\]`*_~&<>]/g, "\\$&");
	const address = raw.replace(/[\\<>&]/g, "\\$&");
	return `[${text}](${/[\s()]/.test(raw) ? `<${address}>` : address})`;
}

function MenuItem({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
	return (
		<button
			type="button"
			role="menuitem"
			tabIndex={-1}
			disabled={disabled}
			onClick={onClick}
			className="press-scale block w-full rounded-lg px-2.5 py-1.5 text-left text-[12px] leading-4 outline-none hover:bg-[var(--ghost-hover)] focus-visible:bg-[var(--ghost-hover)] disabled:opacity-40 disabled:hover:bg-transparent"
		>
			{label}
		</button>
	);
}

const GROUP = "border-t border-[var(--border-divider)] p-1";
const ENABLED_ITEM = 'button[role="menuitem"]:not(:disabled)';

export function MarkdownLinkMenu({ target, cwd: cwdOverride, sessionId, onClose }: {
	target: ChatLinkTarget;
	cwd?: string | null;
	sessionId?: string;
	onClose: () => void;
}) {
	const { t } = useT();
	const { raw, label, kind, anchor, trigger, keyboard } = target;
	const sessionCwd = useSessions((s) => sessionId ? s.sessions[sessionId]?.cwd : null);
	const home = useHomeDir();
	const cwd = cwdOverride ?? sessionCwd ?? null;
	const menuRef = useRef<HTMLDivElement>(null);
	const [lookup, setLookup] = useState<{
		target: ChatLinkTarget;
		file: { path: string; isDir: boolean; isImage: boolean } | null;
	} | null>(null);
	const file = lookup?.target === target ? lookup.file : null;
	const resolving = kind === "local" && lookup?.target !== target;

	useEffect(() => {
		if (kind !== "local") return;
		let active = true;
		void locateFile(raw, { cwd, home, sessionId }, true).then((result) => {
			if (active) setLookup({ target, file: result.found ? result : null });
		}, (error) => {
			if (!active) return;
			setLookup({ target, file: null });
			toast.error(t("components.openFileFailed", { error: errMsg(error) }));
		});
		return () => { active = false; };
	}, [kind, raw, cwd, home, sessionId, target, t]);

	useEffect(() => {
		if (resolving) return;
		const frame = requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>(ENABLED_ITEM)?.focus({ preventScroll: true }));
		return () => cancelAnimationFrame(frame);
	}, [target, resolving]);

	const path = file?.path ?? raw;
	const line = kind === "local" ? raw.slice(stripLineSuffix(raw).length) || raw.match(LINE_FRAGMENT)?.[0] : undefined;
	const relative = file && cwd && isInside(file.path, cwd)
		? file.path.slice(trimTrailingSlash(cwd).length + 1) : "";
	const type = kind === "local" ? previewKind(file?.path ?? decodeFilePath(stripLineSuffix(raw).replace(/[?#].*$/, ""))) : null;
	const canPreview = kind === "local" && (file?.isDir ? !/\.app$/i.test(path) : file?.isImage || type !== "external");
	const external = file && !file.isDir
		? type === "video" ? "video" : type === "text" ? "editor" : DOCUMENT_EXT.test(path) ? "document" : null
		: null;
	const markdown = toMarkdown(label, raw);
	const close = () => {
		if (keyboard || menuRef.current?.contains(document.activeElement)) trigger.focus({ preventScroll: true });
		onClose();
	};
	const act = (run: () => void | Promise<void>, errorLabel: (error: string) => string) => async () => {
		close();
		try { await run(); }
		catch (error) { toast.error(errorLabel(errMsg(error))); }
	};
	const copy = (value: string) => act(() => copyText(value), (error) => t("components.copyFailedMsg", { error }));
	const open = (run: () => Promise<void>) => act(run, (error) => t("components.openLinkFailed", { error }));
	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.key === "Tab") { close(); return; }
		if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
		e.preventDefault();
		e.stopPropagation();
		const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(ENABLED_ITEM));
		const current = items.findIndex((item) => item === document.activeElement);
		const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
			: e.key === "ArrowDown" ? (current + 1) % items.length : current <= 0 ? items.length - 1 : current - 1;
		items[next]?.focus();
	};
	return (
		<FloatingLayer anchor={anchor} onDismiss={close} instant={keyboard} className="w-72">
			<div className="select-text px-3 py-2 text-[11px] leading-4 text-[var(--text-muted)] [overflow-wrap:anywhere]">
				{file ? path + (line ?? "") : raw}
			</div>
			<div ref={menuRef} role="menu" aria-label={t("components.linkMenu.label")} onKeyDown={onKeyDown}>
				{(kind === "web" || canPreview || file) && (
					<div role="group" className={GROUP}>
						{kind === "web" && <MenuItem label={t("components.linkMenu.openBrowser")} onClick={open(() => openUrl(raw))} />}
						{canPreview && <MenuItem label={t("components.linkMenu.preview")} onClick={open(() => openFileLink(raw, { cwd, home, sessionId }))} />}
						{external && <MenuItem
							label={t(external === "video" ? "components.linkMenu.openPlayer" : external === "editor" ? "components.linkMenu.openEditor" : "components.linkMenu.openDocument")}
							onClick={open(() => openLinkFile(path, external))}
						/>}
						{file && <MenuItem label={t("components.linkMenu.reveal")} onClick={act(
							() => revealItemInDir(path), (error) => t("explorer.openInFinderFailed", { error }),
						)} />}
					</div>
				)}
				<div role="group" className={GROUP}>
					<MenuItem label={t(kind === "web" ? "components.linkMenu.copyAddress" : "components.linkMenu.copyPath")} disabled={resolving} onClick={copy(path)} />
					{relative && <MenuItem label={t("explorer.copyRelativePath")} onClick={copy(relative)} />}
					{file && line && <MenuItem label={t("components.linkMenu.copyLinePath")} onClick={copy(path + line)} />}
					{label && <MenuItem label={t("components.linkMenu.copyLabel")} onClick={copy(label)} />}
					<MenuItem label={t("components.linkMenu.copyMarkdown")} onClick={copy(markdown)} />
				</div>
				{sessionId && <div role="group" className={GROUP}>
					<MenuItem label={t("components.linkMenu.reference")} onClick={() => { close(); insertLinkReference(markdown, sessionId); }} />
				</div>}
			</div>
		</FloatingLayer>
	);
}
