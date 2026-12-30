/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
<<<<<<< HEAD
import { decodeSixelToPng, rasterizeSvg } from "@oh-my-pi/pi-natives";
import { signal } from "@oh-my-pi/pi-tui";
||||||| 571236a1085b
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { signal } from "@oh-my-pi/pi-tui";
=======
import { decodeSixelToPng } from "@oh-my-pi/pi-natives";
import { EXIT_FLUSH_MAX_ROWS, settle, signal } from "@oh-my-pi/pi-tui";
>>>>>>> 899836acd5f0
import { emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { DEFAULT_IMAGE_BUDGET } from "@oh-my-pi/pi-tui/driver/images/store";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { registerBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { KittyTerminal } from "kitty-vt-wasm";
import { memoryHost } from "../helpers/ttui1";
import { PNG_1PX } from "../helpers/Utui1";

const palette = "#1;2;100;0;0#2;2;0;0;100";
/** One fully opaque red/blue stripe per six-pixel band. */
function stripes(colors: number[]): string {
	return `\x1bP9;1;0q"1;1;72;${6 * colors.length}${palette}${colors.map(n => `#${n}!72~$-`).join("")}\x1b\\`;
}
const png = (sequence: string): Uint8Array => decodeSixelToPng(Buffer.from(sequence));
const blue = Array<number>(6).fill(2);
const pixels = png(stripes([...Array<number>(6).fill(1), ...blue]));
const shell = "old shell output\r\npartial> ";

async function session(protocol: "kitty" | "sixel" | "iterm", exitTranscript = true, placeholders = false) {
	const vt = KittyTerminal.createSync({ columns: 16, rows: 6, scrollback: 100 });
	vt.write(shell);
	const tail = signal<readonly string[]>([]);
	const sheet = signal(false);
	const repeat = signal(false);
	const blob = registerBlob(pixels, "image/png");
	const {
		term: terminal,
		host,
		...hosted
	} = await memoryHost(
		() => ({
			main: [
				<image w={72} h={72} alt="stripes" blob={blob} />,
				() => (repeat() ? <image w={72} h={72} alt="stripes again" blob={blob} /> : undefined),
				<rows lines={tail} />,
			],
			dock: <rows lines={["> draft"]} />,
			layer: () => (sheet() ? <overlay anchor="top" size={placeholders ? "sm" : "md"} head="sheet" /> : undefined),
		}),
		{
			terminal: {
				columns: vt.columns,
				rows: vt.rows,
				env: { PI_FORCE_IMAGE_PROTOCOL: protocol, PI_KITTY_PLACEHOLDERS: placeholders ? "1" : "0" },
				onWrite: data => vt.write(data),
				cursor: () => vt.cursor,
			},
			host: {
				screen: () => "fullscreen",
				exitTranscript: () => exitTranscript,
				separator: () => 0,
				frameInterval: 0,
			},
		},
	);
	/** Applies `change`, renders a frame and returns the bytes it wrote. */
	const next = async (change: () => void = () => {}) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = host.onFrame(() => {
			off();
			resolve();
		});
		const before = terminal.output.length;
		change();
		host.requestFrame();
		await promise;
		return terminal.output.slice(before).join("");
	};
	/** The bytes `host.stop()` writes. */
	const stop = async () => {
		const before = terminal.output.length;
		for (const node of hosted.surface.main()) settle(node);
		await host.stop();
		return terminal.output.slice(before).join("");
	};
	return {
		host,
		terminal,
		vt,
		next,
		hostedSurface: hosted.surface,
		stop,
		tail,
		sheet,
		repeat,
		resize(columns: number, rows: number) {
			vt.resize(columns, rows);
			terminal.resize(columns, rows);
		},
		async [Symbol.asyncDispose]() {
			try {
				await hosted[Symbol.asyncDispose]();
			} finally {
				releaseBlob(blob);
				vt.dispose();
			}
		},
	};
}

const ALT_ENTER = "\x1b[?1049h";
const ALT_LEAVE = "\x1b[?1049l";
const UPLOAD = "\x1b_Ga=t,";
const PLACE = "\x1b_Ga=p,";

function expectUploadAfterSwitch(bytes: string, change: string): void {
	const switched = bytes.indexOf(change);
	const upload = bytes.indexOf(UPLOAD);
	expect(switched).toBeGreaterThanOrEqual(0);
	expect(upload).toBeGreaterThan(switched);
	expect(bytes.indexOf(PLACE)).toBeGreaterThan(upload);
}

/** Rows of one-row placements `cols` cells wide. */
const bands = (cols: number, rows: number[]): number[][] => rows.map(row => [row, cols, 1]);

it("shows every copy of a Kitty image on the inline screen, and none where one was moved or removed", async () => {
	using vt = KittyTerminal.createSync({ columns: 110, rows: 60, scrollback: 100 });
	const svg = '<svg width="600" height="216"><rect width="600" height="216" fill="red"/></svg>';
	const blob = registerBlob(await rasterizeSvg(new TextEncoder().encode(svg), 600, 216), "image/png");
	try {
		const parts = signal(["first", "PICTURE"]);
		await using s = await memoryHost(
			() => ({
				main: () =>
					parts().map(part =>
						part === "PICTURE" ? <image w={600} h={216} blob={blob} /> : <rows lines={[part]} />,
					),
				dock: <rows lines={["> draft"]} />,
			}),
			{
				terminal: {
					columns: vt.columns,
					rows: vt.rows,
					env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "0" },
					onWrite: data => vt.write(data),
					cursor: () => vt.cursor,
				},
				host: { screen: () => "inline", separator: () => 0, frameInterval: 0 },
			},
		);
		const show = async (next: string[]): Promise<number[]> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = s.host.onFrame(() => {
				off();
				resolve();
			});
			parts.set(next);
			s.host.requestFrame();
			await promise;
			// Kitty replaces the previous placement with the same (image ID, placement ID).
			const visible = new Map(vt.graphicsPlacements().map(p => [`${p.imageId}:${p.placementId}`, p.row]));
			return [...visible.values()].sort((a, b) => a - b);
		};
		const picture = (top: number): number[] => Array.from({ length: 12 }, (_, row) => top + row);
		expect(await show(["first", "PICTURE", "second", "PICTURE"])).toEqual([...picture(1), ...picture(14)]);
		expect(await show(["first", "more", "PICTURE", "second", "PICTURE"])).toEqual([...picture(2), ...picture(15)]);
		expect(await show(["first", "more", "PICTURE", "second"])).toEqual(picture(2));
		expect(await show(["first"])).toEqual([]);
	} finally {
		releaseBlob(blob);
	}
});

