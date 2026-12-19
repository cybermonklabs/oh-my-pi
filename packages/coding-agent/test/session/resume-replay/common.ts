// What the record build (build.test.ts) and the resume replay (resume.test.ts) share, so that both run under the same
// settings and the same registered reducers, as a record's digest requires.
import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import * as fs from "node:fs";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import tls from "node:tls";
import { spyOn } from "bun:test";
import { Settings } from "../../../src/config/settings";
import {
	ExtensionRuntime,
	loadExtensionFromFactory,
	loadExtensions,
} from "../../../src/extensibility/extensions/loader";
import { loadHindsightConfig } from "../../../src/hindsight/config";
import { MEMORY_ACCEPTED_UNSURE, MEMORY_REFUSED_DROPPED } from "../../../src/hindsight/memory-transcript";
import { cfgMemoryBackend } from "../../../src/memory-backend/settings";
import { carryRulesDigest } from "../../../src/session/cold-entry-policy";
import { type AnySessionReducer, sessionReducersDigest } from "../../../src/session/session-reducers";
import { EventBus } from "../../../src/utils/event-bus";

/** The extensions a pod loads (pi-envoy, pi-legion), paths joined by the path delimiter, as the resume-record tests read them. */
export const PLUGINS = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);

/** The directory that holds every plugin's package: frames under it are named from it. */
export const PLUGIN_ROOT = packagesRoot(PLUGINS);

/** This package's root: frames under it are named from it. */
export const PACKAGE_ROOT = `${path.resolve(import.meta.dir, "..", "..", "..")}${path.sep}`;

/** The deepest directory holding each plugin's package; a plugin's entry lies in `<package>/extensions/`. */
function packagesRoot(files: readonly string[]): string {
	if (files.length === 0) return "";
	const roots = files.map(file => path.resolve(path.dirname(file), "..", "..").split(path.sep));
	let parts = roots[0]!;
	for (const other of roots.slice(1)) {
		let same = 0;
		while (same < parts.length && same < other.length && parts[same] === other[same]) same++;
		parts = parts.slice(0, same);
	}
	return `${parts.join(path.sep)}${path.sep}`;
}

/** The Dispatch the plugins are pointed at: no host answers it but the replay's own fetch stub. */
export const DISPATCH_STAND_IN = "http://dispatch.replay.invalid";

/** Every request or connection the replay refused, in order: one entry fails the run. */
export const netViolations: string[] = [];

/** Records `what` as a refused request or connection and throws, so the caller sees what a dead host gives. */
export function refuseNetwork(what: string): never {
	netViolations.push(what);
	throw new Error(`replay network guard: ${what} is outside the replay's stand-ins`);
}

/** The directory overrides Oh My Pi's dirs.ts and the Legion plugins read: each, when set, must name a run path. */
const DIRECTORY_OVERRIDES = [
	"OMP_CONFIG_ROOT",
	"OMP_DOWNLOAD_ROOT",
	"PI_CODING_AGENT_DIR",
	"OMP_WORKTREE_DIR",
	"OMP_GITHUB_CACHE_DB",
	"OMP_COMMIT_CACHE_DB",
	"OMP_JUDGMENT_CACHE_DB",
	"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
	"XDG_STATE_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"LEGION_STATE_DIR",
];

/**
 * Fails unless every file the replay writes lies under the run directory (`OMP_TEST_REPLAY_RUN_DIR`): the working
 * copy, the session store beside it, the agent, home and temporary directories, the test runner's config root, and
 * every directory override Oh My Pi or the plugins read. A named profile (`OMP_PROFILE`, `PI_PROFILE`) or
 * `PI_CONFIG_DIR` fails it too: dirs.ts then ignores the agent directory and writes under the profile's own
 * directories. `run.sh clean` then deletes all of them.
 */
