/**
 * Contract: each binding of a plugin in one process is admitted as reading only the reducers it registers or joins. A
 * second binding at the same path that hands the host its first binding's reducer object, or a copy at another path
 * that hands that very object, admits its `session_start` hook on a partial open without loading history, and answers
 * as a full open does. A binding that registers nothing, whether it dedupes its registrations, registers only while a
 * setting is on, or is a host's inline factory, stays a hook without a reducer and loads history first, whatever an
 * earlier binding registered. A lookalike reducer from another owner is refused with the ownership error.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	ExtensionRuntime,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { emitSessionShutdownEvent, ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory, LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AnySessionReducer,
	SESSION_REDUCER_OWNED,
	type SessionReducer,
	SessionReducerOwnershipError,
	sessionReducersDigest,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const KIND = "test.reducer-bindings.probe";
/** Probe entries in a session {@link writeProbedSession} writes: eight before its compaction's cut, one after. */
const PROBES = 9;

/**
 * How a binding after the first treats the reducer the first one shared through the process-global map; `gated` hands
 * it only while the plugin's setting (`<key>.gate` on `globalThis`) is not off, and registers nothing otherwise;
 * `hosted` hands it only to a host that says its own reads of a partly loaded session are right.
 */
type Mode = "dedupe" | "claim" | "lookalike" | "gated" | "hosted";

/** What every copy of one plugin shares in this process: its first copy's reducer, hook answers and refusals. */
interface Shared {
	reducers: Map<string, AnySessionReducer>;
	answers: unknown[];
	refusals: unknown[];
}

/**
 * A plugin module that counts probe entries in a reducer and reads it at `session_start`. Its first binding in the
 * process registers the reducer and shares it under `key`; a later binding, of this file or a copy at another path,
 * registers nothing (`dedupe`, as released plugins do), hands the shared object (`claim`) or a lookalike of it.
 */
function pluginSource(key: string, id: string, mode: Mode): string {
	return `const shared = (globalThis[Symbol.for(${JSON.stringify(key)})] ??= { reducers: new Map(), answers: [], refusals: [] });
const reducer = {
	id: ${JSON.stringify(id)}, version: 1, scope: "file", retains: "the count of probe entries",
	init: () => ({ count: 0 }),
	step(state, entry) { if (entry.type === "custom" && entry.customType === ${JSON.stringify(KIND)}) state.count++; },
	read: state => state.count,
	validate: state => state !== null && typeof state === "object" && typeof state.count === "number",
};
export default pi => {
	const first = shared.reducers.get(reducer.id);
	const declares = ${JSON.stringify(mode)} === "hosted"
		? (pi.sessionReducerReads ?? 0) >= 1
		: ${JSON.stringify(mode)} !== "gated" || globalThis[Symbol.for(${JSON.stringify(`${key}.gate`)})] !== false;
	if (!first) {
		if (declares) {
			pi.registerSessionReducer(reducer);
			shared.reducers.set(reducer.id, reducer);
		}
	} else if (${JSON.stringify(mode)} !== "dedupe" && declares) {
		try {
			pi.registerSessionReducer(${JSON.stringify(mode)} === "lookalike" ? { ...first } : first);
		} catch (error) {
			shared.refusals.push(error);
			throw error;
		}
	}
	pi.on("session_start", (_event, ctx) => {
		shared.answers.push(ctx.sessionManager.readReducer(first ?? reducer, undefined));
	});
};
`;
}

let dir: TempDir;
let authStorage: AuthStorage;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-reducer-bindings-");
	authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
});

afterAll(() => {
	authStorage.close();
	dir.remove();
});

/** One plugin's copies, each at its own path, sharing one key and reducer id that no other case uses. */
async function pluginCopies(name: string, modes: readonly Mode[]) {
	const key = `omp.test.reducer-bindings.${name}.${crypto.randomUUID()}`;
	const id = `test.reducer-bindings.${name}`;
	const files: string[] = [];
	for (const [index, mode] of modes.entries()) {
		const file = dir.join(name, `copy-${index}`, "plugin.ts");
		await Bun.write(file, pluginSource(key, id, mode));
		files.push(file);
	}
	const shared = (): Shared => (globalThis as Record<symbol, Shared>)[Symbol.for(key)]!;
	const gate = (on: boolean): void => {
		(globalThis as Record<symbol, boolean>)[Symbol.for(`${key}.gate`)] = on;
	};
	return { id, files, shared, gate };
}

async function bind(file: string): Promise<LoadExtensionsResult> {
	return loadExtensions([file], dir.path(), new EventBus());
}

