/**
 * Helpers for tests that drive a `!command` API key: a key command whose output and runs the test
 * controls, fake clocks for the age of its output, and the credential a request carried.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

/** `value` as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Command that prints the token in `tokenFile` and appends one mark per run to `counterFile`;
 * the token `FAIL` makes it exit 1.
 */
export function trackedTokenCommand(tokenFile: string, counterFile: string): string {
	if (process.platform !== "win32") {
		return `IFS= read -r token < ${shellQuote(tokenFile)}; printf 1 >> ${shellQuote(counterFile)}; [ "$token" = FAIL ] && exit 1; printf %s "$token"`;
	}
	const script = `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(counterFile)}, "1");const token=fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8").trim();if(token==="FAIL")process.exit(1);process.stdout.write(token);`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

/** The headers one request carried: a `Request`'s own, with the init's over them. */
function sentHeaders(input: string | URL | Request, init?: RequestInit): Headers {
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
	return headers;
}

/**
 * The credential one request carried: `x-api-key`, else `x-goog-api-key`, else the `Authorization`
 * bearer, else the Cloudflare AI Gateway `cf-aig-authorization` bearer.
 */
export function sentCredential(input: string | URL | Request, init?: RequestInit): string {
	const headers = sentHeaders(input, init);
	return (
		headers.get("x-api-key") ??
		headers.get("x-goog-api-key") ??
		headers.get("authorization")?.replace(/^Bearer /, "") ??
		headers.get("cf-aig-authorization")?.replace(/^Bearer /, "") ??
		""
	);
}

/** The headers {@link sentCredential} reads a key from, in its order. */
const CREDENTIAL_HEADERS = ["x-api-key", "x-goog-api-key", "authorization", "cf-aig-authorization"] as const;

/**
 * Every copy of the key one request carried, not only the first {@link sentCredential} finds: one
 * `<header>=<value>` for each of its headers present, a bearer without its `Bearer ` scheme.
 */
export function sentCredentialCopies(input: string | URL | Request, init?: RequestInit): string[] {
	const headers = sentHeaders(input, init);
	const copies: string[] = [];
	for (const name of CREDENTIAL_HEADERS) {
		const value = headers.get(name);
		if (value !== null) copies.push(`${name}=${value.replace(/^Bearer /, "")}`);
	}
	return copies;
}

/** A {@link trackedTokenCommand} a test drives. */
export interface KeySource {
	command: string;
	/** Token the next run of the command prints (`FAIL` makes it exit 1). */
	emit(token: string): void;
	/** How many times the command ran. */
	runs(): number;
}

/** A {@link trackedTokenCommand} over `<name>-token.txt` and `<name>-counter.txt` in `dir`; it prints `key-1` until the test emits another token. */
export function keySource(dir: string, name = "key"): KeySource {
	const tokenFile = path.join(dir, `${name}-token.txt`);
	const counterFile = path.join(dir, `${name}-counter.txt`);
	fs.writeFileSync(tokenFile, "key-1");
	fs.writeFileSync(counterFile, "");
	return {
		command: trackedTokenCommand(tokenFile, counterFile),
		emit: token => fs.writeFileSync(tokenFile, token),
		runs: () => fs.readFileSync(counterFile, "utf8").length,
	};
}

/** What the faked `performance.now()` (monotonic) and `Date.now()` (wall) return. */
export interface FakeClocks {
	monotonicMs: number;
	wallMs: number;
}

/**
 * Freeze `performance.now()` and `Date.now()`: from here on they return the readings of the
 * returned clocks, which move only when the test moves them. `vi.restoreAllMocks()` restores both.
 */
export function useFakeClocks(): FakeClocks {
	const clocks: FakeClocks = { monotonicMs: 1_000_000, wallMs: Date.now() };
	spyOn(performance, "now").mockImplementation(() => clocks.monotonicMs);
	spyOn(Date, "now").mockImplementation(() => clocks.wallMs);
	return clocks;
}
