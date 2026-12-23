import type { BunFile } from "bun";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as parser from "@babel/parser";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";
import {
	AST_CASES,
	FRESH_CASE_AFTER,
	FRESH_CASE_BEFORE,
	MIXED_CASE,
	OWN_BASE_CASE,
	trackedDependency,
} from "./fixtures/legacy-pi-seam-ast-cases";
import {
	loadRank,
	loggedCommonJs,
	nativeTwin,
	type Observed,
	observation,
	observeEntry,
	observingEntry,
	recordRanks,
	twinFacts,
	withoutLoadKeys,
} from "./fixtures/legacy-pi-seam-native-twin";

// Each row loads its sources through the public loader and compares what they do with a native
// twin: the same files imported in a child with no Bun plugin. The text Bun runs is the file's own
// when every function's text and every position probe equal the twin's; a reach that the load owns
// returns the record that the load evaluated under its own key, of the file the twin's reach gives.

const ROW_TIMEOUT_MS = 60_000;
const tempRoots: string[] = [];

afterAll(async () => {
	for (const dir of tempRoots) await removeWithRetries(dir);
});

async function writeRoot(files: Record<string, string>): Promise<string> {
	// realpath: Bun names a module by its real path (macOS /var ↔ /private/var).
	const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-legacy-ast-")));
	tempRoots.push(root);
	for (const [name, text] of Object.entries(files)) await Bun.write(path.join(root, name), text);
	return root;
}

/**
 * Reads of each of `files` through `Bun.file().text()` and `fs.readFileSync` while `run` runs, in
 * the order of `files`. The load's walk reads each graph file so. A file whose every reach sits in
 * a function runs none of them while it loads, so for it a read is a discovery edge.
 */
async function readsDuring(files: readonly string[], run: () => Promise<unknown>): Promise<number[]> {
	const reads = files.map(() => 0);
	const count = (file: unknown) => {
		const index = files.indexOf(String(file));
		if (index !== -1) reads[index]++;
	};
	const originalFile = Bun.file;
	const originalRead = fs.readFileSync;
	const fileSpy = spyOn(Bun, "file").mockImplementation(
		new Proxy(originalFile, {
			apply(target, receiver, args) {
				const handle: BunFile = Reflect.apply(target, receiver, args);
				if (!files.includes(args[0])) return handle;
				const text = handle.text.bind(handle);
				handle.text = () => {
					count(args[0]);
					return text();
				};
				return handle;
			},
		}),
	);
	const syncSpy = spyOn(fs, "readFileSync").mockImplementation(
		new Proxy(originalRead, {
			apply(target, receiver, args) {
				count(args[0]);
				return Reflect.apply(target, receiver, args);
			},
		}),
	);
	try {
		await run();
	} finally {
		syncSpy.mockRestore();
		fileSpy.mockRestore();
	}
	return reads;
}

/** Rewrite `file` and keep its times, so only its content can tell a later load that it changed. */
async function editFile(file: string, text: string): Promise<void> {
	const before = await fs.promises.stat(file);
	await Bun.write(file, text);
	await fs.promises.utimes(file, before.atimeMs / 1000, before.mtimeMs / 1000);
	expect((await fs.promises.stat(file)).mtimeMs, "the edit keeps the file's mtime").toBe(before.mtimeMs);
}

