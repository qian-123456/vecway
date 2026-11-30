// Master static site builder for Vecway official website (`pnpm site:build`)
// Outputs Cloudflare Workers Static Assets / Pages bundle into site/dist/
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const distDir = join(here, "dist");

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const VERSION = (process.env.VECWAY_RELEASE_VERSION ?? pkg.version ?? "0.3.0").replace(/^v/, "");
const RELEASE_TAG = `v${VERSION}`;

const SITE_BASE = (process.env.SITE_BASE_URL ?? "https://vecway.azurewind.xyz").replace(/\/+$/, "");
const REPO_URL = "https://github.com/qian-123456/vecway";
const RELEASE_URL = `${REPO_URL}/releases/tag/${RELEASE_TAG}`;
const ARM_DMG_URL = `${REPO_URL}/releases/download/${RELEASE_TAG}/Vecway_${VERSION}_aarch64.dmg`;
const INTEL_DMG_URL = `${REPO_URL}/releases/download/${RELEASE_TAG}/Vecway_${VERSION}_x64.dmg`;
const OG_IMAGE_URLS = {
	en: `${SITE_BASE}/assets/og-image.png`,
	zh: `${SITE_BASE}/assets/og-image-zh.png`,
};

const HERO_ASSETS = {
	en: {
		darkWebp: "/assets/shots/hero-dark-en.webp",
		darkPng: "/assets/shots/hero-dark-en.png",
		lightWebp: "/assets/shots/hero-light-en.webp",
		lightPng: "/assets/shots/hero-light-en.png",
		width: "2572",
		height: "1582",
	},
	zh: {
		darkWebp: "/assets/shots/hero-dark-zh.webp",
		darkPng: "/assets/shots/hero-dark-zh.png",
		lightWebp: "/assets/shots/hero-light-zh.webp",
		lightPng: "/assets/shots/hero-light-zh.png",
		width: "2572",
		height: "1582",
	},
};

const ROUTE_PIPS = ["#ECEDF0", "#5AD48A", "#72B4EB", "#EAB958"];