/**
 * A session of about 1.3 MB whose compaction keeps its last 25 messages, so a file-storage open reads it from that
 * compaction's cut; its record is built under the reducers registered now.
 */
async function writeProbedSession(name: string): Promise<string> {
	const sessionDir = dir.join(name, "sessions");
	const manager = SessionManager.create(sessionDir, sessionDir, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	await manager.ensureOnDisk();
	const ids: string[] = [];
	for (let n = 0; n < 320; n++) {
		if (n % 40 === 0) manager.appendCustomEntry(KIND, { n });
		const content = `pad${n} `.repeat(800).slice(0, 4_000);
		ids.push(manager.appendMessage({ role: "user", content, timestamp: Date.now() }));
	}
	manager.appendCompaction("summary of the padding", undefined, ids[ids.length - 25]!, 1_000);
	manager.appendCustomEntry(KIND, { n: "after the cut" });
	const file = manager.getSessionFile()!;
	await manager.close();
	return file;
}

/** `loaded`'s binding on a partial open of `file`: its `session_start`, the history loads it made and its errors. */
async function startOnPartialOpen(file: string, loaded: LoadExtensionsResult) {
	const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	expect(manager.isHistoryLoaded()).toBe(false);
	const loads = vi.spyOn(manager, "loadHistory");
	const errors: unknown[] = [];
	try {
		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			dir.path(),
			manager,
			new ModelRegistry(authStorage),
		);
		runner.onError(error => errors.push(error));
		await runner.emit({ type: "session_start" });
		return { runner, loads: loads.mock.calls.map(([reason]) => reason), errors, loaded: manager.isHistoryLoaded() };
	} finally {
		loads.mockRestore();
		await manager.close();
	}
}

/** What a full open of `file` answers for `reducer`. */
async function fullAnswer(file: string, reducer: AnySessionReducer): Promise<unknown> {
	const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		await manager.loadHistory();
		return manager.readReducer(reducer, undefined as never);
	} finally {
		await manager.close();
	}
}

/** Runs `extension-restart-probe.ts` in a process of its own, as each start of a session is one. */
async function restart(mode: "write" | "open", extension: string, target: string) {
	const home = dir.join("restart-home");
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "extension-restart-probe.ts"), mode, extension, target],
		{
			cwd: path.join(import.meta.dir, "../../../.."),
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				TMPDIR: dir.path(),
				PI_CODING_AGENT_DIR: path.join(home, "agent"),
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout.trim().split("\n").at(-1)!) as {
		file: string;
		partial?: boolean;
		refusals?: { compactionId: string; cause: string; bytes: number; ms: number }[];
	};
}

describe("a record that the session's next process reads", () => {
	it("is kept where the same module lies at another path, and refused where another module lies at the same path", async () => {
		const [written, moved] = (await pluginCopies("restart", ["dedupe", "dedupe"])).files as [string, string];
		const { file } = await restart("write", written, dir.join("restart", "sessions"));
		expect((await restart("open", moved, file)).partial).toBe(true);
		await Bun.write(written, `${await Bun.file(written).text()}// another build\n`);
		expect((await restart("open", written, file)).partial).toBe(false);
	}, 60_000);

	it("is refused with one log line that names what differs, and the size and time of the read it costs", async () => {
		const written = await pluginCopies("refusal", ["dedupe"]);
		const other = await pluginCopies("refusal-other", ["dedupe"]);
		const [plugin, another] = [written.files[0]!, other.files[0]!];
		const rule = dir.join("refusal-rule", "plugin.ts");
		await Bun.write(rule, 'export default pi => pi.registerCarryRule("test.refusal", "none");\n');
		const { file } = await restart("write", plugin, dir.join("refusal", "sessions"));
		const cause = async (extension: string, session = file) => {
			const { refusals, partial } = await restart("open", extension, session);
			expect(partial).toBe(false);
			expect(refusals).toEqual([
				{
					compactionId: expect.any(String),
					cause: expect.any(String),
					bytes: expect.any(Number),
					ms: expect.any(Number),
				},
			]);
			expect(refusals![0]!.bytes).toBeGreaterThan(500_000);
			return refusals![0]!.cause;
		};
		expect((await restart("open", plugin, file)).refusals).toEqual([]);
		expect(await cause("none")).toBe(`reducer ${written.id} gone`);
		expect(await cause(another)).toBe(`new reducer ${other.id}, reducer ${written.id} gone`);
		expect(await cause([plugin, rule].join(path.delimiter))).toBe("the carry rules differ");
		const lines = (await Bun.file(file).text()).trimEnd().split("\n");
		const damaged = lines.map(line => {
			const entry = JSON.parse(line);
			if (entry.type !== "compaction") return line;
			entry.resume.reducers.states[written.id] = entry.resume.reducers.states["core.todo"];
			return JSON.stringify(entry);
		});
		const copy = path.join(path.dirname(file), "damaged.jsonl");
		await Bun.write(copy, `${damaged.join("\n")}\n`);
		expect(await cause(plugin, copy)).toBe(`states that do not validate: ${written.id}`);
		await Bun.write(plugin, `${await Bun.file(plugin).text()}// another build\n`);
		expect(await cause(plugin)).toBe(
			"the reducers' digest differs: a version, an extension's module or a setting (of core.memory-transcript)",
		);
	}, 120_000);

	it("is refused where an inline factory declared the reducer, whose code nothing names", async () => {
		const { file } = await restart("write", "inline", dir.join("restart-inline", "sessions"));
		expect((await restart("open", "inline", file)).partial).toBe(false);
	}, 60_000);
});

