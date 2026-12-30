/**
 * The extracted-addon cache of a compiled binary, under `<nativesDir>`.
 *
 * Every build of one release carries the same version, and a size can match by
 * chance or on purpose, so neither may decide whether a cached addon is this
 * build's. Each build extracts into `<version>/embedded-<sha256>`, named by its
 * addon's build-time SHA-256, so a build reads only the copy it published and
 * two builds run in turn keep one copy each.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__setAddonFileIoForTests,
	cleanupStaleNativeVersions,
	type EmbeddedAddon,
	type EmbeddedAddonFile,
	embeddedAddonPath,
	extractEmbeddedAddon,
} from "../native/loader-state.js";
import packageJson from "../package.json" with { type: "json" };
import { embeddedAddonFiles } from "../scripts/embed-native";
import { durableWriteCalls, recordingFs } from "./recording-fs";

const version = packageJson.version;
const tag = `${process.platform}-${process.arch}`;
const addonFilenames = [`pi_natives.${tag}.node`];
const loaderDir = path.join(import.meta.dir, "../native");
const repoRoot = path.resolve(import.meta.dir, "../../..");
const DAY_MS = 24 * 60 * 60_000;

function sha256(bytes: string | Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

interface Build {
	readonly binary: string;
	readonly manifest: EmbeddedAddon;
	/** Bytes of each fake addon, by filename. */
	readonly addons: ReadonlyMap<string, string>;
}

/**
 * Compile a probe binary embedding fake addons, as a release build embeds the real ones.
 * Builds "A" and "B" embed addons of the same size and version stamp, different bytes. Build
 * "modern" embeds the x86-64-v2 addon this checkout built and a fake `-modern` addon beside it,
 * as the linux-x64 release embeds its x86-64-v3 one: the modern addon never loads, and the
 * fallback does.
 */
async function compileBuild(root: string, name: "A" | "B" | "modern"): Promise<Build> {
	const dir = path.join(root, name);
	const nativeDir = path.join(dir, "native");
	const modern = name === "modern";
	const fakes = modern ? [`pi_natives.${tag}-modern.node`] : addonFilenames;
	const addons = new Map(
		fakes.map(filename => [filename, `build ${name} ${filename} PI_NATIVES_VERSION_STAMP:${version}\0`]),
	);
	for (const [filename, bytes] of addons) await Bun.write(path.join(nativeDir, filename), bytes);
	if (modern) await fs.copyFile(path.join(loaderDir, addonFilenames[0]), path.join(nativeDir, addonFilenames[0]));
	const embedded = await embeddedAddonFiles({
		platform: process.platform,
		arch: process.arch,
		modern,
		nativeDir,
		version,
	});

	// The manifest the binary carries, read back from a copy of the generated files; dynamic
	// because it is generated into this test's temp dir.
	const manifestDir = path.join(dir, "manifest");
	for (const file in embedded) await Bun.write(path.join(manifestDir, path.basename(file)), embedded[file]);
	const { embeddedAddon: manifest }: { embeddedAddon: EmbeddedAddon } = await import(
		path.join(manifestDir, "embedded-addon.js")
	);

	const files: Record<string, string | Uint8Array> = {};
	for (const file in embedded) files[path.join(loaderDir, path.basename(file))] = embedded[file];
	const entry = path.join(dir, "entry.ts");
	// Each dlopen prints its path and the addons extracted at that moment, so a test can tell
	// which addon was written before which was opened. With PROBE_WORKER_ENV, the start then runs
	// a worker thread given only that environment and PI_NATIVES_DIR, whose lines say "worker".
	await Bun.write(
		entry,
		[
			`import * as fs from "node:fs";`,
			`import * as path from "node:path";`,
			`import { isMainThread } from "node:worker_threads";`,
			`import { loadNative, nativeAddonStatus } from ${JSON.stringify(path.join(loaderDir, "loader-state.js"))};`,
			`const thread = isMainThread ? "" : "worker ";`,
			`const dlopen = process.dlopen;`,
			`process.dlopen = (addonModule, filename, ...rest) => {`,
			`	const versionDir = path.join(process.env.PI_NATIVES_DIR, ${JSON.stringify(version)});`,
			`	const extracted = fs.readdirSync(versionDir, { recursive: true }).filter(file => String(file).endsWith(".node")).sort();`,
			`	console.log(thread + "dlopen " + JSON.stringify({ path: filename, extracted }));`,
			`	return dlopen.call(process, addonModule, filename, ...rest);`,
			`};`,
			`try { loadNative(); console.log(thread + "loaded " + nativeAddonStatus()?.path); } catch (err) { console.log(err instanceof Error ? err.message : String(err)); }`,
			`if (isMainThread && process.env.PROBE_WORKER_ENV) {`,
			`	const env = { PI_NATIVES_DIR: process.env.PI_NATIVES_DIR, ...JSON.parse(process.env.PROBE_WORKER_ENV) };`,
			`	const worker = new Worker(Bun.main, { env });`,
			`	const { promise, resolve } = Promise.withResolvers();`,
			`	worker.addEventListener("close", () => resolve());`,
			`	await promise;`,
			`}`,
		].join("\n"),
	);
	const binary = path.join(dir, process.platform === "win32" ? "probe.exe" : "probe");
	const build = await Bun.build({
		entrypoints: [entry],
		root: repoRoot,
		target: "bun",
		format: "esm",
		files,
		compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
	});
	expect(build.success).toBe(true);
	return { binary, manifest, addons };
}