describe("fullscreen image frames on a real terminal grid", () => {
	it("uploads Kitty images into the destination buffer and retires only hidden bands when scrolling, resizing or opening a sheet", async () => {
		await using s = await session("kitty");
		const placed = (): number[][] => {
			// The wasm host records every parsed placement command. On a terminal the last placement
			// of an (image ID, placement ID) pair replaces the previous one, rather than duplicating it.
			const visible = new Map<string, number[]>();
			for (const p of s.vt.graphicsPlacements())
				visible.set(`${p.imageId}:${p.placementId}`, [p.row, p.numCols, p.numRows]);
			return [...visible.values()].sort((a, b) => a[0]! - b[0]!);
		};
		expectUploadAfterSwitch(s.terminal.output.join(""), ALT_ENTER);
		expect(placed()).toEqual(bands(8, [0, 1, 2, 3]));
		await s.next(() => s.sheet.set(true));
		expect(s.vt.line(0)).toContain("sheet");
		expect(placed()).toEqual(bands(8, [2, 3]));
		expect(await s.next(() => s.sheet.set(false))).not.toContain(UPLOAD);
		expect(placed()).toHaveLength(4);
		await s.next(() => s.repeat.set(true));
		// The final band of the first copy and the whole second copy share the same blob.
		expect(placed()).toEqual(bands(8, [0, 1, 2, 3, 4]));
		await s.next(() => s.repeat.set(false));
		const scrolled = await s.next(() => s.tail.set(["one", "two", "three"]));
		expect(scrolled).toContain(",y=36,");
		expect(scrolled).not.toContain(UPLOAD);
		expect(placed()).toEqual(bands(8, [0, 1]));
		await s.next(() => s.tail.set(["a", "b", "c", "d", "e"]));
		expect(placed()).toEqual([]);
		await s.next(() => s.tail.set([]));
		await s.next(() => s.resize(5, 6));
		expect(placed()).toEqual(bands(4, [0, 1]));
		expectUploadAfterSwitch(await s.stop(), ALT_LEAVE);
		expect(s.vt.isMainScreen).toBe(true);
	});

	it("keeps Kitty placeholder image and placement IDs on either side of a sheet", async () => {
		await using s = await session("kitty", true, true);
		await s.next(() => s.resize(10, 6));
		const right = s.vt.cell(7, 0);
		const left = s.vt.cell(0, 0);
		expect(right?.ch).toBe("\u{10EEEE}");
		expect(right?.fg).not.toBeNull();
		expect(right?.decorationFg).not.toBeNull();
		await s.next(() => s.sheet.set(true));
		expect(s.vt.cell(3, 0)?.ch).not.toBe(right?.ch);
		expect(s.vt.cell(7, 0)).toEqual(right);
		expect(s.vt.cell(0, 0)).toEqual(left);
	});

	it("draws just the visible SIXEL source pixels above the dock and restores the full raster after uncovering it", async () => {
		await using s = await session("sixel");
		const raster = (bytes: string) => /\x1bP[\d;]*q[\s\S]*?\x1b\\/.exec(bytes)?.[0];
		await s.host.driver.images.whenEncoded();
		await s.next();
		const cut = await s.next(() => s.tail.set(["one", "two", "three"]));
		expect(png(raster(cut)!)).toEqual(png(stripes(blue)));
		expect(s.vt.line(5)).toContain("> draft");
		// A non-six-pixel-aligned cell requires combining two source bands without moving the color boundary.
		const offset = await s.next(() => {
			s.terminal.feed("\x1b[6;17;9t");
			s.tail.set(["end"]);
		});
		const expected = `\x1bP9;1;0q"1;1;72;54${palette}${"#1!72~$-".repeat(3)}#1!72@$#2!72}$-${"#2!72~$-".repeat(5)}\x1b\\`;
		expect(png(raster(offset)!)).toEqual(png(expected));
		// A shorter viewport at the document head clips the last band. The original last-row drawing is outside
		// the window altogether; the top 66 pixels must still be drawn, ending before the dock.
		const top = await s.next(() => {
			s.resize(16, 5);
			s.host.scroll("start");
		});
		expect(png(raster(top)!)).toEqual(png(stripes([...Array<number>(6).fill(1), ...Array<number>(5).fill(2)])));
		await s.next(() => {
			s.resize(16, 6);
			s.tail.set([]);
		});
		expect(raster(await s.next(() => s.sheet.set(true)))).toBeUndefined();
		expect(s.vt.line(0)).toContain("sheet");
		expect(png(raster(await s.next(() => s.sheet.set(false)))!)).toEqual(pixels);
	});

	it("withholds an indivisible iTerm File while clipped or covered and emits it again when its cells are free", async () => {
		await using s = await session("iterm");
		const file = "\x1b]1337;File=inline=1;width=8;height=4:";
		expect(s.terminal.output.join("")).toContain(file);
		expect(await s.next(() => s.tail.set(["one", "two", "three"]))).not.toContain(file);
		expect(s.vt.line(2)).toContain("one");
		expect(await s.next(() => s.tail.set([]))).toContain(file);
		expect(await s.next(() => s.sheet.set(true))).not.toContain(file);
		expect(s.vt.line(0)).toContain("sheet");
		expect(await s.next(() => s.sheet.set(false))).toContain(file);
		const exit = await s.stop();
		expect(exit.indexOf(file)).toBeGreaterThan(exit.indexOf(ALT_LEAVE));
		expect(s.vt.dump({ history: true })).toContain("partial>");
	});
});