describe("a plugin's session reducers across its bindings in one process", () => {
	it("a second binding at the same path that hands the host its first binding's reducer reads no history at session_start on a partial open", async () => {
		const plugin = await pluginCopies("same-path", ["claim"]);
		expect((await bind(plugin.files[0]!)).errors).toEqual([]);
		const file = await writeProbedSession("same-path");
		const second = await bind(plugin.files[0]!);
		expect(second.errors).toEqual([]);
		expect(second.extensions[0]!.sessionReducerIds).toEqual(new Set([plugin.id]));
		const started = await startOnPartialOpen(file, second);
		expect(started.loads).toEqual([]);
		expect(started.loaded).toBe(false);
		expect(started.errors).toEqual([]);
		expect(await fullAnswer(file, plugin.shared().reducers.get(plugin.id)!)).toBe(PROBES);
		expect(plugin.shared().answers).toEqual([PROBES]);
	});

	it("a copy at another path that hands the first copy's very reducer joins its registration and reads no history at session_start on a partial open", async () => {
		const plugin = await pluginCopies("joined", ["claim", "claim"]);
		expect((await bind(plugin.files[0]!)).errors).toEqual([]);
		const file = await writeProbedSession("joined");
		const digest = sessionReducersDigest();
		const copy = await bind(plugin.files[1]!);
		expect(copy.errors).toEqual([]);
		expect(plugin.shared().refusals).toEqual([]);
		expect(copy.extensions[0]!.sessionReducerIds).toEqual(new Set([plugin.id]));
		expect(sessionReducersDigest()).toBe(digest);
		const started = await startOnPartialOpen(file, copy);
		expect(started.loads).toEqual([]);
		expect(started.loaded).toBe(false);
		expect(started.errors).toEqual([]);
		expect(plugin.shared().answers).toEqual([PROBES]);
		expect(await fullAnswer(file, plugin.shared().reducers.get(plugin.id)!)).toBe(PROBES);
	});

	it("a copy at another path that hands a lookalike of the first copy's reducer is refused with the ownership error", async () => {
		const plugin = await pluginCopies("lookalike", ["lookalike", "lookalike"]);
		expect((await bind(plugin.files[0]!)).errors).toEqual([]);
		const digest = sessionReducersDigest();
		const copy = await bind(plugin.files[1]!);
		expect(copy.extensions).toEqual([]);
		expect(copy.errors).toEqual([{ path: plugin.files[1], error: expect.stringContaining("cannot register it") }]);
		const [refusal] = plugin.shared().refusals;
		expect(refusal).toBeInstanceOf(SessionReducerOwnershipError);
		expect((refusal as SessionReducerOwnershipError).code).toBe(SESSION_REDUCER_OWNED);
		expect((refusal as SessionReducerOwnershipError).owner).toBe(plugin.files[0]);
		expect((refusal as SessionReducerOwnershipError).refused).toBe(plugin.files[1]);
		expect(sessionReducersDigest()).toBe(digest);
	});

	it("a plugin that registers its reducer only where the host gives sessionReducerReads registers it here, and reads no history at session_start on a partial open", async () => {
		const plugin = await pluginCopies("hosted", ["hosted"]);
		const loaded = await bind(plugin.files[0]!);
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions[0]!.sessionReducerIds).toEqual(new Set([plugin.id]));
		const started = await startOnPartialOpen(await writeProbedSession("hosted"), loaded);
		expect(started.loads).toEqual([]);
		expect(started.loaded).toBe(false);
		expect(started.errors).toEqual([]);
		expect(plugin.shared().answers).toEqual([PROBES]);
	});

	it("a second binding at the same path that registers nothing stays a hook without a reducer, and its session_start loads history", async () => {
		const plugin = await pluginCopies("dedupe", ["dedupe"]);
		expect((await bind(plugin.files[0]!)).errors).toEqual([]);
		const file = await writeProbedSession("dedupe");
		const second = await bind(plugin.files[0]!);
		expect(second.errors).toEqual([]);
		expect(second.extensions[0]!.sessionReducerIds).toBeUndefined();
		const started = await startOnPartialOpen(file, second);
		expect(started.loads).toEqual(["extension hook without a reducer"]);
		expect(started.errors).toEqual([]);
		expect(plugin.shared().answers).toEqual([PROBES]);
	});

	it("a binding that registers its reducer only while a setting is on, bound again at the same path with it off, stays a hook without a reducer, and its session_start loads history", async () => {
		const plugin = await pluginCopies("gated", ["gated"]);
		plugin.gate(true);
		const on = await bind(plugin.files[0]!);
		expect(on.errors).toEqual([]);
		expect(on.extensions[0]!.sessionReducerIds).toEqual(new Set([plugin.id]));
		const file = await writeProbedSession("gated");
		plugin.gate(false);
		const off = await bind(plugin.files[0]!);
		expect(off.errors).toEqual([]);
		expect(off.extensions[0]!.sessionReducerIds).toBeUndefined();
		const started = await startOnPartialOpen(file, off);
		expect(started.loads).toEqual(["extension hook without a reducer"]);
		expect(started.errors).toEqual([]);
		expect(plugin.shared().answers).toEqual([PROBES]);
	});

	it("a host's inline factory bound again without registering stays a hook without a reducer, and its session_start loads history", async () => {
		const reducer: SessionReducer<{ count: number }, number, void> = {
			id: `test.reducer-bindings.inline.${crypto.randomUUID()}`,
			version: 1,
			scope: "file",
			retains: "the count of probe entries",
			init: () => ({ count: 0 }),
			step(state, entry) {
				if (entry.type === "custom" && entry.customType === KIND) state.count++;
			},
			read: state => state.count,
			validate: (state): state is { count: number } =>
				state !== null && typeof state === "object" && typeof (state as { count?: unknown }).count === "number",
		};
		let declare = true;
		const answers: unknown[] = [];
		const factory: ExtensionFactory = pi => {
			if (declare) pi.registerSessionReducer(reducer);
			pi.on("session_start", (_event, ctx) => {
				answers.push(ctx.sessionManager.readReducer(reducer, undefined));
			});
		};
		const runtime = new ExtensionRuntime();
		const first = await loadExtensionFromFactory(factory, dir.path(), new EventBus(), runtime);
		expect(first.sessionReducerIds).toEqual(new Set([reducer.id]));
		const file = await writeProbedSession("inline");
		declare = false;
		const again = await loadExtensionFromFactory(factory, dir.path(), new EventBus(), runtime);
		expect(again.sessionReducerIds).toBeUndefined();
		const started = await startOnPartialOpen(file, { extensions: [again], errors: [], runtime });
		expect(started.loads).toEqual(["extension hook without a reducer"]);
		expect(started.errors).toEqual([]);
		expect(answers).toEqual([PROBES]);
	});

	it("after the owning binding shuts down, a joined copy keeps its ids and its next partial open reads no history and answers as a full open", async () => {
		const plugin = await pluginCopies("owner-gone", ["claim", "claim"]);
		const owner = await bind(plugin.files[0]!);
		expect(owner.errors).toEqual([]);
		const file = await writeProbedSession("owner-gone");
		const copy = await bind(plugin.files[1]!);
		expect(copy.errors).toEqual([]);
		const started = await startOnPartialOpen(file, owner);
		expect(started.loads).toEqual([]);
		await emitSessionShutdownEvent(started.runner);
		expect(copy.extensions[0]!.sessionReducerIds).toEqual(new Set([plugin.id]));
		const joined = await startOnPartialOpen(file, copy);
		expect(joined.loads).toEqual([]);
		expect(joined.loaded).toBe(false);
		expect(joined.errors).toEqual([]);
		expect(await fullAnswer(file, plugin.shared().reducers.get(plugin.id)!)).toBe(PROBES);
		expect(plugin.shared().answers).toEqual([PROBES, PROBES]);
	});
});
