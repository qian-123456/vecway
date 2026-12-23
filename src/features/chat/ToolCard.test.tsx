// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Events from "../../lib/events";
import type * as Ipc from "../../lib/ipc";

vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => s }));
vi.mock("../../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof Ipc>()),
	privacyList: vi.fn(async () => ({ entries: [], nativeStatus: "ok", nativeError: null })),
	getImageThumbnail: vi.fn(async (p: string) => p),
	getToolDetail: vi.fn(),
}));
vi.mock("../../lib/events", async (importOriginal) => ({
	...(await importOriginal<typeof Events>()),
	onPrivacyChanged: vi.fn(async () => () => {}),
}));

import { ToolCard, toolActivityLabel } from "./ToolCard";
import { tNow, useLanguageStore } from "../../stores/language";
import { getImageThumbnail, getToolDetail } from "../../lib/ipc";

afterEach(cleanup);

it("shows the full English acknowledgement beside a long tool title", () => {
	const { locale } = useLanguageStore.getState();
	const notice = "Privacy placeholder restored locally";
	const command = `inspect ${"very-long-path/".repeat(20)}target.txt`;
	useLanguageStore.setState({ locale: "en-US" });
	try {
		render(<ToolCard sessionId="privacy-en" name="bash" args={{ command }} status="done" details={{ vecwayPrivacyRestored: true }} />);
		const header = screen.getByRole("button", { name: new RegExp(notice) });
		expect(header.getAttribute("aria-expanded")).toBe("false");
		expect(within(header).getByText(notice)).toBeTruthy();
		expect(within(header).getByTitle(command)).toBeTruthy();
	} finally {
		cleanup();
		useLanguageStore.setState({ locale });
	}
});

