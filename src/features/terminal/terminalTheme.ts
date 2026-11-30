/**
 * Shared xterm theme objects matching the app's light/dark chrome.
 * Both the drawer command terminal and any other xterm instances
 * consume these so terminals follow the resolved app theme live.
 */
import type { ITheme } from "@xterm/xterm";
import { themeById } from "../../lib/theme";

/** Dark terminal — harmonized with Vecway Ink & Bone dark defaults. */
export const XTERM_DARK: ITheme = {
	background: "#15161a",
	foreground: "#f2f3f5",
	cursor: "#ecedf0",
	cursorAccent: "#111215",
	selectionBackground: "rgba(236, 237, 240, 0.24)",
	selectionForeground: "#f2f3f5",
	black: "#686e7d",
	red: "#f27b7b",
	green: "#5ad48a",
	yellow: "#eab958",
	blue: "#72b4eb",
	magenta: "#c297e6",
	cyan: "#62ccd4",
	white: "#d7dbe2",
	brightBlack: "#848996",
	brightRed: "#f99b9b",
	brightGreen: "#7ee3a5",
	brightYellow: "#f4cd7c",
	brightBlue: "#97c8f2",
	brightMagenta: "#d6b5f2",
	brightCyan: "#88dce3",
	brightWhite: "#f2f3f5",
};

/**
 * Light terminal — harmonized with Vecway Ink & Bone light defaults.
 * All ANSI colors (including white and bright yellow) are tuned for high contrast
 * and readability against light/white backgrounds.
 */
export const XTERM_LIGHT: ITheme = {
	background: "#ffffff",
	foreground: "#141518",
	cursor: "#18191d",
	cursorAccent: "#fafafb",
	selectionBackground: "rgba(24, 25, 29, 0.16)",
	selectionForeground: "#141518",
	black: "#18191d",
	red: "#bc262c",
	green: "#176b40",
	yellow: "#854c03",
	blue: "#1e5e96",
	magenta: "#7439a8",
	cyan: "#146873",
	white: "#4d525c",
	brightBlack: "#555861",
	brightRed: "#9e1c22",
	brightGreen: "#115632",
	brightYellow: "#703f02",
	brightBlue: "#154978",
	brightMagenta: "#5c298a",
	brightCyan: "#0d525c",
	brightWhite: "#22252b",
};

export const SEARCH_DECORATIONS_DARK = {
	matchBackground: "#2c2f37",
	activeMatchBackground: "rgba(236, 237, 240, 0.36)",
	matchOverviewRuler: "#686e7d",
	activeMatchColorOverviewRuler: "#ecedf0",
};

export const SEARCH_DECORATIONS_LIGHT = {
	matchBackground: "#dfe1e7",
	activeMatchBackground: "rgba(24, 25, 29, 0.24)",
	matchOverviewRuler: "#646873",
	activeMatchColorOverviewRuler: "#18191d",
};

export interface ThemeVarsReader {
	getPropertyValue(prop: string): string;
}

function usableXtermColor(raw: string): string | undefined {
	const value = raw.trim();
	if (!value || value.includes("color-mix(") || value.includes("var(")) {
		return undefined;
	}
	return value;
}

function toAlphaColor(color: string, alpha: number): string | undefined {
	const trimmed = color.trim();
	if (trimmed.startsWith("#")) {
		const hex = trimmed.slice(1);
		if (hex.length === 3) {
			const r = Number.parseInt(hex[0] + hex[0], 16);
			const g = Number.parseInt(hex[1] + hex[1], 16);
			const b = Number.parseInt(hex[2] + hex[2], 16);
			if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
				return `rgba(${r}, ${g}, ${b}, ${alpha})`;
			}
		} else if (hex.length === 6 || hex.length === 8) {
			const r = Number.parseInt(hex.slice(0, 2), 16);
			const g = Number.parseInt(hex.slice(2, 4), 16);
			const b = Number.parseInt(hex.slice(4, 6), 16);
			if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
				return `rgba(${r}, ${g}, ${b}, ${alpha})`;
			}
		}
		return undefined;
	}
	const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
	if (rgbMatch) {
		return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
	}
	return undefined;
}

export function resolveSearchDecorations(options: {
	isDark?: boolean;
	styles?: ThemeVarsReader;
} = {}) {
	const dark = options.isDark ?? true;
	const base = dark ? SEARCH_DECORATIONS_DARK : SEARCH_DECORATIONS_LIGHT;
	const styles = options.styles;
	if (!styles) return { ...base };

	const accent = usableXtermColor(styles.getPropertyValue("--accent"));
	const bgSelected = usableXtermColor(styles.getPropertyValue("--bg-selected"));
	const dim = usableXtermColor(styles.getPropertyValue("--text-dim"));

	return {
		matchBackground:
			bgSelected ??
			(accent ? toAlphaColor(accent, dark ? 0.22 : 0.16) : undefined) ??
			base.matchBackground,
		activeMatchBackground:
			(accent ? toAlphaColor(accent, dark ? 0.36 : 0.26) : undefined) ??
			base.activeMatchBackground,
		matchOverviewRuler: dim ?? bgSelected ?? base.matchOverviewRuler,
		activeMatchColorOverviewRuler: accent ?? base.activeMatchColorOverviewRuler,
	};
}

