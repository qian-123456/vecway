/**
 * Theme engine, modeled on omp-web's theme feature.
 *
 * A theme is applied via attributes on <html> (data-theme / data-mode /
 * data-font-size / data-ui-scale); index.css maps the Tailwind color tokens
 * used across the app onto per-theme CSS variables. Choices persist in
 * localStorage under the `ompws:` prefix, same convention as stores/ui.ts —
 * this is a view preference, not part of the Rust Settings contract.
 */

import { useSyncExternalStore } from "react";
import {
	getLuminance,
	PRESET_ID_PREFIX,
	PRESET_WALLPAPERS,
	type CustomWallpaperItem,
	type WallpaperEffect,
	type WallpaperState,
} from "./wallpaperPalette";
import { tNow } from "../stores/language";

export interface ThemeDef {
	id: string;
	name: string;
	dark: boolean;
	/** Mini preview colors for picker swatches. */
	swatch: { bg: string; panel: string; accent: string; text: string };
}

/** "system" follows prefers-color-scheme and resolves to defaultTheme / lightTheme. */
export type ThemeChoice = "system" | (typeof THEMES)[number]["id"];

export type FontSize = "sm" | "md" | "lg" | "xl";
export type UiScale = "compact" | "standard" | "comfortable" | "large";

export type {
	WallpaperVariant,
	WallpaperEffect,
	WallpaperAppearance,
	WallpaperVeil,
	WallpaperPalette,
	PresetWallpaper,
	WallpaperState,
	CustomWallpaperItem,
} from "./wallpaperPalette";

export const DEFAULT_WALLPAPER_STATE: WallpaperState = {
	enabled: false,
	id: "none",
	url: "",
	effect: "clear",
	accentColor: "",
	variant: "soft",
	brightness: 1.0,
};