describe("on-demand running detail", () => {
	it("refreshes an expanded tool on a details-only revision", async () => {
		vi.mocked(getToolDetail).mockResolvedValue({ toolCallId: "revision-call", toolName: "bash", isError: false, args: {}, text: "same", details: null, images: [] });
		const props = { sessionId: "revision-session", callId: "revision-call", name: "bash", status: "running", expanded: true, bodyOmitted: true, textChars: 4, imageCount: 0 } as const;
		const view = render(<ToolCard {...props} detailRevision={1} />);
		await waitFor(() => expect(getToolDetail).toHaveBeenCalledTimes(1));
		vi.mocked(getToolDetail).mockResolvedValue({ toolCallId: "revision-call", toolName: "bash", isError: false, args: {}, text: "next", details: null, images: [] });
		view.rerender(<ToolCard {...props} detailRevision={2} />);
		await waitFor(() => expect(getToolDetail).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.getByText("next")).toBeTruthy());
		vi.mocked(getToolDetail).mockClear();
	});
});
describe("wait tool", () => {
	it("reads as 等待 + its description, not a generic tool call", () => {
		expect(toolActivityLabel("wait", {}, "Wait for scout result", "running")).toEqual({
			verb: "正在等待",
			object: "Wait for scout result",
			objectIsCode: false,
		});
		expect(toolActivityLabel("wait", {}, null, "done").verb).toBe("已等待");
	});

	it("has no expandable args box for empty or wait args", () => {
		render(<ToolCard sessionId="s" name="wait" args={{}} intent="x" status="running" />);
		expect(screen.queryByRole("button")).toBeNull();
		cleanup();
		render(<ToolCard sessionId="s" name="wait" args={{ i: "x" }} intent="x" status="done" />);
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("an unrelated tool with empty args also shows no empty box", () => {
		render(<ToolCard sessionId="s" name="mystery" args={{}} status="done" />);
		expect(screen.queryByRole("button")).toBeNull();
	});
});

describe("expanded image read results", () => {
	const path = `/tmp/${"long-directory/".repeat(10)}diagram.png`;
	const note = "Read image file [image/png] (displayed as image/webp)";
	const dimensions = "[Image: original 2784x1716, displayed at 1568x966. Multiply coordinates by 1.78 to map to original image.]";
	const metadata = `${note}\n${dimensions}`;
	const image = { mimeType: "image/webp", path: "/cache/diagram.webp" };
	const props = { sessionId: "s", name: "read", args: { path }, status: "done", output: metadata, expanded: true } as const;

	it("replaces generated notes and a repeated path with the thumbnail, restoring details on load failure", async () => {
		render(<ToolCard {...props} images={[image]} />);
		const preview = screen.getByRole("button", { name: tNow("tools.images.preview", { index: 1 }) });
		const img = await within(preview).findByAltText("");
		expect(img.getAttribute("src")).toBe(image.path);
		expect(screen.getAllByText(path)).toHaveLength(1);
		expect(screen.queryByText(/Read image file|\[Image: original/)).toBeNull();
		fireEvent.error(img);
		expect(screen.getByText(tNow("components.imageLoadFailed"))).toBeTruthy();
		expect(screen.getByText(/Read image file/).textContent).toContain(dimensions);
		expect(screen.getByRole("button", { name: tNow("tools.file.open") })).toBeTruthy();
	});

	it("retains raw details when a missing thumbnail's result is refreshed with the same image", async () => {
		vi.mocked(getImageThumbnail).mockRejectedValueOnce(new Error("source no longer exists"));
		const view = render(<ToolCard {...props} images={[image]} />);
		await screen.findByText(tNow("components.imageLoadFailed"));
		expect(screen.getByText(/Read image file/).textContent).toContain(dimensions);
		view.rerender(<ToolCard {...props} images={[{ ...image }]} />);
		expect(screen.getByText(tNow("components.imageLoadFailed"))).toBeTruthy();
		expect(screen.getByText(/Read image file/).textContent).toContain(dimensions);
	});

	it("keeps prose and diagnostics mixed with image metadata", async () => {
		const warning = "Read image file [image/tiff] failed: unsupported image format.";
		render(<ToolCard {...props} output={`Inspect the label:\n${metadata}\n${warning}`} images={[image]} />);
		await waitFor(() => {
			const result = screen.getByText(/Inspect the label:/);
			expect(result.textContent).toBe(`Inspect the label:\n${warning}`);
		});
	});

	it.each([
		{ source: "no image block", images: undefined },
		{ source: "an image block without data or path", images: [{ mimeType: "image/png" }] },
	])("keeps raw details for $source", ({ images }) => {
		render(<ToolCard {...props} images={images} />);
		expect(screen.getByText(/Read image file/).textContent).toBe(metadata);
		expect(screen.getByRole("button", { name: tNow("tools.file.open") })).toBeTruthy();
	});

	it("does not filter error results or another tool's output", () => {
		const view = render(<ToolCard {...props} status="error" images={[image]} />);
		expect(screen.getByText(/Read image file/).textContent).toBe(metadata);
		view.rerender(<ToolCard {...props} name="bash" args={{ command: "inspect diagram.png" }} images={[image]} />);
		expect(screen.getByText(/Read image file/).textContent).toBe(metadata);
	});
});

describe("ask tool results", () => {
	it("labels a running ask call cleanly without dumping raw form html", () => {
		expect(toolActivityLabel("ask", { html: "<form><p>Confirm?</p></form>" }, null, "running")).toEqual({
			verb: "正在询问",
			object: "",
			objectIsCode: true,
		});
	});

	it("renders current form answers, empty fields and option notes as compact rows", () => {
		render(<ToolCard
			sessionId="s"
			name="ask"
			status="done"
			args={{ html: '<form><input name="db"></form>' }}
			details={{
				vecwayPrivacyRestored: true,
				answers: [
					{ name: "db", question: "Database?", answer: "SQLite" },
					{ name: "extra", question: "Anything else?", answer: "" },
					{ name: "language", question: "Language?", answer: "Rust" },
				],
				notes: [
					{ name: "language", question: "Language?", option: "Rust", value: "rs", text: "Backend only" },
				],
			}}
		/>);
		expect(screen.getByText("Database? → SQLite")).toBeTruthy();
		expect(screen.getByText(`Anything else? → ${tNow("tools.ask.unanswered")}`)).toBeTruthy();
		expect(screen.getByText("Language? → Rust — Rust: Backend only")).toBeTruthy();
		expect(screen.getAllByText("隐私占位符已在本地还原")).toHaveLength(1);
		expect(screen.queryByText(/<form>/)).toBeNull();
	});

	it("keeps historical question-shaped transcript results readable", () => {
		render(<ToolCard
			sessionId="s"
			name="ask"
			status="done"
			details={{ results: [{ question: "Legacy question?", selectedOptions: ["A"], customInput: "More" }] }}
		/>);
		expect(screen.getByText("Legacy question? → A、More")).toBeTruthy();
	});
});