interface ThreadStart {
	/** The addon it loaded, or null when the load failed. */
	readonly loaded: string | null;
	/** Each dlopen, in order: the path, and the addons extracted below the version directory then. */
	readonly dlopens: { path: string; extracted: string[] }[];
}

interface Start extends ThreadStart {
	/** When the load failed, every path the loader tried, in order: the embedded ones, then the others. */
	readonly tried: string[];
	readonly worker: ThreadStart;
}

/** Start a build once against `nativesDir`, with `env` added to this process's environment. */
async function run(build: Build, nativesDir: string, env: Record<string, string> = {}): Promise<Start> {
	const child = Bun.spawn([build.binary], {
		env: { ...process.env, PI_NATIVES_DIR: nativesDir, ...env },
		stdout: "pipe",
		stderr: "ignore",
	});
	const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	expect(exitCode).toBe(0);
	const lines = output.split("\n");
	const thread = (prefix: string): ThreadStart => ({
		loaded: lines.find(line => line.startsWith(`${prefix}loaded `))?.slice(`${prefix}loaded `.length) ?? null,
		dlopens: lines
			.filter(line => line.startsWith(`${prefix}dlopen `))
			.map(line => JSON.parse(line.slice(`${prefix}dlopen `.length))),
	});
	const main = thread("");
	const tried = lines
		.filter(line => line.startsWith("- ") && line.includes(".node: "))
		.map(line => line.slice(2, line.indexOf(".node: ") + ".node".length));
	if (main.loaded === null && tried.length === 0)
		throw new Error(`the probe neither loaded nor reported a tried path:\n${output}`);
	return { ...main, tried, worker: thread("worker ") };
}

/** Start a build of fake addons once against `nativesDir`; returns the addon path its loader tried first. */
async function start(build: Build, nativesDir: string): Promise<string> {
	const { tried } = await run(build, nativesDir);
	if (tried.length === 0) throw new Error("a build of fake addons loaded one");
	return tried[0];
}

/** Every file under `dir` with the identity a rewrite would change. */
async function snapshot(dir: string): Promise<Record<string, { ino: number; mtimeMs: number; size: number }>> {
	const files: Record<string, { ino: number; mtimeMs: number; size: number }> = {};
	for (const entry of await fs.readdir(dir, { recursive: true })) {
		const stat = await fs.stat(path.join(dir, entry));
		if (stat.isFile()) files[entry] = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size };
	}
	return files;
}

