import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";

const FAILURE_MESSAGE = "Session dispose: cleanup callback failed";

/** The tool session a tool runs against: the sdk-built host context, not the AgentSession's own lazy field. */
const toolSessionOf = (session: AgentSession): ToolSession =>
	Reflect.get(session.getToolByName("read") ?? {}, "session");

/** The text of each {@link FAILURE_MESSAGE} record the file transport wrote to `dir`, in order. */
function failureTexts(dir: string): unknown[] {
	logger.flush();
	return fs
		.readdirSync(dir)
		.flatMap(name => fs.readFileSync(path.join(dir, name), "utf8").split("\n"))
		.filter(line => line !== "")
		.map(line => JSON.parse(line) as { message?: unknown; error?: unknown })
		.filter(record => record.message === FAILURE_MESSAGE)
		.map(record => record.error);
}

/** An object that refers to itself, which JSON cannot write. */
function selfReferring(): object {
	const value: { self?: object } = {};
	value.self = value;
	return value;
}

/** Records a contact with a thrown value: a trap, a getter or a hook that ran. */
type Recorder = (contact: string) => void;

/** A Proxy handler that records each trap asked of it, then lets the trap's default run. */
function recordingHandler(record: Recorder): ProxyHandler<object> {
	return new Proxy(
		{},
		{
			get(_target, trap) {
				record(`trap ${String(trap)}`);
				return undefined;
			},
		},
	);
}

/** A vm context's global over a Proxy whose every trap records: to `node:util` neither a Proxy nor a native Error. */
const vmGlobal = (record: Recorder): object =>
	vm.runInContext("globalThis", vm.createContext(new Proxy({}, recordingHandler(record))));

/** An object whose every getter, conversion and inspection records; its inspection returns a rejected promise. */
function hostileObject(record: Recorder): object {
	const ran = (contact: string) => {
		record(contact);
		return contact;
	};
	return {
		get message() {
			return ran("message getter");
		},
		get name() {
			return ran("name getter");
		},
		get stack() {
			return ran("stack getter");
		},
		get constructor() {
			return ran("constructor getter");
		},
		get [Symbol.toStringTag]() {
			return ran("Symbol.toStringTag getter");
		},
		toString: () => ran("toString"),
		valueOf: () => ran("valueOf"),
		toJSON: () => ran("toJSON"),
		[Symbol.toPrimitive]: () => ran("Symbol.toPrimitive"),
		[Symbol.for("nodejs.util.inspect.custom")]: () => {
			record("custom inspection");
			return Promise.reject(new Error("the custom inspection's rejection"));
		},
	};
}

/** A key on `globalThis` through which the namespace fixture hands its own namespace to the test. */
const NAMESPACE_HOOK = Symbol.for("omp.test.sdk-dispose-callbacks.namespace");

/**
 * A module that hands its own namespace to {@link NAMESPACE_HOOK} and waits for it before its export is initialized,
 * so the namespace's `message` binding is still uninitialized: looking it up throws.
 */
const NAMESPACE_FIXTURE = `import * as namespace from "./namespace.mjs";
await globalThis[Symbol.for(${JSON.stringify(NAMESPACE_HOOK.description)})](namespace);
export let message = "initialized";
`;

/**
 * A process that disposes a session while hooks it installs after its imports and setup record every call that reaches
 * them for a thrown value: `Error.prepareStackTrace` (for an error whose stack was not formatted yet), an inherited
 * `Object.prototype.value` getter, and a replacement of each value sdk.ts captures at load: `String`, `Object.hasOwn`,
 * `Object.getOwnPropertyDescriptor`, `Object.getPrototypeOf`, `util.types.isProxy`, `util.types.isNativeError`,
 * `Map.prototype.get`, `Symbol.prototype.description`, the DOMException getters, and a global `Error` that records a
 * lookup of its `stackTraceLimit` descriptor. A hook that ran also queues a rejected promise, as does a trap of the vm
 * global it throws: an unhandled rejection ends the process with exit code 1. It prints the hooks it installed as one
 * JSON line before the dispose, and what the dispose did as one JSON line at the end.
 */
