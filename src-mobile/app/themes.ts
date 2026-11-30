import type { Scheme } from "../core/stores/prefs";

export interface MobileThemeSwatch {
	bg: string;
	elev: string;
	card: string;
	bubble: string;
	accent: string;
	text: string;
}

export interface MobileThemeDef {
	id: string;
	name: string;
	scheme: Scheme;
	swatch: MobileThemeSwatch;
}

export const DEFAULT_LIGHT_THEME = "vecway-light" as const;
export const DEFAULT_DARK_THEME = "vecway-dark" as const;

const LEGACY_THEME_ALIASES: Record<string, string> = {
	"native-light": DEFAULT_LIGHT_THEME,
	"native-dark": DEFAULT_DARK_THEME,
};

/**
 * Curated light & dark colour palettes for `src-mobile`.
 * Every colour rendered in the app comes from `--m-*` CSS tokens defined in `styles/tokens.css`.
 */
export const MOBILE_THEMES: readonly MobileThemeDef[] = [
	// ---- Light themes (Official default: Vecway Ink & Bone Light) ----
	{
		id: "vecway-light",
		name: "Vecway 浅色",
		scheme: "light",
		swatch: { bg: "#f7f7f8", elev: "#efeff2", card: "#ffffff", bubble: "#eceef2", accent: "#18191d", text: "#141518" },
	},
	{
		id: "pure-light",
		name: "极简纯白",
		scheme: "light",
		swatch: { bg: "#f6f8fa", elev: "#edf1f5", card: "#ffffff", bubble: "#e4effc", accent: "#0960c8", text: "#1f2328" },
	},
	{
		id: "warm-sand",
		name: "暖陶纸感",
		scheme: "light",
		swatch: { bg: "#f7f5f0", elev: "#efece4", card: "#fffdf9", bubble: "#f4e7e0", accent: "#b03e22", text: "#221f1b" },
	},
	{
		id: "sakura",
		name: "樱花粉",
		scheme: "light",
		swatch: { bg: "#faf1f4", elev: "#f2e4e9", card: "#fffdfe", bubble: "#f6e0e9", accent: "#b5285a", text: "#351d27" },
	},
	{
		id: "glacier",
		name: "冰川青",
		scheme: "light",
		swatch: { bg: "#f1f6fa", elev: "#e6eff6", card: "#fcfeff", bubble: "#dceef7", accent: "#086e8c", text: "#162c3b" },
	},
	{
		id: "lavender",
		name: "薰衣草",
		scheme: "light",
		swatch: { bg: "#f4f1fa", elev: "#eae3f6", card: "#fdfcff", bubble: "#e7dff8", accent: "#6241b8", text: "#2d2542" },
	},
	{
		id: "catppuccin-latte",
		name: "拿铁蓝",
		scheme: "light",
		swatch: { bg: "#eceff5", elev: "#e2e6ef", card: "#fafbfe", bubble: "#dce6fa", accent: "#1955d4", text: "#33364d" },
	},
	{
		id: "everforest-light",
		name: "森屿浅绿",
		scheme: "light",
		swatch: { bg: "#f6f0dc", elev: "#ece6ce", card: "#fffdf4", bubble: "#e5edd6", accent: "#4d691d", text: "#334047" },
	},

	// ---- Dark themes (Official default: Vecway Ink & Bone Dark) ----
	{
		id: "vecway-dark",
		name: "Vecway 深色",
		scheme: "dark",
		swatch: { bg: "#0e0f11", elev: "#15161a", card: "#1b1d22", bubble: "#1d1f25", accent: "#ecedf0", text: "#f2f3f5" },
	},
	{
		id: "oled-dark",
		name: "纯黑墨玉",
		scheme: "dark",
		swatch: { bg: "#000000", elev: "#101217", card: "#171a21", bubble: "#172133", accent: "#6ea8ff", text: "#f2f4f8" },
	},
	{
		id: "omp-pink",
		name: "OMP 霓虹",
		scheme: "dark",
		swatch: { bg: "#09090d", elev: "#121218", card: "#191922", bubble: "#2a1927", accent: "#f06ab0", text: "#f4f4f7" },
	},
	{
		id: "tokyo-night",
		name: "东京夜色",
		scheme: "dark",
		swatch: { bg: "#16161e", elev: "#1d1f2c", card: "#242738", bubble: "#232d4b", accent: "#7aa2f7", text: "#c8d3f5" },
	},
	{
		id: "catppuccin-mocha",
		name: "摩卡紫夜",
		scheme: "dark",
		swatch: { bg: "#181825", elev: "#1e1e2e", card: "#252538", bubble: "#2c2745", accent: "#cba6f7", text: "#cdd6f4" },
	},
	{
		id: "rose-pine",
		name: "玫瑰暗夜",
		scheme: "dark",
		swatch: { bg: "#191724", elev: "#1f1d2e", card: "#262338", bubble: "#31273b", accent: "#ebbcba", text: "#e0def4" },
	},
	{
		id: "nord",
		name: "北欧极光",
		scheme: "dark",
		swatch: { bg: "#232832", elev: "#2b313d", card: "#323947", bubble: "#324152", accent: "#88c0d0", text: "#eceff4" },
	},
	{
		id: "everforest",
		name: "常青森林",
		scheme: "dark",
		swatch: { bg: "#1e2428", elev: "#262e33", card: "#2d363c", bubble: "#2b3831", accent: "#a7c080", text: "#ddd2b8" },
	},
	{
		id: "gruvbox-dark",
		name: "复古暖棕",
		scheme: "dark",
		swatch: { bg: "#1d2021", elev: "#262524", card: "#2e2c2a", bubble: "#362c22", accent: "#fe8019", text: "#ebdbb2" },
	},
] as const;

export const LIGHT_THEMES: readonly MobileThemeDef[] = MOBILE_THEMES.filter((t) => t.scheme === "light");
export const DARK_THEMES: readonly MobileThemeDef[] = MOBILE_THEMES.filter((t) => t.scheme === "dark");

const BY_ID = new Map<string, MobileThemeDef>(MOBILE_THEMES.map((t) => [t.id, t]));

export function themeById(id: string | undefined | null): MobileThemeDef | undefined {
	if (!id) return undefined;
	const canonical = LEGACY_THEME_ALIASES[id] ?? id;
	return BY_ID.get(canonical);
}

export function defaultThemeForScheme(scheme: Scheme): string {
	return scheme === "dark" ? DEFAULT_DARK_THEME : DEFAULT_LIGHT_THEME;
}

/** Validate that `id` exists and matches `scheme`; otherwise fall back to the scheme's default palette. */
export function resolveThemeId(scheme: Scheme, id?: string | null): string {
	const found = themeById(id);
	return found && found.scheme === scheme ? found.id : defaultThemeForScheme(scheme);
}