function buildDir(nativesDir: string, build: Build): string {
	return path.dirname(embeddedAddonPath(path.join(nativesDir, version), build.manifest.file));
}

describe("compiled binaries sharing one natives directory", () => {
	let root = "";
	let buildA: Build;
	let buildB: Build;

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-builds-"));
		[buildA, buildB] = await Promise.all([compileBuild(root, "A"), compileBuild(root, "B")]);
		for (const filename of addonFilenames) {
			expect(buildA.addons.get(filename)?.length).toBe(buildB.addons.get(filename)?.length);
		}
		expect(buildA.manifest.file.sha256).not.toBe(buildB.manifest.file.sha256);
	}, 300_000);

	afterAll(async () => {
		if (root) await fs.rm(root, { recursive: true, force: true });
	});

	it("never loads a same-size addon another build left", async () => {
		const nativesDir = path.join(root, "natives-defect");
		await start(buildA, nativesDir);

		const tried = await start(buildB, nativesDir);

		expect(await Bun.file(tried).text()).toBe(buildB.addons.get(addonFilenames[0])!);
		expect(path.dirname(tried)).toBe(buildDir(nativesDir, buildB));
		for (const filename of addonFilenames) {
			expect(await Bun.file(path.join(buildDir(nativesDir, buildA), filename)).text()).toBe(
				buildA.addons.get(filename)!,
			);
		}
	}, 120_000);

	it("extracts each build's addons once when the builds run in turn", async () => {
		const nativesDir = path.join(root, "natives-alternate");
		await start(buildA, nativesDir);
		await start(buildB, nativesDir);
		const afterBothExtracted = await snapshot(nativesDir);

		const tried = await start(buildA, nativesDir);

		expect(await snapshot(nativesDir)).toEqual(afterBothExtracted);
		expect(path.dirname(tried)).toBe(buildDir(nativesDir, buildA));
		expect(Object.keys(afterBothExtracted).sort()).toEqual(
			[buildA, buildB]
				.flatMap(build =>
					addonFilenames.map(filename => path.join(version, path.basename(buildDir(nativesDir, build)), filename)),
				)
				.sort(),
		);
		for (const build of [buildA, buildB]) {
			for (const filename of addonFilenames) {
				expect(await Bun.file(path.join(buildDir(nativesDir, build), filename)).text()).toBe(
					build.addons.get(filename)!,
				);
			}
		}
	}, 120_000);
});

