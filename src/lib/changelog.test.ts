import { describe, expect, it } from "vitest";
import bundledChangelog from "../../CHANGELOG.md?raw";
import {
	compareSemver,
	extractReleaseNotesBody,
	formatChangelogEntries,
	parseChangelog,
	selectChangelogRange,
} from "./changelog";

const SAMPLE = `# Changelog

## [Unreleased]
- Work in progress

## [v0.3.2] - 2026-12-05

### Features
- Feature C

## [v0.3.1] - 2026-12-01

### Fixes
- Fix B

## [v0.3.0] - 2026-11-25

### Features
- Feature A

## [v0.2.0] - 2026-11-19

### Features
- Initial
`;

describe("changelog parser and range selector", () => {
	it("parses versioned sections and skips [Unreleased]", () => {
		const entries = parseChangelog(SAMPLE);
		expect(entries.map((e) => e.version)).toEqual(["0.3.2", "0.3.1", "0.3.0", "0.2.0"]);
		expect(entries[0]).toEqual({
			version: "0.3.2",
			date: "2026-12-05",
			body: "### Features\n- Feature C",
		});
	});

	it("compares semver including prereleases", () => {
		expect(compareSemver("0.3.1", "0.3.0")).toBeGreaterThan(0);
		expect(compareSemver("v0.10.0", "0.2.9")).toBeGreaterThan(0);
		expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
		expect(compareSemver("1.0.0-rc.2", "1.0.0-rc.1")).toBeGreaterThan(0);
		expect(compareSemver("0.3.1", "v0.3.1")).toBe(0);
	});

	it("selects cumulative entries strictly after fromVersion up to toVersion", () => {
		const entries = parseChangelog(SAMPLE);
		const range = selectChangelogRange(entries, "0.2.0", "0.3.2");
		expect(range.map((e) => e.version)).toEqual(["0.3.2", "0.3.1", "0.3.0"]);
		const md = formatChangelogEntries(range);
		expect(md).toContain("## v0.3.2 (2026-12-05)");
		expect(md).toContain("## v0.3.1 (2026-12-01)");
		expect(md).toContain("## v0.3.0 (2026-11-25)");
		expect(md).not.toContain("0.2.0");
	});

	it("extracts What's New from wrapped GitHub release notes", () => {
		const wrapped = `### 下载与安装 / Download
- **Apple Silicon**: dmg

---

### 本次更新 / What's New
#### 新特性 / Features
- New item

---

### 帮助与反馈 / Support
- Issues`;
		expect(extractReleaseNotesBody(wrapped)).toBe("#### 新特性 / Features\n- New item");
		expect(extractReleaseNotesBody("Plain release notes")).toBe("Plain release notes");
	});

	it("parses the repository CHANGELOG.md cleanly", () => {
		const entries = parseChangelog(bundledChangelog);
		expect(entries.length).toBeGreaterThanOrEqual(5);
		const versions = entries.map((e) => e.version);
		expect(versions.every((v) => /^\d+\.\d+\.\d+/.test(v))).toBe(true);
		expect(versions.every((v, i) => i === 0 || compareSemver(versions[i - 1]!, v) > 0)).toBe(
			true,
		);
	});
});
