import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

describe("Extension Loader Graph Read Dedup", () => {
	let tempDir: TempDir;
	let reads: Map<string, number>;
	let fileSpy: Mock<typeof Bun.file>;
	/** Runs once a counted read of a file has returned its bytes, with the file's real path. */
	let afterRead: ((realPath: string) => void) | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-ext-dedup-");
		reads = new Map<string, number>();
		afterRead = undefined;

		const realBunFile = Bun.file.bind(Bun);

		const spyImpl = (path: string | URL, options?: BlobPropertyBag): BunFile => {
			const handle = realBunFile(path, options);
			if (typeof path === "string") {
				const key = fs.existsSync(path) ? fs.realpathSync(path) : path;
				const bump = () => {
					reads.set(key, (reads.get(key) ?? 0) + 1);
				};

				return new Proxy(handle, {
					get(target: BunFile, prop: string | symbol, recv: unknown): unknown {
						if (prop === "text" || prop === "arrayBuffer" || prop === "bytes" || prop === "json") {
							const original = Reflect.get(target, prop, recv) as ((...a: unknown[]) => unknown) | undefined;
							if (typeof original === "function") {
								return (...methodArgs: unknown[]): unknown => {
									bump();
									const result = original.apply(target, methodArgs);
									const after = afterRead;
									return after ? Promise.resolve(result).then(bytes => (after(key), bytes)) : result;
								};
							}
						}
						return Reflect.get(target, prop, recv);
					},
				});
			}
			return handle;
		};
		fileSpy = spyOn(Bun, "file").mockImplementation(spyImpl as typeof Bun.file);
	});

	afterEach(() => {
		if (fileSpy) {
			fileSpy.mockRestore();
		}
		if (tempDir) {
			tempDir.removeSync();
		}
	});

	it("should read each extension module from disk exactly once", async () => {
		const cwd = tempDir.absolute();
		const extDir = path.join(cwd, "ext");
		fs.mkdirSync(extDir, { recursive: true });

		// Deduplication is depth-independent; a moderate chain catches repeated traversal without making fixture I/O the test.
		const numModules = 16;
		for (let i = 0; i < numModules; i++) {
			const modPath = path.join(extDir, `mod-${i}.ts`);
			let content = `export const v${i} = ${i};\n`;
			if (i < numModules - 1) {
				content += `import "./mod-${i + 1}.ts";\n`;
			}
			fs.writeFileSync(modPath, content, "utf-8");
		}

		const entryPath = path.join(extDir, "index.ts");
		const entryContent = `import "./mod-0.ts";
export default function(pi) {
    const { Type } = pi.typebox;
    pi.registerTool({
        name: "dedup-tool",
        label: "dedup-tool",
        description: "Test tool",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
}
`;
		fs.writeFileSync(entryPath, entryContent, "utf-8");

		const result = await loadExtensions([{ path: entryPath, scope: "explicit" }], cwd);

		expect(result.errors).toHaveLength(0);
		expect(result.extensions[0].tools.has("dedup-tool")).toBe(true);

		const checkReadCount = (filePath: string) => {
			const real = fs.existsSync(filePath) ? fs.realpathSync(filePath) : filePath;
			expect(reads.get(real) ?? 0).toBe(1);
		};

		checkReadCount(entryPath);
		for (let i = 0; i < numModules; i++) {
			checkReadCount(path.join(extDir, `mod-${i}.ts`));
		}
	});

	/** A fixture extension: an entry importing a chain of `count` modules, registering one tool named `tool`. */
	function writeChainExtension(
		extDir: string,
		count: number,
		tool: string,
	): { entryPath: string; entrySource: string } {
		fs.mkdirSync(extDir, { recursive: true });
		for (let i = 0; i < count; i++) {
			let content = `export const v${i} = ${i};\n`;
			if (i < count - 1) content += `import "./mod-${i + 1}.ts";\n`;
			fs.writeFileSync(path.join(extDir, `mod-${i}.ts`), content, "utf-8");
		}
		const entryPath = path.join(extDir, "index.ts");
		const entrySource = `import "./mod-0.ts";
export default function(pi) {
    const { Type } = pi.typebox;
    pi.registerTool({
        name: "${tool}",
        label: "${tool}",
        description: "Test tool",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
}
`;
		fs.writeFileSync(entryPath, entrySource, "utf-8");
		return { entryPath, entrySource };
	}

	it("reads each extension module from disk once when the extension is loaded again", async () => {
		// If this regresses, every `/reload` and every later session that loads an extension reads its entry and each
		// module it imports twice: once for the graph walk and once more when the import evaluates it.
		const cwd = tempDir.absolute();
		const extDir = path.join(cwd, "ext");
		const numModules = 4;
		const { entryPath } = writeChainExtension(extDir, numModules, "reload-tool");
		const first = await loadExtensions([{ path: entryPath, scope: "explicit" }], cwd);
		expect(first.errors).toHaveLength(0);

		reads.clear();
		const again = await loadExtensions([{ path: entryPath, scope: "explicit" }], cwd);
		expect(again.errors).toHaveLength(0);
		expect(again.extensions[0].tools.has("reload-tool")).toBe(true);
		const counts = [entryPath, ...Array.from({ length: numModules }, (_, i) => path.join(extDir, `mod-${i}.ts`))].map(
			file => [path.basename(file), reads.get(fs.realpathSync(file)) ?? 0],
		);
		expect(counts).toEqual(counts.map(([name]) => [name, 1]));
	});

	it("loads the entry bytes its module hash names when the file changes while it is loaded again", async () => {
		// If this regresses, a re-import compiles the entry from a second read of the file, so an edit landing between
		// the graph walk's read and the import runs the new code under the old code's hash: a session reducer or carry
		// rule record built under the old code is then trusted for the new code.
		const cwd = tempDir.absolute();
		const extDir = path.join(cwd, "ext");
		const { entryPath, entrySource: before } = writeChainExtension(extDir, 1, "hash-before");
		const first = await loadExtensions([{ path: entryPath, scope: "explicit" }], cwd);
		expect(first.errors).toHaveLength(0);

		const after = before.replaceAll("hash-before", "hash-after");
		const entryRealPath = fs.realpathSync(entryPath);
		afterRead = realPath => {
			if (realPath !== entryRealPath) return;
			afterRead = undefined;
			fs.writeFileSync(entryPath, after, "utf-8");
		};
		const again = await loadExtensions([{ path: entryPath, scope: "explicit" }], cwd);
		expect(again.errors).toHaveLength(0);
		const [extension] = again.extensions;
		const compiledFrom = extension.tools.has("hash-before")
			? "before"
			: extension.tools.has("hash-after")
				? "after"
				: "neither";
		const hashNames =
			{
				[new Bun.CryptoHasher("sha256").update(before).digest("hex")]: "before",
				[new Bun.CryptoHasher("sha256").update(after).digest("hex")]: "after",
			}[extension.moduleHash ?? ""] ?? "neither";
		expect(compiledFrom).not.toBe("neither");
		expect({ compiledFrom, hashNames }).toEqual({ compiledFrom, hashNames: compiledFrom });
		// The edit did land on disk, so a later load picks it up.
		expect(fs.readFileSync(entryPath, "utf-8")).toBe(after);
	});

	it("should read graph modules skipped by the initial import from disk at import time", async () => {
		const cwd = tempDir.absolute();
		const extDir = path.join(cwd, "ext");
		fs.mkdirSync(extDir, { recursive: true });

		const lazyPath = path.join(extDir, "lazy.ts");
		fs.writeFileSync(lazyPath, `export const value = "before";\n`, "utf-8");

		// The fixture's dynamic import is the loading boundary under test: the
		// graph scan collects `./lazy.ts` at load time, but nothing imports it
		// until `readLazy()` runs.
		const entryPath = path.join(extDir, "index.ts");
		const entryContent = `export async function readLazy(): Promise<string> {
	const mod = await import("./lazy.ts");
	return mod.value;
}
`;
		fs.writeFileSync(entryPath, entryContent, "utf-8");

		const ns = (await loadLegacyPiModule(entryPath)) as { readLazy(): Promise<string> };

		// Edit the module after load but before its first import: the loader
		// must serve the on-disk content, not a stale load-time snapshot.
		fs.writeFileSync(lazyPath, `export const value = "after";\n`, "utf-8");

		expect(await ns.readLazy()).toBe("after");
	});
});
