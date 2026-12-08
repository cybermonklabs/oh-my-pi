// A1-prime preload: wrap the tree-local default Puppeteer instance's OWN bound launch property.
// PuppeteerNode's constructor binds launch on the instance; its prototype is shadowed. There is no
// prototype fallback. wrapped:true requires reading back instance.launch === observed after installation.
// Five browser files use this preload; role-ax runs separately without it to keep its product load order.
//
// The wrapper preserves the own-property descriptor, calls the existing bound function, and returns
// that exact promise. Only dumpio:true and logger change. Each call owns a tag and launcher logger
// closure. Only the FIRST launcher-message argument is recorded; the real logger still receives every
// argument. No environment argument or CDP traffic is recorded. No browser flag or environment changes.
//
// createRequire loads the already resolved tree-local ESM paths. Whether Bun 1.4.5 shares those modules
// with the tests' static imports is a prerequisite to establish with the proposed stub probe, NOT an
// assumption or a result of reader selftests. installObserver/installation expose the same installation
// for that probe; the probe must retain the real bound library call and use no success stand-in.
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

const requireTreeModule = createRequire(import.meta.url);
const LAUNCHER = "puppeteer:browsers:launcher";
const OUT = path.join(import.meta.dir, "observer.jsonl");
const TEST_FILES = `${path.sep}packages${path.sep}coding-agent${path.sep}`;
const GLOBAL = crypto.randomUUID();

type LogFn = (...args: unknown[]) => void;
type Logger = (prefix: string) => LogFn | undefined;
type Launch = (options?: Record<string, unknown>) => Promise<unknown>;
interface LaunchOwner {
	launch: Launch;
}
interface Installation {
	instance: LaunchOwner;
	original: Launch;
	observed: Launch;
	descriptor: PropertyDescriptor;
	fallback: Logger;
}
interface Frame {
	fn: string;
	file: string;
	line: number;
	column: number;
	async: boolean;
}

// Probe-visible references only, never serialized. The probe checks static default-import identity.
export let installation: Installation | undefined;

function record(fields: Record<string, unknown>): void {
	try {
		fs.appendFileSync(OUT, `${JSON.stringify({ ...fields, global: GLOBAL, t: Date.now() })}\n`);
	} catch {
		// A missing observation is UNKNOWN; an observer write failure must not fail the real call.
	}
}

const FRAME = /^\s*at (async )?(?:(.*?) \()?(\/[^()]*?):(\d+):(\d+)\)?\s*$/;
function testFrames(stack: string): Frame[] {
	const frames: Frame[] = [];
	for (const line of stack.split("\n")) {
		const m = FRAME.exec(line);
		if (!m) continue;
		const at = m[3].lastIndexOf(TEST_FILES);
		if (at < 0) continue;
		const file = m[3].slice(at + TEST_FILES.length);
		if (!file.startsWith("test/")) continue;
		frames.push({ fn: m[2] ?? "", file, line: Number(m[4]), column: Number(m[5]), async: m[1] !== undefined });
	}
	return frames;
}

function firstLine(text: unknown): string {
	return String(text ?? "").split("\n", 1)[0].slice(0, 300);
}
function errorFields(error: unknown): { name: string | null; message: string } {
	return error instanceof Error ? { name: error.name, message: firstLine(error.message) } : { name: null, message: firstLine(error) };
}
function browserPid(browser: unknown): number | null {
	if (!browser || typeof browser !== "object" || !("process" in browser) || typeof browser.process !== "function") return null;
	const child: unknown = browser.process();
	return child && typeof child === "object" && "pid" in child && typeof child.pid === "number" ? child.pid : null;
}
function launchShape(options: Record<string, unknown>): Record<string, unknown> {
	const extensions = options.enableExtensions;
	return {
		executablePath: typeof options.executablePath === "string" ? options.executablePath : null,
		pipe: options.pipe === true,
		headless: options.headless ?? null,
		enableExtensions: Array.isArray(extensions) ? extensions.length : extensions === true,
		userDataDir: typeof options.userDataDir === "string",
		env: options.env !== undefined,
		dumpio: options.dumpio ?? null,
		logger: options.logger !== undefined,
		args: Array.isArray(options.args) ? options.args.map(String) : [],
	};
}