export const THEMES: ThemeDef[] = [
	{
		id: "vecway-dark",
		get name() { return tNow("theme.themeVecwayDark"); },
		dark: true,
		swatch: { bg: "#0E0F11", panel: "#15161A", accent: "#ECEDF0", text: "#F2F3F5" },
	},
	{
		id: "omp",
		name: "OMP",
		dark: true,
		swatch: { bg: "#09090D", panel: "#121218", accent: "#F06AB0", text: "#F4F4F7" },
	},
	{
		id: "dark",
		name: "Dark",
		dark: true,
		swatch: { bg: "#151311", panel: "#1D1A17", accent: "#E6845C", text: "#EFECE6" },
	},
	{
		id: "dracula",
		name: "Dracula",
		dark: true,
		swatch: { bg: "#21222C", panel: "#282A36", accent: "#FF79C6", text: "#F8F8F2" },
	},
	{
		id: "harbor",
		name: "Harbor",
		dark: true,
		swatch: { bg: "#181716", panel: "#21201E", accent: "#F27166", text: "#F0ECE0" },
	},
	{
		id: "one-dark-pro",
		name: "One Dark Pro",
		dark: true,
		swatch: { bg: "#1E2128", panel: "#262A33", accent: "#61AFEF", text: "#D6DCE8" },
	},
	{
		id: "rose-pine",
		name: "Rosé Pine",
		dark: true,
		swatch: { bg: "#191724", panel: "#1F1D2E", accent: "#EBBCBA", text: "#E0DEF4" },
	},
	{
		id: "catppuccin-mocha",
		name: "Catppuccin Mocha",
		dark: true,
		swatch: { bg: "#181825", panel: "#1E1E2E", accent: "#CBA6F7", text: "#CDD6F4" },
	},
	{
		id: "gruvbox-dark",
		name: "Gruvbox Dark",
		dark: true,
		swatch: { bg: "#1D2021", panel: "#262524", accent: "#FE8019", text: "#EBDBB2" },
	},
	{
		id: "nord",
		name: "Nord",
		dark: true,
		swatch: { bg: "#232832", panel: "#2B313D", accent: "#88C0D0", text: "#ECEFF4" },
	},
	{
		id: "tokyo-night",
		name: "Tokyo Night",
		dark: true,
		swatch: { bg: "#16161E", panel: "#1D1F2C", accent: "#7AA2F7", text: "#C8D3F5" },
	},
	{
		id: "kanagawa",
		name: "Kanagawa",
		dark: true,
		swatch: { bg: "#16161D", panel: "#1F1F28", accent: "#7AA89F", text: "#DCD7BA" },
	},
	{
		id: "everforest",
		name: "Everforest",
		dark: true,
		swatch: { bg: "#1E2428", panel: "#262E33", accent: "#A7C080", text: "#DDD2B8" },
	},
	{
		id: "night-owl",
		name: "Night Owl",
		dark: true,
		swatch: { bg: "#011322", panel: "#081E32", accent: "#C792EA", text: "#DCE4F0" },
	},
	{
		id: "ayu-dark",
		name: "Ayu Dark",
		dark: true,
		swatch: { bg: "#0B0E14", panel: "#131822", accent: "#FFA44D", text: "#D4D2CA" },
	},
	{
		id: "solarized-dark",
		name: "Solarized Dark",
		dark: true,
		swatch: { bg: "#002630", panel: "#07333E", accent: "#35B8AF", text: "#C9D6D4" },
	},
	{
		id: "vecway-light",
		get name() { return tNow("theme.themeVecwayLight"); },
		dark: false,
		swatch: { bg: "#F7F7F8", panel: "#FFFFFF", accent: "#18191D", text: "#141518" },
	},
	{
		id: "sakura",
		get name() { return tNow("theme.themeSakura"); },
		dark: false,
		swatch: { bg: "#FAF1F4", panel: "#FFFDFE", accent: "#B5285A", text: "#351D27" },
	},
	{
		id: "glacier",
		get name() { return tNow("theme.themeGlacier"); },
		dark: false,
		swatch: { bg: "#F1F6FA", panel: "#FCFEFF", accent: "#086E8C", text: "#162C3B" },
	},
	{
		id: "lavender",
		get name() { return tNow("theme.themeLavender"); },
		dark: false,
		swatch: { bg: "#F4F1FA", panel: "#FDFCFF", accent: "#6241B8", text: "#2D2542" },
	},
	{
		id: "light",
		name: "Light",
		dark: false,
		swatch: { bg: "#F7F5F0", panel: "#FFFDF9", accent: "#B03E22", text: "#221F1B" },
	},
	{
		id: "one-light",
		name: "One Light",
		dark: false,
		swatch: { bg: "#F4F5F7", panel: "#FFFFFF", accent: "#2757C8", text: "#2C2E36" },
	},
	{
		id: "catppuccin-latte",
		name: "Catppuccin Latte",
		dark: false,
		swatch: { bg: "#ECEFF5", panel: "#FAFBFE", accent: "#1955D4", text: "#33364D" },
	},
	{
		id: "rose-pine-dawn",
		name: "Rosé Pine Dawn",
		dark: false,
		swatch: { bg: "#F6EFE6", panel: "#FFFBF6", accent: "#235D75", text: "#3F3A59" },
	},
	{
		id: "solarized-light",
		name: "Solarized Light",
		dark: false,
		swatch: { bg: "#F5EDD6", panel: "#FFFBF0", accent: "#15639E", text: "#31434A" },
	},
	{
		id: "github-light",
		name: "GitHub Light",
		dark: false,
		swatch: { bg: "#F6F8FA", panel: "#FFFFFF", accent: "#0960C8", text: "#1F2328" },
	},
	{
		id: "nord-light",
		name: "Nord Light",
		dark: false,
		swatch: { bg: "#EAEFF5", panel: "#F8FAFC", accent: "#396091", text: "#242B36" },
	},
	{
		id: "tokyo-night-light",
		name: "Tokyo Night Light",
		dark: false,
		swatch: { bg: "#EFF1F8", panel: "#FAFBFD", accent: "#255FD0", text: "#25304D" },
	},
	{
		id: "ayu-light",
		name: "Ayu Light",
		dark: false,
		swatch: { bg: "#F6F6F3", panel: "#FFFFFF", accent: "#A84A06", text: "#2E3238" },
	},
	{
		id: "gruvbox-light",
		name: "Gruvbox Light",
		dark: false,
		swatch: { bg: "#F6ECC8", panel: "#FFF9E6", accent: "#A63F08", text: "#332E2B" },
	},
	{
		id: "everforest-light",
		name: "Everforest Light",
		dark: false,
		swatch: { bg: "#F6F0DC", panel: "#FFFDF4", accent: "#4D691D", text: "#334047" },
	},
];

