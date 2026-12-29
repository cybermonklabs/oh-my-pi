import { afterAll, beforeAll, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import { SessionHistoryNotLoadedError, type SessionReducer } from "@oh-my-pi/pi-coding-agent";
import {
	bindPreparedExtensions,
	importExtensionModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	__resetLegacyPiResolutionCache,
	loadLegacyPiModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { buildResumeRecordCandidate, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { branchFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import * as reducerRegistry from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import {
	decodeReducerState,
	foldSessionReducers,
	registerSessionReducer,
	sessionReducersDigest,
	SessionReducerReads,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";
import { relayKinds, relayReads, relayReducer } from "./resume-record-relay-kinds";

beforeAll(async () => {
	const prepared = await importExtensionModule(`${import.meta.dir}/session-reducers-extension.ts`, process.cwd());
	expect((await bindPreparedExtensions([prepared], process.cwd())).errors).toEqual([]);
});
afterAll(() => setSystemTime());

it("builds each reducer's state on a previous record's, through a JSON round trip under a moving clock, as from every entry", () => {
	const session = SessionManager.inMemory();
	session.appendModelChange("anthropic/test-model");
	session.appendMessage({ role: "user", content: "pending request", timestamp: 123 });
	session.appendCustomEntry("session_exit", { kind: "normal", reason: "done", recordedAt: "2026-12-01T00:00:00Z" });
	session.appendCustomEntry("session_exit", { kind: "fatal", reason: "failed", recordedAt: "2026-12-02T00:00:00Z" });
	session.appendCustomMessageEntry("relay-message", "card", true, { event_id: "7" });
	session.appendCustomEntry("relay-replay-delivered", { event_id: "7", at: 10 });
	session.appendCustomEntry("relay-replay-delivered", { event_id: "7", at: 999 });
	session.appendResetBoundary();
	const leaf = session.getLeafId()!;
	session.appendMessage({ role: "user", content: "side branch", timestamp: 124 });
	session.branch(leaf);
	session.appendMessage({ role: "user", content: "selected branch", timestamp: 125 });
	const entries = session.getEntries();
	const path = new Set(session.getBranch().map(entry => entry.id));
	for (let split = 0; split <= entries.length; split++) {
		const builtAt = Date.parse("2026-12-03T00:00:00Z") + split;
		setSystemTime(new Date(1000 + split));
		const first = foldSessionReducers(entries.slice(0, split), path, builtAt - 1);
		setSystemTime(new Date(100_000 - split));
		const composed = foldSessionReducers(entries.slice(split), path, builtAt, JSON.parse(JSON.stringify(first)));
		const anew = foldSessionReducers(entries, path, builtAt);
		for (const id of Object.keys(anew.states))
			expect(decodeReducerState(composed, id), `${id} at split ${split}`).toEqual(decodeReducerState(anew, id));
	}
});

it("refuses a record when a reducer version, module hash or captured setting changes", () => {
	const reducer: SessionReducer<{ count: number }, number> = {
		id: "fixture.digest",
		version: 1,
		scope: "file",
		retains: "the count of entries",
		init: () => ({ count: 0 }),
		step: state => {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => typeof state === "object" && state !== null && "count" in state,
	};
	const options = { moduleHash: "module-a", settings: { window: 25, nested: { a: 1, b: 2 } } };
	registerSessionReducer(reducer, options);
	const digest = sessionReducersDigest();
	registerSessionReducer(reducer, { moduleHash: "module-a", settings: { nested: { b: 2, a: 1 }, window: 25 } });
	expect(sessionReducersDigest()).toBe(digest);
	const session = SessionManager.inMemory();
	const keep = session.appendMessage({ role: "user", content: "kept", timestamp: 1 });
	const entry = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	expect(readResumeRecord(entry)).toBeDefined();
	for (const [version, moduleHash, window] of [
		[2, "module-a", 25],
		[1, "module-b", 25],
		[1, "module-a", 50],
	] as const) {
		registerSessionReducer({ ...reducer, version }, { moduleHash, settings: { window, nested: { a: 1, b: 2 } } });
		expect(readResumeRecord(entry)).toBeUndefined();
	}
	registerSessionReducer(reducer, options);
	expect(readResumeRecord(entry)).toBeDefined();
	const broken = {
		...entry,
		resume: {
			...entry.resume!,
			reducers: {
				...entry.resume!.reducers!,
				states: { ...entry.resume!.reducers!.states, [usageReducer.id]: "invalid compressed state" },
			},
		},
	};
	expect(readResumeRecord(broken)).toBeUndefined();
});

it("folds reducer states from each entry in the form its stored line holds", () => {
	const texts: SessionReducer<{ texts: string[] }, string[]> = {
		id: "fixture.user-texts",
		version: 1,
		scope: "file",
		retains: "every user message's text",
		init: () => ({ texts: [] }),
		step(state, entry) {
			if (entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string") {
				state.texts.push(entry.message.content);
			}
		},
		read: state => state.texts,
		validate: (state): state is { texts: string[] } =>
			typeof state === "object" && state !== null && "texts" in state,
	};
	registerSessionReducer(texts);
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", content: "private body", timestamp: 1 });
	const carried = session.appendCustomEntry("fixture.copy-once", { text: "private body" });
	const keep = session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const entries = session.getEntries();
	const copies = new Map<string, number>();
	const candidate = buildResumeRecordCandidate({
		sessionId: session.getSessionId(),
		entries: entries.slice(0, -1),
		path: session.getBranch(compaction.parentId!),
		compaction,
		copy: entry => {
			copies.set(entry.id, (copies.get(entry.id) ?? 0) + 1);
			return JSON.parse(JSON.stringify(entry).replaceAll("private body", "masked body"));
		},
	});
	expect(decodeReducerState(candidate!.reducers, texts.id)).toEqual({ texts: ["masked body"] });
	expect(candidate!.carried.find(item => item.entry.id === carried)?.entry).toMatchObject({
		data: { text: "masked body" },
	});
	expect([...copies.values()]).toEqual([1, 1]);
});

it("keeps the imported module hash when a prepared factory is rebound after its file changes", async () => {
	using root = TempDir.createSync("@reducer-module-");
	const file = root.join("extension.ts");
	const source = `import { branchTimeReducer } from ${JSON.stringify(`${import.meta.dir}/session-reducers-extension.ts`)};
export default api => api.registerSessionReducer({ ...branchTimeReducer, id: ${JSON.stringify(`fixture.rebound-hash.${root.path()}`)} });
`;
	await Bun.write(file, source);
	const prepared = await importExtensionModule(file, root.path());
	expect(prepared.error).toBeNull();
	const expected = new Bun.CryptoHasher("sha256").update(source).digest("hex");
	expect(prepared.moduleHash).toBe(expected);
	await Bun.write(file, `${source}// changed after import\n`);
	const result = await bindPreparedExtensions([prepared], root.path());
	expect(result.errors).toEqual([]);
	expect(result.extensions[0]!.moduleHash).toBe(expected);
});

// A reload must run the source its module hash names. If it ran a later read of the file instead, an edit landing
// mid-reload would put new reducer code under the old hash: a stored state from the old code would be read as current.
it("runs a reloaded extension's reducer from the source its module hash names when the file changes mid-reload", async () => {
	using root = TempDir.createSync("@reducer-reload-");
	const file = root.join("extension.ts");
	const id = `fixture.reload-hash.${root.path()}`;
	const source = (label: string) => `export default api => api.registerSessionReducer({
	id: ${JSON.stringify(id)},
	version: 1,
	scope: "file",
	retains: "the label its module was written with",
	init: () => ${JSON.stringify(label)},
	step: () => undefined,
	read: state => state,
	validate: state => typeof state === "string",
});
`;
	const load = async () => {
		const prepared = await importExtensionModule(file, root.path());
		expect(prepared.error).toBeNull();
		expect((await bindPreparedExtensions([prepared], root.path())).errors).toEqual([]);
		return prepared.moduleHash;
	};
	const label = () => decodeReducerState(foldSessionReducers([], new Set(), 0), id);
	await Bun.write(file, source("old"));
	const oldHash = await load();
	const snapshot = foldSessionReducers([], new Set(), 0);
	expect(decodeReducerState(snapshot, id)).toBe("old");

	// The reload's first read of the file returns the old content and then leaves the new one on disk.
	const realPath = fs.realpathSync(file);
	const realFile = Bun.file.bind(Bun);
	let edited = false;
	const spy = spyOn(Bun, "file").mockImplementation(((target: string | URL, options?: BlobPropertyBag) => {
		const handle = realFile(target, options);
		if (edited || target !== realPath) return handle;
		return new Proxy(handle, {
			get(blob, prop) {
				if (prop !== "text" && prop !== "bytes") {
					const value: unknown = Reflect.get(blob, prop);
					return typeof value === "function" ? value.bind(blob) : value;
				}
				return async () => {
					const content = prop === "text" ? await blob.text() : await blob.bytes();
					edited = true;
					await Bun.write(realPath, source("new"));
					return content;
				};
			},
		});
	}) as typeof Bun.file);
	try {
		expect(await load()).toBe(oldHash);
	} finally {
		spy.mockRestore();
	}
	expect(edited).toBe(true);
	expect(label()).toBe("old");
	expect(reducerRegistry.validReducerSnapshot(snapshot)).toBe(true);

	// Once a reload runs the edited source, the state stored under the old one is refused.
	expect(await load()).not.toBe(oldHash);
	expect(label()).toBe("new");
	expect(reducerRegistry.validReducerSnapshot(snapshot)).toBe(false);
});

const sha256 = (content: Uint8Array | string): string => new Bun.CryptoHasher("sha256").update(content).digest("hex");

/** A reducer whose state is the label its module was written with. */
function labelReducerSource(id: string, label: string): string {
	return `{
	id: ${JSON.stringify(id)},
	version: 1,
	scope: "file",
	retains: "the label its module was written with",
	init: () => ${JSON.stringify(label)},
	step: () => undefined,
	read: state => state,
	validate: state => typeof state === "string",
}`;
}

/** Bind prepared extension `prepared` in `root` and return its module hash; the import and the binding must succeed. */
async function bindForHash(root: TempDir, prepared: PreparedExtension): Promise<string | undefined> {
	expect(prepared.error).toBeNull();
	expect((await bindPreparedExtensions([prepared], root.path())).errors).toEqual([]);
	return prepared.moduleHash;
}

// Two reloads overlap when the second reads an edited file before the first has run the source it read. The first must
// still run its own source: if it ran the second's, it would put new reducer code under the old module hash, and a
// state stored by the old code would be read as current. `editDependencies` edits other files of the graph alongside
// the entry; what each load runs of them falls under the reducer's `version`, so only the entry's result is checked.
async function expectOverlappingReloadsToRunTheirOwnSource(
	root: TempDir,
	file: string,
	id: string,
	source: (label: string) => string,
	editDependencies: () => Promise<void> = async () => {},
): Promise<void> {
	const label = () => decodeReducerState(foldSessionReducers([], new Set(), 0), id);
	await Bun.write(file, source("old"));
	const oldHash = await bindForHash(root, await importExtensionModule(file, root.path()));
	expect(oldHash).toBe(sha256(source("old")));
	const snapshot = foldSessionReducers([], new Set(), 0);
	expect(label()).toBe("old");

	// Each reload stops at its read of held/package.json: it reads that file after it read the extension's source
	// and before it runs it.
	const manifest = fs.realpathSync(root.join("held", "package.json"));
	const holds = [0, 1].map(() => ({ reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }));
	let reads = 0;
	const realFile = Bun.file.bind(Bun);
	const spy = spyOn(Bun, "file").mockImplementation(((target: string | URL, options?: BlobPropertyBag) => {
		const handle = realFile(target, options);
		if (target !== manifest) return handle;
		return new Proxy(handle, {
			get(blob, prop) {
				const hold = prop === "json" ? holds[reads] : undefined;
				if (!hold) {
					const value: unknown = Reflect.get(blob, prop);
					return typeof value === "function" ? value.bind(blob) : value;
				}
				reads++;
				return async () => {
					hold.reached.resolve();
					await hold.release.promise;
					return blob.json();
				};
			},
		});
	}) as typeof Bun.file);
	const startReload = async (hold: (typeof holds)[number]) => {
		// The first load cached what it read of the dependency's package; without that cache the reload reads it again.
		__resetLegacyPiResolutionCache();
		const pending = importExtensionModule(file, root.path());
		const finishedWithoutHold = await Promise.race([
			hold.reached.promise.then(() => false),
			pending.then(() => true),
		]);
		expect(finishedWithoutHold).toBe(false);
		return { pending };
	};
	try {
		// A reload of an unchanged graph is the extension's last load and runs nothing (reloadLegacyPiModule's graph
		// cache). An edit to a dependency the walk reads makes the first reload evaluate the graph again, while the
		// entry, and so its module hash, stays the old one.
		await Bun.write(root.join("held", "dependency.cjs"), "module.exports = { reloaded: true };\n");
		const first = await startReload(holds[0]);
		await Bun.write(file, source("new"));
		await editDependencies();
		const second = await startReload(holds[1]);

		holds[0].release.resolve();
		expect(await bindForHash(root, await first.pending)).toBe(oldHash);
		expect(label()).toBe("old");
		expect(reducerRegistry.validReducerSnapshot(snapshot)).toBe(true);

		holds[1].release.resolve();
		expect(await bindForHash(root, await second.pending)).toBe(sha256(source("new")));
		expect(label()).toBe("new");
		expect(reducerRegistry.validReducerSnapshot(snapshot)).toBe(false);
	} finally {
		for (const hold of holds) hold.release.resolve();
		spy.mockRestore();
	}
}

it("runs each overlapping reload of a CommonJS extension from the source its module hash names", async () => {
	using root = TempDir.createSync("@reducer-overlap-cjs-");
	await Bun.write(root.join("held", "package.json"), "{}\n");
	await Bun.write(root.join("held", "dependency.cjs"), "module.exports = {};\n");
	const id = `fixture.overlap-cjs.${root.path()}`;
	await expectOverlappingReloadsToRunTheirOwnSource(
		root,
		root.join("extension.cjs"),
		id,
		label => `require("./held/dependency.cjs");
module.exports = api => api.registerSessionReducer(${labelReducerSource(id, label)});
`,
	);
});

it("runs each overlapping reload of an extension another extension require()s from the source its module hash names", async () => {
	using root = TempDir.createSync("@reducer-overlap-required-");
	await Bun.write(root.join("held", "package.json"), "{}\n");
	await Bun.write(root.join("held", "dependency.cjs"), "module.exports = {};\n");
	const file = root.join("extension.ts");
	const id = `fixture.overlap-required.${root.path()}`;
	const source = (label: string) => `import "./held/dependency.cjs";
export default api => api.registerSessionReducer(${labelReducerSource(id, label)});
`;
	// Another extension's require() of the file makes every later load of it take the synchronous source path.
	await Bun.write(file, source("old"));
	await Bun.write(root.join("requirer.ts"), `require("./extension.ts");\nexport default () => {};\n`);
	expect((await importExtensionModule(root.join("requirer.ts"), root.path())).error).toBeNull();
	await expectOverlappingReloadsToRunTheirOwnSource(root, file, id, source);
});

it("runs each overlapping reload of an ES module extension from the source its module hash names while its third-party dependency changes", async () => {
	using root = TempDir.createSync("@reducer-overlap-esm-");
	await Bun.write(root.join("package.json"), JSON.stringify({ name: "overlap-esm", type: "module" }));
	await Bun.write(root.join("held", "package.json"), "{}\n");
	await Bun.write(root.join("held", "dependency.cjs"), "module.exports = {};\n");
	// Imports inside a third-party package carry no reload tag: Bun evaluates `inner` once per process.
	await Bun.write(
		root.join("node_modules", "outer", "package.json"),
		JSON.stringify({ name: "outer", type: "module", main: "index.js" }),
	);
	await Bun.write(root.join("node_modules", "outer", "index.js"), 'export { inner } from "inner";\n');
	await Bun.write(
		root.join("node_modules", "inner", "package.json"),
		JSON.stringify({ name: "inner", type: "module", main: "index.js" }),
	);
	await Bun.write(root.join("node_modules", "inner", "index.js"), 'export const inner = "old";\n');
	const id = `fixture.overlap-esm.${root.path()}`;
	await expectOverlappingReloadsToRunTheirOwnSource(
		root,
		root.join("extension.ts"),
		id,
		label => `import "./held/dependency.cjs";
import { inner } from "outer";
void inner;
export default api => api.registerSessionReducer(${labelReducerSource(id, label)});
`,
		() => Bun.write(root.join("node_modules", "inner", "index.js"), 'export const inner = "new";\n').then(() => {}),
	);
});

// Load-time hooks stay installed for the life of the process, and Bun asks only the first one whose filter matches a
// path. A file another extension's graph hooked as a CommonJS dependency is therefore served by that older hook when
// it is loaded as an extension itself; the hook must still run the bytes this load read, in the form this load gave
// them, not a later read of the file.
it("runs a .js extension from the bytes its module hash names when another extension's graph hooked it as CommonJS", async () => {
	using root = TempDir.createSync("@reducer-hooked-js-");
	// The package type makes another graph's walk take every `.js` file for CommonJS; an extension entry is not.
	await Bun.write(root.join("package.json"), JSON.stringify({ name: "hooked-js", type: "commonjs" }));
	const file = root.join("shared.js");
	const id = `fixture.hooked-js.${root.path()}`;
	const source = (label: string) =>
		`export default api => api.registerSessionReducer(${labelReducerSource(id, label)});\n`;
	await Bun.write(file, source("old"));
	// The other extension reaches the file only through an import it never runs, so it never evaluates it.
	await Bun.write(
		root.join("importer.ts"),
		'export const later = () => import("./shared.js");\nexport default () => {};\n',
	);
	expect((await importExtensionModule(root.join("importer.ts"), root.path())).error).toBeNull();

	// The load's read of the file returns the old content and then leaves the new one on disk.
	const realPath = fs.realpathSync(file);
	const realFile = Bun.file.bind(Bun);
	let edited = false;
	const spy = spyOn(Bun, "file").mockImplementation(((target: string | URL, options?: BlobPropertyBag) => {
		const handle = realFile(target, options);
		if (edited || target !== realPath) return handle;
		return new Proxy(handle, {
			get(blob, prop) {
				if (prop !== "text" && prop !== "bytes") {
					const value: unknown = Reflect.get(blob, prop);
					return typeof value === "function" ? value.bind(blob) : value;
				}
				return async () => {
					const content = prop === "text" ? await blob.text() : await blob.bytes();
					edited = true;
					await Bun.write(realPath, source("new"));
					return content;
				};
			},
		});
	}) as typeof Bun.file);
	let prepared: PreparedExtension;
	try {
		prepared = await importExtensionModule(file, root.path());
	} finally {
		spy.mockRestore();
	}
	expect(edited).toBe(true);
	expect(await bindForHash(root, prepared)).toBe(sha256(source("old")));
	expect(decodeReducerState(foldSessionReducers([], new Set(), 0), id)).toBe("old");
});

it("hashes the exact bytes of an extension whose file starts with a byte-order mark", async () => {
	using root = TempDir.createSync("@reducer-bom-");
	const file = root.join("extension.ts");
	const id = `fixture.bom.${root.path()}`;
	const bytes = Buffer.concat([
		Buffer.from([0xef, 0xbb, 0xbf]),
		Buffer.from(`export default api => api.registerSessionReducer(${labelReducerSource(id, "bom")});\n`),
	]);
	await Bun.write(file, bytes);
	expect(await bindForHash(root, await importExtensionModule(file, root.path()))).toBe(sha256(bytes));
	expect(decodeReducerState(foldSessionReducers([], new Set(), 0), id)).toBe("bom");
});

it("loads .ts, .cjs and .js extensions cold, again and in overlapping parallel loads, each under the hash of its bytes", async () => {
	using root = TempDir.createSync("@reducer-entry-kinds-");
	await Bun.write(root.join("package.json"), JSON.stringify({ name: "entry-kinds" }));
	await Bun.write(root.join("esm", "package.json"), JSON.stringify({ name: "entry-kinds-esm", type: "module" }));
	const files = [
		{ file: root.join("typescript.ts"), source: "export default (api: unknown) => { void api; };\n" },
		{ file: root.join("commonjs.cjs"), source: "module.exports = api => { void api; };\n" },
		{ file: root.join("untyped.js"), source: "export default function (api) { void api; }\n" },
		{ file: root.join("esm", "module.js"), source: "export default function (api) { void api; }\n" },
	].map(({ file, source }) => ({ file, source, hash: sha256(source) }));
	for (const { file, source } of files) await Bun.write(file, source);
	const loadAll = (entries: typeof files) =>
		Promise.all(
			entries.map(async ({ file, hash }) => {
				const prepared = await importExtensionModule(file, root.path());
				expect(prepared.error).toBeNull();
				expect(prepared.moduleHash).toBe(hash);
			}),
		);

	for (const entry of files) await loadAll([entry]);
	for (const entry of files) await loadAll([entry]);
	await loadAll([...files, ...files, ...files]);
});

// Bun runs a `.js` or `.jsx` file whose source is a script using `module.exports` as CommonJS when its package declares
// no type. Such an extension must load, whatever loaded before it.
for (const extension of [".js", ".jsx"]) {
	it(`loads a CommonJS ${extension} extension in a package with no type cold, after an edit and after another extension's graph hooked it`, async () => {
		using root = TempDir.createSync("@reducer-commonjs-js-");
		await Bun.write(root.join("package.json"), JSON.stringify({ name: "commonjs-js" }));
		const file = root.join(`extension${extension}`);
		const id = `fixture.commonjs-js.${file}`;
		const source = (label: string) =>
			`module.exports = function (api) {\n\tapi.registerSessionReducer(${labelReducerSource(id, label)});\n};\n`;
		const loadAs = async (label: string) => {
			await Bun.write(file, source(label));
			expect(await bindForHash(root, await importExtensionModule(file, root.path()))).toBe(sha256(source(label)));
			expect(decodeReducerState(foldSessionReducers([], new Set(), 0), id)).toBe(label);
		};

		await loadAs("cold");
		await loadAs("edited");
		// The other extension reaches the file only through an import it never runs.
		await Bun.write(
			root.join("importer.ts"),
			`export const later = () => import("./extension${extension}");\nexport default () => {};\n`,
		);
		expect((await importExtensionModule(root.join("importer.ts"), root.path())).error).toBeNull();
		await loadAs("hooked");
	});
}

it("runs a .js extension with ES module syntax as an ES module, also in a commonjs-typed package and when it calls require()", async () => {
	using root = TempDir.createSync("@reducer-esm-js-");
	await Bun.write(root.join("typed", "package.json"), JSON.stringify({ name: "typed-commonjs", type: "commonjs" }));
	await Bun.write(root.join("mixed", "package.json"), JSON.stringify({ name: "mixed-syntax" }));
	// An ES module has no `module` binding; a CommonJS module has its own.
	const entries = [
		{ file: root.join("typed", "extension.js"), source: "export default function (api) { void api; }\n" },
		{
			file: root.join("mixed", "extension.js"),
			source: 'const os = require("node:os");\nexport default function (api) { void os, api; }\n',
		},
	].map(({ file, source }) => ({ file, source: `${source}export const moduleBinding = typeof module;\n` }));
	for (const { file, source } of entries) {
		await Bun.write(file, source);
		const prepared = await importExtensionModule(file, root.path());
		expect(prepared.error).toBeNull();
		expect(prepared.moduleHash).toBe(sha256(source));
		expect(Reflect.get(Object(await loadLegacyPiModule(file)), "moduleBinding")).toBe("undefined");
	}
});

// A hook another plugin registered first serves the entry in place of the extension graph's hooks, so the code that
// runs is not the bytes the load read. The load must fail rather than report those bytes' hash.
it("fails the load instead of naming bytes it did not run when a hook outside the extension graph serves the entry", async () => {
	using root = TempDir.createSync("@reducer-foreign-hook-");
	const file = root.join("extension.ts");
	await Bun.write(file, "export default () => {};\n");
	const realPath = fs.realpathSync(file);
	// The hook matches only this fixture's path, so it changes nothing else in the process it stays registered in.
	Bun.plugin({
		name: `fixture-foreign-entry-hook:${realPath}`,
		setup(build) {
			build.onLoad({ filter: new RegExp(`^${RegExp.escape(realPath)}\\?mtime=\\d+$`), namespace: "file" }, () => ({
				contents: "export default () => {};\n",
				loader: "ts",
			}));
		},
	});

	const prepared = await importExtensionModule(file, root.path());

	expect(prepared.factory).toBeNull();
	expect(prepared.moduleHash).toBeUndefined();
	expect(prepared.error).toBe(
		`Failed to load extension: Extension entry ${realPath} did not load from the bytes this load read`,
	);
});

// Bun keeps a directory's listing from its first lookup there, and resolves a `.js` or `.cjs` path that listing lacks
// to its TypeScript sibling. An extension written beside a sibling this process already loaded must run its own source.
for (const [sibling, entry] of [
	["same.ts", "same.js"],
	["same.cts", "same.cjs"],
]) {
	it(`runs a ${entry} extension written beside a ${sibling} extension this process already loaded, not ${sibling}`, async () => {
		using root = TempDir.createSync("@reducer-sibling-");
		await Bun.write(root.join("package.json"), JSON.stringify({ name: "reducer-sibling" }));
		const id = (file: string) => `fixture.sibling.${root.join(file)}`;
		const source = (file: string) =>
			/\.c[jt]s$/.test(file)
				? `module.exports = api => api.registerSessionReducer(${labelReducerSource(id(file), file)});\n`
				: `export default api => api.registerSessionReducer(${labelReducerSource(id(file), file)});\n`;
		await Bun.write(root.join(sibling), source(sibling));
		const siblingHash = await bindForHash(root, await importExtensionModule(root.join(sibling), root.path()));
		expect(siblingHash).toBe(sha256(source(sibling)));

		await Bun.write(root.join(entry), source(entry));
		const entryHash = await bindForHash(root, await importExtensionModule(root.join(entry), root.path()));

		expect(entryHash).toBe(sha256(source(entry)));
		expect(decodeReducerState(foldSessionReducers([], new Set(), 0), id(entry))).toBe(entry);
	});
}

it("preserves first branch times, including numeric keys, prototype names and nonfinite ledger values", () => {
	const entries: SessionEntry[] = [
		{
			type: "custom_message",
			customType: "relay-message",
			id: "a",
			parentId: null,
			timestamp: "2026-12-01T00:00:00Z",
			content: "card",
			display: true,
			details: { event_id: "9" },
		},
		{
			type: "custom_message",
			customType: "relay-message",
			id: "b",
			parentId: "a",
			timestamp: "2026-12-01T00:00:01Z",
			content: "card",
			display: true,
			details: { event_id: "2" },
		},
		{
			type: "custom",
			customType: "relay-replay-delivered",
			id: "c",
			parentId: "b",
			timestamp: "invalid",
			data: { event_id: "__proto__", at: NaN },
		},
		{
			type: "custom",
			customType: "relay-replay-delivered",
			id: "d",
			parentId: "c",
			timestamp: "invalid",
			data: { event_id: "9", at: Infinity },
		},
		{
			type: "custom",
			customType: "relay-replay-delivered",
			id: "e",
			parentId: "d",
			timestamp: "invalid",
			data: { event_id: "negative-zero", at: -0 },
		},
	];
	const snapshot = foldSessionReducers(entries, new Set(entries.map(entry => entry.id)), 0);
	const state = decodeReducerState(snapshot, branchTimeReducer.id);
	if (!branchTimeReducer.validate(state)) throw new Error("Invalid branch-time state");
	expect([...branchTimeReducer.read(state, 0)]).toEqual([...branchTimesInWindow(branchTimesFullRead(entries), 0)]);
});

it("strictly rejects invalid records for partial reads and folds complete history for full readers", () => {
	const texts: SessionReducer<{ texts: string[] }, string[]> = {
		id: "fixture.record-validation",
		version: 1,
		scope: "path",
		retains: "all user text",
		init: () => ({ texts: [] }),
		step(state, entry) {
			if (entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string")
				state.texts.push(entry.message.content);
		},
		read: state => [...state.texts],
		validate: (state): state is { texts: string[] } =>
			typeof state === "object" &&
			state !== null &&
			"texts" in state &&
			Array.isArray(state.texts) &&
			state.texts.every(text => typeof text === "string"),
	};
	registerSessionReducer(texts);
	const encoded = (state: unknown) =>
		Buffer.from(Bun.zstdCompressSync(Buffer.from(JSON.stringify(state)))).toString("base64");
	const cases: [string, (record: NonNullable<CompactionEntry["resume"]>) => void][] = [
		[
			"another session",
			record => {
				record.sessionId = "another-session";
			},
		],
		[
			"wrong version",
			record => {
				record.version = 999 as never;
			},
		],
		[
			"wrong rules",
			record => {
				record.rules = "old-rules";
			},
		],
		[
			"nonfinite build time",
			record => {
				record.builtAt = NaN;
			},
		],
		[
			"future build time",
			record => {
				record.builtAt = Date.now() + 3_600_000;
			},
		],
		[
			"bad count",
			record => {
				record.entryCount = -1;
			},
		],
		[
			"bad cut",
			record => {
				record.cutEntryId = "";
			},
		],
		[
			"missing cut",
			record => {
				record.cutEntryId = "not-loaded";
			},
		],
		[
			"bad ids",
			record => {
				record.ids!.filters[0]!.count++;
			},
		],
		[
			"bad carried metadata",
			record => {
				record.carried = [{ entry: {} as SessionEntry, onPath: true }];
			},
		],
		[
			"wrong reducer digest",
			record => {
				record.reducers.digest = "old-reducers";
			},
		],
		[
			"missing reducer state",
			record => {
				delete record.reducers.states[texts.id];
			},
		],
		[
			"unreadable target state",
			record => {
				record.reducers.states[texts.id] = "unreadable";
			},
		],
		[
			"invalid target shape",
			record => {
				record.reducers.states[texts.id] = encoded({ wrong: true });
			},
		],
		[
			"unreadable other reducer",
			record => {
				record.reducers.states[usageReducer.id] = "unreadable";
			},
		],
		[
			"missing store mask rules",
			record => {
				Reflect.deleteProperty(record, "storeMaskRules");
			},
		],
	];
	for (const [label, corrupt] of cases) {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "before the cut", timestamp: 1 });
		const keep = session.appendMessage({ role: "user", content: "retained tail", timestamp: 2 });
		const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
		const record = structuredClone(compaction.resume!);
		corrupt(record);
		Object.defineProperty(compaction, "resume", {
			value: record,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const entries = session.getEntries();
		const path = session.getBranch();
		const cut = entries.findIndex(entry => entry.id === keep);
		const reads = new SessionReducerReads();
		expect(session.readReducer(texts), `${label}: manager full fallback`).toEqual([
			"before the cut",
			"retained tail",
		]);
		expect(
			() =>
				reads.read(
					texts,
					entries.slice(cut),
					path.slice(cut),
					"0",
					Date.now(),
					undefined,
					false,
					() => true,
					session.getSessionId(),
				),
			label,
		).toThrow(SessionHistoryNotLoadedError);
	}
});

it("uses valid record state for partial reads and requires full history when records are disabled", () => {
	const session = SessionManager.inMemory();
	session.appendCredentialPin("provider", "prefix-pin");
	const keep = session.appendMessage({ role: "user", content: "tail", timestamp: 1 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const entries = session.getEntries().slice(1);
	const path = session.getBranch().slice(1);
	const reads = new SessionReducerReads();
	const read = (allow: boolean) =>
		reads.read(
			branchFactsReducer,
			entries,
			path,
			String(allow),
			Date.now(),
			undefined,
			false,
			() => allow,
			session.getSessionId(),
		);
	expect(read(true).credentialPins.get("provider")?.hash).toBe("prefix-pin");
	expect(() => read(false)).toThrow(SessionHistoryNotLoadedError);
	const deferred = { ...compaction, resume: { ...compaction.resume!, rules: "not-bound-yet" } };
	expect(readResumeRecord(deferred, session.getSessionId(), { deferDeclarations: true })).toBeDefined();
	expect(readResumeRecord(deferred, session.getSessionId())).toBeUndefined();
});

it("bounds snapshot validation across readers and rechecks changed bytes, validators and registrations", () => {
	let validations = 0;
	let limit = 10;
	const witness: SessionReducer<{ count: number }, number> = {
		id: "fixture.snapshot-validation-work",
		version: 1,
		scope: "path",
		retains: "the number of messages before the cut",
		init: () => ({ count: 0 }),
		step(state, entry) {
			if (entry.type === "message") state.count++;
		},
		read: state => state.count,
		validate(state): state is { count: number } {
			validations++;
			return (
				typeof state === "object" &&
				state !== null &&
				"count" in state &&
				typeof state.count === "number" &&
				Number.isSafeInteger(state.count) &&
				state.count <= limit
			);
		},
	};
	const options = { settings: () => ({ limit }) };
	registerSessionReducer(witness, options);
	const session = SessionManager.inMemory();
	session.appendCredentialPin("provider", "prefix-pin");
	const keep = session.appendMessage({ role: "user", content: "tail", timestamp: 1 });
	const compaction = session.getEntry(session.appendCompaction("summary", undefined, keep, 100)) as CompactionEntry;
	const record = structuredClone(compaction.resume!);
	compaction.resume = record;
	const entries = session.getEntries().slice(1);
	const path = session.getBranch().slice(1);
	const read = () =>
		reducerRegistry.readSessionReducer(
			branchFactsReducer,
			entries,
			path,
			Date.now(),
			undefined,
			session.getSessionId(),
		);
	const encoded = (state: unknown) =>
		Buffer.from(Bun.zstdCompressSync(Buffer.from(JSON.stringify(state)))).toString("base64");
	validations = 0;
	for (let query = 0; query < 3; query++) expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
	expect(validations, "unchanged non-target state is validated once, not once per reader").toBe(1);

	// A valid target must still be refused when another reducer's state changes to an invalid shape.
	record.reducers.states[witness.id] = encoded({ count: "invalid" });
	expect(read).toThrow(SessionHistoryNotLoadedError);
	record.reducers.states[witness.id] = encoded({ count: 2 });
	expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
	expect(validations).toBe(3);

	const validate = witness.validate;
	try {
		witness.validate = (_state): _state is { count: number } => false;
		expect(read).toThrow(SessionHistoryNotLoadedError);
		witness.validate = validate;
		expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
		// Relabeling unchanged bytes with a new settings digest must still revalidate them.
		limit = 1;
		record.reducers.digest = sessionReducersDigest();
		expect(read).toThrow(SessionHistoryNotLoadedError);
		limit = 10;
		record.reducers.digest = sessionReducersDigest();
		expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
		registerSessionReducer({ ...witness }, options);
		validations = 0;
		expect(read().credentialPins.get("provider")?.hash).toBe("prefix-pin");
		expect(validations, "rebinding the same declaration must revalidate its state").toBe(1);
	} finally {
		limit = 10;
		witness.validate = validate;
		registerSessionReducer(witness, options);
	}
});

it("keeps later in-window uncertainty after an earlier uncertain card or delivery ages out", () => {
	const start = Date.parse("2026-12-01T00:00:00Z");
	const entry = (id: string, at: number): SessionEntry => ({
		type: "custom",
		id,
		parentId: null,
		timestamp: new Date(at).toISOString(),
		customType: "relay-replay-delivered",
		data: { event_id: "E", at },
	});
	const original = branchTimeReducer.init();
	branchTimeReducer.step(original, entry("first", start), { onPath: true });
	const bounded = branchTimeReducer.bound!(original, start + 100 * 3_600_000);
	branchTimeReducer.step(bounded, entry("repeat-old", start + 10 * 3_600_000), { onPath: true });
	branchTimeReducer.step(bounded, entry("repeat-new", start + 101 * 3_600_000), { onPath: true });
	expect(() => branchTimeReducer.read(bounded, start + 102 * 3_600_000, undefined)).toThrow(
		SessionHistoryNotLoadedError,
	);
	expect([
		...branchTimesInWindow(
			branchTimesFullRead([
				entry("first", start),
				entry("repeat-old", start + 10 * 3_600_000),
				entry("repeat-new", start + 101 * 3_600_000),
			]),
			start + 102 * 3_600_000,
		),
	]).toEqual([]);
});

it("executes the documented bounded delivery example against a full fold after a forgotten event is redelivered", async () => {
	using root = TempDir.createSync("@delivery-doc-");
	const docs = await Bun.file(`${import.meta.dir}/../../../../docs/extensions.md`).text();
	const source = /```ts\n(\/\/ delivery-window\.ts\n[\s\S]*?)```/.exec(docs)?.[1];
	if (!source) throw new Error("Missing executable delivery-window example");
	const file = root.join("extension.ts");
	await Bun.write(file, source);
	const registration = spyOn(reducerRegistry, "registerSessionReducer");
	try {
		const prepared = await importExtensionModule(file, root.path());
		expect((await bindPreparedExtensions([prepared], root.path())).errors).toEqual([]);
		const reducer = registration.mock.calls.find(([item]) => item.id === "com.example.my-extension.deliveries")?.[0];
		if (!reducer) throw new Error("The documented extension did not register its delivery reducer");
		const hour = 3_600_000;
		const delivery = (at: number): SessionEntry => ({
			type: "custom",
			id: String(at),
			parentId: null,
			timestamp: new Date(at).toISOString(),
			customType: "com.example.my-extension.delivered",
			data: { event: "E", at },
		});
		const full = reducer.init();
		reducer.step(full, delivery(0), { onPath: true });
		const bounded = reducer.bound!(structuredClone(full), 100 * hour);
		reducer.step(full, delivery(100 * hour), { onPath: true });
		reducer.step(bounded, delivery(100 * hour), { onPath: true });
		expect(reducer.read(bounded, 101 * hour, undefined as never)).toEqual(
			reducer.read(full, 101 * hour, undefined as never),
		);
		expect(reducer.read(bounded, 101 * hour, undefined as never)).toEqual([["E", 100 * hour]]);
		expect(() => reducer.read(bounded, 101 * hour, 0 as never)).toThrow(SessionHistoryNotLoadedError);
	} finally {
		registration.mockRestore();
	}
});

it("retains the relay's later uncertainty when an earlier uncertain redelivery is outside the read window", () => {
	const kinds = relayKinds("uncertain-relay-");
	const reducer = relayReducer(kinds);
	const delivery = (id: string, hour: number): SessionEntry => ({
		type: "custom",
		id,
		parentId: null,
		timestamp: new Date(hour * 3_600_000).toISOString(),
		customType: kinds.replayDelivered,
		data: { event_id: "E", at: hour * 3_600_000 },
	});
	const entries = [delivery("first", 0), delivery("old-repeat", 10), delivery("new-repeat", 101)];
	const full = reducer.init();
	reducer.step(full, entries[0]!, { onPath: true });
	const bounded = reducer.bound!(structuredClone(full), 100 * 3_600_000);
	for (const entry of entries.slice(1)) {
		reducer.step(full, entry, { onPath: true });
		reducer.step(bounded, entry, { onPath: true });
	}
	const now = 102 * 3_600_000;
	expect(() => reducer.read(bounded, now, { events: [] })).toThrow(SessionHistoryNotLoadedError);
	expect(reducer.read(full, now, { events: [] }).ledger).toEqual(
		relayReads(kinds, entries, entries, now, "session", []).ledger,
	);
	expect(reducer.read(full, now, { events: [] }).ledger).toEqual([]);
});
