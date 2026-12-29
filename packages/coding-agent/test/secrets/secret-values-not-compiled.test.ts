import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Secret masking holds secret values as data. It must make no RegExp, function or other compiled
 * code from one: a CPU profile names a RegExp's frame by its source, and the bundled masker once
 * built an alternation of the first 32 characters of each secret, so every profile of a session
 * carried the start of each secret value.
 *
 * A probe in a child process runs the maskers with synthetic secrets of the sizes they take: short,
 * 64 hex characters, and a URL full of characters a pattern escapes. It records the source and flags
 * of every RegExp it makes, every function body, and every string a `match`, `matchAll` or `search`
 * turns into a pattern, and runs under Bun's CPU profiler. A canary value it compiles on purpose
 * shows that both instruments see a compiled value; then no secret may show in either.
 */

const SRC = path.join(import.meta.dir, "../../src/secrets");

/** Synthetic secrets; none is real. Each starts with eight characters no pattern of the code holds. */
const SECRETS = [
	// A 64-hex value, the shape of a bearer token.
	"3f9a0c1b7e2d4a6b8c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b",
	// A URL whose characters a pattern escapes.
	"wss://Qz7-brk.int:8443/v1/tok?id=(a+b)|c*&d=[e]^f$x{2}.y\\z",
	// A short value, at the floor of what is masked.
	"pw-7Kq!x9",
	// A base62 value of 40 characters.
	"Zu8LmQ2vR6tY0pWc4XnB1sKd7GhJ9aEf3iOq5rTy",
] as const;
/** A short value in replace mode, under the obfuscation floor. */
const SHORT_REPLACE = "q9Lm-short";
/** The placeholder key, which the obfuscator also redacts. */
const PLACEHOLDER_KEY = "c0ffee11d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9";
/** Compiled on purpose by the probe, the control: shaped like a secret, and escaped the same way. */
const CANARY = "7c4e1a9b3d5f8e2c6a0b4d8f1e3c5a7b9d2f4e6a8c0b2d4f6e8a1c3e5b7d9f0a";

/** Every value that must not show; each window of eight characters is searched for. */
const WATCHED = [...SECRETS, SHORT_REPLACE, PLACEHOLDER_KEY];
const WINDOW = 8;

/** `text` with each escape a pattern source can hold read as the character it stands for. */
function unescapeSource(text: string): string {
	return text.replace(
		/\\x([0-9a-fA-F]{2})|\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\([\s\S])/g,
		(_, hex2, hexBraced, hex4, char) => {
			const hex = hex2 ?? hexBraced ?? hex4;
			return hex !== undefined ? String.fromCodePoint(Number.parseInt(hex, 16)) : char;
		},
	);
}

/** The values of `watched` some window of which `text` holds, raw or unescaped. */
function leakedIn(text: string, watched: readonly string[]): string[] {
	const forms = [text, unescapeSource(text)].map(form => form.toLowerCase());
	return watched.filter(value => {
		const lower = value.toLowerCase();
		for (let at = 0; at + WINDOW <= lower.length; at++) {
			const window = lower.slice(at, at + WINDOW);
			if (forms.some(form => form.includes(window))) return true;
		}
		return false;
	});
}

