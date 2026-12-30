import { afterEach, describe, expect, it, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type PackageSpec, prepareNativeCorePackage, waitUntilServed } from "./ci-release-publish.ts";

const leaf: PackageSpec = { name: "@oh-my-pi/pi-natives-darwin-arm64", version: "19.4.7" };

interface FakeRegistry {
	url: string;
	/** Metadata requests served so far. */
	polls: () => number;
}

let stopServer: (() => void) | undefined;

afterEach(() => {
	stopServer?.();
	stopServer = undefined;
});

/** A registry that lists `leaf` from the `listedFromPoll`-th metadata request on. */
function fakeRegistry(listedFromPoll: number, { tarballStatus = 200 } = {}): FakeRegistry {
	let polls = 0;
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.endsWith(".tgz")) return new Response(null, { status: tarballStatus });
			expect(decodeURIComponent(url.pathname)).toBe(`/${leaf.name}`);
			polls++;
			const versions =
				polls >= listedFromPoll ? { [leaf.version]: { dist: { tarball: `${url.origin}/leaf-19.4.7.tgz` } } } : {};
			return Response.json({ name: leaf.name, versions });
		},
	});
	stopServer = () => server.stop(true);
	return { url: server.url.origin, polls: () => polls };
}

describe("waitUntilServed", () => {
	test("holds until the registry lists the leaf version", async () => {
		const registry = fakeRegistry(3);
		const lines: string[] = [];
		await waitUntilServed([leaf], line => lines.push(line), { registry: registry.url, pollMs: 1, timeoutMs: 5_000 });
		expect(registry.polls()).toBe(3);
		expect(lines).toEqual([`Waiting for the registry to serve ${leaf.name}@${leaf.version}…`]);
	});

	test("fails naming a listed leaf whose tarball does not download", async () => {
		const registry = fakeRegistry(1, { tarballStatus: 404 });
		await expect(
			waitUntilServed([leaf], () => {}, { registry: registry.url, pollMs: 1, timeoutMs: 20 }),
		).rejects.toThrow(`registry does not serve ${leaf.name}@${leaf.version} yet`);
	});
});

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
				"native/browser.js",
				"native/browser.d.ts",
				"native/wasm.js",
				"native/wasm.d.ts",
				"native/clipboard.js",
				"native/clipboard.d.ts",
				"native/clipboard.browser.js",
				"native/clipboard.browser.d.ts",
				"native/desktop.js",
				"native/desktop.d.ts",
				"native/desktop.browser.js",
				"native/desktop.browser.d.ts",
				"native/desktop-adapter.js",
				"native/desktop-adapter.d.ts",
				"native/version-sentinel.js",
				"native/version-sentinel.d.ts",
				"native/loader-state.js",
				"native/loader-state.d.ts",
				"native/file-poll.js",
				"native/file-poll.d.ts",
				"native/file-poll.browser.js",
				"native/file-poll.browser.d.ts",
				"native/fs-publication.js",
				"native/fs-publication.d.ts",
				"native/path.js",
				"native/path.d.ts",
				"native/path.browser.js",
				"native/path.browser.d.ts",
				"native/natives-dir.js",
				"native/natives-dir.d.ts",
				"native/regular-file.js",
				"native/regular-file.d.ts",
				"native/workspace-sources.js",
				"native/workspace-sources.d.ts",
				"native/sqlite-locks.js",
				"native/sqlite-locks.d.ts",
				"native/sqlite-locks.browser.js",
				"native/sqlite-locks.browser.d.ts",
				"native/vcs.js",
				"native/vcs.d.ts",
				"native/vcs.browser.js",
				"native/vcs.browser.d.ts",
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