describe("fullscreen handoff on a real terminal grid", () => {
	it("suspends onto the original shell cursor, then reuploads in the fresh alternate buffer and can quit without dumping", async () => {
		await using s = await session("kitty", false);
		s.host.setMouse("drag");
		const mark = s.terminal.output.length;
		await s.host.suspend(async () => {
			expect(s.vt.isMainScreen).toBe(true);
			expect(s.vt.cursor).toMatchObject({ x: 9, y: 1, visible: true });
			expect(s.vt.mode(1002)).toBe(0);
		});
		expect(s.vt.isMainScreen).toBe(false);
		expectUploadAfterSwitch(s.terminal.output.slice(mark).join(""), ALT_ENTER);
		expect(s.vt.mode(1002)).toBe(1);
		await s.host.stop();
		s.vt.write("continued");
		expect(s.vt.line(1).trimEnd()).toBe("partial> continu");
		expect(s.vt.dump({ history: true })).not.toContain("draft");
	});

	it.each(["stop", "crash"] as const)(
		"leaves the normal screen untouched when no transcript is eligible at %s",
		async exit => {
			await using s = await session("kitty");
			s.host.setMouse("drag");
			const mark = s.terminal.output.length;
			if (exit === "stop") await s.host.stop();
			else emergencyTerminalRestore();
			expect(s.vt.isMainScreen).toBe(true);
			expect(s.vt.cursor).toMatchObject({ x: 9, y: 1, visible: true });
			expect([s.vt.mode(7), s.vt.mode(1002), s.vt.mode(2004)]).toEqual([1, 0, 0]);
			expect(s.terminal.output.slice(mark).join("")).not.toContain("draft");
			expect(s.vt.dump({ history: true })).not.toContain("draft");
			expect(s.vt.line(0).trimEnd()).toBe("old shell output");
			s.vt.write("continued");
			expect(s.vt.line(1).trimEnd()).toBe("partial> continu");
		},
	);

	it.each([false, true])(
		"restores terminal modes synchronously on a crash (exit transcript=%s)",
		async exitTranscript => {
			await using s = await session("kitty", exitTranscript);
			s.host.setMouse("drag");
			expect([s.vt.isMainScreen, s.vt.mode(1002)]).toEqual([false, 1]);
			for (const node of s.hostedSurface.main()) settle(node);
			emergencyTerminalRestore();
			expect(s.vt.isMainScreen).toBe(true);
			if (!exitTranscript) expect(s.vt.cursor).toMatchObject({ x: 9, y: 1, visible: true });
			else expect(s.vt.cursor.visible).toBe(true);
			expect([s.vt.mode(7), s.vt.mode(1002), s.vt.mode(2004)]).toEqual([1, 0, 0]);
			if (exitTranscript) expect(s.vt.dump({ history: true })).toContain("draft");
			else expect(s.vt.dump({ history: true })).not.toContain("draft");
			expect(s.vt.dump({ history: true })).toContain("old shell output");
			if (!exitTranscript) expect(s.vt.line(0).trimEnd()).toBe("old shell output");
		},
	);
});

