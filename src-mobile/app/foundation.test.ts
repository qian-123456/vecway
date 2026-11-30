// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installViewportTracking } from "./viewport";
import { applyTheme } from "./theme";
import { DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME, resolveThemeId, themeById } from "./themes";
import { collectVizThemeVars } from "../ui/visualize/themeVars";

afterEach(() => {
 vi.unstubAllGlobals();
 document.documentElement.removeAttribute("style");
 document.documentElement.removeAttribute("data-scheme");
 document.documentElement.removeAttribute("data-theme");
 document.head.querySelectorAll('meta[name="theme-color"],meta[name="apple-mobile-web-app-status-bar-style"]').forEach(node => node.remove());
});

describe("viewport lifecycle", () => {
 it("coalesces viewport changes and cancels pending work on disposal", () => {
  const viewport = Object.assign(new EventTarget(), { height: 600, offsetTop: 12 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 844);
  let nextId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { pending.set(++nextId, callback); return nextId; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => pending.delete(id));
  const root = document.documentElement;
  const dispose = installViewportTracking();
  expect(root.style.getPropertyValue("--m-vh")).toBe("600px");
  expect(root.style.getPropertyValue("--m-kb")).toBe("232px");
  expect(root.style.getPropertyValue("--m-vv-top")).toBe("12px");
  viewport.height = 500;
  viewport.dispatchEvent(new Event("resize"));
  viewport.dispatchEvent(new Event("scroll"));
  expect(pending.size).toBe(1);
  const callbacks = [...pending.values()]; pending.clear(); callbacks.forEach(callback => callback(16));
  expect(root.style.getPropertyValue("--m-vh")).toBe("500px");
  viewport.dispatchEvent(new Event("resize"));
  dispose();
  expect(pending.size).toBe(0);
  viewport.dispatchEvent(new Event("scroll"));
  expect(pending.size).toBe(0);
  for (const key of ["--m-vh", "--m-kb", "--m-vv-top"]) expect(root.style.getPropertyValue(key)).toBe("");
 });
 it("has a safe cleanup when VisualViewport is unavailable", () => {
  vi.stubGlobal("visualViewport", undefined);
  expect(() => installViewportTracking()()).not.toThrow();
 });
});

describe("theme browser chrome", () => {
 it("updates both schemes without duplicating metadata", () => {
  document.documentElement.style.setProperty("--m-bg", "#000000");
  applyTheme("dark");
  expect(document.documentElement.dataset.scheme).toBe("dark");
  expect(document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')?.content).toBe("black-translucent");
  document.documentElement.style.setProperty("--m-bg", "#ffffff");
  applyTheme("light");
  expect(document.documentElement.dataset.scheme).toBe("light");
  expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe("#ffffff");
  expect(document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')?.content).toBe("default");
  expect(document.querySelectorAll('meta[name="theme-color"]').length).toBe(1);
 });
 it("still sets the status bar when the color token is not available", () => {
  applyTheme("dark");
  expect(document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')?.content).toBe("black-translucent");
 });
 it("sets data-theme from the chosen palette and falls back cleanly when mismatched", () => {
  document.documentElement.style.setProperty("--m-bg", "#1a1b26");
  applyTheme("dark", "tokyo-night");
  expect(document.documentElement.dataset.scheme).toBe("dark");
  expect(document.documentElement.dataset.theme).toBe("tokyo-night");
  expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe("#1a1b26");

  // Passing a light palette id while in dark mode falls back to the dark default.
  applyTheme("dark", "sakura");
  expect(document.documentElement.dataset.theme).toBe(DEFAULT_DARK_THEME);

  // Passing a valid light palette in light mode sticks; unknown ids fall back to light default.
  applyTheme("light", "sakura");
  expect(document.documentElement.dataset.theme).toBe("sakura");
  expect(resolveThemeId("light", "nonexistent")).toBe(DEFAULT_LIGHT_THEME);
 });
 it("aliases legacy native-dark and native-light ids to official vecway themes", () => {
  expect(DEFAULT_DARK_THEME).toBe("vecway-dark");
  expect(DEFAULT_LIGHT_THEME).toBe("vecway-light");
  expect(themeById("native-dark")?.id).toBe("vecway-dark");
  expect(themeById("native-light")?.id).toBe("vecway-light");
  expect(resolveThemeId("dark", "native-dark")).toBe("vecway-dark");
  expect(resolveThemeId("light", "native-light")).toBe("vecway-light");
  applyTheme("dark", "native-dark");
  expect(document.documentElement.dataset.theme).toBe("vecway-dark");
 });
 it("collects distinct visualize series vars and reads --m-accent-text for --primary-foreground", () => {
  const root = document.documentElement;
  root.dataset.scheme = "light";
  root.style.setProperty("--m-accent", "#18191d");
  root.style.setProperty("--m-accent-text", "#fafafb");
  root.style.setProperty("--m-tree-sky", "#1e5e96");
  root.style.setProperty("--m-success", "#176b40");
  root.style.setProperty("--m-warn", "#935305");
  root.style.setProperty("--m-tree-purple", "#7c3aed");
  root.style.setProperty("--m-danger", "#bc262c");
  root.style.setProperty("--m-danger-text", "#ffffff");
  const vars = collectVizThemeVars();
  expect(vars["--primary-foreground"]).toBe("#fafafb");
  expect(vars["--destructive-foreground"]).toBe("#ffffff");
  expect(vars["--viz-series-2"]).toBe("#1e5e96");
  const series = [1, 2, 3, 4, 5, 6].map((n) => vars[`--viz-series-${n}`]);
  expect(new Set(series).size).toBe(6);
 });
});