describe.skipIf(process.platform !== "linux" || process.arch !== "x64")(
	"a linux-x64 binary that embeds an x86-64-v3 addon beside its x86-64-v2 one",
	() => {
		let root = "";
		let build: Build;

		beforeAll(async () => {
			if (!nodeFs.existsSync(path.join(loaderDir, addonFilenames[0]))) {
				throw new Error(`no built addon in ${loaderDir}; run \`bun run build:native\``);
			}
			root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-modern-"));
			build = await compileBuild(root, "modern");
		}, 600_000);

		afterAll(async () => {
			if (root) await fs.rm(root, { recursive: true, force: true });
		});

		/** Both addons' extraction paths under `nativesDir`, and each one's path relative to the version directory. */
		function paths(nativesDir: string) {
			const versionDir = path.join(nativesDir, version);
			const modern = embeddedAddonPath(versionDir, build.manifest.modern!);
			const baseline = embeddedAddonPath(versionDir, build.manifest.file);
			return {
				modern,
				baseline,
				modernEntry: path.relative(versionDir, modern),
				baselineEntry: path.relative(versionDir, baseline),
			};
		}

		it("falls back to the x86-64-v2 addon and loads it when the modern one fails to load, extracting it only then", async () => {
			const nativesDir = path.join(root, "natives-modern");
			const { modern, baseline, modernEntry, baselineEntry } = paths(nativesDir);

			const { loaded, dlopens } = await run(build, nativesDir, { PI_NATIVE_VARIANT: "modern" });

			expect(loaded).toBe(baseline);
			// The modern addon is opened first (twice when its failure allows the owned-cache retry), while
			// it is the only addon written; then the x86-64-v2 one is written, opened once, and loads.
			const firstFallback = dlopens.findIndex(open => open.path === baseline);
			expect(firstFallback).toBeGreaterThan(0);
			for (const open of dlopens.slice(0, firstFallback)) {
				expect(open).toEqual({ path: modern, extracted: [modernEntry] });
			}
			expect(dlopens.slice(firstFallback)).toEqual([
				{ path: baseline, extracted: [modernEntry, baselineEntry].sort() },
			]);
		}, 120_000);

		it("loads only the x86-64-v2 addon, and never extracts the modern one, under PI_NATIVE_VARIANT=baseline", async () => {
			const nativesDir = path.join(root, "natives-baseline");
			const { modern, baseline, baselineEntry } = paths(nativesDir);

			const { loaded, dlopens } = await run(build, nativesDir, { PI_NATIVE_VARIANT: "baseline" });

			expect(loaded).toBe(baseline);
			expect(dlopens).toEqual([{ path: baseline, extracted: [baselineEntry] }]);
			expect(await fs.exists(path.dirname(modern))).toBe(false);
		}, 120_000);

		it.each([
			// Without its start's variant the worker would detect the CPU, which names the modern addon on a host with AVX2.
			["no PI_NATIVE_VARIANT", "natives-worker-unset", {}],
			["PI_NATIVE_VARIANT=modern", "natives-worker-modern", { PI_NATIVE_VARIANT: "modern" }],
		] as const)(
			"keeps a worker thread whose own environment holds %s on the x86-64-v2 addon of its PI_NATIVE_VARIANT=baseline start",
			async (_label, dirname, workerEnv) => {
				const nativesDir = path.join(root, dirname);
				const { modern, baseline, baselineEntry } = paths(nativesDir);

				const start = await run(build, nativesDir, {
					PI_NATIVE_VARIANT: "baseline",
					PROBE_WORKER_ENV: JSON.stringify(workerEnv),
				});

				expect(start.loaded).toBe(baseline);
				expect(start.worker).toEqual({
					loaded: baseline,
					dlopens: [{ path: baseline, extracted: [baselineEntry] }],
				});
				expect(await fs.exists(path.dirname(modern))).toBe(false);
			},
			120_000,
		);

		it("keeps its modern addon's idle extraction on a PI_NATIVE_VARIANT=baseline start, and reclaims another build's", async () => {
			const nativesDir = path.join(root, "natives-prune");
			const { modern, baseline } = paths(nativesDir);
			// A modern start writes both: the modern addon fails to load, so the x86-64-v2 one is extracted and loads.
			expect((await run(build, nativesDir, { PI_NATIVE_VARIANT: "modern" })).loaded).toBe(baseline);
			const otherBuild = path.join(nativesDir, version, `embedded-${"0".repeat(64)}`);
			await Bun.write(path.join(otherBuild, addonFilenames[0]), "another build's addon");
			// Both unused for two days, as on a machine that has started only this build's baseline since.
			const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
			for (const dir of [path.dirname(modern), otherBuild]) await fs.utimes(dir, twoDaysAgo, twoDaysAgo);

			expect((await run(build, nativesDir, { PI_NATIVE_VARIANT: "baseline" })).loaded).toBe(baseline);

			expect(await fs.exists(otherBuild)).toBe(false);
			expect(await Bun.file(modern).text()).toBe(build.addons.get(`pi_natives.${tag}-modern.node`)!);
		}, 120_000);
	},
);

