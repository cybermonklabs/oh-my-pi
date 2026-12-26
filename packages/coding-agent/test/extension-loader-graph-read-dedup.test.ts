import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	__collectLegacyPiExtensionSourcesForTests,
	loadLegacyPiModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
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
		fileSpy = spyOn(Bun, "file").mockImplementation(((file: string | URL, options?: BlobPropertyBag): BunFile => {
			const handle = realBunFile(file, options);
			if (typeof file !== "string") return handle;
			return new Proxy(handle, {
				get(target, prop, recv) {
					const original: unknown = Reflect.get(target, prop, recv);
					if (!["text", "arrayBuffer", "bytes", "json"].includes(String(prop)) || typeof original !== "function")
						return original;
					return (...args: unknown[]) => {
						const key = fs.existsSync(file) ? fs.realpathSync(file) : file;
						reads.set(key, (reads.get(key) ?? 0) + 1);
						const result = Reflect.apply(original, target, args);
						const after = afterRead;
						return after ? Promise.resolve(result).then(bytes => (after(key), bytes)) : result;
					};
				},
			});
		}) as typeof Bun.file);
	});

	afterEach(() => {
		fileSpy?.mockRestore();
		tempDir?.removeSync();
	});

	it("should read each extension module from disk exactly once", async () => {
		const cwd = fs.realpathSync(tempDir.absolute());
		const modules = Array.from({ length: 8 }, (_, i) => `mod-${i}.ts`);
		for (const [index, file] of modules.entries()) {
			const next = modules[index + 1];
			await Bun.write(path.join(cwd, file), next ? `import "./${next}";` : "export const leaf = 1;");
		}
		const entry = path.join(cwd, "index.ts");
		await Bun.write(
			entry,
			`import "./mod-0.ts";
			export default pi => pi.registerCommand("dedup", { handler: async () => {} });`,
		);

		const result = await loadExtensions([entry], cwd);
		expect(result.errors).toEqual([]);
		expect(result.extensions[0].commands.has("dedup")).toBe(true);
		for (const file of ["index.ts", ...modules]) expect(reads.get(path.join(cwd, file))).toBe(1);
	});

	it("resolves shared imports once per directory and reuses the CommonJS native-addon scan's source", async () => {
		const root = fs.realpathSync(tempDir.absolute());
		const nested = path.join(root, "nested");
		fs.mkdirSync(nested);
		fs.writeFileSync(path.join(root, "package.json"), "{}");
		fs.writeFileSync(path.join(root, "shared.ts"), "export const value = 2;");
		fs.writeFileSync(path.join(nested, "shared.ts"), "export const value = 5;");
		for (const name of ["first.ts", "second.ts", "nested/third.ts"]) {
			fs.writeFileSync(path.join(root, name), `export { value } from "./shared";`);
		}
		const bridge = path.join(root, "bridge.js");
		fs.writeFileSync(bridge, "module.exports = 3;");
		const entry = path.join(root, "entry.ts");
		fs.writeFileSync(
			entry,
			`import { value as first } from "./first";
			 import { value as second } from "./second";
			 import { value as third } from "./nested/third";
			 export const total = first + second + third + require("./bridge.js");`,
		);

		const resolve = spyOn(Bun, "resolveSync");
		try {
			const mod = (await loadLegacyPiModule(entry)) as { total: number };
			expect(mod.total).toBe(12);
			expect(reads.get(bridge)).toBe(1);
			const sharedDirs = resolve.mock.calls.filter(([specifier]) => specifier === "./shared").map(([, dir]) => dir);
			expect(sharedDirs.sort()).toEqual([root, nested].sort());
		} finally {
			resolve.mockRestore();
		}
	});

	it("reuses the canonical path already found for a symlinked bare dependency", async () => {
		const root = fs.realpathSync(tempDir.absolute());
		const packageRoot = path.join(root, "dependency");
		const nodeModules = path.join(root, "node_modules");
		fs.mkdirSync(packageRoot);
		fs.mkdirSync(nodeModules);
		fs.writeFileSync(path.join(packageRoot, "package.json"), '{"main":"index.ts"}');
		const target = path.join(packageRoot, "index.ts");
		fs.writeFileSync(target, "export default 1;");
		const link = path.join(nodeModules, "test-dep");
		fs.symlinkSync(packageRoot, link, "junction");
		const entry = path.join(root, "entry.ts");
		fs.writeFileSync(entry, 'export { default } from "test-dep";');

		const realpath = spyOn(fs.promises, "realpath");
		try {
			const graph = await __collectLegacyPiExtensionSourcesForTests(entry);
			expect(graph.has(target)).toBe(true);
			expect(realpath.mock.calls.filter(([probe]) => probe === path.join(link, "index.ts"))).toHaveLength(1);
			expect(realpath.mock.calls.filter(([probe]) => probe === target)).toHaveLength(0);
		} finally {
			realpath.mockRestore();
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
		const lazy = tempDir.join("lazy.ts");
		const entry = tempDir.join("index.ts");
		await Bun.write(lazy, 'export const value = "before";');
		await Bun.write(entry, 'export const readLazy = async () => (await import("./lazy.ts")).value;');
		const ns = (await loadLegacyPiModule(entry)) as { readLazy(): Promise<string> };

		await Bun.write(lazy, 'export const value = "after";');
		expect(await ns.readLazy()).toBe("after");
	});
});