export function getSearchDecorations(
	el: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
) {
	const dark = isDarkTheme(el);
	const styles = el && typeof window !== "undefined" ? getComputedStyle(el) : undefined;
	return resolveSearchDecorations({ isDark: dark, styles });
}

/** Determine whether the app is currently in dark mode. */
export function isDarkTheme(
	el: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): boolean {
	if (!el) {
		if (typeof window !== "undefined" && window.matchMedia) {
			try {
				return window.matchMedia("(prefers-color-scheme: dark)").matches;
			} catch {}
		}
		return true;
	}
	const mode = el.dataset?.mode;
	if (mode === "light") return false;
	if (mode === "dark") return true;

	const themeId = el.dataset?.theme;
	if (themeId) {
		const def = themeById(themeId);
		if (def) return def.dark;
		if (themeId === "vecway-light") return false;
		if (themeId === "vecway-dark" || themeId === "ompws") return true;
	}

	if (el.classList?.contains("dark")) return true;

	if (typeof window !== "undefined" && window.matchMedia) {
		try {
			return window.matchMedia("(prefers-color-scheme: dark)").matches;
		} catch {}
	}
	return true;
}

/**
 * Pure palette resolution function: builds an xterm ITheme based on theme mode
 * and CSS variables, falling back to predefined accessible light/dark palettes.
 * Keeps ANSI `black` distinct from `background` and keeps ANSI `blue` as a real
 * blue rather than aliasing it to `--accent`.
 */
export function resolveXtermTheme(options: {
	isDark?: boolean;
	styles?: ThemeVarsReader;
} = {}): ITheme {
	const dark = options.isDark ?? true;
	const base = dark ? XTERM_DARK : XTERM_LIGHT;
	const styles = options.styles;
	if (!styles) return { ...base };

	const bg =
		usableXtermColor(styles.getPropertyValue("--bg-panel")) ||
		usableXtermColor(styles.getPropertyValue("--bg"));
	const fg = usableXtermColor(styles.getPropertyValue("--text"));
	const dim = usableXtermColor(styles.getPropertyValue("--text-dim"));
	const accent = usableXtermColor(styles.getPropertyValue("--accent"));
	const accentFg = usableXtermColor(styles.getPropertyValue("--accent-fg"));
	const selectionVar = usableXtermColor(styles.getPropertyValue("--selection-bg"));
	const bgSelected = usableXtermColor(styles.getPropertyValue("--bg-selected"));
	const err = usableXtermColor(styles.getPropertyValue("--status-error"));
	const succ = usableXtermColor(styles.getPropertyValue("--status-success"));
	const warn = usableXtermColor(styles.getPropertyValue("--status-warning"));

	const selectionBackground =
		selectionVar ??
		(accent ? toAlphaColor(accent, dark ? 0.26 : 0.18) : undefined) ??
		bgSelected;
	const cursorAccent = accentFg ?? bg;

	if (dark) {
		return {
			...base,
			...(bg ? { background: bg } : {}),
			...(cursorAccent ? { cursorAccent } : {}),
			...(fg ? { foreground: fg, selectionForeground: fg, white: fg, brightWhite: fg } : {}),
			...(dim ? { brightBlack: dim } : {}),
			...(accent ? { cursor: accent } : {}),
			...(selectionBackground ? { selectionBackground } : {}),
			...(err ? { red: err } : {}),
			...(succ ? { green: succ } : {}),
			...(warn ? { yellow: warn } : {}),
		};
	}

	// Light mode: prioritize contrast for ANSI text, match app background,
	// text foreground, dim gray, cursor, selection, and verified status hues.
	return {
		...base,
		...(bg ? { background: bg } : {}),
		...(cursorAccent ? { cursorAccent } : {}),
		...(fg ? { foreground: fg, selectionForeground: fg } : {}),
		...(dim ? { brightBlack: dim } : {}),
		...(accent ? { cursor: accent } : {}),
		...(selectionBackground ? { selectionBackground } : {}),
		...(err ? { red: err } : {}),
		...(succ ? { green: succ } : {}),
		...(warn ? { yellow: warn } : {}),
	};
}

/** Read the app's current theme and derive the matching xterm ITheme. */
export function currentXtermTheme(
	el: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): ITheme {
	const dark = isDarkTheme(el);
	const styles = el && typeof window !== "undefined" ? getComputedStyle(el) : undefined;
	return resolveXtermTheme({ isDark: dark, styles });
}

/**
 * Subscribe a terminal to live app theme changes (MutationObserver on <html>,
 * custom event "ompws:theme-change", and mediaQuery for OS theme changes).
 */
export function bindXtermTheme(term: {
	options: { theme?: ITheme };
}): () => void {
	const apply = () => {
		term.options.theme = currentXtermTheme();
	};
	apply();

	const cleanups: (() => void)[] = [];

	if (typeof document !== "undefined") {
		const obs = new MutationObserver(apply);
		obs.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "data-mode", "class", "style"],
		});
		cleanups.push(() => obs.disconnect());
	}

	if (typeof window !== "undefined") {
		window.addEventListener("ompws:theme-change", apply);
		cleanups.push(() => window.removeEventListener("ompws:theme-change", apply));

		try {
			const mq = window.matchMedia("(prefers-color-scheme: dark)");
			mq.addEventListener("change", apply);
			cleanups.push(() => mq.removeEventListener("change", apply));
		} catch {}
	}

	return () => {
		for (const cleanup of cleanups) cleanup();
	};
}