describe("a compiled binary whose cache directory cleanup claims during the start", () => {
	// The real addon this checkout built: the load must succeed for the start to count.
	const realAddon = addonFilenames.find(filename => nodeFs.existsSync(path.join(loaderDir, filename)));
	let root = "";
	let binary = "";
	let digest = "";

	beforeAll(async () => {
		if (!realAddon) throw new Error(`no built addon in ${loaderDir}; run \`bun run build:native\``);
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-claimed-"));
		const nativeDir = path.join(root, "native");
		await fs.mkdir(nativeDir);
		await fs.copyFile(path.join(loaderDir, realAddon), path.join(nativeDir, realAddon));
		const embedded = await embeddedAddonFiles({ platform: process.platform, arch: process.arch, nativeDir, version });
		const files: Record<string, string | Uint8Array> = {};
		for (const file in embedded) files[path.join(loaderDir, path.basename(file))] = embedded[file];
		digest = /sha256: "([0-9a-f]{64})"/.exec(String(files[path.join(loaderDir, "embedded-addon.js")]))?.[1] ?? "";
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
		const entry = path.join(root, "entry.ts");
		// With PROBE_CLAIM set, cleanup in another process claims the cache directory (renames
		// it to its private name) right after the loader's check found the addon there. The
		// putback probe restores it after the real dlopen fails, before loadNative catches it.
		// The other modes check a persistent open failure and an unrelated filesystem error.
		await Bun.write(
			entry,
			[
				`import * as fs from "node:fs";`,
				`import * as path from "node:path";`,
				`import { __setAddonFileIoForTests, loadNative } from ${JSON.stringify(path.join(loaderDir, "loader-state.js"))};`,
				`let claimed = null;`,
				`let dir = null;`,
				`let putBack = false;`,
				`let attempts = 0;`,
				`const failureCodes = [];`,
				`const io = { ...fs, statSync(target, ...rest) {`,
				`	const stat = fs.statSync(target, ...rest);`,
				`	if (process.env.PROBE_CLAIM && !claimed && String(target).endsWith(".node") && stat.isFile()) {`,
				`		dir = path.dirname(String(target));`,
				`		claimed = path.join(path.dirname(dir), "." + path.basename(dir) + ".removing.1." + crypto.randomUUID());`,
				`		fs.renameSync(dir, claimed);`,
				`	}`,
				`	return stat;`,
				`} };`,
				`const dlopen = process.dlopen;`,
				`process.dlopen = (addonModule, filename, ...rest) => {`,
				`	if (!dir || filename !== path.join(dir, ${JSON.stringify(realAddon)})) return dlopen.call(process, addonModule, filename, ...rest);`,
				`	attempts++;`,
				`	try {`,
				`		if (process.env.PROBE_CLAIM === "unrelated") fs.statSync(filename);`,
				`		if (process.env.PROBE_CLAIM === "persistent" && fs.existsSync(dir)) fs.renameSync(dir, claimed + ".retry");`,
				`		return dlopen.call(process, addonModule, filename, ...rest);`,
				`	} catch (err) {`,
				`		failureCodes.push(err.code);`,
				`		if (process.env.PROBE_CLAIM === "putback" && !putBack) {`,
				`			fs.renameSync(claimed, dir);`,
				`			putBack = true;`,
				`		}`,
				`		throw err;`,
				`	}`,
				`};`,
				`__setAddonFileIoForTests(io);`,
				`try { loadNative(); console.log(JSON.stringify({ loaded: true, claimed, putBack, attempts, failureCodes })); }`,
				`catch (err) { console.log(JSON.stringify({ loaded: false, claimed, putBack, attempts, failureCodes, error: String(err?.message ?? err).split("\\n").slice(0, 4).join(" | ") })); }`,
			].join("\n"),
		);
		binary = path.join(root, process.platform === "win32" ? "probe.exe" : "probe");
		const build = await Bun.build({
			entrypoints: [entry],
			root: repoRoot,
			target: "bun",
			format: "esm",
			files,
			compile: { outfile: binary, autoloadBunfig: false, autoloadDotenv: false },
		});
		expect(build.success).toBe(true);
	}, 600_000);

	afterAll(async () => {
		if (root) await fs.rm(root, { recursive: true, force: true });
	});

	async function probe(nativesDir: string, claim: "" | "stay" | "putback" | "persistent" | "unrelated") {
		const env: Record<string, string | undefined> = { ...process.env, PI_NATIVES_DIR: nativesDir };
		if (claim) env.PROBE_CLAIM = claim;
		else delete env.PROBE_CLAIM;
		const child = Bun.spawn([binary], { env, stdout: "pipe", stderr: "ignore" });
		const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		expect(exitCode).toBe(0);
		return JSON.parse(output.trim().split("\n").at(-1)!) as {
			loaded: boolean;
			claimed: string | null;
			putBack?: boolean;
			attempts: number;
			failureCodes: string[];
			error?: string;
		};
	}

	it("extracts the addon again and loads it when the directory stays away", async () => {
		const nativesDir = path.join(root, "natives-stay");
		expect(await probe(nativesDir, "")).toMatchObject({ loaded: true, claimed: null });

		const claimedStart = await probe(nativesDir, "stay");

		expect(claimedStart.claimed).toBeString();
		expect(claimedStart).toEqual({
			loaded: true,
			claimed: claimedStart.claimed,
			putBack: false,
			attempts: 2,
			failureCodes: ["ERR_DLOPEN_FAILED"],
		});
		const ownDir = path.join(nativesDir, version, `embedded-${digest}`);
		expect(nodeFs.existsSync(path.join(ownDir, realAddon!))).toBe(true);
	}, 300_000);

	it("loads the addon again when cleanup put the directory back, extracting nothing", async () => {
		const nativesDir = path.join(root, "natives-putback");
		expect(await probe(nativesDir, "")).toMatchObject({ loaded: true, claimed: null });
		const ownAddon = path.join(nativesDir, version, `embedded-${digest}`, realAddon!);
		const { ino } = await fs.stat(ownAddon);

		const claimedStart = await probe(nativesDir, "putback");

		expect(claimedStart).toEqual({
			loaded: true,
			claimed: claimedStart.claimed,
			putBack: true,
			attempts: 2,
			failureCodes: ["ERR_DLOPEN_FAILED"],
		});
		expect((await fs.stat(ownAddon)).ino).toBe(ino);
	}, 300_000);

	it("surfaces a persistent dlopen failure after exactly one owned-cache retry", async () => {
		const nativesDir = path.join(root, "natives-persistent");
		expect(await probe(nativesDir, "")).toMatchObject({ loaded: true, claimed: null });

		const failedStart = await probe(nativesDir, "persistent");

		expect(failedStart).toMatchObject({
			loaded: false,
			putBack: false,
			attempts: 2,
			failureCodes: ["ERR_DLOPEN_FAILED", "ERR_DLOPEN_FAILED"],
		});
		expect(failedStart.error).toContain(path.join(nativesDir, version, `embedded-${digest}`, realAddon!));
	}, 300_000);

	it("does not retry an unrelated filesystem error even when the owned addon is missing", async () => {
		const nativesDir = path.join(root, "natives-unrelated");
		expect(await probe(nativesDir, "")).toMatchObject({ loaded: true, claimed: null });

		const failedStart = await probe(nativesDir, "unrelated");

		expect(failedStart).toMatchObject({ loaded: false, attempts: 1, failureCodes: ["ENOENT"] });
		expect(failedStart.error).toContain("ENOENT");
	}, 300_000);
});

