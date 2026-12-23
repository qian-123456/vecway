// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ClipboardEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
 open: vi.fn(), saveClipboardImage: vi.fn(async () => "/clip/pasted.png"),
 importImageFile: vi.fn(async (p: string) => `/clip/${p.split("/").pop()}`),
 clipboardFilePaths: vi.fn(async () => [] as string[]),
 getImageThumbnail: vi.fn(async (path: string, _maxDim: number) => path),
 isTauri: vi.fn(() => false),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: m.open }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, isTauri: m.isTauri }));
vi.mock("../../lib/ipc", () => ({ ...m, validatePath: vi.fn(async () => ({ exists: false })) }));
vi.mock("../../lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
import { AnnotationAttachmentStrip, useAnnotationAttachments } from "./AnnotationImages";
import { tNow } from "../../stores/language";
const pasteEvent = (files: File[], types = ["Files"]) => {
 const preventDefault = vi.fn();
 return { preventDefault, event: { preventDefault, clipboardData: { types, items: files.map((f) => ({ kind: "file", getAsFile: () => f })) } } as unknown as ClipboardEvent<HTMLElement> };
};
beforeEach(() => {
 vi.clearAllMocks();
 m.isTauri.mockReturnValue(false);
});
afterEach(cleanup);
describe("useAnnotationAttachments", () => {
 it("saves screenshot data without spawning clipboardFilePaths and leaves plain text untouched", async () => {
  const add = vi.fn(); const { result } = renderHook(() => useAnnotationAttachments(add));
  const text = pasteEvent([], ["text/plain"]); result.current.onPaste(text.event);
  expect(text.preventDefault).not.toHaveBeenCalled();
  act(() => result.current.onPaste(pasteEvent([new File(["x"], "s.png", { type: "image/png" })]).event));
  await waitFor(() => expect(add).toHaveBeenCalledWith({ images: ["/clip/pasted.png"], files: [] }));
  expect(m.clipboardFilePaths).not.toHaveBeenCalled();
 });
 it("splits Finder image and file paths", async () => {
  m.clipboardFilePaths.mockResolvedValueOnce(["/x/a.jpg", "/x/report.pdf"]);
  const add = vi.fn(); const { result } = renderHook(() => useAnnotationAttachments(add));
  act(() => result.current.onPaste(pasteEvent([]).event));
  await waitFor(() => expect(add).toHaveBeenCalledWith({ images: ["/clip/a.jpg"], files: ["/x/report.pdf"] }));
  expect(m.clipboardFilePaths).toHaveBeenCalledTimes(1);
 });
 it("picks unrestricted mixed attachments", async () => {
  m.open.mockResolvedValueOnce(["/x/b.png", "/x/log.txt"]);
  const add = vi.fn(); const { result } = renderHook(() => useAnnotationAttachments(add));
  act(() => result.current.pick());
  await waitFor(() => expect(add).toHaveBeenCalledWith({ images: ["/clip/b.png"], files: ["/x/log.txt"] }));
  expect(m.open).toHaveBeenCalledWith({ multiple: true, directory: false, title: "添加图片或文件" });
 });
 it("waits for overlapping additions and invalidates stale results", async () => {
  let release!: (paths: string[]) => void;
  m.open.mockImplementationOnce(() => new Promise<string[]>((resolve) => { release = resolve; }));
  const add = vi.fn(), idle = vi.fn(); const { result } = renderHook(() => useAnnotationAttachments(add, idle));
  act(() => result.current.pick()); expect(result.current.pendingRef.current).toBe(1);
  act(() => result.current.invalidate());
  await act(async () => release(["/x/stale.pdf"]));
  expect(add).not.toHaveBeenCalled(); expect(idle).not.toHaveBeenCalled();
 });
});
describe("AnnotationAttachmentStrip", () => {
 it("keeps image fallback, token numbering and preview accessible", () => {
  const remove = vi.fn();
  const { container } = render(<AnnotationAttachmentStrip images={[{ path: "/clip/a.png", index: 2 }, { path: "/clip/b.png", index: 4 }]} onRemoveImage={remove} />);
  expect(screen.getByText("#2")).toBeTruthy();
  const firstImg = container.querySelectorAll("img")[0];
  expect(firstImg.getAttribute("loading")).toBe("lazy");
  expect(firstImg.getAttribute("decoding")).toBe("async");
  fireEvent.error(firstImg);
  expect(container.querySelectorAll("img")).toHaveLength(1);
  fireEvent.click(screen.getAllByRole("button", { name: "移除图片" })[0]); expect(remove).toHaveBeenCalledWith(2);
  fireEvent.click(screen.getAllByRole("button", { name: "批注图片" })[0]);
  expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();
 });
 it("shares overlapping reads but rechecks the source when an annotation remounts", async () => {
  m.isTauri.mockReturnValue(true);
  const path = "/clip/shared.png";
  const thumbnails = <AnnotationAttachmentStrip images={[{ path, index: 2 }, { path, index: 4 }]} />;
  m.getImageThumbnail.mockResolvedValueOnce("/cache/previous.png");
  const initial = render(thumbnails);
  const imgs = await initial.findAllByRole("img", { name: "批注图片" });
  expect(imgs.map((img) => img.getAttribute("src"))).toEqual(["/cache/previous.png", "/cache/previous.png"]);
  expect(m.getImageThumbnail).toHaveBeenCalledTimes(1);
  expect(m.getImageThumbnail).toHaveBeenCalledWith(path, 96);
  initial.unmount();

  m.getImageThumbnail.mockRejectedValueOnce(new Error("source no longer exists"));
  const missing = render(thumbnails);
  await waitFor(() => expect(missing.getAllByTitle(`${tNow("components.imageLoadFailed")}: ${path}`)).toHaveLength(2));
  expect(missing.queryAllByRole("img")).toHaveLength(0);
  expect(m.getImageThumbnail).toHaveBeenCalledTimes(2);
  missing.unmount();

  m.getImageThumbnail.mockResolvedValueOnce("/cache/current.png");
  const restored = render(thumbnails);
  expect((await restored.findAllByRole("img")).map((img) => img.getAttribute("src")))
   .toEqual(["/cache/current.png", "/cache/current.png"]);
 });
});
