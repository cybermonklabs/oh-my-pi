import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import { FileFormatResult } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import { BiomeClient, fileSnapshot } from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-client";
import * as biomeProcess from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-process";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import * as lspServers from "@oh-my-pi/pi-coding-agent/lsp/servers";
import type { LinterClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { DeferredDiagnosticsEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as fileWriteFallback from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { addFileWriteFallback } from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

function createFormatter(format: (filePath: string, content: string) => Promise<string>): ServerConfig {
	return {
		command: "test-formatter",
		fileTypes: ["ts"],
		rootMarkers: [],
		createClient: () =>
			({
				format,
				lint: async () => [],
			}) satisfies LinterClient,
	};
}

describe("createLspWritethrough batching", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-lsp-batch-");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	/** A writethrough over mocked LSP config; `write(name, content, flush?)` joins one batch unless `flush` is undefined. */
	function batchWriter(servers: Array<[string, ServerConfig]> = [], enableDiagnostics = true) {
		const loadConfig = vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		const getServers = vi.spyOn(lspConfig, "getServersForFile").mockReturnValue(servers);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics });
		const batchId = `batch-${crypto.randomUUID()}`;
		const file = (name: string) => path.join(tempDir.path(), name);
		const write = (name: string, content: string, flush?: boolean) =>
			writethrough(
				file(name),
				content,
				undefined,
				undefined,
				flush === undefined ? undefined : { id: batchId, flush },
			);
		return { write, file, loadConfig, getServers };
	}

	it("defers LSP work until the batch flush, and runs it at once without a batch", async () => {
		const { write, file, loadConfig, getServers } = batchWriter();
		expect((await write("a.ts", "const a = 1;\n", false)).finalContent).toBe("const a = 1;\n");
		expect(getServers).toHaveBeenCalledTimes(0);
		expect(loadConfig).toHaveBeenCalledTimes(0);
		expect(await Bun.file(file("a.ts")).text()).toBe("const a = 1;\n");

		expect((await write("b.ts", "const b = 2;\n", true)).finalContent).toBe("const b = 2;\n");
		expect(getServers).toHaveBeenCalledTimes(2);
		expect(loadConfig).toHaveBeenCalledTimes(1);
		expect(await Bun.file(file("b.ts")).text()).toBe("const b = 2;\n");

		expect((await write("single.ts", "const single = true;\n")).finalContent).toBe("const single = true;\n");
		expect(getServers).toHaveBeenCalledTimes(3);
	});

	it("keeps external changes and deletions made before the batch flush", async () => {
		const { write, file } = batchWriter();
		await write("a.ts", "const value = 'tool';\n", false);
		await write("gone.ts", "const removed = true;\n", false);
		await Bun.write(file("a.ts"), "const value = 'external';\n");
		await Bun.file(file("gone.ts")).unlink();
		await write("b.ts", "const other = true;\n", true);

		expect(await Bun.file(file("a.ts")).text()).toBe("const value = 'external';\n");
		expect(await Bun.file(file("gone.ts")).exists()).toBe(false);
		expect(await Bun.file(file("b.ts")).text()).toBe("const other = true;\n");
	});

	it("preserves a UTF-8 BOM when batch formatting changes content", async () => {
		const formatter = createFormatter(async (_filePath, content) => content.replace("=1", " = 1;"));
		const { write, file } = batchWriter([["formatter", formatter]], false);
		await write("a.ts", "\uFEFFconst value=1\n", false);
		expect((await write("b.ts", "const other=1\n", true)).finalContent).toBe("const other = 1;\n");

		const bytes = new Uint8Array(await Bun.file(file("a.ts")).arrayBuffer());
		expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
		expect(Buffer.from(bytes).toString("utf8")).toBe("\uFEFFconst value = 1;\n");
	});

	it("preserves formatter failures when merging batch results", async () => {
		const formatter = createFormatter(async () => {
			throw new Error("formatter crashed");
		});
		const { write } = batchWriter([["broken-formatter", formatter]], false);
		await write("a.ts", "const a=1\n", false);
		expect((await write("b.ts", "const b=1\n", true)).diagnostics?.formatter).toBe(FileFormatResult.FAILED);
	});

	/**
	 * A Biome server whose client formats with `format`: write-through takes it for Biome, as it takes a configured Biome
	 * entry with a resolved executable. The test's directory gets a Biome project marker, under which Biome formats.
	 */
	function biomeServer(format: (filePath: string, content: string) => Promise<string>): ServerConfig {
		writeFileSync(path.join(tempDir.path(), "biome.json"), "{}\n");
		vi.spyOn(BiomeClient, "create").mockImplementation(
			() =>
				({
					format,
					// As Biome's client gives a result through standard input: with the file's snapshot as the format began.
					formatOutcome: async (filePath, content) => {
						const { key } = await fileSnapshot(filePath);
						return { content: await format(filePath, content), written: false, snapshot: key };
					},
					lint: async () => [],
				}) satisfies LinterClient,
		);
		return {
			command: "biome",
			resolvedCommand: "biome",
			fileTypes: ["ts"],
			rootMarkers: [],
			createClient: BiomeClient.create,
		};
	}

	/**
	 * A write of `original` through a formatter that answers `formatted` once `answer` is called: Biome, or with
	 * `biome: false` another formatter.
	 */
	function heldFormatWrite(
		name: string,
		original: string,
		formatted: string,
		{ signal, biome = true }: { signal?: AbortSignal; biome?: boolean } = {},
	) {
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const format = async () => {
			asked.resolve();
			await answer.promise;
			return formatted;
		};
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			biome ? ["biome", biomeServer(format)] : ["formatter", createFormatter(format)],
		]);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: false });
		const file = path.join(tempDir.path(), name);
		const writing = writethrough(file, original, signal);
		return { file, writing, asked: asked.promise, answer: () => answer.resolve() };
	}

	const ORIGINAL = "export const x={a:1}\n";
	const FORMATTED = "export const x = { a: 1 };\n";
	const SAVED = "export const unrelated = 79;\n";
	const REFUSED =
		"Write-through did not write Biome's formatted content: the file was saved, moved or removed since, or cannot be read";

	it("does not commit Biome's result that arrives after the write stopped, over bytes written since", async () => {
		const controller = new AbortController();
		const { file, writing, asked, answer } = heldFormatWrite("late.ts", ORIGINAL, FORMATTED, {
			signal: controller.signal,
		});
		const returned = writing.then(
			result => result.finalContent,
			error => `failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		await asked;
		controller.abort(new Error("the caller stopped waiting"));
		const settled = await returned;
		// The file is saved again after the write returned; Biome's answer then arrives.
		await Bun.write(file, SAVED);
		answer();
		// Turns enough for a late commit to land.
		await Bun.sleep(200);

		expect({ returned: settled, disk: await Bun.file(file).text() }).toEqual({ returned: ORIGINAL, disk: SAVED });
	});

	it("keeps a save made while Biome formatted, reports the format as failed, and gives servers the saved text", async () => {
		const warn = vi.spyOn(logger, "warn");
		const sync = vi.spyOn(lspServers, "syncFileContent");
		const { file, writing, asked, answer } = heldFormatWrite("saved.ts", ORIGINAL, FORMATTED);
		await asked;
		// The file is saved while Biome runs; Biome then answers within the write's budget, uncancelled.
		await Bun.write(file, SAVED);
		answer();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatted: result.formatted,
			formatter: result.diagnostics?.formatter,
			disk: await Bun.file(file).text(),
			synced: sync.mock.calls.map(call => call[1]),
		}).toEqual({
			returned: ORIGINAL,
			formatted: undefined,
			formatter: FileFormatResult.FAILED,
			disk: SAVED,
			synced: [SAVED],
		});
		expect(warn).toHaveBeenCalledWith(REFUSED, { path: file });
	});

	it("keeps a save an editor makes while Biome formats by renaming a new file over the path", async () => {
		const sync = vi.spyOn(lspServers, "syncFileContent");
		const { file, writing, asked, answer } = heldFormatWrite("atomic.ts", ORIGINAL, FORMATTED);
		await asked;
		const temporary = `${file}.save-tmp`;
		await Bun.write(temporary, SAVED);
		await fs.rename(temporary, file);
		answer();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatter: result.diagnostics?.formatter,
			disk: await Bun.file(file).text(),
			synced: sync.mock.calls.map(call => call[1]),
		}).toEqual({ returned: ORIGINAL, formatter: FileFormatResult.FAILED, disk: SAVED, synced: [SAVED] });
	});

	it("writes nothing at a path renamed away while Biome formatted, so the path stays absent", async () => {
		const { file, writing, asked, answer } = heldFormatWrite("renamed.ts", ORIGINAL, FORMATTED);
		await asked;
		await fs.rename(file, `${file}.moved`);
		answer();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatter: result.diagnostics?.formatter,
			exists: await Bun.file(file).exists(),
			moved: await Bun.file(`${file}.moved`).text(),
		}).toEqual({ returned: ORIGINAL, formatter: FileFormatResult.FAILED, exists: false, moved: ORIGINAL });
	});

	it("commits a result that Biome's `format --write` wrote to the file itself as the base committed it, with no check for a save", async () => {
		const warn = vi.spyOn(logger, "warn");
		writeFileSync(path.join(tempDir.path(), "biome.json"), "{}\n");
		// Biome writes its format to the file and exits 0, or exits non-zero after writing it, as for a parse error under
		// `formatWithErrors`, when the base's format returned the content as written.
		vi.spyOn(BiomeClient, "create").mockImplementation(
			() =>
				({
					format: async () => {
						throw new Error("the write-through asks for the outcome");
					},
					formatOutcome: async (filePath: string) => {
						await Bun.write(filePath, FORMATTED);
						return { content: filePath.endsWith("failed.ts") ? ORIGINAL : FORMATTED, written: true };
					},
					lint: async () => [],
				}) satisfies LinterClient,
		);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			[
				"biome",
				{
					command: "biome",
					resolvedCommand: "biome",
					fileTypes: ["ts"],
					rootMarkers: [],
					createClient: BiomeClient.create,
				},
			],
		]);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: false });
		const outcomes: Record<string, unknown> = {};
		for (const name of ["formatted.ts", "failed.ts"]) {
			const file = path.join(tempDir.path(), name);
			const result = await writethrough(file, ORIGINAL);
			outcomes[name] = {
				returned: result.finalContent,
				formatter: result.diagnostics?.formatter,
				disk: await Bun.file(file).text(),
			};
		}

		expect({ outcomes, refused: warn.mock.calls.some(([message]) => message === REFUSED) }).toEqual({
			outcomes: {
				"formatted.ts": { returned: FORMATTED, formatter: FileFormatResult.FORMATTED, disk: FORMATTED },
				"failed.ts": { returned: ORIGINAL, formatter: FileFormatResult.UNCHANGED, disk: FORMATTED },
			},
			refused: false,
		});
	});

	// A privileged user reads a file whatever its mode bits, so the read would not fail.
	it.skipIf(process.getuid?.() === 0)(
		"writes nothing over a file that cannot be read once Biome answers, saved or not, as `biome format --write` could not read it either",
		async () => {
			const outcomes: Record<string, unknown> = {};
			for (const [name, change] of [
				[
					"saved, then made write-only",
					async (file: string) => Bun.write(file, SAVED).then(() => fs.chmod(file, 0o200)),
				],
				["made write-only", async (file: string) => fs.chmod(file, 0o200)],
			] as const) {
				vi.restoreAllMocks();
				const { file, writing, asked, answer } = heldFormatWrite(
					`${name.replaceAll(/\W+/g, "-")}.ts`,
					ORIGINAL,
					FORMATTED,
				);
				await asked;
				await change(file);
				answer();
				const result = await writing;
				await fs.chmod(file, 0o644);
				outcomes[name] = {
					returned: result.finalContent,
					formatter: result.diagnostics?.formatter,
					disk: await Bun.file(file).text(),
				};
			}

			expect(outcomes).toEqual({
				"saved, then made write-only": { returned: ORIGINAL, formatter: FileFormatResult.FAILED, disk: SAVED },
				"made write-only": { returned: ORIGINAL, formatter: FileFormatResult.FAILED, disk: ORIGINAL },
			});
		},
	);

	it("writes Biome's result when nothing changed the file while Biome formatted", async () => {
		const { file, writing, asked, answer } = heldFormatWrite("unsaved.ts", ORIGINAL, FORMATTED);
		await asked;
		answer();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatter: result.diagnostics?.formatter,
			disk: await Bun.file(file).text(),
		}).toEqual({ returned: FORMATTED, formatter: FileFormatResult.FORMATTED, disk: FORMATTED });
	});

	it("commits the result of a formatter other than Biome as the base did, also over a save made while it ran", async () => {
		const { file, writing, asked, answer } = heldFormatWrite("other.ts", ORIGINAL, FORMATTED, { biome: false });
		await asked;
		await Bun.write(file, SAVED);
		answer();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatter: result.diagnostics?.formatter,
			disk: await Bun.file(file).text(),
		}).toEqual({ returned: FORMATTED, formatter: FileFormatResult.FORMATTED, disk: FORMATTED });
	});

	it("gives servers the text an editor saved while Biome formatted content that needed no change, and keeps the save", async () => {
		const sync = vi.spyOn(lspServers, "syncFileContent");
		const { file, writing, asked, answer } = heldFormatWrite("unchanged.ts", FORMATTED, FORMATTED);
		await asked;
		const temporary = `${file}.save-tmp`;
		await Bun.write(temporary, SAVED);
		await fs.rename(temporary, file);
		answer();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatter: result.diagnostics?.formatter,
			disk: await Bun.file(file).text(),
			synced: sync.mock.calls.map(call => call[1]),
		}).toEqual({ returned: FORMATTED, formatter: FileFormatResult.FAILED, disk: SAVED, synced: [SAVED] });
	});

	it("commits another formatter's result over a save made while it ran, as the base did, when a Biome server is configured after it", async () => {
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		let biomeFormats = 0;
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			[
				"formatter",
				createFormatter(async () => {
					asked.resolve();
					await answer.promise;
					return FORMATTED;
				}),
			],
			[
				"biome",
				biomeServer(async () => {
					biomeFormats++;
					return FORMATTED;
				}),
			],
		]);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: false });
		const file = path.join(tempDir.path(), "first.ts");
		const writing = writethrough(file, ORIGINAL);
		await asked.promise;
		const temporary = `${file}.save-tmp`;
		await Bun.write(temporary, SAVED);
		await fs.rename(temporary, file);
		answer.resolve();
		const result = await writing;

		expect({
			returned: result.finalContent,
			formatter: result.diagnostics?.formatter,
			disk: await Bun.file(file).text(),
			biomeFormats,
		}).toEqual({ returned: FORMATTED, formatter: FileFormatResult.FORMATTED, disk: FORMATTED, biomeFormats: 0 });
	});

	it("commits a late result of a formatter other than Biome as the base did, after the write stopped", async () => {
		const controller = new AbortController();
		const { file, writing, asked, answer } = heldFormatWrite("other-late.ts", ORIGINAL, FORMATTED, {
			signal: controller.signal,
			biome: false,
		});
		const returned = writing.then(
			result => result.finalContent,
			error => `failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		await asked;
		controller.abort(new Error("the caller stopped waiting"));
		const settled = await returned;
		answer();
		// Turns enough for the late commit to land.
		await Bun.sleep(200);

		expect({ returned: settled, disk: await Bun.file(file).text() }).toEqual({ returned: ORIGINAL, disk: FORMATTED });
	});

	it("surfaces a formatted write that fails twice, as the base did, also when the first failure left part of the file", async () => {
		const realWrite = fileWriteFallback.writeFileWithFallback;
		let failures = 0;
		vi.spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (dst, body, bunFile) => {
			if (body !== FORMATTED) return realWrite(dst, body, bunFile);
			// Each formatted write puts down a prefix, then fails as a full disk does.
			failures++;
			await realWrite(dst, body.slice(0, 16), bunFile);
			throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		});
		const { writing, asked, answer } = heldFormatWrite("partial.ts", ORIGINAL, FORMATTED);
		await asked;
		answer();
		const outcome = await writing.then(
			() => "returned",
			error => String(error),
		);

		expect({ outcome, failures }).toEqual({ outcome: expect.stringContaining("ENOSPC"), failures: 2 });
	});

	const realBiome = Bun.which("biome");
	// A privileged user reads a file whatever its mode bits, so the write-only case would not stop the read.
	it.skipIf(realBiome === null || process.getuid?.() === 0 || process.platform === "win32")(
		"keeps what a person does after a real Biome's check of the file and before the format is written, and takes the base's way for a save before the format starts: its `format --write` writes the content over it",
		async () => {
			await Bun.write(path.join(tempDir.path(), "biome.json"), "{}\n");
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
				[
					"biome",
					{
						command: "biome",
						resolvedCommand: realBiome!,
						fileTypes: ["ts"],
						rootMarkers: [],
						createClient: BiomeClient.create,
					},
				],
			]);
			// `act` runs once, at the point its case names: after Biome's check of the file (the format through
			// standard input runs on), or after the write-through puts its content down (before the format starts).
			let act: { when: "after check" | "after write"; change: (file: string) => Promise<unknown> } | undefined;
			const takeAct = async (when: "after check" | "after write", file: string) => {
				if (act?.when !== when) return;
				const { change } = act;
				act = undefined;
				await change(file);
			};
			const realRun = biomeProcess.runBiome;
			vi.spyOn(biomeProcess, "runBiome").mockImplementation(async (...args) => {
				const result = await realRun(...args);
				if (args[0].includes("--reporter=json")) await takeAct("after check", args[0].at(-1)!);
				return result;
			});
			const realWrite = fileWriteFallback.writeFileWithFallback;
			vi.spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (dst, body, bunFile) => {
				await realWrite(dst, body, bunFile);
				await takeAct("after write", dst);
			});
			const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics: false });
			const save = (file: string) => Bun.write(file, SAVED);
			const outcomes: Record<string, unknown> = {};
			for (const [name, when, change] of [
				["nothing", "after check", async () => {}],
				["saved", "after check", save],
				[
					"saved, then made write-only",
					"after check",
					(file: string) => save(file).then(() => fs.chmod(file, 0o200)),
				],
				[
					"saved by renaming a new file over the path",
					"after check",
					(file: string) => Bun.write(`${file}.tmp`, SAVED).then(() => fs.rename(`${file}.tmp`, file)),
				],
				["renamed away", "after check", (file: string) => fs.rename(file, `${file}.moved`)],
				["saved before the format starts", "after write", save],
			] as const) {
				const file = path.join(tempDir.path(), `${name.replaceAll(/\W+/g, "-")}.ts`);
				act = { when, change };
				const result = await writethrough(file, ORIGINAL);
				if (await Bun.file(file).exists()) await fs.chmod(file, 0o644);
				outcomes[name] = {
					acted: act === undefined,
					returned: result.finalContent,
					formatter: result.diagnostics?.formatter,
					disk: (await Bun.file(file).exists()) ? await Bun.file(file).text() : "absent",
				};
			}

			const kept = { acted: true, returned: ORIGINAL, formatter: FileFormatResult.FAILED, disk: SAVED };
			expect(outcomes).toEqual({
				nothing: { acted: true, returned: FORMATTED, formatter: FileFormatResult.FORMATTED, disk: FORMATTED },
				saved: kept,
				"saved, then made write-only": kept,
				"saved by renaming a new file over the path": kept,
				"renamed away": { ...kept, disk: "absent" },
				// The base's format wrote the content before its `format --write`, over the save, and so does the format
				// of a file that no longer holds the content.
				"saved before the format starts": {
					acted: true,
					returned: FORMATTED,
					formatter: FileFormatResult.FORMATTED,
					disk: FORMATTED,
				},
			});
		},
		30_000,
	);

	it("waits for a formatted write in flight when the caller cancels, and writes nothing again", async () => {
		const formatted = "export const x = { a: 1 };\n";
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realWrite = fileWriteFallback.writeFileWithFallback;
		let formattedWrites = 0;
		vi.spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (dst, body, bunFile) => {
			if (body !== formatted) return realWrite(dst, body, bunFile);
			// The first formatted write is held before it lands; any later one lands at once.
			if (++formattedWrites === 1) {
				started.resolve();
				await release.promise;
			}
			await realWrite(dst, body, bunFile);
		});
		const controller = new AbortController();
		// Another formatter than Biome: one write at a time holds for every formatter.
		const { file, writing, asked, answer } = heldFormatWrite("in-flight.ts", ORIGINAL, formatted, {
			signal: controller.signal,
			biome: false,
		});
		await asked;
		answer();
		await started.promise;
		controller.abort(new Error("the caller stopped waiting"));
		// Turns enough for a stop that does not wait for the write in flight to return.
		const beforeRelease = await Promise.race([writing.then(() => "returned"), Bun.sleep(100).then(() => "waiting")]);
		release.resolve();
		const result = await writing;
		// Saved after the write returned: no write of this operation may land after it.
		await Bun.write(file, "export const unrelated = 79;\n");
		// Turns enough for a second write still in flight to land.
		await Bun.sleep(100);

		expect({
			beforeRelease,
			formattedWrites,
			returned: result.finalContent,
			disk: await Bun.file(file).text(),
		}).toEqual({
			beforeRelease: "waiting",
			formattedWrites: 1,
			returned: formatted,
			disk: "export const unrelated = 79;\n",
		});
	});

	it("flushes earlier entries when the final batch write fails", async () => {
		const { write, file, loadConfig, getServers } = batchWriter();
		await write("a.ts", "const applied = true;\n", false);
		vi.spyOn(Bun, "write").mockRejectedValueOnce(new Error("ENOSPC"));
		await expect(write("b.ts", "const failed = true;\n", true)).rejects.toThrow("ENOSPC");

		expect(getServers).toHaveBeenCalledTimes(1);
		expect(loadConfig).toHaveBeenCalledTimes(1);
		expect(await Bun.file(file("a.ts")).text()).toBe("const applied = true;\n");
		expect(await Bun.file(file("b.ts")).exists()).toBe(false);
	});
});