const PROBE = `
import { SecretObfuscator } from ${JSON.stringify(path.join(SRC, "obfuscator.ts"))};
import { builtinCredentialSecretEntries } from ${JSON.stringify(path.join(SRC, "index.ts"))};
import { buildSessionStoreMatcher } from ${JSON.stringify(path.join(SRC, "session-store-matcher.ts"))};
import { SessionStoreMasker } from ${JSON.stringify(path.join(SRC, "session-store-mask.ts"))};

const [inputFile, outputFile, dir] = process.argv.slice(2);
const { secrets, shortReplace, key, canary } = JSON.parse(await Bun.file(inputFile).text());

// Record what the code compiles from here on.
const compiled = [];
const NativeRegExp = RegExp;
globalThis.RegExp = new Proxy(NativeRegExp, {
	construct(target, args) {
		const made = Reflect.construct(target, args);
		compiled.push({ kind: "RegExp", text: made.source + " " + made.flags });
		return made;
	},
	apply(target, self, args) {
		const made = Reflect.apply(target, self, args);
		compiled.push({ kind: "RegExp", text: made.source + " " + made.flags });
		return made;
	},
});
const NativeFunction = Function;
globalThis.Function = new Proxy(NativeFunction, {
	construct(target, args) {
		compiled.push({ kind: "Function", text: args.join(" ") });
		return Reflect.construct(target, args);
	},
	apply(target, self, args) {
		compiled.push({ kind: "Function", text: args.join(" ") });
		return Reflect.apply(target, self, args);
	},
});
for (const method of ["match", "matchAll", "search"]) {
	const native = String.prototype[method];
	String.prototype[method] = function (pattern, ...rest) {
		if (!(pattern instanceof NativeRegExp)) compiled.push({ kind: method, text: String(pattern) });
		return native.call(this, pattern, ...rest);
	};
}

// A text of ordinary source with each secret in it, several times.
const filler = "export function scan(text: string): number { return text.length; } // ordinary line\\n";
const parts = [];
for (let round = 0; round < 64; round++) {
	parts.push(filler.repeat(64));
	parts.push("token=" + secrets[round % secrets.length] + " short=" + shortReplace + " key " + key + "\\n");
}
const text = parts.join("");

const entries = [
	...secrets.map(content => ({ type: "plain", content, mode: "obfuscate" })),
	{ type: "plain", content: shortReplace, mode: "replace" },
	...builtinCredentialSecretEntries(),
];
const obfuscator = new SecretObfuscator(entries, key);
const literals = new Map([...secrets, shortReplace, key].map((value, index) => [value, "[REDACTED:env:SECRET_" + index + "]"]));
const matcher = buildSessionStoreMatcher(literals, []);
const env = Object.fromEntries(secrets.map((value, index) => ["PROBE_SECRET_TOKEN_" + index, value]));
const masker = new SessionStoreMasker({ env: () => env, agentDir: dir });

// Long enough under the profiler that a pattern run on every pass holds many samples.
const until = performance.now() + 600;
let passes = 0;
while (performance.now() < until || passes < 3) {
	const obfuscated = obfuscator.obfuscate(text);
	obfuscator.deobfuscate(obfuscated);
	obfuscator.collectRegexSecretValuesForObfuscation(text);
	matcher.mask(text);
	masker.snapshot(dir).maskText(text);
	passes++;
}

// The control: a value compiled on purpose, run as long, in the shape the masker once compiled: an
// alternation of escaped values. (A pattern of one literal is searched without the pattern engine,
// and gets no frame of its own.)
const canaryPattern = new RegExp(RegExp.escape(canary) + "|" + RegExp.escape(canary.slice(0, 40)) + "-", "g");
const canaryUntil = performance.now() + 300;
while (performance.now() < canaryUntil) {
	canaryPattern.lastIndex = 0;
	canaryPattern.test(text);
}

await Bun.write(outputFile, JSON.stringify({ compiled, passes }));
`;

let dir: string;
let compiled: Array<{ kind: string; text: string }>;
let frames: string[];

beforeAll(async () => {
	dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "secret-values-not-compiled-"));
	const probe = path.join(dir, "probe.ts");
	const input = path.join(dir, "input.json");
	const output = path.join(dir, "output.json");
	const profiles = path.join(dir, "profiles");
	await Bun.write(probe, PROBE);
	await Bun.write(
		input,
		JSON.stringify({ secrets: SECRETS, shortReplace: SHORT_REPLACE, key: PLACEHOLDER_KEY, canary: CANARY }),
	);
	const child = Bun.spawn(
		[
			process.execPath,
			"--cpu-prof",
			`--cpu-prof-dir=${profiles}`,
			"--cpu-prof-interval=100",
			probe,
			input,
			output,
			dir,
		],
		{
			stdout: "ignore",
			stderr: "pipe",
			env: { ...process.env, PI_TEST_RUNTIME: "1", PI_CODING_AGENT_DIR: dir },
			timeout: 60_000,
			killSignal: "SIGKILL",
		},
	);
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exitCode !== 0) throw new Error(`The probe exited ${exitCode}: ${stderr}`);
	compiled = JSON.parse(await Bun.file(output).text()).compiled;
	frames = [];
	for (const name of await fs.promises.readdir(profiles)) {
		const profile = JSON.parse(await Bun.file(path.join(profiles, name)).text());
		for (const node of profile.nodes) frames.push(`${node.callFrame.functionName} ${node.callFrame.url}`);
	}
}, 90_000);

afterAll(async () => {
	await fs.promises.rm(dir, { recursive: true, force: true });
});

describe("secret masking compiles no secret value", () => {
	it("sees the canary it compiles on purpose, in the recorded patterns and in the CPU profile", () => {
		expect(compiled.filter(entry => leakedIn(entry.text, [CANARY]).length > 0).length).toBeGreaterThan(0);
		expect(frames.filter(frame => leakedIn(frame, [CANARY]).length > 0).length).toBeGreaterThan(0);
	});

	it("makes no RegExp, function or string pattern that holds part of a secret", () => {
		const leaks = compiled.flatMap(entry =>
			leakedIn(entry.text, WATCHED).map(value => `${entry.kind} holds part of secret #${WATCHED.indexOf(value)}`),
		);
		expect(leaks).toEqual([]);
	});

	it("names no CPU profile frame with part of a secret", () => {
		const leaks = frames.flatMap(frame =>
			leakedIn(frame, WATCHED).map(value => `a frame holds part of secret #${WATCHED.indexOf(value)}`),
		);
		expect([...new Set(leaks)]).toEqual([]);
	});
});
