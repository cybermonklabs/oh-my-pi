/**
 * The loader opens `.node` candidates with `process.dlopen`; Bun's `require` cut paths at `?`, so an addon
 * under such a `PI_NATIVES_DIR` or `HOME` failed with "Cannot find module". Each row loads the host addon
 * through a copy of the real loader in a child process (`loadNative` runs once per process), so the only
 * addon it can find is the one the row names. `PI_COMPILED=1` gives the compiled binary's candidate order.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveLocalHostAddon } from "../../../scripts/host-detect";
import { stampNativeVersion } from "../../../scripts/stamp-native-version";
import packageJson from "../package.json" with { type: "json" };
import type { EmbeddedAddon } from "../native/loader-state.js";
import { spawnText } from "./helpers/tnatives1";

const packageDir = path.join(import.meta.dir, "..");
const hostAddonFilename = resolveLocalHostAddon({ platform: process.platform, arch: process.arch }).filename;
const hostAddon = path.join(packageDir, "native", hostAddonFilename);
/** Windows file names cannot hold `?`. */
const QUESTION = process.platform === "win32" ? "" : "?";

const CHARACTER_DIRS = [
	["plain", "plain"],
	["?", "q?x"],
	["#", "h#x"],
	["%", "p%x"],
	["a space", "s x"],
	["'", "a'x"],
].filter(([, dirname]) => QUESTION || !dirname.includes("?"));

/** What the child prints about one load. */
interface ProbeResult {
	ok: boolean;
	path?: string;
	/** Each export's name and `typeof`, sorted by name. */
	exports?: [name: string, type: string][];
	stamp?: unknown;
	error?: string;
	/** With `PROBE_TWICE`, whether a second `loadNative()` returned the same object. */
	sameBindings?: boolean;
	/** With `PROBE_COUNT`, every literal filename passed to dlopen, including failed opens. */
	openedPaths?: string[];
}

const PROBE = `
import * as loader from "./native/loader-state.js";
import { createRequire } from "node:module";

const openedPaths = [];
if (process.env.PROBE_COUNT) {
	const dlopen = process.dlopen;
	process.dlopen = (addonModule, filename, ...rest) => {
		openedPaths.push(filename);
		return dlopen.call(process, addonModule, filename, ...rest);
	};
}
const describe = exports => ({
	ok: true,
	exports: Object.keys(exports).sort().map(name => [name, typeof exports[name]]),
	stamp: exports.__piNativesBuildVersion?.(),
});
let result;
try {
	const { PROBE_REQUIRE, PROBE_OPEN, PROBE_TWICE } = process.env;
	if (PROBE_REQUIRE) result = describe(createRequire(import.meta.url)(PROBE_REQUIRE));
	else if (PROBE_OPEN) result = describe(loader.openNativeAddon(PROBE_OPEN));
	else {
		const bindings = loader.loadNative();
		result = { ...describe(bindings), stamp: undefined, path: loader.nativeAddonStatus()?.path };
		if (PROBE_TWICE) result.sameBindings = loader.loadNative() === bindings;
	}
} catch (error) {
	result = { ok: false, error: error instanceof Error ? error.message : String(error) };
}
if (process.env.PROBE_COUNT) result.openedPaths = openedPaths;
process.stdout.write(JSON.stringify(result));
process.exit(0);
`;

let root = "";
let loaderDir = "";
let embeddedLoaderDir = "";
let embeddedHash = "";
/** The host addon stamped with this package's version, as the loader requires. */
let addon = "";