// A privileged user is not constrained by mode bits: a 0o000 file stays both
// writable and readable, so the write would never be denied and the seam under
// test would never engage.
describe.skipIf(process.getuid?.() === 0)("createLspWritethrough batching with a brokered write", () => {
	let tempDir: TempDir;
	let root = "";
	const disposers: Array<() => void> = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-lsp-batch-broker-");
		// The seam hands handlers a symlink-resolved path and `os.tmpdir()` sits
		// under `/var` — itself a link — on macOS, so a lexical fixture root would
		// differ from the brokered path for a reason unrelated to this test.
		root = await fs.realpath(tempDir.path());
	});

	afterEach(async () => {
		for (const dispose of disposers.splice(0)) dispose();
		vi.restoreAllMocks();
		await fs.chmod(path.join(root, "opaque.ts"), 0o600).catch(() => {});
		tempDir.removeSync();
	});

	it("flushes a batch whose brokered destination cannot be read back", async () => {
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);
		const writethrough = createLspWritethrough(root, { enableFormat: true, enableDiagnostics: true });

		// Denied for writing and for reading at once, which is what a sandbox that
		// hides a path produces: the direct write fails, a privileged helper lands
		// the bytes, and this process still cannot read them back.
		const opaque = path.join(root, "opaque.ts");
		await Bun.write(opaque, "const before = true;\n");
		await fs.chmod(opaque, 0o000);

		const brokered: Array<{ dst: string; content: string }> = [];
		disposers.push(
			addFileWriteFallback(async req => {
				brokered.push({ dst: req.dst, content: req.content });
				await fs.chmod(req.dst, 0o600);
				await Bun.write(req.dst, req.content);
				await fs.chmod(req.dst, 0o000);
				return true;
			}),
		);

		const sibling = path.join(root, "sibling.ts");
		const batchId = `brokered-${Date.now()}`;
		await writethrough(opaque, "const after = true;\n", undefined, undefined, { id: batchId, flush: false });
		await writethrough(sibling, "const other = true;\n", undefined, undefined, { id: batchId, flush: true });

		expect(brokered).toEqual([{ dst: opaque, content: "const after = true;\n" }]);
		expect(await Bun.file(sibling).text()).toBe("const other = true;\n");
		await fs.chmod(opaque, 0o400);
		expect(await Bun.file(opaque).text()).toBe("const after = true;\n");
	});
});

