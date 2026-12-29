import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { getBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { styledSpans } from "@oh-my-pi/pi-tui/text/styled-spans";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { __saveDirsForTests, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { BlobStore } from "../../src/session/blob-store";
import "../../src/ui/styles/tools/bash";
import "../../src/ui/styles/tools/block";
import "../../src/ui/styles/tools/eval";
import { bashPresenter } from "../../src/ui/tools/bash";
import { evalPresenter } from "../../src/ui/tools/eval";
import { setImageBlobWriter } from "../../src/ui/transcript/image-links";
import { FILE_IMAGE_PREVIEW_LIMIT } from "../../src/ui/transcript/messages/image";
import { imagePlaceholder, ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { KITTY } from "./transcript/figures/harness";

/** JPEG whose SOF0 sits after a 64-byte APP1 segment, past any short header prefix. */
function jpeg(width: number, height: number): string {
	const app1 = [0xff, 0xe1, 0x00, 66, ...Array.from({ length: 64 }, () => 0)];
	const sof0 = [0xff, 0xc0, 0x00, 11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0];
	return Buffer.from([0xff, 0xd8, ...app1, ...sof0, 0xff, 0xd9]).toString("base64");
}

/** Extended (VP8X) WebP header. */
function webp(width: number, height: number): string {
	const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
	const chunk = [...Buffer.from("VP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)];
	const body = [...Buffer.from("WEBP"), ...chunk];
	return Buffer.from([...Buffer.from("RIFF"), body.length, 0, 0, 0, ...body]).toString("base64");
}

test.each([
	["jpeg", jpeg, 1280, 720],
	["webp", webp, 1000, 677],
])("reports pixel size for %s image placeholders", (format, encode, width, height) => {
	const mimeType = `image/${format}`;
	expect(imagePlaceholder({ data: encode(width, height), mimeType })).toBe(
		`[Image: [${mimeType}] ${width}x${height}]`,
	);
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

test("materializes inline image bytes only when graphics fall back to a linked placeholder", async () => {
	using temp = TempDir.createSync("@tool-inline-image-");
	using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
	setAgentDir(temp.path());
	const store = new BlobStore(getBlobsDir());
	const bytes = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from(`inline image fallback ${temp.path()}`)]);
	const hash = new Bun.SHA256().update(bytes).digest("hex");
	const materialized: string[] = [];
	using _writer = {
		[Symbol.dispose]: setImageBlobWriter((data, options) => {
			const result = store.putSync(data, options);
			materialized.push(result.displayPath);
			return result;
		}),
	};
	let dispose = () => {};
	try {
		const node = createRoot(stop => {
			dispose = stop;
			const call = new ToolCall({
				id: "inline-image",
				name: "bash",
				args: { command: "print-inline-image" },
				presenter: bashPresenter,
				shellVisualization: false,
			});
			call.setExpanded(true);
			call.updateResult(
				{ content: [{ type: "image", mimeType: "image/png", data: bytes.toString("base64") }] },
				false,
			);
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a tool block");
			return node;
		});
		const capabilities = { ...KITTY, images: "iterm" as const };
		const images = driverImages(
			new TerminalImages({ capabilities: () => capabilities, placeholders: () => false }),
			() => capabilities,
		);
		const drawn = paintNode(staticEnvironment(currentTheme(), { images, hyperlinks: true }), node, 160).rows;
		expect(drawn.filter(row => row.includes("File=inline=1;"))).toHaveLength(1);
		expect(materialized).toEqual([]);
		expect(await Bun.file(path.join(store.dir, hash)).exists()).toBe(false);

		const fallbackCapabilities = { ...capabilities, images: null };
		const fallback = driverImages(
			new TerminalImages({ capabilities: () => fallbackCapabilities }),
			() => fallbackCapabilities,
		);
		const rows = paintNode(staticEnvironment(currentTheme(), { images: fallback, hyperlinks: true }), node, 12).rows;
		const placeholders = rows.filter(row => Bun.stripANSI(row).includes("[Image:"));
		expect(placeholders).toHaveLength(1);
		expect(Bun.stripANSI(placeholders[0]!)).not.toContain("[Image: [image/png] 1x1]");
		const links = placeholders.flatMap(row => styledSpans(row).filter(span => span.href));
		expect(links.length).toBeGreaterThan(0);
		const target = path.join(store.dir, `${hash}.png`);
		for (const span of links) expect(decodeURIComponent(new URL(span.href!).pathname)).toBe(target);
		expect(materialized).toEqual([target]);
		expect(await fs.readFile(target)).toEqual(bytes);
	} finally {
		dispose();
		releaseBlob(hash);
	}
});

// Checking continuation rows catches wrong targets and leaked links beyond a wrapped label's first row.
function expectImageTargets(rows: readonly string[], hashes: readonly (string | undefined)[]): void {
	const occurrences: string[][] = [];
	for (const row of rows) {
		if (Bun.stripANSI(row).includes("[Image:")) occurrences.push([]);
		occurrences.at(-1)?.push(row);
	}
	expect(occurrences).toHaveLength(hashes.length);
	occurrences.forEach((occurrence, index) => {
		const links = occurrence.flatMap(row => styledSpans(row).filter(span => span.href));
		const hash = hashes[index];
		if (hash === undefined) expect(links).toEqual([]);
		else {
			expect(links.length).toBeGreaterThan(0);
			for (const span of links)
				expect(decodeURIComponent(new URL(span.href!).pathname)).toBe(path.join(getBlobsDir(), hash));
		}
	});
}

for (const mode of ["bash", "eval output", "eval cells"] as const) {
	test.each(["preview first", "file first"] as const)(
		`${mode} keeps a same-MIME file-only placeholder linked to its own file (%s)`,
		async order => {
			using temp = TempDir.createSync("@tool-mixed-images-");
			using _dirs = { [Symbol.dispose]: __saveDirsForTests() };
			setAgentDir(temp.path());
			const store = new BlobStore(getBlobsDir());
			const small = await store.put(
				Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from(`preview ${mode} ${order}`)]),
			);
			const largePath = temp.join("oversized.png");
			const large = await fs.open(largePath, "w");
			try {
				await large.write(Buffer.from(PNG, "base64"));
				await large.truncate(FILE_IMAGE_PREVIEW_LIMIT + 1);
			} finally {
				await large.close();
			}
			const digest = new Bun.SHA256();
			for await (const chunk of Bun.file(largePath).stream()) digest.update(chunk);
			const largeHash = digest.digest("hex");
			await fs.rename(largePath, path.join(getBlobsDir(), largeHash));
			const preview = { type: "image", mimeType: "image/png", data: small.ref };
			const fileOnly = { type: "image", mimeType: "image/png", data: `blob:sha256:${largeHash}` };
			const content = order === "preview first" ? [preview, fileOnly] : [fileOnly, preview];
			const presenter = mode === "bash" ? bashPresenter : evalPresenter;
			let dispose = () => {};
			try {
				const { node, call } = createRoot(stop => {
					dispose = stop;
					const call = new ToolCall({
						id: "mixed",
						name: mode === "bash" ? "bash" : "eval",
						args: mode === "bash" ? { command: "print-images" } : { cells: [{ code: "print_images()" }] },
						presenter,
						shellVisualization: false,
					});
					call.setExpanded(true);
					call.updateResult(
						{
							content,
							...(mode === "eval cells"
								? { details: { cells: [{ index: 0, code: "print_images()", output: "", status: "complete" }] } }
								: {}),
						},
						false,
					);
					const node = ToolBlock({ call });
					if (!isUiNode(node)) throw new Error("Expected a tool block");
					return { node, call };
				});
				const capabilities = { ...KITTY, images: "iterm" as const };
				const images = driverImages(
					new TerminalImages({ capabilities: () => capabilities, placeholders: () => false }),
					() => capabilities,
				);
				const env = staticEnvironment(currentTheme(), { images, hyperlinks: true });
				const drawn = paintNode(env, node, 160).rows;
				const placeholders = drawn.filter(row => Bun.stripANSI(row).includes("[Image:"));
				expect(drawn.filter(row => row.includes("File=inline=1;"))).toHaveLength(1);
				expect(placeholders).toHaveLength(1);
				const links = styledSpans(placeholders[0]!).filter(span => span.href);
				expect(links.map(span => span.t).join("")).toBe("[Image: [image/png]]");
				expect(links.every(span => span.href?.includes(largeHash))).toBe(true);
				expect(getBlob(largeHash)).toBeUndefined();

				const fallbackCapabilities = { ...capabilities, images: null };
				const fallback = driverImages(
					new TerminalImages({ capabilities: () => fallbackCapabilities }),
					() => fallbackCapabilities,
				);
				const fallbackRows = paintNode(
					staticEnvironment(currentTheme(), { images: fallback, hyperlinks: true }),
					node,
					160,
				).rows.filter(row => Bun.stripANSI(row).includes("[Image:"));
				expect(fallbackRows).toHaveLength(2);
				expect(styledSpans(fallbackRows[0]!).find(span => span.href)?.href).toContain(largeHash);
				expect(styledSpans(fallbackRows[1]!).find(span => span.href)?.href).toContain(small.hash);

				call.setShowImages(false);
				const hidden = paintNode(env, node, 160).rows.filter(row => Bun.stripANSI(row).includes("[Image:"));
				expect(hidden).toHaveLength(2);
				const targets = hidden.map(row => styledSpans(row).find(span => span.href)?.href);
				const expected = order === "preview first" ? [small.hash, largeHash] : [largeHash, small.hash];
				for (let index = 0; index < expected.length; index++) expect(targets[index]).toContain(expected[index]!);

				const stdout = "[Image: [image/png]]";
				call.updateResult(
					{
						content: [{ type: "text", text: stdout }, ...content],
						...(mode === "eval cells"
							? {
									details: {
										cells: [{ index: 0, code: "print_images()", output: stdout, status: "complete" }],
									},
								}
							: {}),
					},
					false,
				);
				call.setShowImages(true);
				expectImageTargets(paintNode(env, node, 160).rows, [undefined, largeHash]);
				const fallbackEnv = staticEnvironment(currentTheme(), { images: fallback, hyperlinks: true });
				expectImageTargets(paintNode(fallbackEnv, node, 160).rows, [undefined, largeHash, small.hash]);
				call.setShowImages(false);
				expectImageTargets(paintNode(env, node, 160).rows, [undefined, ...expected]);

				call.setShowImages(true);
				expectImageTargets(paintNode(env, node, 12).rows, [undefined, largeHash]);
				const narrowFallback = paintNode(fallbackEnv, node, 12).rows;
				expectImageTargets(narrowFallback, [undefined, largeHash, small.hash]);
				expect(narrowFallback.some(row => Bun.stripANSI(row).includes(stdout))).toBe(false);
				call.setShowImages(false);
				expectImageTargets(paintNode(env, node, 12).rows, [undefined, ...expected]);

				const contentImage = order === "preview first" ? preview : fileOnly;
				const progressImage = order === "preview first" ? fileOnly : preview;
				call.updateResult(
					{
						content: [{ type: "text", text: stdout }, contentImage],
						details: {
							...(mode === "eval cells"
								? { cells: [{ index: 0, code: "print_images()", output: stdout, status: "complete" }] }
								: {}),
							images: [progressImage],
						},
					},
					true,
				);
				call.setShowImages(true);
				const surviving = mode === "eval cells" || order === "file first" ? [undefined, largeHash] : [undefined];
				expectImageTargets(paintNode(env, node, 160).rows, surviving);
				expectImageTargets(paintNode(fallbackEnv, node, 12).rows, [...surviving, small.hash]);
				call.setShowImages(false);
				expectImageTargets(
					paintNode(env, node, 160).rows,
					mode === "eval cells"
						? [undefined, ...expected]
						: [undefined, order === "preview first" ? small.hash : largeHash],
				);

				call.updateResult(
					{
						content: [{ type: "text", text: stdout }],
						details: {
							...(mode === "eval cells"
								? { cells: [{ index: 0, code: "print_images()", output: stdout, status: "running" }] }
								: {}),
							images: content,
						},
					},
					true,
				);
				call.setShowImages(true);
				const progressRows = mode === "eval cells" ? [undefined, largeHash] : [undefined];
				expectImageTargets(paintNode(env, node, 160).rows, progressRows);
				expectImageTargets(paintNode(fallbackEnv, node, 12).rows, [...progressRows, small.hash]);
				call.setShowImages(false);
				expectImageTargets(
					paintNode(env, node, 160).rows,
					mode === "eval cells" ? [undefined, ...expected] : [undefined],
				);

				call.updateResult(
					{
						content: [
							{ type: "text", text: stdout },
							content[0]!,
							{ type: "image", mimeType: "image/png" },
							content[1]!,
						],
						...(mode === "eval cells"
							? {
									details: {
										cells: [{ index: 0, code: "print_images()", output: stdout, status: "complete" }],
									},
								}
							: {}),
					},
					false,
				);
				expectImageTargets(
					paintNode(env, node, 160).rows,
					mode === "eval cells" ? [undefined, ...expected] : [undefined, expected[0], undefined, expected[1]],
				);
				call.setShowImages(true);
				expectImageTargets(
					paintNode(env, node, 160).rows,
					mode === "eval cells"
						? [undefined, largeHash]
						: order === "preview first"
							? [undefined, undefined, largeHash]
							: [undefined, largeHash, undefined],
				);
			} finally {
				dispose();
				releaseBlob(small.hash);
			}
		},
	);
}