beforeAll(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-path-chars-"));
	loaderDir = path.join(root, "loader");
	await fs.mkdir(path.join(loaderDir, "native"), { recursive: true });
	for (const file of [
		"native/loader-state.js",
		"native/embedded-addon.js",
		"native/version-sentinel.js",
<<<<<<< HEAD
		"native/wasm.js",
||||||| 571236a1085b
=======
		"native/natives-dir.js",
		"native/regular-file.js",
		"native/workspace-sources.js",
>>>>>>> 899836acd5f0
		"package.json",
	]) {
		await fs.copyFile(path.join(packageDir, file), path.join(loaderDir, file));
	}
	await fs.symlink(
		path.resolve(import.meta.dir, "../../..", "node_modules"),
		path.join(loaderDir, "node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
	await Bun.write(path.join(loaderDir, "probe.ts"), PROBE);
	addon = path.join(root, hostAddonFilename);
	await fs.copyFile(hostAddon, addon);
	await stampNativeVersion(addon, packageJson.version);
	const bytes = await Bun.file(addon).bytes();
	embeddedHash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	// The embedded addon's zstd frame, as a standalone binary carries it; the loader reads any level.
	const frame = path.join(root, `${hostAddonFilename}.zst`);
	await Bun.write(frame, Bun.zstdCompressSync(bytes, { level: 1 }));
	// Standalone builds replace this manifest, not the loader or its candidate selection.
	embeddedLoaderDir = path.join(root, "embedded-loader");
	await fs.cp(loaderDir, embeddedLoaderDir, { recursive: true });
	const embeddedAddon: EmbeddedAddon = {
		platformTag: `${process.platform}-${process.arch}`,
		version: packageJson.version,
		file: { filename: hostAddonFilename, size: bytes.length, sha256: embeddedHash, zstdPath: frame },
	};
	await Bun.write(
		path.join(embeddedLoaderDir, "native/embedded-addon.js"),
		`export const embeddedAddon = ${JSON.stringify(embeddedAddon)};\n`,
	);
});

afterAll(async () => {
	if (root) await fs.rm(root, { recursive: true, force: true });
});

async function probe(env: Record<string, string>, dir = loaderDir): Promise<ProbeResult> {
	const childEnv: Record<string, string | undefined> = { ...process.env, PI_COMPILED: "1", ...env };
	// The child finds the addon from the `HOME` or `PI_NATIVES_DIR` a row gives
	// it, so nothing else that names omp's directories may reach it: a test
	// preload can set `OMP_CONFIG_ROOT` and `OMP_DOWNLOAD_ROOT`, and a loader
	// that reads them before `HOME` would look there instead.
	for (const key of ["PI_NATIVES_DIR", "OMP_CONFIG_ROOT", "OMP_DOWNLOAD_ROOT", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {
		if (!(key in env)) delete childEnv[key];
	}
	const { stdout, stderr, exitCode } = await spawnText([process.execPath, path.join(dir, "probe.ts")], {
		cwd: dir,
		env: childEnv,
	});
	if (exitCode !== 0 || !stdout) throw new Error(`probe exited ${exitCode}: ${stderr}`);
	return JSON.parse(stdout);
}

/** Probes a `PI_NATIVES_DIR` named `dirname` whose versioned directory holds `contents` (the addon by default). */
async function probeNativesDir(dirname: string, extraEnv: Record<string, string> = {}, contents?: string) {
	const nativesDir = path.join(root, `natives-${dirname}`);
	const addonPath = path.join(nativesDir, packageJson.version, hostAddonFilename);
	await fs.mkdir(path.dirname(addonPath), { recursive: true });
	if (contents === undefined) await fs.copyFile(addon, addonPath);
	else await Bun.write(addonPath, contents);
	try {
		const env = { PI_NATIVES_DIR: nativesDir, HOME: path.join(root, `home-of-${dirname}`), ...extraEnv };
		return { addonPath, result: await probe(env) };
	} finally {
		await fs.rm(nativesDir, { recursive: true, force: true });
	}
}

describe("the addon loads from a directory whose path holds", () => {
	for (const [label, dirname] of CHARACTER_DIRS) {
		it(`${label}: a PI_NATIVES_DIR that holds the addon`, async () => {
			const { addonPath, result } = await probeNativesDir(dirname);
			expect(result).toMatchObject({ ok: true, path: addonPath });
		}, 60_000);

		it(`${label}: a HOME the embedded addon is extracted under`, async () => {
			const home = path.join(root, `home-${dirname}`);
			const versionedDir = path.join(home, ".omp", "natives", packageJson.version);
			try {
				const result = await probe({ HOME: home }, embeddedLoaderDir);
				expect(result).toMatchObject({
					ok: true,
					path: path.join(versionedDir, `embedded-${embeddedHash}`, hostAddonFilename),
				});
			} finally {
				await fs.rm(home, { recursive: true, force: true });
			}
		}, 60_000);
	}
});

describe("openNativeAddon", () => {
	it("gives the exports require gave: the same names, kinds and version stamp", async () => {
		const required = await probe({ PROBE_REQUIRE: addon });
		expect(required.ok).toBe(true);
		expect(await probe({ PROBE_OPEN: addon })).toEqual(required);
		expect(required.exports).toContainEqual(["__piNativesBuildVersion", "function"]);
	}, 60_000);

	it("gives a second loadNative() the exports of the first, as require's cache did", async () => {
		const { addonPath, result } = await probeNativesDir("twice", { PROBE_TWICE: "1" });
		expect(result).toMatchObject({ ok: true, path: addonPath, sameBindings: true });
	}, 60_000);

	it("reports dlopen's file and reason without retrying a broken ordinary candidate", async () => {
		// With a `?` in the directory `require` fails with "Cannot find module" before reading the file.
		const { addonPath, result } = await probeNativesDir(
			`broken-q${QUESTION}x`,
			{ PROBE_COUNT: "1" },
			"not an addon\n",
		);
		expect(result.ok).toBe(false);
		const line = result.error?.split("\n").find(entry => entry.startsWith(`- ${addonPath}: `));
		const reason = line?.slice(`- ${addonPath}: `.length) ?? "";
		expect(reason).not.toBe("");
		expect(reason).not.toContain("Cannot find module");
		expect(result.openedPaths?.filter(candidate => candidate === addonPath)).toEqual([addonPath]);
	}, 60_000);
});
