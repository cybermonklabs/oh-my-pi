import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { prepareNativeCorePackage } from "./ci-release-publish";

describe("published native runtime closure", () => {
	it("lists every legal file explicitly in the native core package", async () => {
		const pkgDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-core-"));
		try {
			await Bun.write(
				path.join(pkgDir, "package.json"),
				JSON.stringify({
					name: "@oh-my-pi/pi-natives",
					version: "15.5.15",
					license: "MIT",
				}),
			);
			const manifest = await prepareNativeCorePackage(pkgDir, false);
			expect(manifest.files).toEqual([
				"native/index.js",
				"native/index.d.ts",
				"native/clipboard.js",
				"native/clipboard.d.ts",
				"native/desktop.js",
				"native/desktop.d.ts",
				"native/desktop-adapter.js",
				"native/desktop-adapter.d.ts",
				"native/version-sentinel.js",
				"native/version-sentinel.d.ts",
				"native/loader-state.js",
				"native/loader-state.d.ts",
				"native/file-poll.js",
				"native/file-poll.d.ts",
				"native/fs-publication.js",
				"native/fs-publication.d.ts",
				"native/path.js",
				"native/path.d.ts",
				"native/natives-dir.js",
				"native/natives-dir.d.ts",
				"native/regular-file.js",
				"native/regular-file.d.ts",
				"native/workspace-sources.js",
				"native/workspace-sources.d.ts",
				"native/sqlite-locks.js",
				"native/sqlite-locks.d.ts",
				"native/vcs.js",
				"native/vcs.d.ts",
				"native/embedded-addon.js",
				"README.md",
				"THIRD-PARTY-NOTICES.txt",
				"LICENSE",
			]);
		} finally {
			await fs.rm(pkgDir, { recursive: true, force: true });
		}
	});

	it("ships every module the native core package exports or its shipped modules import", async () => {
		const nativesDir = path.join(import.meta.dir, "../packages/natives");
		const pkgDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-core-"));
		try {
			await Bun.write(
				path.join(pkgDir, "package.json"),
				JSON.stringify({ name: "@oh-my-pi/pi-natives", version: "15.5.15", license: "MIT" }),
			);
			const shipped = new Set((await prepareNativeCorePackage(pkgDir, false)).files);
			const { exports } = (await Bun.file(path.join(nativesDir, "package.json")).json()) as {
				exports: Record<string, string | Record<string, string>>;
			};
			const needed = new Set<string>();
			for (const target of Object.values(exports)) {
				for (const file of typeof target === "string" ? [target] : Object.values(target)) {
					needed.add(path.posix.normalize(file));
				}
			}
			// The modules a shipped module imports, followed to every module they import in turn.
			const queue = [...needed].filter(file => file.endsWith(".js"));
			const transpiler = new Bun.Transpiler({ loader: "js" });
			for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
				const source = await Bun.file(path.join(nativesDir, file)).text();
				// Bun's own parse: static, side-effect, re-export and dynamic imports and require calls.
				for (const { path: specifier } of transpiler.scanImports(source)) {
					if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
					const imported = path.posix.join(path.posix.dirname(file), specifier);
					if (imported === "package.json" || needed.has(imported)) continue;
					needed.add(imported);
					if (imported.endsWith(".js")) queue.push(imported);
				}
			}

			expect([...needed].filter(file => !shipped.has(file)).sort()).toEqual([]);
		} finally {
			await fs.rm(pkgDir, { recursive: true, force: true });
		}
	});
});
