import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const INTENT = "docs/DESIGN_INTENT.md";
const STALE_REPO = /github\.com\/qian-123456\/omp-studio\b/;
const LOCAL_OMP_STRINGS = /\bstrings[ \t]+(?:-[\w-]+[ \t]+)*["']?~\/\.local\/bin\/omp\b/;

// Match literal repo-root file references, not commands, globs, formatted
// alternatives, placeholders, directory references, or upstream URLs.
const REPO_FILE = /^(?:\.\/)?(?:src|src-mobile|src-tauri|docs|scripts)\/[-\w./]+\.[\w-]+(?::\d+(?::\d+)?|#[\w-]+)?$/;

function activeDocs(): string[] {
	return [
		"AGENTS.md",
		...readdirSync(join(ROOT, "docs"), { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
			.map((entry) => `docs/${entry.name}`)
			.sort(),
	];
}

function violations(): string[] {
	const found: string[] = [];
	for (const doc of activeDocs()) {
		const lines = readFileSync(join(ROOT, doc), "utf8").split("\n");
		lines.forEach((line, i) => {
			const at = `${doc}:${i + 1}`;
			if (STALE_REPO.test(line)) found.push(`${at} legacy repository URL`);
			if (LOCAL_OMP_STRINGS.test(line)) found.push(`${at} local OMP binary inspection`);
			for (const [, snippet] of line.matchAll(/`([^`]+)`/g)) {
				const code = snippet.trim();
				if (!REPO_FILE.test(code)) continue;
				const file = code.split(/[:#]/, 1)[0];
				if (!existsSync(join(ROOT, file))) found.push(`${at} missing file: ${file}`);
			}
		});
	}
	return found;
}

describe("active docs guard", () => {
	it("keeps the design intent linked from AGENTS.md", () => {
		expect(readFileSync(join(ROOT, "AGENTS.md"), "utf8")).toContain(INTENT);
		expect(existsSync(join(ROOT, INTENT))).toBe(true);
	});

	it("contains no broken literal repo file references or stale maintenance instructions", () => {
		expect(violations()).toEqual([]);
	});
});