export function installObserver(instance: LaunchOwner, debug: Logger): Installation | undefined {
	if (!Object.hasOwn(instance, "launch")) return;
	const descriptor = Object.getOwnPropertyDescriptor(instance, "launch");
	if (!descriptor || typeof descriptor.value !== "function") return;
	const original = instance.launch;
	const observed: Launch = function (options: Record<string, unknown> = {}) {
		if (options === null || typeof options !== "object") return original(options);
		const tag = crypto.randomUUID();
		const limit = Error.stackTraceLimit;
		let stack: string;
		try {
			Error.stackTraceLimit = 64;
			stack = new Error().stack ?? "";
		} finally {
			Error.stackTraceLimit = limit;
		}
		// These are Puppeteer's in-process logger values; preserve the supplied logger and its fallback.
		const inner = (options.logger ?? debug) as Logger;
		const logger: Logger = prefix => {
			const own = inner(prefix);
			if (prefix !== LAUNCHER) return own;
			return (...args: unknown[]) => {
				record({ event: "launcher", tag, message: String(args[0]) });
				own?.(...args);
			};
		};
		record({ event: "launch", tag, ...launchShape(options), frames: testFrames(stack) });
		const result = original({ ...options, dumpio: true, logger });
		result.then(
			browser => {
				let pid: number | null = null;
				let exe: string | null = null;
				let exeError: string | null = null;
				let argv: string[] | null = null;
				let argvError: string | null = null;
				try {
					pid = browserPid(browser);
					if (pid !== null) exe = fs.readlinkSync(`/proc/${pid}/exe`);
				} catch (error) {
					exeError = errorFields(error).message;
				}
				try {
					if (pid !== null) {
						argv = fs.readFileSync(`/proc/${pid}/cmdline`).toString("utf8").split("\0");
						if (argv.at(-1) === "") argv.pop();
					}
				} catch (error) {
					argvError = errorFields(error).message;
				}
				record({ event: "resolved", tag, pid, exe, exeError, argv, argvError });
			},
			error => record({ event: "rejected", tag, ...errorFields(error) }),
		);
		return result;
	};
	Object.defineProperty(instance, "launch", { ...descriptor, value: observed });
	if (instance.launch !== observed) return;
	return { instance, original, observed, descriptor, fallback: debug };
}

function launchOwner(value: unknown): value is LaunchOwner {
	return value !== null && typeof value === "object" && "launch" in value && typeof value.launch === "function";
}

try {
	const from = path.join(process.cwd(), "test", "tools");
	const entry = Bun.resolveSync("puppeteer-core", from);
	const debugEntry = Bun.resolveSync("puppeteer-core/internal/common/Debug.js", from);
	// Runtime selection is the tested tree's resolved absolute path, never this tool checkout's package.
	const loaded: unknown = requireTreeModule(entry);
	const debugModule: unknown = requireTreeModule(debugEntry);
	if (!loaded || typeof loaded !== "object" || !("default" in loaded) || !launchOwner(loaded.default)
		|| !Object.hasOwn(loaded.default, "launch")) {
		record({ event: "observer", wrapped: false, why: "no default instance's own launch property", entry });
	} else if (!debugModule || typeof debugModule !== "object" || !("debug" in debugModule) || typeof debugModule.debug !== "function") {
		record({ event: "observer", wrapped: false, why: "the tree's Debug.js exports no debug function", entry });
	} else {
		// The resolved module's function has Puppeteer's Logger contract, checked against its source.
		const debug = debugModule.debug as Logger;
		installation = installObserver(loaded.default, debug);
		record({ event: "observer", wrapped: installation !== undefined && loaded.default.launch === installation.observed,
			why: installation ? null : "own launch installation did not read back as the observer", entry, cwd: process.cwd() });
	}
} catch (error) {
	record({ event: "observer", wrapped: false, why: errorFields(error).message });
}
