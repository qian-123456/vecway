import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import ts from "typescript";
import { defineConfig, type Plugin } from "vitest/config";

const __dirname = dirname(fileURLToPath(import.meta.url));
const I18N_MESSAGES_DIR = resolve(__dirname, "src/lib/i18n/messages");
const VIRTUAL_LOCALE_ZH = "virtual:i18n-locale/zh-CN";
const VIRTUAL_LOCALE_EN = "virtual:i18n-locale/en-US";
const VIRTUAL_TEST_PRELOAD = "virtual:i18n-test-preload";
const RESOLVED_LOCALE_ZH = "\0i18n-locale-zh-CN";
const RESOLVED_LOCALE_EN = "\0i18n-locale-en-US";
const RESOLVED_TEST_PRELOAD = "\0i18n-test-preload";

type FlatLocaleDicts = {
	"zh-CN": Record<string, string>;
	"en-US": Record<string, string>;
};

function flattenTree(node: Record<string, unknown>, prefix: string, into: Record<string, string>): void {
	for (const [key, val] of Object.entries(node)) {
		const path = `${prefix}.${key}`;
		if (typeof val === "string") into[path] = val;
		else if (val && typeof val === "object") flattenTree(val as Record<string, unknown>, path, into);
	}
}

function compileLocaleDictionaries(): { dicts: FlatLocaleDicts; files: string[] } {
	const files = readdirSync(I18N_MESSAGES_DIR)
		.filter((name) => name.endsWith(".ts"))
		.sort()
		.map((name) => join(I18N_MESSAGES_DIR, name));
	const dicts: FlatLocaleDicts = { "zh-CN": {}, "en-US": {} };
	const fakeRequire = (specifier: string) => {
		if (specifier === "../define") {
			return { defineMessages: <T>(messages: T) => messages };
		}
		throw new Error(`Unexpected import "${specifier}" in i18n message file`);
	};
	for (const filePath of files) {
		const source = readFileSync(filePath, "utf8");
		const transpiled = ts.transpileModule(source, {
			fileName: filePath,
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		}).outputText;
		const modExports: { default?: Record<string, Record<string, unknown>> } = {};
		const fn = new Function("exports", "require", transpiled);
		fn(modExports, fakeRequire);
		const messages = modExports.default;
		if (!messages) {
			throw new Error(`i18n message file ${filePath} did not export a default dictionary`);
		}
		const ns = basename(filePath, ".ts");
		flattenTree(messages["zh-CN"], ns, dicts["zh-CN"]);
		flattenTree(messages["en-US"], ns, dicts["en-US"]);
	}
	return { dicts, files };
}

/**
 * Split co-located `src/lib/i18n/messages/*.ts` into per-locale async chunks at build time.
 * Production builds load only the active locale chunk before mounting React; Vitest receives
 * both locales synchronously via `virtual:i18n-test-preload`.
 */
function i18nLocaleSplit(): Plugin {
	let isTestMode = Boolean(process.env.VITEST);
	let cached: { dicts: FlatLocaleDicts; files: string[] } | null = null;
	const getCompiled = () => {
		cached ??= compileLocaleDictionaries();
		return cached;
	};
	return {
		name: "i18n-locale-split",
		configResolved(config) {
			isTestMode = config.mode === "test" || Boolean(process.env.VITEST);
		},
		resolveId(id) {
			if (id === VIRTUAL_LOCALE_ZH) return RESOLVED_LOCALE_ZH;
			if (id === VIRTUAL_LOCALE_EN) return RESOLVED_LOCALE_EN;
			if (id === VIRTUAL_TEST_PRELOAD) return RESOLVED_TEST_PRELOAD;
			return null;
		},
		load(id) {
			if (id === RESOLVED_TEST_PRELOAD) {
				if (!isTestMode) {
					return "export const PRELOADED_DICTS = null;";
				}
				const { dicts, files } = getCompiled();
				for (const f of files) this.addWatchFile(f);
				return `export const PRELOADED_DICTS = JSON.parse(${JSON.stringify(JSON.stringify(dicts))});`;
			}
			if (id === RESOLVED_LOCALE_ZH || id === RESOLVED_LOCALE_EN) {
				const locale = id === RESOLVED_LOCALE_EN ? "en-US" : "zh-CN";
				const { dicts, files } = getCompiled();
				for (const f of files) this.addWatchFile(f);
				return `export default JSON.parse(${JSON.stringify(JSON.stringify(dicts[locale]))});`;
			}
			return null;
		},
		handleHotUpdate(ctx) {
			if (!ctx.file.startsWith(I18N_MESSAGES_DIR)) return;
			cached = null;
			const mods = [RESOLVED_LOCALE_ZH, RESOLVED_LOCALE_EN, RESOLVED_TEST_PRELOAD]
				.map((id) => ctx.server.moduleGraph.getModuleById(id))
				.filter((m): m is NonNullable<typeof m> => Boolean(m));
			for (const mod of mods) ctx.server.moduleGraph.invalidateModule(mod);
			return mods;
		},
	};
}

const KATEX_CSS_RE = /[/\\]katex(?:\.min)?\.css(?:$|\?)/;
const LEGACY_KATEX_FONT_SRC =
	/,\s*url\([^)]*\.(?:woff|ttf)(?:[?#][^)'"]*)?['"]?\)\s*format\(["'](?:woff|truetype)["']\)/gi;

/** Strip legacy .woff/.ttf KaTeX font-face fallbacks; WKWebView 12+ and ES2021 browsers support .woff2. */
function katexWoff2Only(): Plugin {
	return {
		name: "katex-woff2-only",
		enforce: "pre",
		transform(code, id) {
			if (!KATEX_CSS_RE.test(id)) return null;
			const next = code.replace(LEGACY_KATEX_FONT_SRC, "");
			return next === code ? null : { code: next, map: null };
		},
	};
}

// https://vite.dev/config/
export default defineConfig({
	plugins: [i18nLocaleSplit(), katexWoff2Only(), react(), tailwindcss()],
	test: {
		include: ["src/**/*.test.{ts,tsx}", "src-mobile/**/*.test.{ts,tsx}", "src-tauri/src/mobile/camera-web/*.test.js"],
		setupFiles: ["src/test/setupLocale.ts"],
	},
	// Tauri expects a fixed dev port and fails if it is taken.
	clearScreen: false,
	server: {
		port: process.env.VITE_PORT ? parseInt(process.env.VITE_PORT, 10) : 1421,
		strictPort: true,
		watch: {
			// Ignore backend, cache, docs, test files, and other worktree build outputs from triggering dev reload.
			ignored: [
				"**/src-tauri/**",
				"**/.cache/**",
				"**/docs/**",
				"**/*.test.{ts,tsx,js,jsx}",
				"**/.worktrees/*/dist/**",
				"**/.worktrees/*/mobile-dist/**",
				"**/.worktrees/*/target/**",
			],
		},
	},
	build: {
		// Tauri uses a custom protocol in production.
		target: "es2021",
	},
});
