#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

function parseArgs(argv) {
	const out = { tag: "", outFile: "", checkOnly: false, verifyVersions: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--tag" && argv[i + 1]) out.tag = argv[++i];
		else if (a === "--out" && argv[i + 1]) out.outFile = argv[++i];
		else if (a === "--check") out.checkOnly = true;
		else if (a === "--verify-versions") out.verifyVersions = true;
		else if (!a.startsWith("-") && !out.tag) out.tag = a;
	}
	return out;
}

function normalizeVersion(raw) {
	return raw.trim().replace(/^v/i, "");
}

function extractVersionSection(markdown, targetVersion) {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const headingRe = /^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s+-\s+(.+))?\s*$/;
	let capturing = false;
	const captured = [];

	for (const line of lines) {
		const m = line.match(headingRe);
		if (m) {
			if (capturing) break;
			if (m[1] === targetVersion) {
				capturing = true;
			}
			continue;
		}
		if (capturing && /^##\s+/.test(line)) break;
		if (capturing) captured.push(line);
	}

	if (!capturing) return null;
	const body = captured.join("\n").trim();
	return body.length > 0 ? body : null;
}

function shiftSubheadings(body) {
	return body.replace(/^###\s+/gm, "#### ");
}

function verifyManifestVersions(targetVersion) {
	const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	const tauri = JSON.parse(readFileSync(join(repoRoot, "src-tauri", "tauri.conf.json"), "utf8"));
	const cargo = readFileSync(join(repoRoot, "src-tauri", "Cargo.toml"), "utf8");
	const cargoMatch = cargo.match(/^version\s*=\s*"([^"]+)"/m);
	const versions = {
		"package.json": pkg.version,
		"src-tauri/tauri.conf.json": tauri.version,
		"src-tauri/Cargo.toml": cargoMatch?.[1] ?? "",
	};
	for (const [file, ver] of Object.entries(versions)) {
		if (ver !== targetVersion) {
			throw new Error(`Version mismatch in ${file}: expected ${targetVersion}, got ${ver}`);
		}
	}
}

function buildReleaseBody(changelogSection) {
	return [
		"### 下载与安装 / Download",
		"- **Apple Silicon (M1–M5)**: 下载 `*aarch64.dmg`（推荐） / Download `*aarch64.dmg` (Recommended)",
		"- **Intel Mac**: 下载 `*x64.dmg`",
		"- 打开 `.dmg` 后将 `Vecway.app` 拖入「应用程序」即可使用（`.app.tar.gz` 与 `.sig` 供应用内自动更新使用）。",
		"- Drag `Vecway.app` into **Applications** to install (`.app.tar.gz` and `.sig` are for the built-in updater).",
		"",
		"> **系统与引擎**：macOS 12.0+；首次启动将自动安装底层 [`omp`](https://github.com/can1357/oh-my-pi) CLI 引擎。  ",
		"> **Requirements**: macOS 12.0+; installs the [`omp`](https://github.com/can1357/oh-my-pi) CLI automatically on first launch if missing.",
		"",
		"---",
		"",
		"### 本次更新 / What's New",
		shiftSubheadings(changelogSection),
		"",
		"---",
		"",
		"### 帮助与反馈 / Support",
		"- [在线用户手册](https://github.com/qian-123456/vecway/tree/main/docs/guide/zh) · [GitHub Issues](https://github.com/qian-123456/vecway/issues)",
		"",
	].join("\n");
}

const args = parseArgs(process.argv.slice(2));
const version = normalizeVersion(args.tag);
if (!version) {
	console.error("Usage: node scripts/release-notes.mjs --tag vX.Y.Z [--out path] [--check] [--verify-versions]");
	process.exit(2);
}

if (args.verifyVersions) {
	verifyManifestVersions(version);
}

const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
const section = extractVersionSection(changelog, version);
if (!section) {
	console.error(`Missing or empty CHANGELOG.md entry for version v${version} (expected heading "## [v${version}] - YYYY-MM-DD").`);
	process.exit(1);
}

if (args.checkOnly) {
	console.log(`CHANGELOG.md entry verified for v${version}`);
	process.exit(0);
}

const body = buildReleaseBody(section);
if (args.outFile) {
	writeFileSync(args.outFile, body, "utf8");
} else {
	process.stdout.write(body);
}