function escHtml(str) {
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function safeJsonForScript(obj) {
	return JSON.stringify(obj)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

function buildJsonLd(content) {
	const pageUrl = `${SITE_BASE}${content.urlPath}`;
	const screenshotUrl = `${SITE_BASE}${HERO_ASSETS[content.lang].darkPng}`;
	const featureList = [
		"GUI setup for OAuth subscriptions, API keys, and custom OpenAI-compatible gateways without manual config editing",
		"Parallel multi-agent coding in isolated Git worktrees with live session states, per-turn checkpoints, and automatic idle agent suspension (keeping at most 2 idle sessions live)",
		"Dedicated Subagents panel showing delegated subagent task hierarchies, run states, and live tool progress",
		"Unified Inbox aggregating cross-project agent approvals, questions, errors, and automation updates, plus remote mobile approvals",
		"Isolated Side Chat for zero-bloat side questions plus inline text quoting and annotation straight back to the composer",
		"Scheduled AI coding automations (cron) running autonomously in isolated Git worktrees even when Vecway is closed",
		"Expanded thinking and tool-call execution trace with live TTFT, TPS, cache hits, and 5-way context window breakdown",
		"Global Idea Capture shortcut (⌘⇧I) with one-click dispatch into session drafts, Privacy Placeholders (⟦API_KEY_01⟧) masking secrets before LLMs, and instant sharing (share-card PNG, share links, Markdown, HTML)",
		"Bidirectional real-time sync with oh-my-pi (omp) CLI via ~/.omp/agent/sessions/ and full ~/.omp/agent/models.yml compatibility, 31 built-in themes + frosted glass, Apple Developer ID notarized",
	];
	return {
		"@context": "https://schema.org",
		"@graph": [
			{
				"@type": "SoftwareApplication",
				name: "Vecway",
				applicationCategory: "DeveloperApplication",
				applicationSubCategory: "AI Coding Agent Workbench",
				operatingSystem: "macOS 12.0 or later (Apple Silicon & Intel); Windows & Linux coming soon",
				softwareVersion: VERSION,
				license: "https://opensource.org/licenses/MIT",
				isAccessibleForFree: true,
				offers: {
					"@type": "Offer",
					price: "0",
					priceCurrency: "USD",
				},
				url: pageUrl,
				downloadUrl: ARM_DMG_URL,
				installUrl: RELEASE_URL,
				codeRepository: REPO_URL,
				releaseNotes: RELEASE_URL,
				screenshot: screenshotUrl,
				sameAs: [REPO_URL],
				softwareRequirements: "macOS 12+ (Apple Silicon M1–M5 or Intel x64); Windows & Linux coming soon; pairs with oh-my-pi (omp) CLI",
				featureList,
				description: content.meta.description,
			},
			{
				"@type": "FAQPage",
				mainEntity: content.faq.items.map((item) => ({
					"@type": "Question",
					name: item.q,
					acceptedAnswer: {
						"@type": "Answer",
						text: item.a,
					},
				})),
			},
			{
				"@type": "WebSite",
				name: "Vecway",
				url: `${SITE_BASE}/`,
				inLanguage: ["en", "zh-Hans"],
			},
		],
	};
}

function renderLanding(content, template, css, js) {
	const heroAsset = HERO_ASSETS[content.lang];
	const firstScenario = content.routing.scenarios[0];
	const firstTheme = content.themes.items.find((t) => t.id === "vecway-light") ?? content.themes.items[0];
	const firstFeature = content.beyond.items[0];
	const firstFeatureLight = firstFeature.shotLight ?? firstFeature.shotDark;
	const firstFact = content.facts.items[0];
	const firstFactLight = firstFact.shotLight ?? firstFact.shotDark;

	const specStripHtml = content.hero.specStrip
		.map((s) => `<span>${escHtml(s)}</span>`)
		.join('<span aria-hidden="true">·</span>');

	const routingTabsHtml = content.routing.scenarios
		.map(
			(sc, idx) =>
				`<button class="route-tab-btn" type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" tabindex="${idx === 0 ? "0" : "-1"}" data-scenario="${escHtml(sc.id)}"><span class="route-tab-pip" style="background:${ROUTE_PIPS[idx] ?? "#ECEDF0"}"></span><span>${escHtml(sc.tab)}</span></button>`,
		)
		.join("\n\t\t\t\t");

	const themeChipsHtml = content.themes.items
		.map(
			(t) =>
				`<button class="theme-chip" type="button" role="tab" aria-selected="${t.id === firstTheme.id ? "true" : "false"}" tabindex="${t.id === firstTheme.id ? "0" : "-1"}" data-theme-id="${escHtml(t.id)}"><span class="swatch-dot" style="background:${escHtml(t.swatch.bg)};--sw-accent:${escHtml(t.swatch.accent)}"></span><span>${escHtml(t.label)}</span></button>`,
		)
		.join("\n\t\t\t\t");

	const beyondTabsHtml = content.beyond.items
		.map(
			(feat, idx) =>
				`<button class="feature-card-tab" type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" tabindex="${idx === 0 ? "0" : "-1"}" data-feature="${escHtml(feat.id)}"><span class="feature-card-num">${escHtml(feat.num)}</span><span class="feature-card-name">${escHtml(feat.title)}</span></button>`,
		)
		.join("\n\t\t\t");

	const factsRowsHtml = content.facts.items
		.map(
			(item, idx) =>
				`<button class="fact-row" type="button" role="tab" aria-selected="${idx === 0 ? "true" : "false"}" tabindex="${idx === 0 ? "0" : "-1"}" data-fact="${escHtml(item.id)}"><span class="fact-row-head"><span class="fact-row-num">${escHtml(item.num)}</span><span class="fact-row-title">${escHtml(item.title)}</span></span><span class="fact-row-body"><span class="fact-row-detail">${escHtml(item.detail)}</span></span></button>`,
		)
		.join("\n\t\t\t\t");

	const faqItemsHtml = content.faq.items
		.map(
			(item) =>
				`<details class="faq-item"><summary><span>${escHtml(item.q)}</span><svg class="faq-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></summary><div class="faq-answer">${escHtml(item.a)}</div></details>`,
		)
		.join("\n\t\t\t");

	const footerLinksHtml = content.footer.links
		.map((link) => {
			const ext = link.href.startsWith("http") ? ' target="_blank" rel="noopener noreferrer"' : "";
			return `<a href="${escHtml(link.href)}"${ext}>${escHtml(link.label)}</a>`;
		})
		.join("\n\t\t\t");

	const sitePayload = {
		lang: content.lang,
		scenarios: content.routing.scenarios,
		themes: content.themes.items,
		features: content.beyond.items,
		facts: content.facts.items,
	};

	const ogImageUrl = OG_IMAGE_URLS[content.lang] ?? OG_IMAGE_URLS.en;
	const heroTitleHtml = escHtml(content.hero.title)
		.replace(/oh-my-pi/g, '<span class="nowrap">oh-my-pi</span>')
		.split("\n")
		.map((line) => `<span class="hero-line">${line}</span>`)
		.join("");

	const replacements = {
		"{{HTML_LANG}}": escHtml(content.htmlLang),
		"{{META_TITLE}}": escHtml(content.meta.title),
		"{{META_DESCRIPTION}}": escHtml(content.meta.description),
		"{{META_KEYWORDS}}": escHtml(content.meta.keywords),
		"{{CANONICAL_URL}}": `${SITE_BASE}${content.urlPath}`,
		"{{EN_URL}}": `${SITE_BASE}/`,
		"{{ZH_URL}}": `${SITE_BASE}/zh/`,
		"{{OG_LOCALE}}": escHtml(content.ogLocale),
		"{{OG_LOCALE_ALT}}": escHtml(content.ogLocaleAlt),
		"{{OG_IMAGE_URL}}": ogImageUrl,
		"{{JSON_LD}}": safeJsonForScript(buildJsonLd(content)),
		"{{INLINE_CSS}}": css,
		"{{INLINE_JS}}": js,
		"{{URL_PATH}}": escHtml(content.urlPath),
		"{{GUIDE_PATH}}": escHtml(content.guidePath),
		"{{REPO_URL}}": REPO_URL,
		"{{RELEASE_URL}}": RELEASE_URL,
		"{{ARM_DMG_URL}}": ARM_DMG_URL,
		"{{INTEL_DMG_URL}}": INTEL_DMG_URL,
		"{{ALT_URL_PATH}}": escHtml(content.altUrlPath),
		"{{ALT_LANG_ATTR}}": content.lang === "en" ? "zh-Hans" : "en",
		"{{ALT_LANG_CODE}}": content.lang === "en" ? "zh" : "en",
		"{{ALT_LANG_ARIA}}": escHtml(content.altLangAria),
		"{{ALT_LANG_LABEL}}": escHtml(content.altLangLabel),
		"{{NAV_GUIDE}}": escHtml(content.nav.guide),
		"{{NAV_GITHUB}}": escHtml(content.nav.github),
		"{{NAV_RELEASES}}": escHtml(content.nav.releases),
		"{{NAV_THEME_TOGGLE}}": escHtml(content.nav.themeToggle),
		"{{HERO_KICKER}}": escHtml(content.hero.kicker),
		"{{HERO_TITLE}}": heroTitleHtml,
		"{{HERO_LEAD}}": escHtml(content.hero.lead),
		"{{HERO_DOWNLOAD_ARM}}": escHtml(content.hero.downloadArm),
		"{{HERO_DOWNLOAD_INTEL}}": escHtml(content.hero.downloadIntel),
		"{{HERO_DOWNLOAD_EXT}}": escHtml(content.hero.downloadExt),
		"{{HERO_GITHUB_CTA}}": escHtml(content.hero.githubCta),
		"{{HERO_PLATFORM_NOTE}}": escHtml(content.hero.platformNote),
		"{{HERO_INTEL_LINK}}": escHtml(content.hero.intelLink),
		"{{HERO_ARM_LINK}}": escHtml(content.hero.armLink),
		"{{HERO_RELEASE_NOTES_LINK}}": escHtml(content.hero.releaseNotesLink),
		"{{HERO_GUIDE_LINK}}": escHtml(content.hero.guideLink),
		"{{SPEC_STRIP_HTML}}": specStripHtml,
		"{{CONSOLE_HEADING}}": escHtml(content.console.heading),
		"{{CONSOLE_HINT}}": escHtml(content.console.hint),
		"{{ROUTING_TITLE}}": escHtml(content.routing.title),
		"{{ROUTING_TABS_HTML}}": routingTabsHtml,
		"{{ROUTING_LABEL_SIGNAL}}": escHtml(content.console.labels.signal),
		"{{ROUTING_LABEL_RULE}}": escHtml(content.console.labels.rule),
		"{{ROUTING_LABEL_OUTCOME}}": escHtml(content.console.labels.outcome),
		"{{ROUTING_INIT_SIGNAL}}": escHtml(firstScenario.signal),
		"{{ROUTING_INIT_RULE}}": escHtml(firstScenario.rule),
		"{{ROUTING_INIT_OUTCOME}}": escHtml(firstScenario.outcome),
		"{{ROUTING_INIT_LATENCY}}": escHtml(firstScenario.latency),
		"{{THEMES_INDEX}}": escHtml(content.themes.index),
		"{{THEMES_TITLE}}": escHtml(content.themes.title),
		"{{THEME_CHIPS_HTML}}": themeChipsHtml,
		"{{THEMES_INIT_LABEL}}": escHtml(`${firstTheme.label} · ${firstTheme.sub}`),
		"{{THEMES_META_RIGHT}}": escHtml(content.themes.metaRight),
		"{{HERO_LIGHT_WEBP}}": heroAsset.lightWebp,
		"{{HERO_LIGHT_PNG}}": heroAsset.lightPng,
		"{{HERO_DARK_WEBP}}": heroAsset.darkWebp,
		"{{HERO_SCREENSHOT_ALT}}": escHtml(content.hero.screenshotAlt),
		"{{BEYOND_INDEX}}": escHtml(content.beyond.index),
		"{{BEYOND_TITLE}}": escHtml(content.beyond.title),
		"{{BEYOND_TABS_HTML}}": beyondTabsHtml,
		"{{BEYOND_INIT_LIGHT_WEBP}}": `/assets/shots/${firstFeatureLight}.webp`,
		"{{BEYOND_INIT_LIGHT_PNG}}": `/assets/shots/${firstFeatureLight}.png`,
		"{{BEYOND_INIT_ALT}}": escHtml(firstFeature.alt),
		"{{BEYOND_INIT_TITLE}}": escHtml(firstFeature.title),
		"{{BEYOND_INIT_SUMMARY}}": escHtml(firstFeature.summary),
		"{{FACTS_INDEX}}": escHtml(content.facts.index),
		"{{FACTS_TITLE}}": escHtml(content.facts.title),
		"{{FACTS_ROWS_HTML}}": factsRowsHtml,
		"{{FACTS_INIT_LIGHT_WEBP}}": `/assets/shots/${firstFactLight}.webp`,
		"{{FACTS_INIT_LIGHT_PNG}}": `/assets/shots/${firstFactLight}.png`,
		"{{FACTS_INIT_ALT}}": escHtml(firstFact.alt),
		"{{FACTS_INIT_TITLE}}": escHtml(firstFact.title),
		"{{FAQ_INDEX}}": escHtml(content.faq.index),
		"{{FAQ_TITLE}}": escHtml(content.faq.title),
		"{{FAQ_ITEMS_HTML}}": faqItemsHtml,
		"{{INSTALL_TITLE}}": escHtml(content.install.title),
		"{{INSTALL_PLATFORM_NOTE}}": escHtml(content.install.platformNote),
		"{{INSTALL_ARM_LABEL}}": escHtml(content.install.armLabel),
		"{{INSTALL_INTEL_LABEL}}": escHtml(content.install.intelLabel),
		"{{INSTALL_GITHUB_LABEL}}": escHtml(content.install.githubLabel),
		"{{INSTALL_SOURCE_LABEL}}": escHtml(content.install.sourceLabel),
		"{{INSTALL_COPY}}": escHtml(content.install.copy),
		"{{INSTALL_COPIED}}": escHtml(content.install.copied),
		"{{INSTALL_BUILD_CMD}}": escHtml(content.install.buildCommand),
		"{{FOOTER_TAGLINE}}": escHtml(content.footer.tagline),
		"{{FOOTER_LINKS_HTML}}": footerLinksHtml,
		"{{SITE_PAYLOAD_JSON}}": safeJsonForScript(sitePayload),
	};

	let out = template;
	for (const [token, val] of Object.entries(replacements)) {
		out = out.split(token).join(val);
	}
	return out;
}

function buildLlmsTxt(enContent) {
	return `# Vecway

> Vecway is the open-source native macOS desktop workbench for running parallel \`oh-my-pi\` (\`omp\`) AI coding agents. Built with Tauri 2, Rust, React 19, TypeScript, and Tailwind CSS v4, with automatic idle agent suspension. Windows and Linux versions coming soon.

## Identity & Ecosystem Relationship
- **Product Name**: Vecway
- **Official Website**: ${SITE_BASE}/
- **Chinese Landing Page**: ${SITE_BASE}/zh/
- **Interactive User Guide**: ${SITE_BASE}/guide/
- **Full Documentation Bundle (for LLMs)**: ${SITE_BASE}/llms-full.txt
- **Category**: Native macOS Desktop Workbench for Autonomous AI Coding Agents
- **Platforms**: macOS 12+ (Apple Silicon & Intel) today; Windows & Linux coming soon
- **Underlying CLI Engine**: [oh-my-pi (\`omp\`)](https://github.com/can1357/oh-my-pi)
- **Repository**: ${REPO_URL}
- **Latest Release**: ${RELEASE_TAG} (${RELEASE_URL})
- **Apple Silicon Installer (aarch64)**: ${ARM_DMG_URL}
- **Intel Mac Installer (x64)**: ${INTEL_DMG_URL}
- **License**: MIT (Free and open source)
- **Compatibility**: Configure OAuth subscriptions, API keys, and custom gateways directly in the GUI (no manual config editing); shares \`~/.omp/agent/sessions/\` and \`~/.omp/agent/models.yml\` bidirectionally with the \`omp\` CLI.

## Quick Facts
${enContent.specs.rows.map((r) => `- **${r.label}**: ${r.value}`).join("\n")}

## Multi-Agent Workbench Capabilities
${enContent.beyond.items.map((item) => `- **${item.title}**: ${item.summary}`).join("\n")}

## Core Engineering Highlights
${enContent.facts.items.map((item) => `- **${item.title}**: ${item.detail}`).join("\n")}

## Documentation
- [Official Site (English)](${SITE_BASE}/)
- [Official Site (中文)](${SITE_BASE}/zh/)
- [Interactive Bilingual User Guide](${SITE_BASE}/guide/)
- [Full LLM Text Bundle](${SITE_BASE}/llms-full.txt)
- [GitHub Repository](${REPO_URL})
- [README](${REPO_URL}/blob/main/README.md)
- [Architecture Contract](${REPO_URL}/blob/main/docs/ARCHITECTURE.md)
- [Design Intent](${REPO_URL}/blob/main/docs/DESIGN_INTENT.md)

## Installation (macOS 12+ · Windows & Linux coming soon)
1. Download \`Vecway_${VERSION}_aarch64.dmg\` (Apple Silicon: ${ARM_DMG_URL}) or \`Vecway_${VERSION}_x64.dmg\` (Intel: ${INTEL_DMG_URL}).
2. Drag \`Vecway.app\` into \`/Applications\` and open it directly (Apple Developer ID signed and notarized).
3. If \`omp\` CLI is not installed yet, Vecway installs it automatically on first launch.
`;
}

function buildLlmsFullTxt(llmsTxt, enContent) {
	const faqSection = [
		"## Frequently Asked Questions",
		"",
		...enContent.faq.items.flatMap((item) => [`### ${item.q}`, item.a, ""]),
	].join("\n");

	const enGuideDir = join(repoRoot, "docs", "guide", "en");
	const chapterFiles = existsSync(enGuideDir)
		? readdirSync(enGuideDir).filter((f) => f.endsWith(".md")).sort()
		: [];
	const guideChapters = chapterFiles.map((file) => {
		const raw = readFileSync(join(enGuideDir, file), "utf8").trim();
		return `---\n\n<!-- docs/guide/en/${file} -->\n\n${raw}`;
	});

	return [llmsTxt.trim(), "", "---", "", faqSection.trim(), "", ...guideChapters, ""].join("\n");
}

function buildRobotsTxt() {
	return `User-agent: OAI-SearchBot
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Claude-SearchBot
Allow: /

User-agent: GPTBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: Applebot-Extended
Allow: /

User-agent: *
Allow: /

Sitemap: ${SITE_BASE}/sitemap.xml
`;
}

function buildSitemapXml() {
	const lastmod = new Date().toISOString().slice(0, 10);
	return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>${SITE_BASE}/</loc>
    <lastmod>${lastmod}</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="${SITE_BASE}/" />
    <xhtml:link rel="alternate" hreflang="zh-Hans" href="${SITE_BASE}/zh/" />
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_BASE}/" />
  </url>
  <url>
    <loc>${SITE_BASE}/zh/</loc>
    <lastmod>${lastmod}</lastmod>
    <xhtml:link rel="alternate" hreflang="en" href="${SITE_BASE}/" />
    <xhtml:link rel="alternate" hreflang="zh-Hans" href="${SITE_BASE}/zh/" />
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_BASE}/" />
  </url>
  <url>
    <loc>${SITE_BASE}/guide/</loc>
    <lastmod>${lastmod}</lastmod>
  </url>
</urlset>
`;
}

function buildHeaders() {
	return `https://:project.pages.dev/*
  X-Robots-Tag: noindex, nofollow

/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()

/llms.txt
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=3600

/llms-full.txt
  Content-Type: text/plain; charset=utf-8
  Cache-Control: public, max-age=3600

/assets/shots/*
  Cache-Control: public, max-age=31536000, immutable

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/guide/images/*
  Cache-Control: public, max-age=31536000, immutable

/
  Cache-Control: public, max-age=0, must-revalidate

/zh/
  Cache-Control: public, max-age=0, must-revalidate

/guide/
  Cache-Control: public, max-age=0, must-revalidate

/*.html
  Cache-Control: public, max-age=0, must-revalidate
`;
}

// 1. Clean & create site/dist/
rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(distDir, "zh"), { recursive: true });
mkdirSync(join(distDir, "guide"), { recursive: true });
mkdirSync(join(distDir, "assets"), { recursive: true });

// 2. Load landing sources
const template = readFileSync(join(here, "landing", "template.html"), "utf8");
const css = readFileSync(join(here, "landing", "styles.css"), "utf8");
const js = readFileSync(join(here, "landing", "app.js"), "utf8");
function loadContent(filename) {
	const raw = readFileSync(join(here, "content", filename), "utf8")
		.split("{{RELEASE_TAG}}").join(RELEASE_TAG)
		.split("{{VERSION}}").join(VERSION);
	return JSON.parse(raw);
}
const enContent = loadContent("en.json");
const zhContent = loadContent("zh.json");

// 3. Render EN (/), ZH (/zh/), and 404.html
writeFileSync(join(distDir, "index.html"), renderLanding(enContent, template, css, js));
writeFileSync(join(distDir, "zh", "index.html"), renderLanding(zhContent, template, css, js));
cpSync(join(here, "landing", "404.html"), join(distDir, "404.html"));

// 4. Copy static assets from site/assets/
const assetsSrc = join(here, "assets");
if (existsSync(assetsSrc)) {
	cpSync(assetsSrc, join(distDir, "assets"), { recursive: true });
} else {
	console.warn("warning: site/assets/ not found; skipping asset copy");
}

// 5. Build interactive guide into site/dist/guide/
execFileSync(process.execPath, [join(here, "guide", "build.mjs")], {
	stdio: "inherit",
	env: {
		...process.env,
		SITE_BASE_URL: `${SITE_BASE}/`,
		GUIDE_OUT_DIR: join(distDir, "guide"),
	},
});

// 6. Generate SEO/GEO root files
const llmsTxt = buildLlmsTxt(enContent);
const llmsFullTxt = buildLlmsFullTxt(llmsTxt, enContent);
writeFileSync(join(distDir, "robots.txt"), buildRobotsTxt());
writeFileSync(join(distDir, "sitemap.xml"), buildSitemapXml());
writeFileSync(join(distDir, "llms.txt"), llmsTxt);
writeFileSync(join(distDir, "llms-full.txt"), llmsFullTxt);
writeFileSync(join(distDir, "_headers"), buildHeaders());

console.log(`site: built Vecway ${RELEASE_TAG} (${SITE_BASE}) -> site/dist/`);