export const DEFAULT_THEME: ThemeDef["id"] = "vecway-dark";
export const DEFAULT_LIGHT_THEME: ThemeDef["id"] = "vecway-light";

const LEGACY_THEME_ALIASES: Record<string, string> = {
	ompws: "vecway-dark",
};

function normalizeThemeId(id: string): string {
	return LEGACY_THEME_ALIASES[id] ?? id;
}

export const FONT_SIZES: { id: FontSize; name: string }[] = [
	{ id: "sm", get name() { return tNow("theme.fontSizeSm"); } },
	{ id: "md", get name() { return tNow("theme.fontSizeMd"); } },
	{ id: "lg", get name() { return tNow("theme.fontSizeLg"); } },
	{ id: "xl", get name() { return tNow("theme.fontSizeXl"); } },
];

export const UI_SCALES: { id: UiScale; name: string }[] = [
	{ id: "compact", get name() { return tNow("theme.densityCompact"); } },
	{ id: "standard", get name() { return tNow("theme.densityStandard"); } },
	{ id: "comfortable", get name() { return tNow("theme.densityComfortable"); } },
	{ id: "large", get name() { return tNow("theme.densityLarge"); } },
];

const KEYS = {
	theme: "ompws:theme",
	fontSize: "ompws:font-size",
	uiScale: "ompws:ui-scale",
	systemDark: "ompws:system-dark-theme",
	systemLight: "ompws:system-light-theme",
	wallpaperState: "ompws:wallpaper-state",
	customWallpapers: "ompws:custom-wallpapers",
} as const;

const VALID_FONT_SIZES = new Set<string>(FONT_SIZES.map((f) => f.id));
const VALID_UI_SCALES = new Set<string>(UI_SCALES.map((s) => s.id));