export function assertUnderRunDir(paths: Record<string, string>): void {
	const root = path.resolve(process.env.OMP_TEST_REPLAY_RUN_DIR ?? "/");
	if (root === "/") throw new Error("OMP_TEST_REPLAY_RUN_DIR names no run directory");
	const profile = ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR"].filter(name => process.env[name] !== undefined);
	if (profile.length > 0)
		throw new Error(`settings that name an Oh My Pi profile or config directory: ${profile.join(", ")}`);
	const named: Record<string, string> = { ...paths, tmpdir: os.tmpdir(), home: os.homedir() };
	for (const name of DIRECTORY_OVERRIDES) {
		const value = process.env[name];
		if (value) named[name] = value;
	}
	const outside = Object.entries(named).filter(([, at]) => !`${path.resolve(at)}/`.startsWith(`${root}/`));
	if (outside.length > 0) {
		throw new Error(`replay files outside ${root}: ${outside.map(([name, at]) => `${name}=${at}`).join(", ")}`);
	}
}

/**
 * Refuses, before the replay sends anything, every way out of the process: `fetch` (the caller then installs its
 * stand-ins, which answer in-process and send every other host to {@link refuseNetwork}), TCP, TLS and Unix sockets,
 * `Bun.connect`, WebSockets, UDP and name lookups. The recorded Hindsight scope names the production bank, which no
 * replay may reach. A setting that names a session store other than the replay's own files is refused too.
 */
export function guardNetwork(): void {
	const store = Object.keys(process.env).filter(name => /DSN|DATABASE|REDIS|^PG[A-Z]/.test(name));
	if (store.length > 0) throw new Error(`settings that name a session store or database: ${store.join(", ")}`);
	spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) =>
		refuseNetwork(`fetch ${input instanceof Request ? input.url : String(input)}`)) as unknown as typeof fetch);
	const refuseSocket =
		(kind: string) =>
		(...args: unknown[]): never => {
			const [first, second] = args;
			const target =
				typeof first === "object" && first !== null
					? `${String(Reflect.get(first, "host") ?? Reflect.get(first, "hostname") ?? Reflect.get(first, "path"))}:${String(Reflect.get(first, "port") ?? "")}`
					: `${String(second ?? "")}:${String(first)}`;
			return refuseNetwork(`${kind} ${target}`);
		};
	spyOn(net.Socket.prototype, "connect").mockImplementation(refuseSocket("net.Socket.connect"));
	spyOn(net, "connect").mockImplementation(refuseSocket("net.connect"));
	spyOn(net, "createConnection").mockImplementation(refuseSocket("net.createConnection"));
	spyOn(tls, "connect").mockImplementation(refuseSocket("tls.connect"));
	spyOn(Bun, "connect").mockImplementation(refuseSocket("Bun.connect"));
	spyOn(dgram, "createSocket").mockImplementation(refuseSocket("dgram.createSocket"));
	// The refusal throws before any caller could read `dns.lookup`'s promisified form.
	spyOn(dns, "lookup").mockImplementation(refuseSocket("dns.lookup") as unknown as typeof dns.lookup);
	spyOn(dns.promises, "lookup").mockImplementation(refuseSocket("dns.promises.lookup"));
	spyOn(Bun.dns, "lookup").mockImplementation(refuseSocket("Bun.dns.lookup"));
	globalThis.WebSocket = class {
		constructor(url: string | URL) {
			refuseNetwork(`WebSocket ${String(url)}`);
		}
	} as unknown as typeof WebSocket;
	// A subprocess runs outside these spies: run.sh points its proxy settings at a refusing address, and each start is
	// recorded here.
	const starts: [object, string[]][] = [
		[childProcess, ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]],
		[Bun, ["spawn", "spawnSync"]],
	];
	for (const [owner, names] of starts) {
		for (const name of names) subprocessSpies.push(spyOn(owner as Record<string, () => unknown>, name));
	}
}

const subprocessSpies: { mock: { calls: unknown[][] } }[] = [];

