import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const mem = new Map<string, string>();
globalThis.localStorage = {
	getItem: (k: string) => mem.get(k) ?? null,
	setItem: (k: string, v: string) => void mem.set(k, String(v)),
	removeItem: (k: string) => void mem.delete(k),
	clear: () => mem.clear(),
	key: (i: number) => Array.from(mem.keys())[i] ?? null,
	length: 0,
} as unknown as Storage;

import {
	DEFAULT_LIGHT_THEME,
	DEFAULT_THEME,
	DEFAULT_WALLPAPER_STATE,
	THEMES,
	addCustomWallpaper,
	getCustomWallpapers,
	getSystemDarkTheme,
	getSystemLightTheme,
	getThemeChoice,
	getWallpaperState,
	initTheme,
	removeCustomWallpaper,
	resolvedThemeId,
	setSystemDarkTheme,
	setSystemLightTheme,
	setTheme,
	setWallpaper,
	themeById,
	type CustomWallpaperItem,
} from "./theme";

describe("official themes and legacy aliases", () => {
	beforeEach(() => {
		localStorage.clear();
		initTheme();
	});

	it("uses vecway-dark and vecway-light as official defaults and puts them first in their groups", () => {
		expect(DEFAULT_THEME).toBe("vecway-dark");
		expect(DEFAULT_LIGHT_THEME).toBe("vecway-light");
		expect(getSystemDarkTheme()).toBe("vecway-dark");
		expect(getSystemLightTheme()).toBe("vecway-light");

		const darkThemes = THEMES.filter((t) => t.dark);
		const lightThemes = THEMES.filter((t) => !t.dark);
		expect(darkThemes[0].id).toBe("vecway-dark");
		expect(lightThemes[0].id).toBe("vecway-light");
		expect(THEMES).toHaveLength(31);
	});

	it("transparently aliases legacy ompws to vecway-dark in themeById and initTheme", () => {
		const aliased = themeById("ompws");
		expect(aliased?.id).toBe("vecway-dark");
		expect(aliased?.dark).toBe(true);
		expect(resolvedThemeId("ompws")).toBe("vecway-dark");

		localStorage.setItem("ompws:theme", "ompws");
		localStorage.setItem("ompws:system-dark-theme", "ompws");
		initTheme();

		expect(getThemeChoice()).toBe("vecway-dark");
		expect(resolvedThemeId()).toBe("vecway-dark");
		expect(getSystemDarkTheme()).toBe("vecway-dark");
		expect(localStorage.getItem("ompws:theme")).toBe("vecway-dark");
		expect(localStorage.getItem("ompws:system-dark-theme")).toBe("vecway-dark");
	});

	it("preserves explicit dark and light theme choices across initTheme", () => {
		setTheme("gruvbox-dark");
		setSystemDarkTheme("tokyo-night");
		setSystemLightTheme("solarized-light");

		initTheme();
		expect(getThemeChoice()).toBe("gruvbox-dark");
		expect(getSystemDarkTheme()).toBe("tokyo-night");
		expect(getSystemLightTheme()).toBe("solarized-light");
	});

	it("keeps theme.ts swatches, index.css palettes, and index.html cold-start map in 1:1 sync", () => {
		const css = readFileSync(join(__dirname, "../index.css"), "utf8").replace(/\r\n/g, "\n");
		const html = readFileSync(join(__dirname, "../../index.html"), "utf8");
		const htmlThemesMatch = html.match(/var THEMES = (\{[\s\S]*?\n\t\t\t\t\});/);
		expect(htmlThemesMatch).toBeTruthy();
		const htmlThemes = new Function(`return (${htmlThemesMatch![1]});`)() as Record<
			string,
			[string, string, number]
		>;

		expect(htmlThemes["paper-light"]).toBeUndefined();
		expect(htmlThemes.ompws).toEqual(htmlThemes["vecway-dark"]);

		for (const theme of THEMES) {
			const blockMatch = css.match(
				new RegExp(`^html\\[data-theme="${theme.id}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`, "m"),
			);
			expect(blockMatch, `missing CSS block for ${theme.id}`).toBeTruthy();
			const body = blockMatch![1];
			const readVar = (name: string) => body.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();

			expect(readVar("--bg")?.toLowerCase(), `${theme.id} --bg`).toBe(theme.swatch.bg.toLowerCase());
			expect(readVar("--bg-panel")?.toLowerCase(), `${theme.id} --bg-panel`).toBe(theme.swatch.panel.toLowerCase());
			expect(readVar("--accent")?.toLowerCase(), `${theme.id} --accent`).toBe(theme.swatch.accent.toLowerCase());
			expect(readVar("--text")?.toLowerCase(), `${theme.id} --text`).toBe(theme.swatch.text.toLowerCase());

			const cold = htmlThemes[theme.id];
			expect(cold, `missing index.html entry for ${theme.id}`).toBeTruthy();
			expect(cold[0].toLowerCase(), `${theme.id} index.html bg`).toBe(theme.swatch.bg.toLowerCase());
			expect(cold[1].toLowerCase(), `${theme.id} index.html fg`).toBe(theme.swatch.text.toLowerCase());
			expect(cold[2], `${theme.id} index.html mode`).toBe(theme.dark ? 0 : 1);
		}
	});
});