const HOOKS_CHILD = `import * as fs from "node:fs";
import * as path from "node:path";
import { types } from "node:util";
import * as vm from "node:vm";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";

const { defineProperty, getOwnPropertyDescriptor, hasOwn } = Object;
const calls = [];
const ran = contact => {
	calls.push(contact);
	void Promise.reject(new Error(contact + " ran"));
};
let armed = false;
const tempDir = TempDir.createSync("@omp-sdk-dispose-hooks-");
const logsDir = tempDir.join("logs");
const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
globalThis.fetch = () => Promise.reject(new Error("network disabled in this process"));
try {
	logger.setTransports({ file: logsDir });
	const { session } = await createAgentSession({
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		model: getBundledModel("openai", "gpt-4o-mini"),
		toolNames: ["read"],
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	const toolSession = Reflect.get(session.getToolByName("read"), "session");
	const markedGetter = () => {
		ran("the message accessor");
		return "from the message accessor";
	};
	// The descriptor of the error's message accessor, told apart by its own getter.
	const isMarkedDescriptor = value =>
		value !== null && typeof value === "object" && getOwnPropertyDescriptor(value, "get")?.value === markedGetter;
	const accessorError = defineProperty(new Error(), "message", { get: markedGetter, configurable: true });
	const markedSymbol = Symbol("marked symbol");
	const abortReason = AbortSignal.abort().reason;
	const nativePrototypes = [Error.prototype, TypeError.prototype];
	const sandbox = new Proxy({}, new Proxy({}, {
		get(_target, trap) {
			if (armed) ran("vm global trap " + String(trap));
			return undefined;
		},
	}));
	const contextGlobal = vm.runInContext("globalThis", vm.createContext(sandbox));
	let fresh;
	let later = false;
	toolSession.registerDisposeCallback(() => {
		// Made here, once the hooks are in: its stack is not formatted until something reads it.
		fresh = new TypeError("cleanup failure");
		throw fresh;
	});
	toolSession.registerDisposeCallback(() => {
		throw accessorError;
	});
	toolSession.registerDisposeCallback(() => {
		throw 123n;
	});
	toolSession.registerDisposeCallback(() => {
		throw 7.25;
	});
	toolSession.registerDisposeCallback(() => {
		throw markedSymbol;
	});
	toolSession.registerDisposeCallback(() => {
		throw abortReason;
	});
	toolSession.registerDisposeCallback(() => {
		throw contextGlobal;
	});
	toolSession.registerDisposeCallback(() => {
		later = true;
	});
	const thrown = new Set([accessorError, 123n, 7.25, markedSymbol, abortReason, contextGlobal]);
	const marked = value => thrown.has(value) || (fresh !== undefined && value === fresh);
	const installed = [];
	const restores = [];
	// Replaces the property at name, a path from globalThis (from node:util for util.), with what make builds from its
	// descriptor, until the dispose ends. A value is assigned: Bun 1.4 calls an Error.prepareStackTrace only then.
	const hook = (name, make) => {
		const keys = name.split(".");
		const key = keys.pop();
		const owner = keys.reduce((target, part) => target[part], keys[0] === "util" ? { util: { types } } : globalThis);
		const saved = getOwnPropertyDescriptor(owner, key);
		const replacement = make(saved);
		const isValue = hasOwn(replacement, "value");
		if (isValue) {
			owner[key] = replacement.value;
			restores.push(() => {
				owner[key] = saved.value;
			});
		} else {
			defineProperty(owner, key, { configurable: true, ...replacement });
			restores.push(() => (saved ? defineProperty(owner, key, saved) : Reflect.deleteProperty(owner, key)));
		}
		const now = getOwnPropertyDescriptor(owner, key);
		if (isValue ? now.value !== replacement.value : now.get !== replacement.get) throw new Error(name + " not hooked");
		installed.push(name);
	};
	// A replacement that records a call whose first argument is a thrown value.
	const recordingFirst = name => ({ value: original }) => ({
		value: (first, ...rest) => {
			if (marked(first)) ran(name);
			return original(first, ...rest);
		},
	});
	let resolved = false;
	try {
		hook("Error.prepareStackTrace", ({ value: original }) => ({
			value: (error, sites) => {
				if (error === fresh) {
					ran("Error.prepareStackTrace");
					return "a stack from Error.prepareStackTrace";
				}
				return original(error, sites);
			},
		}));
		hook("Object.prototype.value", () => ({
			get() {
				if (!isMarkedDescriptor(this)) return undefined;
				ran("the inherited value getter");
				return "from the inherited value getter";
			},
			set(value) {
				defineProperty(this, "value", { value, writable: true, enumerable: true, configurable: true });
			},
		}));
		hook("String", ({ value: original }) => ({
			value: new Proxy(original, {
				apply(target, receiver, args) {
					if (marked(args[0])) ran("String");
					return Reflect.apply(target, receiver, args);
				},
			}),
		}));
		hook("Object.hasOwn", ({ value: original }) => ({
			value: (target, key) => {
				if (key === "value" && isMarkedDescriptor(target)) ran("Object.hasOwn");
				return original(target, key);
			},
		}));
		for (const name of [
			"Object.getOwnPropertyDescriptor",
			"Object.getPrototypeOf",
			"util.types.isProxy",
			"util.types.isNativeError",
		]) {
			hook(name, recordingFirst(name));
		}
		hook("Map.prototype.get", ({ value: original }) => ({
			value(key) {
				if (nativePrototypes.includes(key)) ran("Map.prototype.get");
				return original.call(this, key);
			},
		}));
		hook("Symbol.prototype.description", ({ get: original }) => ({
			get() {
				if (this === markedSymbol) ran("Symbol.prototype.description");
				return original.call(this);
			},
		}));
		for (const key of ["name", "message"]) {
			hook("DOMException.prototype." + key, ({ get: original }) => ({
				get() {
					if (this === abortReason) ran("DOMException " + key);
					return original.call(this);
				},
			}));
		}
		// sdk.ts reads the stack trace limit through the Error it captured; a lookup through the global one is live.
		hook("Error", ({ value: original }) => ({
			value: new Proxy(original, {
				getOwnPropertyDescriptor(target, key) {
					if (armed && key === "stackTraceLimit") ran("live Error.stackTraceLimit");
					return getOwnPropertyDescriptor(target, key);
				},
			}),
		}));
		fs.writeSync(1, JSON.stringify({ installed }) + "\\n");
		armed = true;
		await session.dispose();
		resolved = true;
	} finally {
		armed = false;
		for (const restore of restores.reverse()) restore();
	}
	// One turn of the event loop, at whose start a rejection queued during dispose is reported.
	const turn = Promise.withResolvers();
	setImmediate(turn.resolve);
	await turn.promise;
	logger.flush();
	const records = fs
		.readdirSync(logsDir)
		.flatMap(name => fs.readFileSync(path.join(logsDir, name), "utf8").split("\\n"))
		.filter(line => line !== "")
		.map(line => JSON.parse(line))
		.filter(record => record.message === "Session dispose: cleanup callback failed")
		.map(record => record.error);
	console.log(JSON.stringify({ resolved, later, records, calls }));
} finally {
	authStorage.close();
	tempDir.removeSync();
}
`;