/** The command line of each subprocess the process started, in the order of their spies. */
export function subprocesses(): string[] {
	return subprocessSpies.flatMap(spy =>
		spy.mock.calls.map(([first, second]) => {
			const named: unknown = Reflect.get(Object(first), "cmd");
			const argv: unknown[] = Array.isArray(first)
				? first
				: Array.isArray(named)
					? named
					: [first, ...(Array.isArray(second) ? second : [])];
			return argv.map(String).join(" ").slice(0, 300);
		}),
	);
}

/**
 * The pods' memory settings (`OMP_TEST_REPLAY_MEMORY_SETTINGS`, a YAML file of sections such as `memory` and
 * `hindsight`), flattened to setting ids, with compaction and retries off: a replayed first request must not compact
 * or retry, and neither setting is one a reducer's digest reads. The recorded Hindsight scope is built from them, so a
 * resumed append continues the session's own scope.
 */
export function podSettings(): Record<string, unknown> {
	const file = process.env.OMP_TEST_REPLAY_MEMORY_SETTINGS;
	if (!file) throw new Error("OMP_TEST_REPLAY_MEMORY_SETTINGS names no memory settings file");
	const parsed = Bun.YAML.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
	const overrides: Record<string, unknown> = { "compaction.enabled": false, "retry.enabled": false };
	for (const [section, values] of Object.entries(parsed)) {
		for (const [key, value] of Object.entries(values)) overrides[`${section}.${key}`] = value;
	}
	return overrides;
}

export async function initSettings(agentDir: string): Promise<void> {
	fs.mkdirSync(agentDir, { recursive: true });
	await Settings.init({ agentDir, inMemory: true, overrides: podSettings() });
	assertAppendRetains();
}

/**
 * Refuses settings other than the ones the replay is written for: Hindsight retaining in append mode at every turn's
 * end. resume.test.ts finds each stop's own retain by the append claim the turn writes, so under any other settings
 * every stop would fail as a turn whose retain never reached the bank; the run fails once, at its start, instead.
 */
function assertAppendRetains(): void {
	const config = loadHindsightConfig(Settings.instance);
	const settings: [string, unknown, unknown][] = [
		["memory.backend", cfgMemoryBackend.get(Settings.instance), "hindsight"],
		["hindsight.autoRetain", config.autoRetain, true],
		["hindsight.retainMode", config.retainMode, "append"],
		["hindsight.retainEveryNTurns", config.retainEveryNTurns, 1],
	];
	const wrong = settings
		.filter(([, value, wanted]) => value !== wanted)
		.map(([id, value, wanted]) => `${id} is ${JSON.stringify(value)}, not ${JSON.stringify(wanted)}`);
	if (wrong.length > 0) {
		throw new Error(
			`the replay assumes Hindsight append retains at every turn's end, and the memory settings ` +
				`(OMP_TEST_REPLAY_MEMORY_SETTINGS) differ: ${wrong.join("; ")}`,
		);
	}
}

/**
 * Loads the plugins as the pods load them, with each reducer an extension registers kept by id, and the reducer ids
 * each plugin's extension declared, by path. The registration goes through the extension API's prototype, which an
 * inline factory reaches first, so every later load (the SDK's too) is seen.
 */
