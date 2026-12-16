import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const recorder = resolve("scripts/record-acceptance.mjs");
const windowId = "w-fixture";
const pid = 42424;

// Small, valid PNGs keep the desktop double independent of image libraries while
// real ffmpeg/ffprobe exercise the recording and playback boundary.
function png(rgb) {
	const crc32 = (bytes) => {
		let crc = 0xffffffff;
		for (const byte of bytes) {
			crc ^= byte;
			for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
		}
		return (crc ^ 0xffffffff) >>> 0;
	};
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const length = Buffer.alloc(4);
		const checksum = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		checksum.writeUInt32BE(crc32(body));
		return Buffer.concat([length, body, checksum]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(32, 0);
	header.writeUInt32BE(32, 4);
	header[8] = 8;
	header[9] = 2;
	const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: 32 }, () => Buffer.from(rgb))]);
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 32 }, () => row)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function fixture(t, options = {}) {
	const dir = mkdtempSync(join(tmpdir(), "vecway-recorder-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(join(dir, "red.png"), png([240, 10, 10]));
	writeFileSync(join(dir, "blue.png"), png([10, 10, 240]));
	const desktop = join(bin, "agent-desktop");
	writeFileSync(desktop, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FIXTURE_DIR;
const args = process.argv.slice(2);
const phase = fs.existsSync(path.join(dir, 'phase')) ? fs.readFileSync(path.join(dir, 'phase'), 'utf8') : 'before';
fs.appendFileSync(path.join(dir, 'events'), JSON.stringify({args, phase}) + '\\n');
if (args[0] === 'permissions') {
  console.log(JSON.stringify({ok: true, data: {screen_recording: {state: '${options.denied ? "denied" : "granted"}'}}}));
} else if (args[0] === 'list-windows') {
  const gone = process.env.DISAPPEAR && phase !== 'before';
  const instance = '${options.replaceOwner ? "replace" : "fixture"}' === 'replace' && phase !== 'before' ? 'replacement' : 'original';
  console.log(JSON.stringify({ok: true, data: gone ? [] : [{id: '${windowId}', pid: ${options.wrongPid ? pid + 1 : pid}, app_name: 'Fixture', process_instance: instance}]}));
} else if (args[0] === 'screenshot' && args[1] === '--window-id' && args[2] === '${windowId}' && args.length === 4) {
  if (process.env.DISAPPEAR && phase !== 'before') process.exit(3);
  fs.copyFileSync(path.join(dir, phase === 'before' ? 'red.png' : 'blue.png'), args[3]);
  console.log(JSON.stringify({ok: true, data: {}}));
} else { console.error('unexpected desktop arguments: ' + JSON.stringify(args)); process.exit(2); }
`);
	chmodSync(desktop, 0o755);
	return {
		dir,
		output: join(dir, "evidence.mp4"),
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_DIR: dir, ...(options.disappear ? { DISAPPEAR: "1" } : {}) },
		events() {
			const file = join(dir, "events");
			return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(JSON.parse) : [];
		},
	};
}

function run(f, scenario, ...extra) {
	const result = spawnSync(process.execPath, [recorder, "--window-id", windowId, "--pid", String(pid), "--output", f.output, ...extra, "--", process.execPath, "-e", scenario], {
		env: f.env, encoding: "utf8", timeout: 20000,
	});
	assert.ifError(result.error);
	return result;
}

const scenario = (exitCode = 0) => `
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FIXTURE_DIR;
fs.writeFileSync(path.join(dir, 'phase'), 'during');
setTimeout(() => {
  fs.writeFileSync(path.join(dir, 'phase'), 'after');
  process.exit(${exitCode});
}, 1600);
`;

function probe(output, minimumSeconds = 1) {
	const result = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,nb_frames,duration", "-of", "json", output], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	const stream = JSON.parse(result.stdout).streams[0];
	assert.equal(stream.codec_name, "h264");
	assert.ok(Number(stream.nb_frames) > 1, JSON.stringify(stream));
	assert.ok(Number(stream.duration) >= minimumSeconds, JSON.stringify(stream));
	return stream;
}

test("records the exact window before, during and after the scenario into a timed, playable video", { timeout: 25000 }, (t) => {
	const f = fixture(t);
	const result = run(f, scenario());
	assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
	probe(f.output);
	const captures = f.events().filter((event) => event.args[0] === "screenshot");
	assert.ok(captures.length >= 3, JSON.stringify(captures));
	for (const { args } of captures) assert.deepEqual(args.slice(0, 3), ["screenshot", "--window-id", windowId]);
	assert.ok(captures.some(({ phase }) => phase === "before"), JSON.stringify(captures));
	assert.ok(captures.some(({ phase }) => phase === "during"), JSON.stringify(captures));
	assert.ok(captures.some(({ phase }) => phase === "after"), JSON.stringify(captures));
	const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", f.output, "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1024 * 1024 });
	assert.equal(decoded.status, 0, decoded.stderr?.toString());
	const pixels = decoded.stdout;
	let red = false;
	let blue = false;
	for (let i = 0; i + 2 < pixels.length; i += 3) {
		red ||= pixels[i] > pixels[i + 2] + 80;
		blue ||= pixels[i + 2] > pixels[i] + 80;
	}
	assert.ok(red && blue, "video must retain both visually distinguishable fixture states");
});

test("refuses a window owned by a different PID before running the scenario", { timeout: 25000 }, (t) => {
	const f = fixture(t, { wrongPid: true });
	const result = run(f, scenario());
	assert.notEqual(result.status, 0);
	assert.equal(existsSync(join(f.dir, "phase")), false);
	assert.equal(existsSync(f.output), false);
	assert.match(`${result.stderr}\n${result.stdout}`, /pid|owner|ownership/i);
});

test("refuses to run without screen recording permission", { timeout: 25000 }, (t) => {
	const f = fixture(t, { denied: true });
	const result = run(f, scenario());
	assert.notEqual(result.status, 0);
	assert.equal(existsSync(join(f.dir, "phase")), false);
	assert.equal(existsSync(f.output), false);
	assert.equal(f.events().some(({ args }) => args[0] === "screenshot"), false);
	assert.match(`${result.stderr}\n${result.stdout}`, /permission|screen.recording/i);
});

test("preserves playable partial evidence and reports a failed scenario", { timeout: 25000 }, (t) => {
	const f = fixture(t);
	const result = run(f, scenario(7));
	assert.equal(result.status, 7, `${result.stderr}\n${result.stdout}`);
	assert.match(`${result.stderr}\n${result.stdout}`, /scenario|exit|7/i);
	assert.equal(readFileSync(join(f.dir, "phase"), "utf8"), "after");
	assert.ok(existsSync(f.output), "partial evidence should remain at the requested path");
	probe(f.output);
});

test("never overwrites an existing recording or starts its scenario", { timeout: 25000 }, (t) => {
	const f = fixture(t);
	const original = Buffer.from("pre-existing evidence");
	writeFileSync(f.output, original);
	const result = run(f, scenario());
	assert.notEqual(result.status, 0);
	assert.deepEqual(readFileSync(f.output), original);
	assert.equal(existsSync(join(f.dir, "phase")), false);
});

test("fails closed when the selected window disappears during the scenario", { timeout: 25000 }, (t) => {
	const f = fixture(t, { disappear: true });
	const result = run(f, scenario());
	assert.notEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
	assert.match(`${result.stderr}\n${result.stdout}`, /window|capture|screenshot/i);
	for (const { args } of f.events().filter((event) => event.args[0] === "screenshot")) {
		assert.deepEqual(args.slice(0, 3), ["screenshot", "--window-id", windowId]);
	}
});

test("refuses a replacement process even if its PID and window ID are reused", { timeout: 25000 }, (t) => {
	const f = fixture(t, { replaceOwner: true });
	const result = run(f, scenario());
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /owner changed/);
	assert.ok(f.events().filter(({ args }) => args[0] === "screenshot").every(({ phase }) => phase === "before"));
	probe(f.output, 0.5);
});