/** A Python script whose leading shebang makes `write` add execute bits. */
const SHEBANG_SCRIPT = "#!/usr/bin/env python3\nprint('ok')\n";

/** One lint: the linted file's name and the permission bits the linter read from disk. */
interface LintedMode {
	file: string;
	mode: number;
}

// POSIX execute bits: Windows accepts chmod but keeps no execute bits.
describe.skipIf(process.platform === "win32")("write tool shebang execute bits under LSP diagnostics", () => {
	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let linted: LintedMode[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-lsp-shebang-");
		sessionManager = SessionManager.inMemory(tempDir.path());
		authStorage = await AuthStorage.create(":memory:");
		linted = [];
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		authStorage.close();
		await sessionManager.close();
		tempDir.removeSync();
	});

	/**
	 * Diagnose `.py` writes with a linter that reads the file mode when it lints, as Ruff's
	 * EXE001 does: a file that starts with a shebang but has no execute bit is reported.
	 * `linted` records each mode read; `format` serves `lsp.formatOnWrite`.
	 */
	function useModeCheckingLinter(format: LinterClient["format"] = async (_filePath, content) => content): void {
		const linter: ServerConfig = {
			command: "test-mode-linter",
			fileTypes: ["py"],
			rootMarkers: [],
			createClient: () =>
				({
					format,
					lint: async filePath => {
						const mode = (await fs.stat(filePath)).mode & 0o777;
						linted.push({ file: path.basename(filePath), mode });
						if ((mode & 0o111) !== 0 || !(await Bun.file(filePath).text()).startsWith("#!")) return [];
						return [
							{
								message: "Shebang is present but file is not executable",
								code: "EXE001",
								severity: 2,
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
							},
						];
					},
				}) satisfies LinterClient,
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["mode-linter", linter]]);
	}

	function createSession(
		settings: Record<string, unknown> = {},
		queueDeferredDiagnostics?: (entry: DeferredDiagnosticsEntry) => void,
	): ToolSession {
		return {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			// Deduplication drops a clean late result, which the deferred test reads.
			settings: Settings.isolated({
				"lsp.diagnosticsOnWrite": true,
				"lsp.diagnosticsDeduplicate": false,
				...settings,
			}),
			enableLsp: true,
			queueDeferredDiagnostics,
		};
	}

	/** An existing script without execute bits, which a shebang write must add. */
	async function existingScript(name: string): Promise<string> {
		const filePath = path.join(tempDir.path(), name);
		await Bun.write(filePath, "print('old')\n");
		await fs.chmod(filePath, 0o644);
		return filePath;
	}

	it.each([
		{ name: "plain", settings: {}, content: SHEBANG_SCRIPT },
		{
			name: "formatted",
			settings: { "lsp.formatOnWrite": true },
			content: "#!/usr/bin/env python3\nprint( 'ok' )\n",
		},
	])("lints a $name shebang write with the execute bits its notice reports", async ({ name, settings, content }) => {
		useModeCheckingLinter(async (_filePath, text) => text.replace("print( 'ok' )", "print('ok')"));
		const filePath = await existingScript(`${name}.py`);
		const result = await new WriteTool(createSession(settings)).execute("write", { path: filePath, content });

		// A lint before the chmod would report EXE001 in the same result as the chmod notice.
		expect(await Bun.file(filePath).text()).toBe(SHEBANG_SCRIPT);
		expect(result.details?.madeExecutable).toBe(true);
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("[Notice: Made executable via chmod +x]"),
		});
		expect(result.details?.diagnostics?.messages).toEqual([]);
		expect(linted).toEqual([{ file: `${name}.py`, mode: 0o755 }]);
	});

	it("lints the final write of a batch with its execute bits", async () => {
		useModeCheckingLinter();
		const first = await existingScript("first.py");
		const last = await existingScript("last.py");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const context: AgentToolContext = {
			sessionManager,
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const batch = {
			batchId: `shebang-batch-${Date.now()}`,
			total: 2,
			toolCalls: [
				{ id: "first", name: "write" },
				{ id: "last", name: "write" },
			],
		};
		const tool = new WriteTool(createSession());

		const unflushed = await tool.execute("first", { path: first, content: SHEBANG_SCRIPT }, undefined, undefined, {
			...context,
			toolCall: { ...batch, index: 0 },
		});
		const flushed = await tool.execute("last", { path: last, content: SHEBANG_SCRIPT }, undefined, undefined, {
			...context,
			toolCall: { ...batch, index: 1 },
		});

		// The flush lints both entries; the earlier one set its bits during its own call.
		expect(unflushed.details?.madeExecutable).toBe(true);
		expect(flushed.details?.madeExecutable).toBe(true);
		expect(flushed.details?.diagnostics?.messages).toEqual([]);
		expect(linted).toEqual([
			{ file: "first.py", mode: 0o755 },
			{ file: "last.py", mode: 0o755 },
		]);
	});

	it("sets the execute bits before late diagnostics of a write that outran its budget", async () => {
		// `runLspWritethrough`'s 5s operation budget: the formatter ends it and never answers.
		const budget = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => (ms === 5_000 ? budget.signal : realTimeout(ms)));
		useModeCheckingLinter(() => {
			budget.abort();
			return Promise.withResolvers<string>().promise;
		});
		const filePath = await existingScript("slow.py");
		const late = Promise.withResolvers<DeferredDiagnosticsEntry>();

		const result = await new WriteTool(
			createSession({ "lsp.formatOnWrite": true }, entry => late.resolve(entry)),
		).execute("write", { path: filePath, content: SHEBANG_SCRIPT });

		expect(result.details?.diagnostics).toBeUndefined();
		expect(result.details?.madeExecutable).toBe(true);
		expect((await late.promise).messages).toEqual([]);
		expect(linted).toEqual([{ file: "slow.py", mode: 0o755 }]);
	});

	it("leaves the mode of a file an editor saved without a shebang while Biome formatted the shebang script", async () => {
		writeFileSync(path.join(tempDir.path(), "biome.json"), "{}\n");
		const filePath = await existingScript("saved.py");
		const saved = "print('saved')\n";
		vi.spyOn(BiomeClient, "create").mockImplementation(
			() =>
				({
					format: async (_filePath, content) => {
						// An editor saves by renaming a new file, without a shebang, over the path while Biome formats.
						const temporary = `${filePath}.save-tmp`;
						await Bun.write(temporary, saved);
						await fs.chmod(temporary, 0o644);
						await fs.rename(temporary, filePath);
						return content.replace("print( 'ok' )", "print('ok')");
					},
					lint: async () => [],
				}) satisfies LinterClient,
		);
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			[
				"biome",
				{
					command: "biome",
					resolvedCommand: "biome",
					fileTypes: ["py"],
					rootMarkers: [],
					createClient: BiomeClient.create,
				},
			],
		]);

		const result = await new WriteTool(createSession({ "lsp.formatOnWrite": true })).execute("write", {
			path: filePath,
			content: "#!/usr/bin/env python3\nprint( 'ok' )\n",
		});

		expect({
			disk: await Bun.file(filePath).text(),
			mode: (await fs.stat(filePath)).mode & 0o777,
			madeExecutable: result.details?.madeExecutable === true,
		}).toEqual({ disk: saved, mode: 0o644, madeExecutable: false });
	});
});
