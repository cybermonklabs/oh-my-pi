import { expect, setSystemTime, test } from "bun:test";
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
				let refusal: unknown;
				await withHeldSqlite(video, async () => {
					refusal = await recorder.stop().catch((error: unknown) => error);
				});
				expect(refusal).toBeInstanceOf(Error);
				expect((refusal as Error).message).toContain(`'${video}' is held open by a SQLite connection`);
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
			let refusal: unknown;
			await withHeldSqlite(contact, async () => {
				refusal = await recorder.stop().catch((error: unknown) => error);
			});
			expect(refusal).toBeInstanceOf(Error);
			expect((refusal as Error).message).toContain(`'${contact}' is held open by a SQLite connection`);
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
			captureFrameScreenshot(
				frame,
				"body",
				new AbortController().signal,
				selector => selector,
				{
					session: { cwd: dir.path(), browserScreenshotDir: dir.path() },
					output,
					screenshots,
					pointer: new PointerSpace(),
				},
			);
		const dest = dir.join("frame-screenshot-1970-01-01T00-00-00-000.png");
		setSystemTime(new Date(0));
		try {
			let refusal: unknown;
			await withHeldSqlite(dest, async () => {
				refusal = await capture().catch((error: unknown) => error);
			});
			expect(refusal).toBeInstanceOf(Error);
			expect((refusal as Error).message).toContain(`'${dest}' is held open by a SQLite connection`);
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