describe("embedded addon extraction", () => {
	let root = "";

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-extract-"));
	});

	afterAll(async () => {
		if (root) await fs.rm(root, { recursive: true, force: true });
	});

	async function manifestFile(
		name: string,
		frameBytes: string,
		declaredBytes = frameBytes,
	): Promise<EmbeddedAddonFile> {
		const zstdPath = path.join(root, `${name}.node.zst`);
		await Bun.write(zstdPath, Bun.zstdCompressSync(Buffer.from(frameBytes)));
		return {
			filename: `${name}.node`,
			size: Buffer.byteLength(declaredBytes),
			sha256: sha256(declaredBytes),
			zstdPath,
		};
	}

	it("replaces a truncated cached addon", async () => {
		const targetDir = path.join(root, "truncated");
		const file = await manifestFile("truncated", "complete addon bytes");
		const target = embeddedAddonPath(targetDir, file);
		await Bun.write(target, "complete addon");

		expect(extractEmbeddedAddon({ file, targetDir })).toBe(target);
		expect(await Bun.file(target).text()).toBe("complete addon bytes");
	});

	it("never writes an addon whose bytes do not match the manifest's digest", async () => {
		const targetDir = path.join(root, "corrupt");
		await fs.mkdir(targetDir);
		// Same size as the declared addon, other bytes: a corrupt frame passes a size check.
		const file = await manifestFile("corrupt", "addon bytes, version 2", "addon bytes, version 1");

		expect(() => extractEmbeddedAddon({ file, targetDir })).toThrow(
			`Embedded addon digest mismatch for corrupt.node: expected sha256 ${sha256("addon bytes, version 1")}, got ${sha256("addon bytes, version 2")}`,
		);
		expect(await fs.readdir(path.dirname(embeddedAddonPath(targetDir, file)))).toEqual([]);
	});

	it("syncs an extracted addon before renaming it into place, and its directory after", async () => {
		const targetDir = path.join(root, "durable");
		await fs.mkdir(targetDir);
		const file = await manifestFile("durable", "durable addon bytes");
		const { io, calls } = recordingFs();

		__setAddonFileIoForTests(io);
		try {
			extractEmbeddedAddon({ file, targetDir });
		} finally {
			__setAddonFileIoForTests(undefined);
		}

		const target = embeddedAddonPath(targetDir, file);
		expect(calls).toEqual(durableWriteCalls(target, path.dirname(target)));
	});

	it("writes again into its directory when cleanup claimed it during the start", async () => {
		const targetDir = path.join(root, "claimed");
		await fs.mkdir(targetDir);
		const file = await manifestFile("claimed", "claimed addon bytes");
		let claimed = false;
		// Cleanup renames a directory away just after the start marked it used (it renames it
		// back, or a later start makes it again); the first write meets no directory.
		const io = {
			...nodeFs,
			openSync(target: nodeFs.PathLike, flags: nodeFs.OpenMode, mode?: nodeFs.Mode | null) {
				if (!claimed) {
					claimed = true;
					nodeFs.rmSync(targetDir, { recursive: true, force: true });
				}
				return nodeFs.openSync(target, flags, mode);
			},
		};

		__setAddonFileIoForTests(io);
		try {
			expect(extractEmbeddedAddon({ file, targetDir })).toBe(embeddedAddonPath(targetDir, file));
		} finally {
			__setAddonFileIoForTests(undefined);
		}
		expect(await Bun.file(embeddedAddonPath(targetDir, file)).text()).toBe("claimed addon bytes");
	});
});

