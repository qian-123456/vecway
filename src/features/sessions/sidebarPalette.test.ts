import { describe, expect, it } from "vitest";
import { getWorkspacePalette, WORKSPACE_PALETTES } from "./sidebarPalette";

describe("getWorkspacePalette", () => {
	it("returns dedicated semantic accent palette for the global workspace", () => {
		expect(getWorkspacePalette("global").folderColor).toBe(
			"text-[var(--accent)]",
		);
	});

	it("returns deterministic palette for any workspace id or name", () => {
		const p1 = getWorkspacePalette("omp-workspace");
		const p2 = getWorkspacePalette("omp-workspace");
		expect(p1).toEqual(p2);

		const pZhifan = getWorkspacePalette("zhifan-ui-shell");
		const pUitest = getWorkspacePalette("ompws-uitest");

		expect(WORKSPACE_PALETTES).toContainEqual(p1);
		expect(WORKSPACE_PALETTES).toContainEqual(pZhifan);
		expect(WORKSPACE_PALETTES).toContainEqual(pUitest);
	});

	it("covers all palette options with distinct high-contrast semantic token classes", () => {
		const seen = new Set<string>();
		for (const palette of WORKSPACE_PALETTES) {
			expect(palette.folderColor).toMatch(
				/^text-\[var\(--(status-(renamed|success|warning|error)|accent-strong|text-muted)\)\]$/,
			);
			expect(seen.has(palette.folderColor)).toBe(false);
			seen.add(palette.folderColor);
		}
		expect(seen.has(getWorkspacePalette("global").folderColor)).toBe(false);
	});
});