export async function loadPlugins(cwd: string): Promise<{
	reducers: Map<string, AnySessionReducer>;
	owned: Map<string, Set<string>>;
	digest: string;
	rules: string;
}> {
	if (PLUGINS.length === 0) throw new Error("OMP_TEST_RESUME_EXTENSIONS names no plugin");
	// Dispatch on, as the Legion pane harness configures it: its URL and token in the environment, read by pi-envoy at
	// each load. The URL is the replay's own stand-in, answered by its fetch stub; with Dispatch on, pi-envoy's request
	// hook makes its own reads.
	process.env.DISPATCH_URL = DISPATCH_STAND_IN;
	process.env.DISPATCH_TOKEN = "replay-dispatch-token";
	const reducers = new Map<string, AnySessionReducer>();
	await loadExtensionFromFactory(
		pi => {
			const prototype = Object.getPrototypeOf(pi) as {
				registerSessionReducer: (reducer: AnySessionReducer, settings?: unknown) => void;
			};
			const register = prototype.registerSessionReducer;
			prototype.registerSessionReducer = function (this: unknown, reducer, settings) {
				reducers.set(reducer.id, reducer);
				register.call(this, reducer, settings);
			};
		},
		cwd,
		new EventBus(),
		new ExtensionRuntime(),
		"replay-reducer-capture",
	);
	const loaded = await loadExtensions(PLUGINS, cwd, new EventBus());
	if (loaded.errors.length > 0 || loaded.extensions.length !== PLUGINS.length) {
		throw new Error(`plugins did not load: ${JSON.stringify(loaded.errors)}`);
	}
	await capabilityProbeOff();
	const owned = new Map(
		loaded.extensions.map(extension => [extension.path, new Set(extension.sessionReducerIds ?? [])] as const),
	);
	return { reducers, owned, digest: sessionReducersDigest(), rules: carryRulesDigest() };
}

/** Each call pi-legion's capability probe made: none runs in the replay, since its host refuses every one. */
export const capabilityProbes: string[] = [];

/**
 * pi-legion measures its capability rows (agents, web search, MCP, extensions, skills) only in a session it claimed
 * for a Legion role, which the replay's environment never names; its host is replaced besides by one that refuses and
 * records each call (`setLegionCapabilityHostForTests`, the module the loader loaded).
 */
async function capabilityProbeOff(): Promise<void> {
	const legionPath = PLUGINS.find(plugin => plugin.endsWith(path.join("pi-legion", "extensions", "legion.ts")));
	if (!legionPath) return;
	// The plugin paths come from the environment at run time; the import reaches the module instance the loader loaded.
	const legion = (await import(legionPath)) as { setLegionCapabilityHostForTests?: (host: () => unknown) => void };
	if (!legion.setLegionCapabilityHostForTests) throw new Error("pi-legion exports no capability host setter");
	const refusing = new Proxy(
		{},
		{
			get: (_target, name) => () => {
				capabilityProbes.push(String(name));
				return Promise.reject(new Error("pi-legion's capability probe is off in the replay"));
			},
		},
	);
	legion.setLegionCapabilityHostForTests(() => refusing);
}

export const mib = (bytes: number) => Math.round(bytes / 1048576);
export const rssMiB = () => mib(process.memoryUsage().rss);
export const maxRssMiB = () => Math.round(process.resourceUsage().maxRSS / 1024);

/** The pod's memory is shared: past this RSS the run stops rather than wait for the pod's guard to kill it. */
const RSS_LIMIT_MIB = Number(process.env.OMP_TEST_REPLAY_RSS_LIMIT_MIB ?? 6000);

export function guardRss(where: string): void {
	const rss = rssMiB();
	if (rss > RSS_LIMIT_MIB) throw new Error(`stopped at ${where}: RSS ${rss} MiB passed ${RSS_LIMIT_MIB} MiB`);
}

/** Every number reachable from `value`, by dotted path. */
function numbers(value: unknown, at: string, out: Record<string, number>): void {
	if (typeof value === "number") {
		out[at] = value;
	} else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		for (const [key, item] of Object.entries(value)) numbers(item, at ? `${at}.${key}` : key, out);
	}
}

/**
 * The numeric static counters of `holders` (the session manager's load, fallback and fence counts, and any other
 * counter they hold), by `Class.field.key`.
 */
export function counters(holders: Record<string, object>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [name, holder] of Object.entries(holders)) {
		for (const key of Object.getOwnPropertyNames(holder)) {
			if (key === "length" || key === "prototype" || key === "name") continue;
			const value = Reflect.get(holder, key);
			if (typeof value === "function") continue;
			numbers(value, `${name}.${key}`, out);
		}
	}
	return out;
}

/** The counters that moved between two snapshots, by how much. */
export function moved(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [key, value] of Object.entries(after)) {
		const change = value - (before[key] ?? 0);
		if (change !== 0) out[key] = Math.round(change * 1000) / 1000;
	}
	return out;
}