describe("addon cache cleanup", () => {
	it("keeps this build's directory and every build's used within a day, and removes the rest", async () => {
		const nativesDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-cleanup-"));
		const hourAgo = new Date(Date.now() - 60 * 60_000);
		const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
		const current = `${version}-aaaaaaaaaaaa`;
		const dirs: Record<string, { usedAt: Date; kept: boolean }> = {
			// This process's directory stays however old its timestamp.
			[current]: { usedAt: twoDaysAgo, kept: true },
			// Another build of this release, started an hour ago: a build run in turn with this one.
			[`${version}-bbbbbbbbbbbb`]: { usedAt: hourAgo, kept: true },
			// Another build of this release nobody started for two days.
			[`${version}-cccccccccccc`]: { usedAt: twoDaysAgo, kept: false },
			// The layout before build digests, for this release.
			[version]: { usedAt: twoDaysAgo, kept: false },
			// Older releases: one still started, one not.
			"15.10.12": { usedAt: hourAgo, kept: true },
			"15.10.11-dddddddddddd": { usedAt: twoDaysAgo, kept: false },
			// Names that are no addon cache.
			grammars: { usedAt: twoDaysAgo, kept: true },
			"not-a-version": { usedAt: twoDaysAgo, kept: true },
			"19.0.0-beta.1": { usedAt: twoDaysAgo, kept: true },
			[`${version}-not-a-digest`]: { usedAt: twoDaysAgo, kept: true },
		};
		try {
			for (const [name, { usedAt }] of Object.entries(dirs)) {
				await fs.mkdir(path.join(nativesDir, name));
				await fs.utimes(path.join(nativesDir, name), usedAt, usedAt);
			}
			await Bun.write(path.join(nativesDir, "README.txt"), "not a directory");
			await fs.utimes(path.join(nativesDir, "README.txt"), twoDaysAgo, twoDaysAgo);

			const removed = cleanupStaleNativeVersions({ nativesDir, currentDir: path.join(nativesDir, current) });

			const expectRemoved = Object.keys(dirs).filter(name => !dirs[name].kept);
			expect(removed.map(dir => path.basename(dir)).sort()).toEqual(expectRemoved.sort());
			expect((await fs.readdir(nativesDir)).sort()).toEqual(
				[...Object.keys(dirs).filter(name => dirs[name].kept), "README.txt"].sort(),
			);
		} finally {
			await fs.rm(nativesDir, { recursive: true, force: true });
		}
	});

	it("keeps a directory a start marks used while cleanup is checking it", async () => {
		const nativesDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-cleanup-race-"));
		const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
		const used = path.join(nativesDir, `${version}-bbbbbbbbbbbb`);
		try {
			await Bun.write(path.join(used, "pi_natives.node"), "another build's addon");
			await fs.utimes(used, twoDaysAgo, twoDaysAgo);
			let marked = false;
			// A start marks the directory used (`prepareNativeVersionDir`) right after cleanup
			// first read its time.
			const io = {
				...nodeFs,
				statSync(target: nodeFs.PathLike) {
					const stat = nodeFs.statSync(target);
					if (!marked && String(target) === used) {
						marked = true;
						nodeFs.utimesSync(used, new Date(), new Date());
					}
					return stat;
				},
			} as typeof nodeFs;

			__setAddonFileIoForTests(io);
			let removed: string[];
			try {
				removed = cleanupStaleNativeVersions({ nativesDir, currentDir: path.join(nativesDir, "none") });
			} finally {
				__setAddonFileIoForTests(undefined);
			}

			expect(marked).toBe(true);
			expect(removed).toEqual([]);
			expect(await fs.readdir(nativesDir)).toEqual([path.basename(used)]);
			expect(await Bun.file(path.join(used, "pi_natives.node")).text()).toBe("another build's addon");
		} finally {
			await fs.rm(nativesDir, { recursive: true, force: true });
		}
	});

	it("removes what a stopped cleanup left once it is a day old", async () => {
		const nativesDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-cleanup-left-"));
		const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
		const old = `.${version}-cccccccccccc.removing.4242.${crypto.randomUUID()}`;
		const recent = `.${version}-dddddddddddd.removing.4242.${crypto.randomUUID()}`;
		try {
			await fs.mkdir(path.join(nativesDir, old));
			await fs.utimes(path.join(nativesDir, old), twoDaysAgo, twoDaysAgo);
			await fs.mkdir(path.join(nativesDir, recent));

			cleanupStaleNativeVersions({ nativesDir, currentDir: path.join(nativesDir, "none") });

			expect(await fs.readdir(nativesDir)).toEqual([recent]);
		} finally {
			await fs.rm(nativesDir, { recursive: true, force: true });
		}
	});
});
