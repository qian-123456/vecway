// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { renderMermaidSvg as renderSvg } from "./mermaidRender";

const mermaid = vi.hoisted(() => ({
	initialize: vi.fn<(config: { theme: string }) => void>(),
	render: vi.fn<(id: string, source: string) => Promise<{ svg: string }>>(),
}));
vi.mock("mermaid", () => ({ default: mermaid }));

let renderMermaidSvg: typeof renderSvg;

function svgMarkup(id: string, description = "diagram"): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" id="${id}"><desc>${description}</desc></svg>`;
}

beforeEach(async () => {
	vi.resetModules();
	mermaid.initialize.mockReset();
	mermaid.render.mockReset().mockImplementation(async (id) => ({ svg: svgMarkup(id) }));
	// Re-import to start each case with an empty module-private cache and queue.
	({ renderMermaidSvg } = await import("./mermaidRender"));
});

describe("desktop Mermaid render cache", () => {
	it("evicts cold diagrams when combined source and SVG text accumulates below the count cap", async () => {
		const sourceTail = "roadmap details\n%% ".repeat(900);
		const description = "milestones and dependencies ".repeat(600);
		mermaid.render.mockImplementation(async (id) => ({ svg: svgMarkup(id, description) }));
		const source = (index: number) => `graph TD\n  A-->B${index}\n%% ${sourceTail}`;

		const cold = await renderMermaidSvg(source(0), "dark");
		const hot = await renderMermaidSvg(source(1), "dark");
		// Neither sources nor SVGs alone cross the text budget; together they do.
		for (let index = 2; index < 48; index++) {
			await renderMermaidSvg(source(index), "dark");
			const hit = await renderMermaidSvg(source(1), "dark");
			expect(hit === hot).toBe(true);
		}
		expect(mermaid.render).toHaveBeenCalledTimes(48);
		const rerendered = await renderMermaidSvg(source(0), "dark");
		expect(rerendered.indexOf(description)).toBeGreaterThan(0);
		expect(rerendered === cold).toBe(false);
		expect(mermaid.render).toHaveBeenCalledTimes(49);
	});

	it("still bounds cheap diagrams by count and refreshes the hit's recency", async () => {
		const hot = await renderMermaidSvg("graph TD; A-->Hot", "dark");
		const cold = await renderMermaidSvg("graph TD; A-->Cold", "dark");
		const evicted = await renderMermaidSvg("graph TD; A-->B0", "dark");
		for (let index = 1; index < 98; index++) {
			await renderMermaidSvg(`graph TD; A-->B${index}`, "dark");
		}

		expect(await renderMermaidSvg("graph TD; A-->Cold", "dark")).toBe(cold);
		expect(await renderMermaidSvg("graph TD; A-->Hot", "dark")).toBe(hot);
		await renderMermaidSvg("graph TD; A-->New", "dark");
		expect(await renderMermaidSvg("graph TD; A-->Hot", "dark")).toBe(hot);
		expect(await renderMermaidSvg("graph TD; A-->B0", "dark")).not.toBe(evicted);
		expect(mermaid.render).toHaveBeenCalledTimes(102);
	});

	it("shares running and queued renders by theme but does not cache oversized results", async () => {
		const events: string[] = [];
		// The project's ES2021 target does not expose Promise.withResolvers.
		let signalStarted!: () => void;
		const started = new Promise<void>((resolve) => { signalStarted = resolve; });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const description = "deployment topology ".repeat(55_000);
		const source = "graph TD; A-->Topology";
		const hotSource = "graph TD; A-->Overview";
		const hot = await renderMermaidSvg(hotSource, "dark");
		mermaid.render
			.mockImplementationOnce(async (id) => {
				events.push("dark started");
				signalStarted();
				await gate;
				events.push("dark finished");
				return { svg: svgMarkup(id, description) };
			})
			.mockImplementationOnce(async (id) => {
				events.push("light started");
				return { svg: svgMarkup(id, "light diagram") };
			});

		const dark = renderMermaidSvg(source, "dark");
		await started;
		const darkAgain = renderMermaidSvg(source, "dark");
		const light = renderMermaidSvg(source, "light");
		const lightAgain = renderMermaidSvg(source, "light");
		release();
		const [darkSvg, darkAgainSvg, lightSvg, lightAgainSvg] = await Promise.all([dark, darkAgain, light, lightAgain]);

		expect(events).toEqual(["dark started", "dark finished", "light started"]);
		expect(darkSvg.indexOf(description)).toBeGreaterThan(0);
		expect(darkAgainSvg === darkSvg).toBe(true);
		expect(lightSvg).toContain("light diagram");
		expect(lightAgainSvg).toBe(lightSvg);
		expect(mermaid.render).toHaveBeenCalledTimes(3);
		expect(await renderMermaidSvg(source, "light")).toBe(lightSvg);
		expect(await renderMermaidSvg(hotSource, "dark")).toBe(hot);

		mermaid.render.mockImplementationOnce(async (id) => ({ svg: svgMarkup(id, description) }));
		const rerendered = await renderMermaidSvg(source, "dark");
		expect(rerendered.length).toBe(darkSvg.length);
		expect(rerendered === darkSvg).toBe(false);
		expect(mermaid.render).toHaveBeenCalledTimes(4);
		expect(mermaid.initialize.mock.calls.map(([config]) => config.theme)).toEqual(["dark", "default", "dark"]);
	});

	it.each([
		["rendering", "syntax error"],
		["serialization", "Mermaid did not return an SVG diagram"],
	])("clears a shared failure during %s and still renders queued work", async (stage, message) => {
		if (stage === "rendering") mermaid.render.mockRejectedValueOnce(new Error(message));
		else mermaid.render.mockResolvedValueOnce({ svg: "not an SVG" });

		const source = "graph TD; A-->Retry";
		const failed = Promise.allSettled([renderMermaidSvg(source, "dark"), renderMermaidSvg(source, "dark")]);
		const queued = renderMermaidSvg("graph TD; A-->Next", "light");

		expect(await failed).toEqual([
			{ status: "rejected", reason: new Error(message) },
			{ status: "rejected", reason: new Error(message) },
		]);
		expect(await queued).toContain("<svg");
		expect(mermaid.render).toHaveBeenCalledTimes(2);
		expect(await renderMermaidSvg(source, "dark")).toContain("<svg");
		expect(mermaid.render).toHaveBeenCalledTimes(3);
	});
});
