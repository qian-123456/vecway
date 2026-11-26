import { openPath } from "@tauri-apps/plugin-opener";
import { saveClipboardFile } from "../../../lib/ipc";

/** UTF-8 string → base64 (chunked so large documents don't overflow the arg limit). */
export function utf8ToBase64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bin = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(bin);
}

/**
 * Open a browser preview, not a raw document: keep generated HTML in the same
 * opaque-origin, scripts-only sandbox as the inline preview.
 */
export async function openHtmlInBrowser(doc: string): Promise<string> {
	const srcdoc = doc
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
	const shell = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		"<title>Visualize</title>",
		"<style>html,body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>",
		`<iframe title="Visualize" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${srcdoc}"></iframe>`,
	].join("\n");
	const path = await saveClipboardFile(utf8ToBase64(shell), `visualize-${Date.now()}.html`);
	await openPath(path);
	return path;
}
