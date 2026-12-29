import { expect, setSystemTime, spyOn, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import type { Frame } from "puppeteer-core";
import { captureFrameScreenshot } from "../../src/tools/browser/frames";
import { PointerSpace } from "../../src/tools/browser/pointer-space";
import { RecordingController, type RecordingFrameSource } from "../../src/tools/browser/recording";
import { RunOutput } from "../../src/tools/browser/run-output";
import { encodePng } from "../../src/tools/browser/screenshot";
import type { ScreenshotResult } from "../../src/tools/browser/tab-protocol";
import { observeLinuxRecordLocks } from "../fixtures/linux-record-locks";
import { withHeldSqlite } from "../fixtures/with-held-sqlite";

const png = encodePng({ width: 2, height: 2, pixels: new Uint8Array(16).fill(255) });

async function withEncoder(run: (dir: TempDir, source: RecordingFrameSource) => Promise<void>): Promise<void> {
	await using dir = await TempDir.create("@browser-recording-guard-");
	const fixture = await fs.readFile(path.join(import.meta.dir, "../fixtures/browser-recording-ffmpeg.ts"), "utf8");
	await fs.writeFile(dir.join("ffmpeg"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
	await fs.writeFile(dir.join("frame.png"), png);
	const jpeg = await new Bun.Image(png).jpeg({ quality: 80 }).bytes();
	const source: RecordingFrameSource = {
		viewport: async () => ({ width: 2, height: 2 }),
		start: async () => {},
		stop: async () => {},
		captureFrame: async () => jpeg,
		installCursor: async () => {},
		removeCursor: async () => {},
	};
	const originalPath = process.env.PATH;
	process.env.PATH = originalPath ? `${dir.path()}${path.delimiter}${originalPath}` : dir.path();
	try {
		await run(dir, source);
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
	}
}

for (const extension of ["webm", "mp4"] as const) {
	test.skipIf(process.platform !== "linux")(
		`recordStop preserves a peer-held SQLite video destination (${extension})`,
		async () => {
			await withEncoder(async (dir, source) => {
				const video = dir.join(`live.${extension}`);
				const recorder = new RecordingController();
				await recorder.start(source, video, dir.path());
				await withHeldSqlite(video, async () => {
					await expect(recorder.stop()).rejects.toMatchObject({
						name: "BrowserRecordingError",
						code: "EBUSY",
						path: video,
					});
				});
				expect(recorder.status().active).toBe(false);
			});
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"recordStop preserves a peer-held SQLite contact sheet destination",
	async () => {
		await withEncoder(async (dir, source) => {
			const video = dir.join("video.webm");
			const contact = `${video}.contact.png`;
			await fs.writeFile(video, "previous video");
			const recorder = new RecordingController();
			await recorder.start(source, video, dir.path(), { contactSheet: true });
			await withHeldSqlite(contact, async () => {
				await expect(recorder.stop()).rejects.toMatchObject({
					name: "BrowserRecordingError",
					code: "EBUSY",
					path: contact,
				});
			});
			expect(await fs.readFile(video, "utf8")).toBe("previous video");
		});
	},
);

test.skipIf(process.platform === "win32")(
	"recordStop replaces ordinary video and contact sheet destinations",
	async () => {
		await withEncoder(async (dir, source) => {
			const video = dir.join("video.webm");
			const contact = `${video}.contact.png`;
			await fs.writeFile(video, "previous video");
			await fs.writeFile(contact, "previous contact sheet");
			const recorder = new RecordingController();
			await recorder.start(source, video, dir.path(), { contactSheet: true });
			const result = await recorder.stop();
			expect(result).toMatchObject({ path: video, contactSheet: contact, bytes: "encoded libvpx-vp9".length });
			expect(await fs.readFile(video, "utf8")).toBe("encoded libvpx-vp9");
			expect(await fs.readFile(contact, "base64")).toBe(png.toBase64());
		});
	},
);

test.skipIf(process.platform === "win32")(
	"recordStop preserves the old video when the contact path is a directory",
	async () => {
		await withEncoder(async (dir, source) => {
			const video = dir.join("video.webm");
			const contact = `${video}.contact.png`;
			await fs.writeFile(video, "previous video");
			const before = await fs.stat(video);
			await fs.mkdir(contact);
			const recorder = new RecordingController();
			await recorder.start(source, video, dir.path(), { contactSheet: true });
			await expect(recorder.stop()).rejects.toMatchObject({ name: "BrowserRecordingError" });
			expect(await fs.readFile(video, "utf8")).toBe("previous video");
			expect((await fs.stat(video)).ino).toBe(before.ino);
			expect((await fs.stat(contact)).isDirectory()).toBe(true);
		});
	},
);

test.skipIf(process.platform === "win32")(
	"recordStop restores the previous video if the final contact rename fails",
	async () => {
		await withEncoder(async (dir, source) => {
			const video = dir.join("video.webm");
			const contact = `${video}.contact.png`;
			await fs.writeFile(video, "previous video");
			await fs.writeFile(contact, "previous sheet");
			const before = await fs.stat(video);
			const rename = fsSync.renameSync;
			let attempted = false;
			using _failPublish = spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
				if (to === contact && path.basename(String(from)) === "contact.png") {
					attempted = true;
					throw Object.assign(new Error("contact rename failed"), { code: "EIO" });
				}
				rename(from, to);
			});
			const recorder = new RecordingController();
			await recorder.start(source, video, dir.path(), { contactSheet: true });
			await expect(recorder.stop()).rejects.toMatchObject({
				name: "BrowserRecordingError",
				cause: { code: "EIO" },
			});
			expect(attempted).toBe(true);
			expect(await fs.readFile(video, "utf8")).toBe("previous video");
			expect((await fs.stat(video)).ino).toBe(before.ino);
			expect(await fs.readFile(contact, "utf8")).toBe("previous sheet");
		});
	},
);

test.skipIf(process.platform !== "linux")(
	"recordStop reports a lock that prevents rollback after publishing the video",
	async () => {
		await withEncoder(async (dir, source) => {
			const video = dir.join("video.webm");
			const contact = `${video}.contact.png`;
			const ready = dir.join("peer-ready");
			await fs.writeFile(video, "previous video");
			await fs.writeFile(contact, "previous sheet");
			const before = await fs.stat(video);
			const state: { peer?: Bun.Subprocess<"pipe", "inherit", "inherit"> } = {};
			const rename = fsSync.renameSync;
			using _failContact = spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
				if (to !== contact || path.basename(String(from)) !== "contact.png") {
					rename(from, to);
					return;
				}
				const peer = Bun.spawn(
					[
						"python3",
						"-c",
						`
import fcntl, pathlib, sys
with open(sys.argv[1], 'r+b') as video:
    fcntl.lockf(video, fcntl.LOCK_EX)
    pathlib.Path(sys.argv[2]).touch()
    sys.stdin.read()
`,
						video,
						ready,
					],
					{ stdin: "pipe", stdout: "inherit", stderr: "inherit" },
				);
				state.peer = peer;
				// Publication is synchronous. Wait until the separate process owns
				// the lock before letting the contact rename fail.
				const deadline = performance.now() + 5000;
				while (!fsSync.existsSync(ready) && performance.now() < deadline) Bun.sleepSync(5);
				expect(fsSync.existsSync(ready)).toBe(true);
				throw Object.assign(new Error("contact rename failed"), { code: "EIO" });
			});
			try {
				const recorder = new RecordingController();
				await recorder.start(source, video, dir.path(), { contactSheet: true });
				await expect(recorder.stop()).rejects.toMatchObject({
					name: "BrowserRecordingError",
					code: "EBUSY",
					path: video,
					cause: { code: "EIO" },
				});
				expect(await fs.readFile(video, "utf8")).toBe("encoded libvpx-vp9");
				expect((await observeLinuxRecordLocks(video)).some(lock => lock.ownerPid === state.peer?.pid)).toBe(true);
				const backups = (await fs.readdir(dir.path())).filter(name => name.startsWith(".omp-recording-backup-"));
				expect(backups).toHaveLength(1);
				const backup = dir.join(backups[0], "video");
				expect(await fs.readFile(backup, "utf8")).toBe("previous video");
				expect((await fs.stat(backup)).ino).toBe(before.ino);
				expect(await fs.readFile(contact, "utf8")).toBe("previous sheet");
			} finally {
				if (state.peer) {
					state.peer.stdin.end();
					await state.peer.exited;
				}
			}
		});
	},
);

test.skipIf(process.platform === "win32")(
	"recordStop leaves existing destinations untouched when encoding fails after writing bytes",
	async () => {
		await withEncoder(async (dir, source) => {
			const video = dir.join("video.webm");
			const contact = `${video}.contact.png`;
			await fs.writeFile(video, "previous video");
			await fs.writeFile(contact, "previous contact sheet");
			await fs.writeFile(dir.join("fail-encode"), "");
			const recorder = new RecordingController();
			await recorder.start(source, video, dir.path());
			await expect(recorder.stop()).rejects.toThrow("fixture encoder failed after writing bytes");
			expect(await fs.readFile(video, "utf8")).toBe("previous video");
			expect(await fs.readFile(contact, "utf8")).toBe("previous contact sheet");
			expect((await fs.readdir(dir.path())).sort()).toEqual([
				"fail-encode",
				"ffmpeg",
				"frame.png",
				"video.webm",
				"video.webm.contact.png",
			]);
		});
	},
);

test.skipIf(process.platform !== "linux")(
	"frame.screenshot preserves a peer-held SQLite screenshot destination",
	async () => {
		await using dir = await TempDir.create("@browser-frame-guard-");
		const frame = {
			$: async () => ({ evaluate: async () => undefined, screenshot: async () => png, dispose: async () => {} }),
			page: () => ({
				viewport: () => ({ width: 2, height: 2, deviceScaleFactor: 1 }),
				createCDPSession: async () => ({ send: async () => ({}), detach: async () => {} }),
			}),
		} as unknown as Frame;
		const output = new RunOutput();
		const screenshots: ScreenshotResult[] = [];
		const capture = () =>
			captureFrameScreenshot(frame, "body", new AbortController().signal, selector => selector, {
				session: { cwd: dir.path(), browserScreenshotDir: dir.path() },
				output,
				screenshots,
				pointer: new PointerSpace(),
			});
		const dest = dir.join("frame-screenshot-1970-01-01T00-00-00-000.png");
		setSystemTime(new Date(0));
		try {
			await withHeldSqlite(dest, async () => {
				await expect(capture()).rejects.toMatchObject({ code: "EBUSY", path: dest });
			});
			expect(screenshots).toEqual([]);
			expect(output.finish()).toEqual([]);
			await fs.writeFile(dest, "previous screenshot");
			expect(await capture()).toBe(dest);
			expect(await fs.readFile(dest, "base64")).toBe(png.toBase64());
			expect(screenshots).toHaveLength(1);
		} finally {
			setSystemTime();
		}
	},
);