/** How {@link HOOKS_CHILD} ended and what it printed. */
interface HooksChildRun {
	exitCode: number;
	stdout: string;
	stderr: string;
}

let hooksChildRun: Promise<HooksChildRun> | undefined;

/** Runs {@link HOOKS_CHILD} once, for every case that reads it. */
function runHooksChild(): Promise<HooksChildRun> {
	hooksChildRun ??= (async () => {
		const child = Bun.spawn([process.execPath, "--eval", HOOKS_CHILD], {
			cwd: path.resolve(import.meta.dir, ".."),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { exitCode, stdout, stderr };
	})();
	return hooksChildRun;
}

/** The line of sdk.ts that opens its block of declarations that capture, at load, what describing a failure uses. */
const CAPTURES_MARKER = "// Captured at module load";

/** Hooks {@link HOOKS_CHILD} installs on code no description may reach at all, rather than on a capture. */
const UNCAPTURED_HOOKS = ["Error.prepareStackTrace", "Object.prototype.value"];

/**
 * Whether `init` builds, at load, a map from global constructors keyed by each one's prototype and holding its name,
 * such as `new Map([Error, TypeError].map(ctor => [ctor.prototype, ctor.name]))`. Such a map holds no function a
 * description calls; a map of any other form may hold a capture, so the inventory cannot pass it.
 */
function isGlobalPrototypeNameMap(init: string, resolve: (name: string) => string | undefined): boolean {
	const map =
		/^new Map(?:<[^>]*>)?\(\s*\[([\w$\s,]+)\]\.map\(\s*([\w$]+)\s*=>\s*\[\s*\2\.prototype,\s*\2\.name,?\s*\]\s*\),?\s*\)$/.exec(
			init,
		);
	return (
		map !== null &&
		(map[1] ?? "").split(",").every(name => {
			const ctor = name.trim();
			return ctor !== "" && resolve(ctor) === ctor;
		})
	);
}

/** Whether `init` is a literal, or arithmetic on literals and on constants declared before it. */
function isConstant(init: string, constants: ReadonlySet<string>): boolean {
	const names = init.replace(/"(?:[^"\\]|\\.)*"/g, "0").replace(/\b\d[\d_]*n?\b/g, "0");
	return (
		/^[\w$\s+\-*/%()]+$/.test(names) && (names.match(/[A-Za-z_$][\w$]*/g) ?? []).every(name => constants.has(name))
	);
}

/**
 * What each declaration of sdk.ts's capture block captures, by its path: `const { hasOwn } = Object` captures
 * `Object.hasOwn`, `const toText = String` captures `String`, `capturedGetter(Symbol.prototype, "description")`
 * captures `Symbol.prototype.description`, and `Map.prototype.get.bind(map)` captures `Map.prototype.get`. A name an
 * import binds stands for that export (`utilTypes` for `util.types`). A constant, or a map built at load from global
 * constructors (see {@link isGlobalPrototypeNameMap}), captures nothing. A declaration of any other form throws: what
 * it captures cannot be told. The block runs from {@link CAPTURES_MARKER} to the end of `describeThrown`, the bodies
 * of its functions left out.
 */
function declaredCaptures(source: string): string[] {
	const lines = source.split("\n");
	const start = lines.findIndex(line => line.startsWith(CAPTURES_MARKER));
	const describer = lines.findIndex(
		(line, index) => start !== -1 && index > start && line.startsWith("function describeThrown("),
	);
	const end = lines.findIndex((line, index) => describer !== -1 && index > describer && line === "}");
	if (end === -1) throw new Error(`sdk.ts has no "${CAPTURES_MARKER}" block that ends with describeThrown`);
	// The lines from the marker to the end of describeThrown that no top-level function's body holds, so a
	// declaration between or after those functions is read too.
	const outside: string[] = [];
	let inFunction = false;
	for (const line of lines.slice(start, end + 1)) {
		if (!inFunction && line.startsWith("function ")) inFunction = !line.endsWith("}");
		else if (inFunction) inFunction = line !== "}";
		else outside.push(line);
	}
	const imports = new Map<string, string>();
	for (const [, names = "", module = ""] of source.matchAll(/^import \{([^}]*)\} from "node:([\w/]+)";$/gm)) {
		for (const name of names.split(",")) {
			const [exported = "", local = exported] = name.trim().split(/\s+as\s+/);
			imports.set(local, `${module}.${exported}`);
		}
	}
	const constants = new Set<string>();
	// An import, or a global that no constant of the block shadows.
	const resolve = (name: string): string | undefined =>
		imports.get(name) ?? (!constants.has(name) && Reflect.has(globalThis, name) ? name : undefined);
	const captures: string[] = [];
	const statements = outside
		.join("\n")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "")
		.split(";")
		.map(statement => statement.trim())
		.filter(statement => statement !== "");
	for (const statement of statements) {
		const unknown = () =>
			new Error(`the capture inventory cannot tell what this sdk.ts declaration captures: ${statement}`);
		const [, target = "", init = ""] = /^const\s+(\{[^}]*\}|[\w$]+)\s*=\s*([\s\S]+)$/.exec(statement) ?? [];
		const word = /^[\w$]+$/.test(init) ? resolve(init) : undefined;
		const getter = /^capturedGetter(?:<[^>]*>)?\(([\w$]+)\.prototype, "([\w$]+)"\)$/.exec(init);
		const bound = /^(([\w$]+)(?:\.[\w$]+)+)\.bind\(([\w$]+)\)$/.exec(init);
		if (target.startsWith("{") && word) {
			for (const member of target.slice(1, -1).split(",")) {
				if (!/^\s*[\w$]+\s*$/.test(member)) throw unknown();
				captures.push(`${word}.${member.trim()}`);
			}
		} else if (target === "" || target.startsWith("{")) {
			throw unknown();
		} else if (word) {
			captures.push(word);
		} else if (getter?.[1] && resolve(getter[1]) === getter[1]) {
			captures.push(`${getter[1]}.prototype.${getter[2]}`);
		} else if (bound?.[2] && resolve(bound[2]) === bound[2] && constants.has(bound[3] ?? "")) {
			captures.push(bound[1] ?? "");
		} else if (isGlobalPrototypeNameMap(init, resolve) || isConstant(init, constants)) {
			constants.add(target);
		} else {
			throw unknown();
		}
	}
	return captures;
}