/** The reducer and what it needed, from a fence's message or a refusal reason (`read <id> (<what>)`). */
export function refusalOf(text: string): { reducer: string; what: string } {
	const operation = /^Cannot (.*?): the stored state/s.exec(text)?.[1] ?? text;
	const read = /^read (\S+) \((.*)\)$/s.exec(operation);
	return read ? { reducer: read[1]!, what: read[2]! } : { reducer: "-", what: operation };
}

/**
 * The kind of key that stays dropped a read past a reducer's bound asked about, by its reducer and `refusalOf`'s
 * `what`: an append document whose claim a dropped refusal may name, a rollover request the state kept as a stub, an
 * answers read the bounded state cannot complete, a key displaced from (or dropped out of) a kept set, or an entry
 * whose position the state does not hold. Null for a read past a bound that asks after no dropped key, such as a
 * window from the session's start or a session with no usable record. The patterns follow the reasons the session
 * manager and the plugins throw; one they do not match counts as null, and the row keeps the reason for a second look.
 */
export function droppedKeyClass(reducer: string, what: string): string | null {
	if (what === MEMORY_REFUSED_DROPPED) return "MEMORY_REFUSED_DROPPED";
	if (what === MEMORY_ACCEPTED_UNSURE) return "MEMORY_ACCEPTED_UNSURE";
	if (/recovers a request from before the cut/.test(what)) return "stubbed rollover request";
	if (reducer === "pi-envoy.answers" || reducer === "pi-envoy.answers-takes") return "incomplete answers read";
	if (
		/displaced|dropped|before (its|the) retained|may have left|before its 72 hours|older than the newest|handed before the|recall text from before the cut|repeats a recall|exceeded the stored/.test(
			what,
		)
	) {
		return "displaced key";
	}
	if (/position|names an entry from before the cut|ledger time|first time of event/.test(what))
		return "position unknown";
	return null;
}

/** Where the build writes what the replay reads beside the working copy. */
export const sidecarOf = (work: string) => ({ build: `${work}.build.json`, ids: `${work}.ids` });

/** One compaction as the build wrote it into the working copy. */
export interface BuiltCompaction {
	k: number;
	id: string;
	/** Entries before it in file order. */
	index: number;
	/** Where its line starts in the working copy, and its bytes there. */
	start: number;
	bytes: number;
	outcome: "record" | "left-out" | "held-out" | "sealed-out" | "none";
	cause: string | null;
	recordBytes: number | null;
	idsBytes: number | null;
	statesBytes: number | null;
	carriedBytes: number | null;
	/** Each reducer's state as the record stores it: its bytes of the record's JSON text, largest first. */
	stateBytes: Record<string, number> | null;
	/** The JSON bytes of `pi-envoy.card-times`'s state as the record stores it, and decoded. */
	cardTimes: { storedBytes: number; decodedBytes: number } | null;
	/**
	 * What the build composed on: the previous compaction's record, an older one (`k=<j>`), or every entry; with why it
	 * folded every entry (the reducers whose `exact` refused, or the patch or prune after a newer record's cut that names
	 * an entry before it), and each newer record it passed over for such a patch or prune.
	 */
	base: string;
	rebuiltBy: string | null;
	passedOver: { k: number; by: string }[];
	/** The append documents of `core.memory-transcript`'s stored state with `refusedUnsure`, or a pending `unsure` claim. */
	memoryUnsure: { refusedUnsure: number; pendingUnsure: number } | null;
	/** Where the line of the record's cut entry starts in the working copy. */
	cutStart: number | null;
	/** A minute after the compaction entry: the clock a pod restarted just after it resumes under. */
	resumeAt: number;
	/** The cards the context keeps from its first kept entry on: those the first request after a resume carries. */
	cards: number;
	/** Where the copy holds the newest answers list recorded before the compaction, with its structured items. */
	answersLine: { start: number; bytes: number } | null;
}
