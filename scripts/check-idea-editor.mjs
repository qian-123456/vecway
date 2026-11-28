#!/usr/bin/env node
// Background Chromium regression: actual component/CSS, no native app or clipboard.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--space" || !/^\d+$/.test(args[1]))) {
  throw new Error("Usage: node scripts/check-idea-editor.mjs [--space ID] (resume only this command's retained space)");
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = await mkdtemp(resolve(tmpdir(), "idea-editor-regression-"));
const resultPath = resolve(artifacts, "results.json");
const cacheDir = await mkdtemp(resolve(tmpdir(), "idea-editor-vite-"));
function cli(script) {
  return new Promise((resolveRun, reject) => {
    const child = spawn("ego-browser", ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", data => { output += data; process.stdout.write(data); });
    child.stderr.on("data", data => { output += data; process.stderr.write(data); });
    child.on("error", error => reject(new Error(error.code === "ENOENT" ? "ego-browser CLI missing; install it explicitly before running this command (no auto-install or skip)." : error.message)));
    child.on("close", code => code === 0 ? resolveRun(output) : reject(new Error(`ego-browser exited ${code}\n${output}`)));
    child.stdin.on("error", () => {});
    child.stdin.end(script);
  });
}

const entry = `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {IdeaEditor} from '/src/features/backlog/IdeaEditor.tsx';
import {IdeaCaptureBox} from '/src/features/backlog/IdeaCaptureBox.tsx';
import {useBacklog} from '/src/features/backlog/backlogStore.ts';
import '/src/index.css';
const root = createRoot(document.getElementById('fixture'));
let generation = 0;
function Fixture({initial}) {
  const [doc, setDoc] = useState(initial);
  window.__idea.doc = doc;
  return React.createElement(IdeaEditor, {doc, minHeight:80, maxHeight:80,
    onChange(next) {window.__idea.changes.push(next.text); setDoc(next);},
    onKeyDown(event) {window.__idea.keys.push(event.key);}
  });
}
window.setupIdea = (text, images=[], width=180) => {
  document.getElementById('fixture').style.width = width+'px';
  window.__idea = {doc:{text,images}, changes:[], keys:[]};
  flushSync(() => root.render(React.createElement(Fixture,{key:++generation,initial:{text,images}})));
};
window.setupCapture = (text, images) => {
  window.__TAURI_INTERNALS__ = {
    convertFileSrc: (path) => path,
    invoke: async (command) => {
      window.__captureCommands.push(command);
      throw new Error('Unexpected native command in the browser fixture: ' + command);
    },
  };
  window.__captureCommands = [];
  window.__captureDraft = () => useBacklog.getState().draft;
  document.getElementById('fixture').style.width = '300px';
  flushSync(() => {
    useBacklog.getState().setDraft({text, images});
    root.render(React.createElement(IdeaCaptureBox,{variant:'panel'}));
  });
};
window.setupIdea('ready');
`;
let server, httpServer;
try {
  server = await createServer({ root, cacheDir, optimizeDeps: { entries: [], include: ["react", "react-dom/client", "react-dom", "lucide-react", "zustand", "clsx", "@tauri-apps/api/path", "@tauri-apps/api/core"] }, configFile: false, plugins: [react({ exclude: [/node_modules/, /idea-editor-vite-/] }), tailwindcss(), {
    name: "idea-editor-regression-fixture",
    resolveId(id) { if (id === "/__idea_editor_entry.js") return "\0idea-editor-regression"; },
    load(id) { if (id === "\0idea-editor-regression") return entry; },
    configureServer(vite) {
      vite.middlewares.use("/__idea_editor_regression", async (_req, res, next) => {
        try {
          const html = await vite.transformIndexHtml("/__idea_editor_regression", '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:32px;--bg:#fff;--text:#111;--text-dim:#555"><main id="fixture"></main><script type="module" src="/__idea_editor_entry.js"></script></body></html>');
          res.setHeader("Content-Type", "text/html"); res.end(html);
        } catch (error) { next(error); }
      });
    },
  }], server: { middlewareMode: true, hmr: false }, appType: "custom" });
  httpServer = createHttpServer(server.middlewares);
  await new Promise((resolveListen, reject) => { httpServer.once("error", reject); httpServer.listen(0, "127.0.0.1", resolveListen); });
  const url = `http://127.0.0.1:${httpServer.address().port}/__idea_editor_regression`;
  const config = { url, artifacts, resultPath, space: args.length ? Number(args[1]) : null };
  const output = await cli(`const config = ${JSON.stringify(config)};\nconst runChecks = ${browserChecks.toString()};\nawait runChecks(config);`);
  const match = output.match(/IDEA_EDITOR_SUCCESS_SPACE=(\d+)/);
  if (!match) throw new Error("Browser checks did not report completion; retained taskspace, see CLI output.");
  // Only successful checks may finish, in a separate final CLI call.
  await cli(`const task = await taskSpace(${Number(match[1])}); await task.finish({keep: []});`);
  console.log(`PASS: IdeaEditor background browser regression. Evidence: ${resultPath}. Owned taskspace closed.`);
} catch (error) {
  await writeFile(resolve(artifacts, "runner-error.txt"), String(error.stack || error));
  console.error(`FAIL: ${error.message}\nEvidence: ${artifacts}. Failed taskspace retained; retry with --space ID printed above.`);
  process.exitCode = 1;
} finally {
  await server?.close();
  if (httpServer) { httpServer.closeAllConnections(); await new Promise(resolveClose => httpServer.close(resolveClose)); }
  await rm(cacheDir, { recursive: true, force: true });
}

async function browserChecks(config) {
  const fs = await import("node:fs/promises");
  const report = { scenarios: [], assertions: [], url: config.url, artifacts: config.artifacts };
  let task, page;
  const check = (condition, message, actual) => {
    report.assertions.push({ message, pass: Boolean(condition), actual });
    if (!condition) throw new Error(`${message}: ${JSON.stringify(actual)}`);
  };
  try {
    // Never inspect, claim, clear or adopt user spaces/tabs. --space is exclusively
    // for the agent-owned space printed by an earlier failed run of this command.
    task = await taskSpace(config.space ?? `IdeaEditor regression ${Date.now()}`);
    report.spaceId = task.spaceId;
    console.log(`IDEA_EDITOR_SPACE=${task.spaceId}`);
    page = task.page("p1");
    await page.goto(config.url);
    await page.waitForFunction(() => typeof window.setupIdea === "function");
    console.log(await page.snapshot());
    const state = () => page.evaluate(() => {
      const ta = document.querySelector("textarea");
      return { value: ta.value, start: ta.selectionStart, end: ta.selectionEnd,
        text: window.__idea.doc.text, changes: window.__idea.changes, keys: window.__idea.keys };
    });
    const setup = async (text, images = [], width = 180) => {
      await page.evaluate(({ text, images, width }) => window.setupIdea(text, images, width), { text, images, width });
      await page.waitForFunction(() => document.querySelector("textarea").value === window.__idea.doc.text);
    };
    const caret = async (start, end = start) => page.evaluate(({ start, end }) => {
      const ta = document.querySelector("textarea"); ta.focus(); ta.setSelectionRange(start, end);
    }, { start, end });
    const expectText = async (expected, label) => {
      await page.waitForFunction(expected => window.__idea.doc.text === expected, expected, { timeout: 3000 });
      const s = await state(); check(s.value === expected && s.text === expected, label, s); return s;
    };

    report.scenarios.push("mouse caret on soft-wrap line two; key insert/delete/undo/redo; shift selection across wrap");
    const wrapped = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    await setup(wrapped);
    const point = await page.evaluate(() => {
      const mirror = document.querySelector("[data-idea-editor-layout]");
      const node = mirror.firstChild, range = document.createRange();
      const boxes = Array.from({ length: node.length }, (_, i) => {
        range.setStart(node, i); range.setEnd(node, i + 1);
        const r = range.getBoundingClientRect(); return { i, x:r.x, y:r.y, width:r.width, height:r.height };
      });
      const line2 = boxes.filter(r => r.y > boxes[0].y + 2);
      const r = line2[2];
      return { offset:r.i, x:r.x + r.width * .15, y:r.y + r.height / 2, firstY:boxes[0].y };
    });
    check(point.y > point.firstY + 10, "fixture really soft-wraps", point);
    await page.mouse.click(point.x, point.y, { label: "place wrapped line caret" });
    let s = await state();
    check(s.start === point.offset && s.end === point.offset, "mouse selects measured second-line offset", s);
    await page.keyboard.type("Z");
    await expectText(wrapped.slice(0, point.offset) + "Z" + wrapped.slice(point.offset), "keyboard inserts at wrapped caret");
    await page.keyboard.press("Backspace"); await expectText(wrapped, "Backspace removes inserted character");
    await page.keyboard.press("Meta+z");
    await expectText(wrapped.slice(0, point.offset) + "Z" + wrapped.slice(point.offset), "native undo restores character");
    await page.keyboard.press("Meta+Shift+z"); await expectText(wrapped, "native redo removes character");
    await caret(point.offset - 4);
    for (let i = 0; i < 8; i++) await page.keyboard.press("Shift+ArrowRight");
    s = await state();
    check(s.start === point.offset - 4 && s.end === point.offset + 4, "shift arrows select across soft wrap", s);
    await page.keyboard.type("Q");
    await expectText(wrapped.slice(0, point.offset - 4) + "Q" + wrapped.slice(point.offset + 4), "key replaces selected wrapped text");

    report.scenarios.push("whole image token Backspace and browser-native undo/redo");
    const tokenText = "before 🖼️ #1 after";
    await setup(tokenText, ["/regression-one.png"]);
    await caret(tokenText.indexOf(" after"));
    await page.keyboard.press("Backspace");
    s = await expectText("before  after", "Backspace deletes entire image token");
    check(s.start === 7 && s.end === 7, "token deletion leaves native caret at token start", s);
    await page.keyboard.press("Meta+z"); await expectText(tokenText, "native undo restores image token");
    await page.keyboard.press("Meta+Shift+z"); await expectText("before  after", "native redo deletes image token");

    report.scenarios.push("Chromium IME preedit/commit publishes exactly once; cancelled composition publishes nothing");
    await setup("alpha omega"); await caret(6);
    await page.cdp("Input.imeSetComposition", { text:"ni", selectionStart:2, selectionEnd:2 });
    s = await state();
    check(s.value === "alpha niomega" && s.text === "alpha omega" && s.changes.length === 0, "preedit visible but unpublished", s);
    await page.cdp("Input.imeSetComposition", { text:"你", selectionStart:1, selectionEnd:1 });
    await page.cdp("Input.insertText", { text:"你" });
    s = await expectText("alpha 你omega", "composition commits correct text");
    check(s.changes.length === 1 && s.start === 7 && s.end === 7, "composition publishes once with final caret", s);
    await setup("cancel me"); await caret(7);
    await page.cdp("Input.imeSetComposition", { text:"qux", selectionStart:3, selectionEnd:3 });
    s = await state(); check(s.value === "cancel quxme" && s.text === "cancel me", "cancel scenario has real unpublished preedit", s);
    await page.cdp("Input.imeSetComposition", { text:"", selectionStart:0, selectionEnd:0 });
    s = await expectText("cancel me", "cancel removes preedit");
    check(s.changes.length === 0 && s.start === 7 && s.end === 7, "cancel publishes no transient text and restores caret", s);

    report.scenarios.push("two image decorations align to actual mirror ranges after width resize and wheel scroll");
    const imageText = "start words 🖼️ #1 more words wrapping around the first image\nsecond row 🖼️ #2 ending text\n" + "extra scrollable content ".repeat(12);
    await setup(imageText, ["/regression-one.png", "/regression-two.png"]);
    const geometry = () => page.evaluate(() => {
      const mirror = document.querySelector("[data-idea-editor-layout]");
      const ta = document.querySelector("textarea"), node = mirror.firstChild;
      const expected = [];
      for (const match of node.textContent.matchAll(/🖼️\s*#(\d+)/gu)) {
        const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
        for (const r of range.getClientRects()) if (r.width > 0) expected.push({ index:match[1], x:r.x, y:r.y-ta.scrollTop, width:r.width, height:r.height });
      }
      const actual = [...document.querySelectorAll("[data-image-index]")].map(el => {
        const r = el.getBoundingClientRect(); return { index:el.dataset.imageIndex, x:r.x,y:r.y,width:r.width,height:r.height };
      });
      const r = ta.getBoundingClientRect();
      return { expected, actual, scroll:ta.scrollTop, width:r.width, x:r.x+r.width/2, y:r.y+r.height/2,
        lineHeight:getComputedStyle(ta).lineHeight };
    });
    const aligned = (g, label) => {
      check(g.actual.length === g.expected.length && new Set(g.actual.map(r => r.index)).size === 2,
        `${label}: both image range fragment counts match`, g);
      check(g.actual.every((r, i) => r.index === g.expected[i].index && ["x","y","width","height"].every(k => Math.abs(r[k]-g.expected[i][k]) <= 1)),
        `${label}: decorations align within one CSS pixel`, g);
    };
    await page.waitForFunction(() => document.querySelectorAll("[data-image-index]").length >= 2);
    let g = await geometry(); aligned(g, "180px initial layout");
    check(g.width === 180 && g.lineHeight === "20px", "actual global Tailwind CSS supplies dimensions and line height", g);
    await page.evaluate(() => { document.getElementById("fixture").style.width = "130px"; });
    // Wait for ResizeObserver plus React's decoration render, not a fixed delay.
    await page.waitForFunction(() => {
      const mirror = document.querySelector("[data-idea-editor-layout]");
      const range = document.createRange(); const text = mirror.firstChild;
      const expected = [];
      for (const match of text.textContent.matchAll(/🖼️\s*#(\d+)/gu)) {
        range.setStart(text, match.index); range.setEnd(text, match.index + match[0].length);
        for (const r of range.getClientRects()) if (r.width > 0) expected.push({ index:match[1], x:r.x, y:r.y, width:r.width, height:r.height });
      }
      const marks = [...document.querySelectorAll("[data-image-index]")];
      return marks.length === expected.length && marks.every((el,i) => {
        const r = el.getBoundingClientRect(), e = expected[i];
        return el.dataset.imageIndex === e.index && ["x","y","width","height"].every(k => Math.abs(r[k]-e[k]) < 1);
      });
    });
    g = await geometry(); aligned(g, "130px resized layout");
    check(g.width === 130, "fixture resized in real browser layout", g.width);
    await page.mouse.move(g.x, g.y, { label: "scroll editor image layout" });
    await page.mouse.wheel(0, 55, { label: "scroll editor image layout" });
    await page.waitForFunction(() => document.querySelector("textarea").scrollTop > 0);
    g = await geometry(); aligned(g, "wheel-scrolled layout");
    check(g.scroll > 0, "real wheel input scrolls native textarea", g.scroll);

    report.scenarios.push("top capture composer preserves two images and draft across preedit, cancel, and wrap editing");
    const captureText = ("中英 mixed text 继续输入 ").repeat(4) + "🖼️ #1 图一和 🖼️ #2 图二";
    const captureImages = ["#4477dd", "#dd8844"].map(color =>
      "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="${color}"/></svg>`));
    await page.evaluate(({text, images}) => window.setupCapture(text, images), {text:captureText, images:captureImages});
    await page.waitForFunction(() => document.querySelectorAll("img").length === 2 &&
      [...document.querySelectorAll("img")].every(img => img.complete && img.naturalWidth > 0));
    const captureState = () => page.evaluate(() => {
      const ta = document.querySelector("textarea");
      const draft = window.__captureDraft();
      return {value:ta.value, start:ta.selectionStart, end:ta.selectionEnd, text:draft.text,
        images:draft.images, commands:window.__captureCommands};
    });
    const captureOffset = "中英 mixed text 继续输入 ".repeat(2).length;
    await caret(captureOffset);
    await page.cdp("Input.imeSetComposition", {text:"nihao", selectionStart:5, selectionEnd:5});
    s = await captureState();
    check(s.value === captureText.slice(0, captureOffset) + "nihao" + captureText.slice(captureOffset) &&
      s.text === captureText && s.commands.length === 0, "top capture shows preedit without changing or sending the draft", s);
    aligned(await geometry(), "top capture during preedit");
    await page.cdp("Input.imeSetComposition", {text:"", selectionStart:0, selectionEnd:0});
    s = await captureState();
    check(s.value === captureText && s.text === captureText && s.start === captureOffset && s.end === captureOffset,
      "top capture cancel restores text and selection", s);
    await page.cdp("Input.imeSetComposition", {text:"你好", selectionStart:2, selectionEnd:2});
    await page.cdp("Input.insertText", {text:"你好"});
    const captureCommitted = captureText.slice(0, captureOffset) + "你好" + captureText.slice(captureOffset);
    s = await captureState();
    check(s.value === captureCommitted && s.text === captureCommitted && s.start === captureOffset + 2 &&
      s.images.length === 2 && s.images.every((path, i) => path === captureImages[i]) && s.commands.length === 0,
      "top capture commits at the caret and retains both attachments", s);
    await page.keyboard.press("Backspace");
    s = await captureState();
    check(s.value === captureCommitted.slice(0, captureOffset + 1) + captureCommitted.slice(captureOffset + 2) &&
      s.text === s.value && s.start === captureOffset + 1, "top capture Backspace edits at the expected caret", s);
    await page.keyboard.press("Meta+z");
    s = await captureState();
    check(s.value === captureCommitted && s.text === captureCommitted && s.commands.length === 0,
      "top capture native browser undo restores the deleted character", s);
    aligned(await geometry(), "top capture after commit and undo");
    report.pass = true;
    await fs.writeFile(config.resultPath, JSON.stringify(report, null, 2));
    console.log(`IDEA_EDITOR_SUCCESS_SPACE=${task.spaceId}`);
    console.log(`Assertions: ${report.assertions.length}; evidence: ${config.resultPath}`);
  } catch (error) {
    report.pass = false; report.error = String(error.stack || error);
    if (page) {
      try { report.snapshot = await page.snapshot(); } catch (e) { report.snapshotError = String(e); }
      try { report.screenshot = await page.screenshot({ path: `${config.artifacts}/failure.png` }); } catch (e) { report.screenshotError = String(e); }
    }
    await fs.writeFile(config.resultPath, JSON.stringify(report, null, 2));
    console.error(`Retained failed space ${report.spaceId ?? "(not created)"}; evidence: ${config.resultPath}`);
    throw error;
  }
}