/** A real host/writer with one-cell images, optionally pressure-retired before exit. */
async function imageExit(blocks: readonly { key: string; height?: number }[], maxRows?: number, live = false) {
	const vt = KittyTerminal.createSync({ columns: 40, rows: live ? 40 : 10, scrollback: 10_000 });
	const paints = new Map<string, number>();
	defineRolePainter("rows", "test.exit-image", (node, cx) => {
		const key = node.key()!;
		paints.set(key, (paints.get(key) ?? 0) + 1);
		const cell = cx.images!.cell();
		const props = node.props() as { lines: readonly string[] }; // This role is used only by the rows fixture below.
		const height = Number(props.lines[0]);
		return {
			rows: cx.images!.rows(
				{ key, data: PNG_1PX, mime: "image/png", widthPx: cell.w, heightPx: height * cell.h },
				{ fallback: `[${key}]` },
			).rows,
		};
	});
	try {
		await using s = await memoryHost(
			() => ({
				main: blocks.map(block => (
					<rows
						key={block.key}
						role={block.height === undefined ? undefined : "test.exit-image"}
						lines={[block.height === undefined ? block.key : String(block.height)]}
					/>
				)),
				dock: <rows lines={["editor"]} />,
				layer: live ? undefined : (
					<overlay size="full">
						<rows lines={["overlay"]} />
					</overlay>
				),
			}),
			{
				terminal: {
					columns: vt.columns,
					rows: vt.rows,
					env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "1" },
					onWrite: data => vt.write(data),
					cursor: () => vt.cursor,
				},
				host: { exitFlush: () => ({ maxRows }) },
			},
		);
		expect(s.host.driver.images.budget).toBe(DEFAULT_IMAGE_BUDGET);
		const written: string[] = [];
		s.host.onFrame(frame => written.push(...frame.history));
		for (const node of s.surface.main()) settle(node);
		if (live) {
			const retired = Promise.withResolvers<void>();
			const off = s.host.onFrame(frame => {
				if (frame.history.length > 0) retired.resolve();
			});
			s.host.requestFrame();
			await retired.promise;
			off();
		}
		const exitAt = s.term.output.length;
		if (live) s.host.replayHistory();
		await s.host.stop();
		expect(s.surface.main().every(node => s.host.retired(node))).toBe(true);
		return {
			rows: written.map(row => Bun.stripANSI(row).trimEnd()),
			dump: vt.dump({ history: true }),
			bytes: s.term.output.join(""),
			exitBytes: s.term.output.slice(exitAt).join(""),
			paints,
		};
	} finally {
		vt.dispose();
	}
}