describe("theme wallpaper state", () => {
	beforeEach(() => {
		localStorage.clear();
		setWallpaper({ ...DEFAULT_WALLPAPER_STATE });
		for (const w of getCustomWallpapers()) {
			removeCustomWallpaper(w.id);
		}
	});

	it("initializes with default wallpaper state", () => {
		const state = getWallpaperState();
		expect(state.enabled).toBe(false);
		expect(state.id).toBe("none");
		expect(state.effect).toBe("clear");
	});

	it("updates and persists wallpaper state", () => {
		setWallpaper({
			enabled: true,
			id: "preset-lakewood",
			url: "/wallpapers/misty-forest.jpg",
			effect: "overlay",
			accentColor: "#146b27",
			variant: "rich",
		});

		const state = getWallpaperState();
		expect(state.enabled).toBe(true);
		expect(state.id).toBe("preset-lakewood");
		expect(state.effect).toBe("overlay");
		expect(state.accentColor).toBe("#146b27");
		expect(state.variant).toBe("rich");
		expect(state.appearance).toBe("dark");
	});

	it("updates appearance and switches to light when requested", () => {
		setWallpaper({
			enabled: true,
			id: "preset-palm-shore",
			url: "/wallpapers/palm-shore.jpg",
			appearance: "light",
		});
		const state = getWallpaperState();
		expect(state.enabled).toBe(true);
		expect(state.appearance).toBe("light");
	});
	it("manages custom wallpapers and resets active wallpaper on delete", () => {
		const item: CustomWallpaperItem = {
			id: "custom-test-1",
			name: "Test Wallpaper",
			url: "blob:http://localhost/test",
			palette: {
				mono: "#555555",
				neutral: "#777777",
				soft: "#336699",
				rich: "#0088ff",
			},
			appearance: "light",
			createdAt: Date.now(),
		};

		addCustomWallpaper(item);
		expect(getCustomWallpapers()).toHaveLength(1);
		expect(getCustomWallpapers()[0].id).toBe("custom-test-1");

		setWallpaper({
			enabled: true,
			id: item.id,
			url: item.url,
			accentColor: item.palette.rich,
			variant: "rich",
		});
		expect(getWallpaperState().enabled).toBe(true);

		removeCustomWallpaper(item.id);
		expect(getCustomWallpapers()).toHaveLength(0);
		// Deleting active wallpaper should reset to default
		expect(getWallpaperState().enabled).toBe(false);
		expect(getWallpaperState().id).toBe("none");
	});
});