function readStorage(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function writeStorage(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {
		/* storage unavailable */
	}
}

let themeChoice: ThemeChoice = "system";
let fontSize: FontSize = "md";
let uiScale: UiScale = "standard";
/** Themes used while the choice is "system": one for OS dark, one for OS light. */
let systemDarkTheme: string = DEFAULT_THEME;
let systemLightTheme: string = DEFAULT_LIGHT_THEME;

export function themeById(id: string): ThemeDef | undefined {
	const canonical = normalizeThemeId(id);
	return THEMES.find((t) => t.id === canonical);
}

/** The resolved concrete theme id when choice is "system". */
export function resolvedThemeId(choice: ThemeChoice = themeChoice): string {
	if (choice !== "system") return normalizeThemeId(choice);
	try {
		return window.matchMedia("(prefers-color-scheme: dark)").matches
			? systemDarkTheme
			: systemLightTheme;
	} catch {
		return systemDarkTheme;
	}
}

export function getThemeChoice(): ThemeChoice {
	return themeChoice;
}

export function getSystemDarkTheme(): string {
	return systemDarkTheme;
}

export function getSystemLightTheme(): string {
	return systemLightTheme;
}

export function getFontSize(): FontSize {
	return fontSize;
}

export function getUiScale(): UiScale {
	return uiScale;
}

let wallpaperState: WallpaperState = DEFAULT_WALLPAPER_STATE;
let customWallpapers: CustomWallpaperItem[] = [];

export function getWallpaperState(): WallpaperState {
	return wallpaperState;
}

export function getCustomWallpapers(): CustomWallpaperItem[] {
	return customWallpapers;
}

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function parseHex(hex: string): [number, number, number] | null {
	if (!HEX_RE.test(hex)) return null;
	let h = hex.slice(1);
	if (h.length === 3) h = h.replace(/./g, (c) => c + c);
	return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/** Mix `hex` toward white (amount > 0) or black (amount < 0). */
function shade(hex: string, amount: number): string {
	const rgb = parseHex(hex);
	if (!rgb) return hex;
	const target = amount > 0 ? 255 : 0;
	const t = Math.abs(amount);
	return `#${rgb
		.map((c) => Math.round(c + (target - c) * t).toString(16).padStart(2, "0"))
		.join("")}`;
}

const ACCENT_VARS = ["--accent", "--accent-hover", "--accent-strong", "--accent-fg", "--link", "--link-hover"] as const;

function applyResolvedTheme(root: HTMLElement, def: ThemeDef, ws: WallpaperState): void {
	let mode: "light" | "dark";
	if (ws.enabled && ws.url) {
		const matchedPreset = PRESET_WALLPAPERS.find((p) => p.id === ws.id);
		mode = ws.appearance ?? matchedPreset?.appearance ?? "dark";
		root.dataset.theme = "wallpaper";
		root.dataset.mode = mode;
		root.classList.toggle("dark", mode === "dark");
		root.setAttribute("data-wallpaper", "true");
		root.setAttribute("data-wallpaper-effect", ws.effect);
		const veil = ws.veil ?? (mode === "light" ? "white" : "none");
		root.setAttribute("data-wallpaper-appearance", mode);
		root.setAttribute("data-wallpaper-veil", veil);
		root.style.setProperty("--app-wallpaper-url", `url(${JSON.stringify(ws.url)})`);
		root.style.setProperty("--app-wallpaper-brightness", String(ws.brightness ?? 1.0));
	} else {
		mode = def.dark ? "dark" : "light";
		root.dataset.theme = def.id;
		root.dataset.mode = mode;
		root.classList.toggle("dark", def.dark);
		root.removeAttribute("data-wallpaper");
		root.removeAttribute("data-wallpaper-effect");
		root.removeAttribute("data-wallpaper-appearance");
		root.removeAttribute("data-wallpaper-veil");
		root.style.removeProperty("--app-wallpaper-url");
		root.style.removeProperty("--app-wallpaper-brightness");
	}
	// Clear cold-start inline paint from index.html so CSS tokens govern runtime switches cleanly.
	root.style.removeProperty("background-color");
	root.style.removeProperty("color");
	root.style.colorScheme = mode;
	root.dataset.fontSize = fontSize;
	root.dataset.uiScale = uiScale;
}

function applyWallpaperAccentVariables(root: HTMLElement, ws: WallpaperState): void {
	// Inline accent overrides the theme stylesheet; removing it restores theme accents.
	const accentRgb = ws.enabled ? parseHex(ws.accentColor) : null;
	if (accentRgb) {
		const isDark = (ws.appearance ?? "dark") === "dark";
		const luminance = getLuminance(accentRgb[0], accentRgb[1], accentRgb[2]);
		const chroma = Math.max(...accentRgb) - Math.min(...accentRgb);
		const surfaceLum = isDark ? getLuminance(20, 24, 30) : getLuminance(248, 250, 252);
		const contrast = (Math.max(surfaceLum, luminance) + 0.05) / (Math.min(surfaceLum, luminance) + 0.05);
		root.style.setProperty("--accent", ws.accentColor);
		root.style.setProperty("--accent-hover", shade(ws.accentColor, isDark ? 0.2 : -0.15));
		root.style.setProperty("--accent-strong", shade(ws.accentColor, isDark ? -0.2 : 0.2));
		root.style.setProperty("--accent-fg", luminance > 0.42 ? "#141416" : "#ffffff");
		if (chroma >= 28 && contrast >= 4.5) {
			root.style.setProperty("--link", ws.accentColor);
			root.style.setProperty("--link-hover", shade(ws.accentColor, isDark ? 0.2 : -0.15));
		} else {
			root.style.removeProperty("--link");
			root.style.removeProperty("--link-hover");
		}
	} else {
		for (const v of ACCENT_VARS) root.style.removeProperty(v);
	}
}

function apply(): void {
	if (typeof document === "undefined") return;
	const id = resolvedThemeId();
	const def = THEMES.find((t) => t.id === id) ?? THEMES[0];
	const root = document.documentElement;
	const ws = wallpaperState;
	applyResolvedTheme(root, def, ws);
	applyWallpaperAccentVariables(root, ws);
}

const CHANGE_EVENT = "ompws:theme-change";

function emitChange(): void {
	try {
		window.dispatchEvent(new Event(CHANGE_EVENT));
	} catch {
		/* non-DOM environment */
	}
}

function subscribe(callback: () => void): () => void {
	window.addEventListener(CHANGE_EVENT, callback);
	window.addEventListener("storage", callback);
	return () => {
		window.removeEventListener(CHANGE_EVENT, callback);
		window.removeEventListener("storage", callback);
	};
}

/**
 * Apply the persisted choices to <html> and follow system light/dark while
 * the choice is "system". Called once from main.tsx before first render so
 * the initial paint already has the right palette.
 */
export function initTheme(): void {
	const storedTheme = readStorage(KEYS.theme);
	if (storedTheme === "system") {
		themeChoice = "system";
	} else if (storedTheme) {
		const canonical = normalizeThemeId(storedTheme);
		if (THEMES.some((t) => t.id === canonical)) {
			themeChoice = canonical as ThemeChoice;
			if (canonical !== storedTheme) writeStorage(KEYS.theme, canonical);
		} else {
			themeChoice = "system";
		}
	} else {
		themeChoice = "system";
	}

	const storedDark = readStorage(KEYS.systemDark);
	const canonicalDark = storedDark ? normalizeThemeId(storedDark) : "";
	if (canonicalDark && themeById(canonicalDark)?.dark) {
		systemDarkTheme = canonicalDark;
		if (canonicalDark !== storedDark) writeStorage(KEYS.systemDark, canonicalDark);
	} else {
		systemDarkTheme = DEFAULT_THEME;
	}

	const storedLight = readStorage(KEYS.systemLight);
	const canonicalLight = storedLight ? normalizeThemeId(storedLight) : "";
	const lightDef = canonicalLight ? themeById(canonicalLight) : undefined;
	if (lightDef && !lightDef.dark) {
		systemLightTheme = canonicalLight;
		if (canonicalLight !== storedLight) writeStorage(KEYS.systemLight, canonicalLight);
	} else {
		systemLightTheme = DEFAULT_LIGHT_THEME;
	}

	const storedFont = readStorage(KEYS.fontSize);
	fontSize = storedFont && VALID_FONT_SIZES.has(storedFont) ? (storedFont as FontSize) : "md";
	const storedScale = readStorage(KEYS.uiScale);
	uiScale = storedScale && VALID_UI_SCALES.has(storedScale) ? (storedScale as UiScale) : "standard";
	loadWallpaperStorage();

	apply();

	try {
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		mq.addEventListener("change", () => {
			if (themeChoice === "system") {
				apply();
				emitChange();
			}
		});
	} catch {
		/* matchMedia unavailable */
	}
}

function parseJson<T>(raw: string | null): T | null {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

function loadWallpaperStorage(): void {
	const ws = parseJson<Partial<WallpaperState>>(readStorage(KEYS.wallpaperState));
	if (ws && typeof ws === "object") {
		const matchedPreset = PRESET_WALLPAPERS.find((p) => p.id === ws.id);
		const rawEffect = ws.effect;
		const effect: WallpaperEffect =
			rawEffect === "soft" || rawEffect === "blur"
				? rawEffect
				: "clear";
		const brightness = typeof ws.brightness === "number" ? ws.brightness : 1.0;
		const veil = ws.veil === "white" || ws.veil === "black" || ws.veil === "none" ? ws.veil : undefined;
		// A saved built-in preset whose image is not in this checkout falls back to no wallpaper.
		const missingPreset = typeof ws.id === "string" && ws.id.startsWith(PRESET_ID_PREFIX) && !matchedPreset;
		wallpaperState = {
			...DEFAULT_WALLPAPER_STATE,
			...ws,
			...(missingPreset ? { enabled: false, id: "none" } : {}),
			url: matchedPreset ? matchedPreset.imageUrl : missingPreset ? "" : (ws.url ?? ""),
			appearance: matchedPreset ? matchedPreset.appearance : (ws.appearance ?? "dark"),
			effect,
			brightness,
			veil,
		};
	}
	const list = parseJson<CustomWallpaperItem[]>(readStorage(KEYS.customWallpapers));
	if (Array.isArray(list)) customWallpapers = list.filter((i) => i && typeof i.id === "string");
}

export function setWallpaper(partial: Partial<WallpaperState>): void {
	const next = { ...wallpaperState, ...partial };
	if (!next.appearance) {
		const matchedPreset = PRESET_WALLPAPERS.find((p) => p.id === next.id);
		next.appearance = matchedPreset?.appearance ?? "dark";
	}
	wallpaperState = next;
	writeStorage(KEYS.wallpaperState, JSON.stringify(wallpaperState));
	apply();
	emitChange();
}

export function addCustomWallpaper(item: CustomWallpaperItem): void {
	customWallpapers = [item, ...customWallpapers.filter((w) => w.id !== item.id)];
	writeStorage(KEYS.customWallpapers, JSON.stringify(customWallpapers));
	emitChange();
}

export function removeCustomWallpaper(id: string): void {
	customWallpapers = customWallpapers.filter((w) => w.id !== id);
	writeStorage(KEYS.customWallpapers, JSON.stringify(customWallpapers));
	if (wallpaperState.id === id) {
		setWallpaper({ ...DEFAULT_WALLPAPER_STATE });
		return;
	}
	emitChange();
}

export function setTheme(choice: ThemeChoice): void {
	const normalized = choice === "system" ? "system" : normalizeThemeId(choice);
	themeChoice = normalized as ThemeChoice;
	writeStorage(KEYS.theme, normalized);
	apply();
	emitChange();
}

/** Theme used while following the system in OS dark mode. */
export function setSystemDarkTheme(id: string): void {
	const canonical = normalizeThemeId(id);
	const def = themeById(canonical);
	if (!def || !def.dark || canonical === systemDarkTheme) return;
	systemDarkTheme = canonical;
	writeStorage(KEYS.systemDark, canonical);
	apply();
	emitChange();
}

/** Theme used while following the system in OS light mode. */
export function setSystemLightTheme(id: string): void {
	const canonical = normalizeThemeId(id);
	const def = themeById(canonical);
	if (!def || def.dark || canonical === systemLightTheme) return;
	systemLightTheme = canonical;
	writeStorage(KEYS.systemLight, canonical);
	apply();
	emitChange();
}

export function setFontSize(size: FontSize): void {
	fontSize = size;
	writeStorage(KEYS.fontSize, size);
	apply();
	emitChange();
}

export function setUiScale(scale: UiScale): void {
	uiScale = scale;
	writeStorage(KEYS.uiScale, scale);
	apply();
	emitChange();
}

function useThemeSync<T>(get: () => T): T {
	return useSyncExternalStore(subscribe, get, get);
}

/** Reactive theme choice ("system" included), for pickers. */
export function useThemeChoice(): ThemeChoice {
	return useThemeSync(getThemeChoice);
}

/** Reactive resolved theme id, for UI that needs the concrete theme. */
export function useResolvedThemeId(): string {
	return useThemeSync(() => resolvedThemeId());
}
/** Reactive boolean: true when resolved theme or active wallpaper is dark mode. */
export function useIsDark(): boolean {
	return useThemeSync(() => {
		if (wallpaperState.enabled) {
			return wallpaperState.appearance !== "light";
		}
		const id = resolvedThemeId();
		return themeById(id)?.dark ?? true;
	});
}


export function useSystemDarkTheme(): string {
	return useThemeSync(getSystemDarkTheme);
}

export function useSystemLightTheme(): string {
	return useThemeSync(getSystemLightTheme);
}

export function useFontSize(): FontSize {
	return useThemeSync(getFontSize);
}

export function useUiScale(): UiScale {
	return useThemeSync(getUiScale);
}

export function useWallpaperState(): WallpaperState {
	return useThemeSync(getWallpaperState);
}

export function useCustomWallpapers(): CustomWallpaperItem[] {
	return useThemeSync(getCustomWallpapers);
}
