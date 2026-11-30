/**
 * Theme picker: a single flat surface — mode tabs (深色 / 浅色 / 跟随系统)
 * on top, with the matching theme list expanded inline below. 跟随系统 is
 * the default mode and shows the day/night pair used while following the
 * system. Shared by the top-bar popover (compact) and the appearance
 * settings section (full size).
 */
import { Image as ImageIcon, Monitor, Moon, Sun } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
	THEMES,
	setSystemDarkTheme,
	setSystemLightTheme,
	setTheme,
	setWallpaper,
	themeById,
	useSystemDarkTheme,
	useSystemLightTheme,
	useThemeChoice,
	useWallpaperState,
	type ThemeChoice,
	type ThemeDef,
} from "../lib/theme";
import { PRESET_WALLPAPERS } from "../lib/wallpaperPalette";
import { WallpaperPicker } from "./WallpaperPicker";
import { InfoTip } from "./InfoTip";
import { useT } from "../stores/language";

type ModeTab = "dark" | "light" | "system" | "wallpaper";

function ThemeCard({
	theme,
	active,
	onSelect,
	small,
}: {
	theme: ThemeDef;
	active: boolean;
	onSelect: (id: string) => void;
	small?: boolean;
}) {
	return (
		<button
			type="button"
			onClick={() => onSelect(theme.id)}
			title={theme.name}
			aria-pressed={active}
			className={`group rounded-lg border p-2 text-left transition-colors ${
				active
					? "border-[var(--accent)] bg-[var(--bg-hover)]/50 ring-1 ring-[var(--accent)]/35"
					: "border-[var(--border-divider)] hover:border-[var(--hairline-strong)] hover:bg-[var(--ghost-hover)]"
			}`}
		>
			<span
				className={`block w-full overflow-hidden rounded border ${
					theme.dark ? "border-white/12" : "border-black/12"
				} ${
					small ? "h-7" : "h-10"
				}`}
				style={{ backgroundColor: theme.swatch.bg }}
				aria-hidden
			>
				<span
					className={`mt-1 ml-1 block rounded-sm ${
						small ? "h-2 w-7" : "h-3 w-9"
					}`}
					style={{ backgroundColor: theme.swatch.panel }}
				>
					<span
						className={`mt-1 ml-1 block rounded-full ${
							small ? "h-1 w-3" : "h-1.5 w-4"
						}`}
						style={{ backgroundColor: theme.swatch.accent }}
					/>
				</span>
			</span>
			<span
				className={`mt-1.5 flex items-center gap-1 text-[11px] transition-colors ${
					active
						? "font-medium text-[var(--text)]"
						: "text-[var(--text-muted)] group-hover:text-[var(--text)]"
				}`}
			>
				<span className="truncate">{theme.name}</span>
				{active && (
					<span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" aria-hidden />
				)}
			</span>
		</button>
	);
}

export function ThemePicker({ compact = false }: { compact?: boolean }) {
	const { t } = useT();
	const choice = useThemeChoice();
	const sysDark = useSystemDarkTheme();
	const sysLight = useSystemLightTheme();
	const wallpaper = useWallpaperState();
	const [tab, setTab] = useState<ModeTab>(() =>
		wallpaper.enabled
			? "wallpaper"
			: choice === "system"
				? "system"
				: themeById(choice)?.dark
					? "dark"
					: "light",
	);
	const cols = compact ? "grid-cols-3" : "grid-cols-3 sm:grid-cols-4";
	const card = (
		t: ThemeDef,
		active: boolean,
		onSelect: (id: string) => void,
	) => (
		<ThemeCard
			key={t.id}
			theme={t}
			active={active}
			onSelect={onSelect}
			small={compact}
		/>
	);

	const tabBtn = (
		id: ModeTab,
		icon: ReactNode,
		label: string,
		live: boolean,
	) => (
		<button
			type="button"
			onClick={() => {
				if (id === "wallpaper") {
					if (!wallpaper.enabled) {
						const hasSaved = wallpaper.id !== "none" && !!wallpaper.url;
						const fallback = PRESET_WALLPAPERS[0];
						// Without a saved wallpaper or a bundled preset there is nothing to show:
						// open the tab so the picker can offer an upload instead.
						if (hasSaved || fallback) {
							setWallpaper({
								enabled: true,
								id: hasSaved ? wallpaper.id : fallback.id,
								url: hasSaved ? wallpaper.url : fallback.imageUrl,
								accentColor: wallpaper.accentColor || fallback?.palette.soft || "#5a7a9a",
								variant: wallpaper.variant || "soft",
							});
						}
					}
				} else {
					if (wallpaper.enabled) {
						setWallpaper({ enabled: false });
					}
					if (id === "system") {
						setTheme("system");
					}
				}
				setTab(id);
			}}
			aria-pressed={tab === id}
			title={live ? t("theme.currentlyInUse", { label }) : label}
			className={`relative flex min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
				tab === id
					? "bg-[var(--seg-thumb-bg)] text-[var(--text)] shadow-[var(--seg-thumb-shadow)]"
					: "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
			}`}
		>
			{icon}
			<span className="whitespace-nowrap">{label}</span>
			{live && (
				<span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" aria-hidden />
			)}
		</button>
	);

	const chosen = choice === "system" ? undefined : themeById(choice);

	return (
		<div>
			<div className="grid grid-cols-4 rounded-lg hairline bg-[var(--well-bg)] p-0.5">
				{tabBtn("dark", <Moon size={13} />, t("theme.dark"), !wallpaper.enabled && chosen?.dark === true)}
				{tabBtn("light", <Sun size={13} />, t("theme.light"), !wallpaper.enabled && chosen != null && !chosen.dark)}
				{tabBtn("system", <Monitor size={13} />, t("theme.system"), !wallpaper.enabled && choice === "system")}
				{tabBtn("wallpaper", <ImageIcon size={13} />, t("theme.wallpaper"), wallpaper.enabled)}
			</div>
			{tab === "dark" && (
				<div className={`mt-2 grid gap-2 ${cols}`}>
					{THEMES.filter((t) => t.dark).map((t) =>
						card(t, choice === t.id, (id) => setTheme(id as ThemeChoice)),
					)}
				</div>
			)}
			{tab === "light" && (
				<div className={`mt-2 grid gap-2 ${cols}`}>
					{THEMES.filter((t) => !t.dark).map((t) =>
						card(t, choice === t.id, (id) => setTheme(id as ThemeChoice)),
					)}
				</div>
			)}
			{tab === "system" && (
				<div className="mt-2 space-y-3">
					<div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
						<span>{t("theme.system")}</span>
						<InfoTip text={t("theme.autoSwitchDesc")} />
					</div>
					<div>
						<div className="text-[11px] font-medium text-[var(--text-muted)]">
							{t("theme.dayLight")}
						</div>
						<div className={`mt-1.5 grid gap-2 ${cols}`}>
							{THEMES.filter((t) => !t.dark).map((t) =>
								card(t, sysLight === t.id, setSystemLightTheme),
							)}
						</div>
					</div>
					<div>
						<div className="text-[11px] font-medium text-[var(--text-muted)]">
							{t("theme.nightDark")}
						</div>
						<div className={`mt-1.5 grid gap-2 ${cols}`}>
							{THEMES.filter((t) => t.dark).map((t) =>
								card(t, sysDark === t.id, setSystemDarkTheme),
							)}
						</div>
					</div>
				</div>
			)}
			{tab === "wallpaper" && (
				<div className="mt-3">
					<WallpaperPicker />
				</div>
			)}
		</div>
	);
}