// A tool hands the tool session cleanup that must run when the session ends: open edit sessions to close, a
// controller to close, listeners to drop. One cleanup that throws must not cost the others theirs.
describe("an SDK session's dispose callbacks", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	// Every cleanup runs, even after one fails (a dispose that rejects), so no mock or transport outlives its case.
	afterEach(async () => {
		const errors: unknown[] = [];
		for (const cleanup of cleanups.splice(0).reverse()) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "test cleanups failed");
	});

	async function start(): Promise<{ session: AgentSession; logsDir: string; tempDir: TempDir }> {
		const tempDir = TempDir.createSync("@omp-sdk-dispose-callbacks-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in this test"));
		cleanups.push(
			() => tempDir.removeSync(),
			() => authStorage.close(),
			() => fetchSpy.mockRestore(),
		);
		const logsDir = tempDir.join("logs");
		logger.setTransports({ file: logsDir });
		cleanups.push(() => logger.setTransports({ file: true }));
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		cleanups.push(() => session.dispose());
		return { session, logsDir, tempDir };
	}

	/** Disposes a session whose cleanups throw each of `thrown` in turn, then run one more; returns the logged texts. */
	async function disposeThrowing(...thrown: unknown[]): Promise<unknown[]> {
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		for (const value of thrown) {
			toolSession.registerDisposeCallback?.(() => {
				throw value;
			});
		}
		toolSession.registerDisposeCallback?.(() => calls.push("after the failures"));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(calls).toEqual(["after the failures"]);
		return failureTexts(logsDir);
	}

	/** Holds `Error.stackTraceLimit` in `descriptor` until the case ends. */
	function holdStackTraceLimit(descriptor: PropertyDescriptor): void {
		const saved = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
		cleanups.push(() => {
			if (saved) Object.defineProperty(Error, "stackTraceLimit", saved);
			else Reflect.deleteProperty(Error, "stackTraceLimit");
		});
		Object.defineProperty(Error, "stackTraceLimit", { configurable: true, ...descriptor });
	}

	/**
	 * Until the case ends, records a lookup of the held stack trace limit through code installed after load: a replaced
	 * `Object.getOwnPropertyDescriptor` or `Object.hasOwn`, or an inherited `value` getter on `Object.prototype`.
	 */
	function hookLimitLookups(record: Recorder): void {
		const { defineProperty, getOwnPropertyDescriptor, hasOwn } = Object;
		const held = getOwnPropertyDescriptor(Error, "stackTraceLimit");
		// The descriptor sdk.ts got for the limit: a fresh object, told apart by its own value and getter.
		const isHeld = (target: unknown): boolean =>
			target !== null &&
			typeof target === "object" &&
			getOwnPropertyDescriptor(target, "value")?.value === held?.value &&
			getOwnPropertyDescriptor(target, "get")?.value === held?.get;
		const savedValue = getOwnPropertyDescriptor(Object.prototype, "value");
		cleanups.push(() => {
			Object.getOwnPropertyDescriptor = getOwnPropertyDescriptor;
			Object.hasOwn = hasOwn;
			if (savedValue) defineProperty(Object.prototype, "value", savedValue);
			else Reflect.deleteProperty(Object.prototype, "value");
		});
		Object.getOwnPropertyDescriptor = ((target: object, key: PropertyKey) => {
			if (target === Error && key === "stackTraceLimit") record("live Object.getOwnPropertyDescriptor");
			return getOwnPropertyDescriptor(target, key);
		}) as typeof Object.getOwnPropertyDescriptor;
		Object.hasOwn = (target: object, key: PropertyKey) => {
			if (key === "value" && isHeld(target)) record("live Object.hasOwn");
			return hasOwn(target, key);
		};
		defineProperty(Object.prototype, "value", {
			configurable: true,
			get(this: unknown) {
				if (isHeld(this)) record("inherited value getter");
				return undefined;
			},
			set(this: object, value: unknown) {
				defineProperty(this, "value", { value, writable: true, enumerable: true, configurable: true });
			},
		});
	}

	it.each([
		["an error", new TypeError("cleanup failed"), "TypeError: cleanup failed"],
		["a value with no prototype, which `String()` cannot convert", Object.create(null), "an object"],
		[
			"an error whose cause is a BigInt, which JSON cannot write",
			new Error("cleanup failed", { cause: 1n }),
			"Error: cleanup failed",
		],
		["an object that refers to itself", selfReferring(), "an object"],
		[
			"an object whose custom inspection throws",
			{
				[Symbol.for("nodejs.util.inspect.custom")]() {
					throw new Error("no inspection");
				},
			},
			"an object",
		],
	])("run the rest when one of them throws %s, and log the failure", async (_name, thrown, text) => {
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => calls.push("before the failure"));
		toolSession.registerDisposeCallback?.(() => {
			throw thrown;
		});
		toolSession.registerDisposeCallback?.(() => calls.push("after the failure"));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(calls).toEqual(["before the failure", "after the failure"]);
		expect(failureTexts(logsDir)).toEqual([text]);
	});

	it("run every cleanup when showing a failure would run code that unregisters one still to run", async () => {
		// A failure whose custom inspection would unregister a pending cleanup: the failure is not inspected, and it is
		// shown only once every cleanup has run.
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		const calls: string[] = [];
		const pending: { unregister?: (() => void) | void } = {};
		toolSession.registerDisposeCallback?.(() => {
			throw {
				[Symbol.for("nodejs.util.inspect.custom")]() {
					pending.unregister?.();
					return "a failure whose inspection unregisters a cleanup";
				},
			};
		});
		pending.unregister = toolSession.registerDisposeCallback?.(() => calls.push("pending"));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(calls).toEqual(["pending"]);
		expect(failureTexts(logsDir)).toEqual(["an object"]);
	});

	it.each([
		[
			"a Proxy over an error, whose every trap records",
			(record: Recorder) => new Proxy(new Error("proxy target"), recordingHandler(record)),
			"a Proxy (not read)",
		],
		["an object whose getters, conversions and async inspection record", hostileObject, "an object"],
		[
			"an object whose prototype is a recording Proxy",
			(record: Recorder) => Object.create(new Proxy({}, recordingHandler(record))),
			"an object",
		],
		[
			"an object whose own constructor is a callable recording Proxy",
			(record: Recorder) => ({ constructor: new Proxy(function Constructor() {}, recordingHandler(record)) }),
			"an object",
		],
		["a vm context's global over a recording Proxy", vmGlobal, "an object"],
		["an object whose prototype is that global", (record: Recorder) => Object.create(vmGlobal(record)), "an object"],
		[
			"a native error whose prototype is that global",
			(record: Recorder) => Object.setPrototypeOf(new Error("original message"), vmGlobal(record)),
			"Error: original message",
		],
	])("log a failure without running any of its code, when one throws %s", async (_name, make, text) => {
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		// Only what runs during dispose counts: making the value may ask its traps.
		const contacts: string[] = [];
		let armed = false;
		const thrown = make(contact => {
			if (armed) contacts.push(contact);
		});
		const calls: string[] = [];
		toolSession.registerDisposeCallback?.(() => {
			throw thrown;
		});
		toolSession.registerDisposeCallback?.(() => calls.push("after the failure"));
		armed = true;
		try {
			await expect(session.dispose()).resolves.toBeUndefined();
		} finally {
			armed = false;
		}
		expect(contacts).toEqual([]);
		expect(calls).toEqual(["after the failure"]);
		expect(failureTexts(logsDir)).toEqual([text]);
	});

	it("log a failure without running code installed after load, in a process whose hooks record", async () => {
		const { exitCode, stdout, stderr } = await runHooksChild();
		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "null")).toEqual({
			resolved: true,
			later: true,
			records: [
				"TypeError: cleanup failure",
				"Error",
				"(bigint) 123",
				"(number) 7.25",
				"(symbol) marked symbol",
				"AbortError: The operation was aborted.",
				"an object",
			],
			calls: [],
		});
	}, 60_000);

	it("log a failure only through what sdk.ts captures at load, and that process hooks each capture", async () => {
		const captures = declaredCaptures(fs.readFileSync(path.resolve(import.meta.dir, "../src/sdk.ts"), "utf8"));
		const { stdout, stderr } = await runHooksChild();
		const line = stdout.split("\n").find(text => text.startsWith('{"installed":'));
		const installed: unknown = JSON.parse(line ?? "{}").installed;
		expect(installed, stderr).toBeInstanceOf(Array);
		expect([...(installed as string[])].sort()).toEqual([...captures, ...UNCAPTURED_HOOKS].sort());
	}, 60_000);

	it("log a failure whose module namespace has an export not yet initialized, and the failures after it", async () => {
		const { session, logsDir, tempDir } = await start();
		const toolSession = toolSessionOf(session);
		const fixture = tempDir.join("namespace.mjs");
		fs.writeFileSync(fixture, NAMESPACE_FIXTURE);
		const calls: string[] = [];
		Reflect.set(globalThis, NAMESPACE_HOOK, async (namespace: object) => {
			toolSession.registerDisposeCallback?.(() => {
				throw namespace;
			});
			toolSession.registerDisposeCallback?.(() => {
				calls.push("after the namespace");
				throw new Error("after the namespace");
			});
			await session.dispose();
		});
		cleanups.push(() => {
			Reflect.deleteProperty(globalThis, NAMESPACE_HOOK);
		});
		// The fixture's path is made at run time, and its loading is what the case is about.
		await import(fixture);
		expect(calls).toEqual(["after the namespace"]);
		expect(failureTexts(logsDir)).toEqual(["an object", "Error: after the namespace"]);
	});

	it("log a long text, a large BigInt and a long symbol description by their size, before any work on them", async () => {
		const limit = 10n ** 999n;
		expect(
			await disposeThrowing(
				new Error("x".repeat(100_001)),
				new Error("x".repeat(1_000)),
				1n << 8_000_000n,
				123n,
				Symbol("s".repeat(100_001)),
				limit - 1n,
				-(limit - 1n),
				limit,
				-limit,
			),
		).toEqual([
			"Error: (100001 characters, not shown)",
			`Error: ${"x".repeat(1_000)}`,
			"(a bigint too large to show)",
			"(bigint) 123",
			"(symbol) (100001 characters, not shown)",
			`(bigint) ${"9".repeat(999)}`,
			`(bigint) -${"9".repeat(999)}`,
			"(a bigint too large to show)",
			"(a bigint too large to show)",
		]);
	});

	it("log an error's class and message, a SQLite failure's own name and an aborted signal's DOMException", async () => {
		const db = new Database(":memory:");
		let sqliteFailure: unknown;
		try {
			db.query("select * from missing").all();
		} catch (error) {
			sqliteFailure = error;
		} finally {
			db.close();
		}
		expect(
			await disposeThrowing(
				new TypeError("keep diagnostics"),
				new AggregateError([], "aggregate failure"),
				sqliteFailure,
				AbortSignal.abort().reason,
			),
		).toEqual([
			"TypeError: keep diagnostics",
			"AggregateError: aggregate failure",
			"SQLiteError: no such table: missing",
			"AbortError: The operation was aborted.",
		]);
	});

	it.each([
		[
			"of 10, for an object built on DOMException.prototype that is not one",
			(): PropertyDescriptor => ({ value: 10, writable: true }),
			() => Object.create(DOMException.prototype),
		],
		[
			"of 2000, for an aborted signal's reason",
			(): PropertyDescriptor => ({ value: 2000, writable: true }),
			() => AbortSignal.abort().reason,
		],
		[
			"held by a getter installed after load, for an aborted signal's reason",
			(record: Recorder): PropertyDescriptor => ({
				get() {
					record("stackTraceLimit getter");
					return 10;
				},
			}),
			() => AbortSignal.abort().reason,
		],
		[
			"of 101, for an aborted signal's reason",
			(): PropertyDescriptor => ({ value: 101, writable: true }),
			() => AbortSignal.abort().reason,
		],
		[
			"held as an object whose conversion records, for an aborted signal's reason",
			(record: Recorder): PropertyDescriptor => ({
				value: {
					valueOf() {
						record("stackTraceLimit valueOf");
						return 10;
					},
				},
				writable: true,
			}),
			() => AbortSignal.abort().reason,
		],
	])("log a failure as an object at a stack trace limit %s", async (_name, limit, make) => {
		const contacts: string[] = [];
		const thrown = make();
		const { session, logsDir } = await start();
		const toolSession = toolSessionOf(session);
		toolSession.registerDisposeCallback?.(() => {
			throw thrown;
		});
		holdStackTraceLimit(limit(contact => contacts.push(contact)));
		hookLimitLookups(contact => contacts.push(contact));
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(contacts).toEqual([]);
		expect(failureTexts(logsDir)).toEqual(["an object"]);
	});
});