describe("capped image exits through the real writer", () => {
	it("writes the newest Unicode-placeholder suffix through the default image-budget retry", async () => {
		const isImage = (i: number) => i === 0 || (i >= EXIT_FLUSH_MAX_ROWS - 50 && i % 5 === 0);
		const blocks = Array.from({ length: EXIT_FLUSH_MAX_ROWS }, (_, i) => ({
			key: isImage(i) ? `image-${i}` : `row-${i}`,
			...(isImage(i) ? { height: 1 } : {}),
		}));
		const capped = await imageExit(blocks, EXIT_FLUSH_MAX_ROWS);
		const full = await imageExit(blocks);
		const semantic = (rows: readonly string[]) =>
			rows.map(row => (row.includes(KITTY_PLACEHOLDER) || row.startsWith("[image-") ? "image" : row));
		expect(capped.rows).toHaveLength(EXIT_FLUSH_MAX_ROWS - 1);
		expect(semantic(capped.rows)).toEqual(semantic(full.rows.slice(-capped.rows.length)));
		expect(semantic(capped.rows.filter((_, i) => i % 2 === 0))).toEqual(
			blocks.slice(EXIT_FLUSH_MAX_ROWS / 2).map(block => (block.height === undefined ? block.key : "image")),
		);
		expect(capped.rows.filter((_, i) => i % 2 === 1).every(row => row === "")).toBe(true);
		expect(capped.bytes).toContain(KITTY_PLACEHOLDER);
		const text = blocks
			.slice(EXIT_FLUSH_MAX_ROWS / 2)
			.filter(block => block.height === undefined)
			.map(block => block.key);
		expect(
			capped.dump
				.split("\n")
				.map(row => row.trimEnd())
				.filter(row => row.startsWith("row-")),
		).toEqual(text);
		expect(capped.paints.get(blocks.findLast(block => block.height !== undefined)!.key)).toBeGreaterThan(1);
	});

	it("keeps eight retained images graphical when the first rejected older block contains an image", async () => {
		const result = await imageExit(
			[{ key: "head" }, ...Array.from({ length: 9 }, (_, i) => ({ key: `image-${i}`, height: i === 0 ? 2 : 1 }))],
			16,
		);
		expect(result.rows).toHaveLength(15);
		expect(result.rows.filter((_, i) => i % 2 === 0).every(row => row.includes(KITTY_PLACEHOLDER))).toBe(true);
		expect(result.rows.some(row => row.includes("[image-"))).toBe(false);
		expect(result.paints.has("image-0")).toBe(true);
		expect(result.paints.get("image-1")).toBeGreaterThan(1);
	});

	it("does not delete a committed placeholder image when an exit cancels a queued clear", async () => {
		const result = await imageExit(
			[{ key: "image-0", height: 1 }, ...Array.from({ length: 45 }, (_, i) => ({ key: `row-${i}` }))],
			3,
			true,
		);
		expect(result.rows.filter(row => row.includes(KITTY_PLACEHOLDER))).toHaveLength(1);
		expect(result.dump).toContain("row-0");
		expect(result.exitBytes).not.toContain("\x1b[3J");
		expect(result.exitBytes).not.toContain("\x1b_Ga=d,");
	});

	it.each([undefined, 16])(
		"keeps pressure-retired older images as text and newest stop-time images graphical (cap=%s)",
		async maxRows => {
			const result = await imageExit(
				[
					{ key: "head" },
					...Array.from({ length: 12 }, (_, i) => [
						{ key: `label-${i}` },
						{ key: `image-${i}`, height: 1 },
					]).flat(),
				],
				maxRows,
				true,
			);
			const written = result.rows.flatMap((row, i) => {
				const label = /^label-(\d+)$/.exec(row);
				if (!label) return [];
				const image = result.rows[i + 2] ?? "";
				const state = image.includes(KITTY_PLACEHOLDER) ? "live" : image.includes("[image-") ? "text" : "missing";
				return [`${label[1]}:${state}`];
			});
			const images = (from: number, to: number, state: string) =>
				Array.from({ length: to - from }, (_, i) => `${from + i}:${state}`);
			expect(written).toEqual(
				maxRows === undefined
					? [...images(0, 4, "text"), ...images(4, 12, "live")]
					: [...images(0, 2, "text"), ...images(8, 12, "live")],
			);
		},
	);
});