describe("legacy Pi Babel AST behavior baseline", () => {
	test(
		"rewrites exact source bytes with Babel binding semantics",
		async () => {
			const log = "omp.test.legacy-ast.bytes";
			const root = await writeRoot({
				"package.json": JSON.stringify({ name: "ast-bytes", version: "1.0.0", type: "module" }),
				...trackedDependency(log),
				"index.js": observingEntry(
					log,
					AST_CASES.map(testCase => testCase.file),
				),
				...Object.fromEntries(AST_CASES.map(testCase => [testCase.file, testCase.source])),
			});

			const loaded = await observeEntry(() => loadLegacyPiModule(path.join(root, "index.js")));
			const native = await nativeTwin(root, "index.js");

			// Every case's function texts, positions, call results and errors, apart from keys: the
			// text Bun ran is the file's own, `(0, require)` included, and each reach ends where the
			// native twin's does.
			expect(twinFacts(loaded)).toEqual(twinFacts(native));
			// `tracked-dep` evaluated once, as the load's own record, so every reach that the native
			// twin's record answers is answered by the load's.
			const { entry } = observation(loaded);
			expect(loadRank(entry)).not.toBeNull();
			expect(recordRanks(loaded)).toEqual([loadRank(entry)]);

			// A case whose every reach to `tracked-dep` Babel shadows adds no graph edge to it, and a
			// case with an unshadowed reach adds one, each in a load of that case alone. Each such load
			// succeeds exactly where the case's native import does, so no count of zero comes from a
			// load that stopped before its walk.
			const nativeFiles = observation(native).files;
			const discovery: Record<string, { discovers: boolean; loads: boolean }> = {};
			for (const testCase of AST_CASES) {
				const caseRoot = await writeRoot({
					"package.json": JSON.stringify({ name: "ast-discovery", version: "1.0.0", type: "module" }),
					...trackedDependency(`${log}.${testCase.file}`),
					[testCase.file]: testCase.source,
				});
				let loads = false;
				const [reads] = await readsDuring([path.join(caseRoot, "node_modules", "tracked-dep", "index.js")], () =>
					loadLegacyPiModule(path.join(caseRoot, testCase.file)).then(
						() => {
							loads = true;
						},
						() => {},
					),
				);
				discovery[testCase.file] = { discovers: reads > 0, loads };
			}
			expect(discovery).toEqual(
				Object.fromEntries(
					AST_CASES.map(testCase => {
						const nativeFile = nativeFiles[testCase.file];
						const nativeLoads = isRecord(nativeFile) && !("failed" in nativeFile);
						return [testCase.file, { discovers: testCase.discovers, loads: nativeLoads }];
					}),
				),
			);
		},
		ROW_TIMEOUT_MS,
	);

	test(
		"pins an own-base dependency without rewriting relative or shadowed calls",
		async () => {
			const log = "omp.test.legacy-ast.own-base";
			const root = await writeRoot({
				// No `type`: `sibling.js` is CommonJS, the files with ES syntax are ES modules.
				"package.json": JSON.stringify({ name: "ast-own-base", version: "1.0.0" }),
				...trackedDependency(log),
				"sibling.js": loggedCommonJs(log, "{ sibling: true }"),
				"own-base.ts": OWN_BASE_CASE,
				"index.js": observingEntry(log, ["own-base.ts"]),
			});
			const loaded = await observeEntry(() => loadLegacyPiModule(path.join(root, "index.js")));
			const native = await nativeTwin(root, "index.js");

			// The own-base call returns `tracked-dep`, `"./sibling"` resolves from the file's own
			// directory, and the local, `other` and `makeRequire` callees and the `"./anchor"` base
			// each give the native twin's value or error.
			expect(twinFacts(loaded)).toEqual(twinFacts(native));
			const { entry, records } = observation(loaded);
			expect(records.map(record => path.basename(record.file))).toEqual(["index.js", "sibling.js"]);
			// `tracked-dep` reaches no graph file, so it stays native; `sibling.js`, a relative reach, is the load's.
			expect(recordRanks(loaded)).toEqual([null, loadRank(entry)]);
			expect(loadRank(entry)).not.toBeNull();
		},
		ROW_TIMEOUT_MS,
	);

	test(
		"keeps mixed import and require rewrites byte-identical after a cached analysis",
		async () => {
			const log = "omp.test.legacy-ast.cached";
			const root = await writeRoot({
				"package.json": JSON.stringify({ name: "ast-cached", version: "1.0.0", type: "module" }),
				...trackedDependency(log),
				"mixed.ts": MIXED_CASE,
				"index.js": observingEntry(log, ["mixed.ts"]),
			});
			const entryPath = path.join(root, "index.js");

			const parse = spyOn(parser, "parse");
			let first: Observed;
			let second: Observed;
			let reparsed: number;
			try {
				first = await observeEntry(() => loadLegacyPiModule(entryPath));
				const parsedBefore = parse.mock.calls.length;
				second = await observeEntry(() => loadLegacyPiModule(entryPath));
				reparsed = parse.mock.calls.length - parsedBefore;
			} finally {
				parse.mockRestore();
			}
			const native = await nativeTwin(root, "index.js");

			// Both loads of the unchanged text: the text is the file's own, and `value`, `named` and
			// `required` are the newest record of `tracked-dep`, as natively.
			const { files: nativeFiles } = observation(native);
			expect(observation(withoutLoadKeys(first)).files).toEqual(nativeFiles);
			expect(observation(withoutLoadKeys(second)).files).toEqual(nativeFiles);
			// Each load evaluated its own record of `tracked-dep`, under its own key.
			const firstRank = loadRank(observation(first).entry);
			const secondRank = loadRank(observation(second).entry);
			expect(firstRank).not.toBeNull();
			expect(secondRank).not.toBe(firstRank);
			expect(recordRanks(second)).toEqual([firstRank, secondRank]);
			// The second load reused the analysis of the unchanged text.
			expect(reparsed).toBe(0);
		},
		ROW_TIMEOUT_MS,
	);

	test(
		"uses a fresh analysis when extension source content changes",
		async () => {
			const log = "omp.test.legacy-ast.fresh";
			const root = await writeRoot({
				"package.json": JSON.stringify({ name: "ast-fresh", version: "1.0.0", type: "module" }),
				...trackedDependency(log),
				"other.cjs": loggedCommonJs(log, "{ other: true }"),
				"fresh.ts": FRESH_CASE_BEFORE,
				"index.js": observingEntry(log, ["fresh.ts"]),
			});
			const entryPath = path.join(root, "index.js");

			const first = await observeEntry(() => loadLegacyPiModule(entryPath));
			await editFile(path.join(root, "fresh.ts"), FRESH_CASE_AFTER);
			const second = await observeEntry(() => loadLegacyPiModule(entryPath));
			const native = await nativeTwin(root, "index.js");

			// The reload ran the new text as written: its new reach to `./other.cjs` and its `require`
			// of `tracked-dep` give what they give natively.
			expect(observation(withoutLoadKeys(second)).files).toEqual(observation(native).files);
			// A fresh analysis holds `other.cjs` in the reload's graph, so its reach returns the reload's record;
			// `tracked-dep` is outside that graph and in the first load's, so the reload's `require` gets that record.
			const firstRank = loadRank(observation(first).entry);
			const secondRank = loadRank(observation(second).entry);
			expect(firstRank).not.toBeNull();
			expect(secondRank).not.toBe(firstRank);
			expect(observation(second).records.map(record => path.basename(record.file))).toEqual([
				"index.js",
				"other.cjs",
			]);
			expect(recordRanks(second)).toEqual([firstRank, secondRank]);
		},
		ROW_TIMEOUT_MS,
	);
});
