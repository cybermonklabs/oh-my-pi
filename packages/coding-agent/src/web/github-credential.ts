/**
 * The token a read of GitHub's REST API sends: the one the session's `gh` would use, so the read
 * spends an authenticated budget, not the 60 requests an hour GitHub allows an address without one.
 *
 * Sources, in gh's order: `GH_TOKEN`, `GITHUB_TOKEN`, then the command the user setting
 * `fetch.githubCredentialCommand` names (unset by default). The command answers a git credential
 * request (`protocol`, `host=github.com`, `path=<owner>`) for the owner the URL names, as git's
 * credential helpers do. gh's other sources, its hosts.yml and its keyring, are not read here.
 *
 * The token goes only to https://api.github.com, only with a GET or a HEAD, and only with the read
 * the caller asked for; `fetch` drops it on a redirect to another origin. Both environment names
 * are read from the environment omp was launched with, and the command runs in the directory omp
 * was launched in, so a repository being read cannot choose the identity or the program.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { filterChildShellEnv, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { effectsSettings } from "../config/registry";
import { cfgFetchGithubCallLogDir, cfgFetchGithubCredentialCommand } from "../tools/settings";

const GITHUB_API_ORIGIN = "https://api.github.com";
/** How long a token from the command is reused; the command is asked for one with twice that left. */
const COMMAND_TOKEN_REUSE_MS = 60_000;
/** How long an owner the command gave no token for is not asked about again. */
const NO_TOKEN_REUSE_MS = 30_000;
const COMMAND_TIMEOUT_MS = 15_000;
/** A GitHub login: what the API path names as its owner, and all the credential request carries. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** How the token came: the environment's, or the command's App installation (`ghs_`) or other token. */
type TokenSource = "inherited" | "installation" | "fallback";

interface GithubToken {
	value: string;
	source: TokenSource;
}

interface CommandAnswer {
	token: Promise<GithubToken | undefined>;
	/** When the row stops being reused. A pending lookup holds its own deadline until it answers. */
	expires: number;
}

let apiOrigin = GITHUB_API_ORIGIN;
/** Every token this process has sent, so no output path can repeat one back to the caller. */
const sentTokens = new Set<string>();
const commandAnswers = new Map<string, CommandAnswer>();
let launchEnv: Record<string, string> | undefined;
const launchCwd = process.cwd();

/**
 * The environment omp was launched with, without values a project's `.env` added: a cloned
 * repository must not pick the command's helpers or where call records go.
 */
function launchEnvironment(): Record<string, string> {
	launchEnv ??= filterChildShellEnv(Bun.env);
	return launchEnv;
}

/** Where omp was launched: no credential command runs in the directory of a repository being read. */
function launchDirectory(): string {
	return launchCwd;
}

/** The URL of `endpoint` (`/repos/...`) on GitHub's REST API. */
export function githubApiUrl(endpoint: string): string {
	return `${apiOrigin}${endpoint}`;
}

/**
 * The owner a GitHub API URL names (`/repos/<owner>/...`, `/orgs/<owner>`, `/users/<owner>`), `""`
 * for another API path, or `undefined` when the URL is not on https://api.github.com.
 */
export function githubApiOwner(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.origin !== apiOrigin || parsed.username || parsed.password) return undefined;
	const [scope, owner] = parsed.pathname.split("/").filter(Boolean);
	if ((scope === "repos" || scope === "orgs" || scope === "users") && owner && GITHUB_LOGIN.test(owner)) {
		return owner;
	}
	return "";
}

/**
 * Sends one read of `url` with the session's GitHub token when `url` is on GitHub's API and a
 * token is found, else as it is. `send` gets the `Authorization` value to add, or `undefined`.
 * A 401 drops a token from the command and sends the read once more when the command answers a new one.
 */
export async function withGithubApiToken<T extends { status?: number }>(
	url: string,
	send: (authorization: string | undefined, onRequest: (status: number | undefined) => void) => Promise<T>,
	options: { settings?: Settings; signal?: AbortSignal; method?: string } = {},
): Promise<T> {
	const owner = githubApiOwner(url);
	const unauthenticated = () => send(undefined, () => {});
	if (owner === undefined) return unauthenticated();
	// A read, never a write: a token of the session goes with no request that changes anything.
	if (options.method !== undefined && options.method !== "GET" && options.method !== "HEAD") {
		return unauthenticated();
	}
	const command = credentialCommand(options.settings);
	const found = await findToken(owner, command, options.signal);
	if (!found) return unauthenticated();
	const { token, answer } = found;
	// One record per request the token went with: a read that rotates or retries spends the
	// authenticated quota once for each try, and the census counts requests, not reads.
	const recorder = (source: TokenSource) => (status: number | undefined) =>
		recordRead(url, owner, source, status, options.settings);
	sentTokens.add(token.value);
	let result = withoutToken(await send(`Bearer ${token.value}`, recorder(token.source)));
	// A 401 from another origin after a redirect is no answer about this token.
	const refused =
		result.status === 401 && onApiOrigin(result as { finalUrl?: string }) && token.source !== "inherited";
	if (refused) {
		// Only the answer this read used is dropped: another read may have renewed the token already.
		const key = cacheKey(owner, command);
		if (commandAnswers.get(key) === answer) commandAnswers.delete(key);
		const renewed = await findToken(owner, command, options.signal);
		if (renewed && renewed.token.value !== token.value) {
			sentTokens.add(renewed.token.value);
			result = withoutToken(await send(`Bearer ${renewed.token.value}`, recorder(renewed.token.source)));
		}
	}
	return result;
}

/**
 * Text a caller is about to read, with every token this process has sent replaced. An API that
 * answers with the token it was sent, a redirect that carries it in its target, and a URL that
 * holds one in its path all end here, whatever the output path: rendered text, an address shown to
 * the caller, an error, or a call record.
 */
export function withoutGithubTokens(text: string): string {
	let safe = text;
	for (const token of sentTokens) {
		if (token && safe.includes(token)) safe = safe.replaceAll(token, REDACTED);
	}
	return safe;
}

const REDACTED = "[redacted GitHub token]";

/** The same for a result of a read: its text, the address it shows, and its error. */
function withoutToken<T extends { status?: number }>(result: T): T {
	const fields = result as { content?: unknown; finalUrl?: unknown; error?: unknown };
	const changed: Record<string, string> = {};
	for (const name of ["content", "finalUrl", "error"] as const) {
		const value = fields[name];
		if (typeof value !== "string") continue;
		const safe = withoutGithubTokens(value);
		if (safe !== value) changed[name] = safe;
	}
	return Object.keys(changed).length === 0 ? result : { ...result, ...changed };
}

/**
 * The credential command of the read's own settings. A read that carries none (a page handler's
 * own API read) falls back to the settings the session bound, never to a project's layer.
 */
function credentialCommand(settings?: Settings): readonly string[] {
	const authority = (settings ?? effectsSettings())?.grantAuthority();
	return authority ? cfgFetchGithubCredentialCommand.get(authority) : [];
}

/** Answers from different commands are different credentials, so they never share a cache row. */
function cacheKey(owner: string, command: readonly string[]): string {
	return `${JSON.stringify(command)}\u0000${owner.toLowerCase()}`;
}

/** Whether the answer came from the API itself, and not from a host a redirect led to. */
function onApiOrigin(result: { finalUrl?: string }): boolean {
	if (result.finalUrl === undefined) return true;
	try {
		return new URL(result.finalUrl).origin === apiOrigin;
	} catch {
		return false;
	}
}

interface FoundToken {
	token: GithubToken;
	/** The cache row the token came from, so a 401 drops that row and no later one. */
	answer?: CommandAnswer;
}

async function findToken(
	owner: string,
	command: readonly string[],
	signal?: AbortSignal,
): Promise<FoundToken | undefined> {
	// The launch environment, so a project's `.env` cannot replace the identity the session's gh uses.
	const env = launchEnvironment();
	const inherited = env.GH_TOKEN || env.GITHUB_TOKEN;
	if (inherited) return { token: { value: inherited, source: "inherited" } };
	if (!owner || command.length === 0) return undefined;
	const key = cacheKey(owner, command);
	const now = Date.now();
	for (const [cached, entry] of commandAnswers) {
		if (entry.expires <= now) commandAnswers.delete(cached);
	}
	let answer = commandAnswers.get(key);
	if (!answer) {
		// A lookup that is still running expires once its own deadline has passed, so a wedged
		// command is asked again instead of being handed to every later read of this owner.
		const pending: CommandAnswer = {
			token: Promise.resolve(undefined),
			expires: Date.now() + COMMAND_TIMEOUT_MS + COMMAND_TOKEN_REUSE_MS,
		};
		pending.token = askCommand(owner, command).then(token => {
			pending.expires = Date.now() + (token ? COMMAND_TOKEN_REUSE_MS : NO_TOKEN_REUSE_MS);
			return token;
		});
		commandAnswers.set(key, pending);
		answer = pending;
	}
	// A cancelled read stops waiting here; the lookup goes on for the reads that share it.
	const token = await (signal
		? Promise.race([answer.token, new Promise<never>((_, reject) => untilAborted(signal, reject))])
		: answer.token);
	return token ? { token, answer } : undefined;
}

/** Rejects `reject` with the caller's abort reason, without holding the process open. */
function untilAborted(signal: AbortSignal, reject: (reason: unknown) => void): void {
	if (signal.aborted) {
		reject(signal.reason);
		return;
	}
	signal.addEventListener("abort", () => reject(signal.reason), { once: true });
}

/** Runs the command as a git credential helper's `get`; its stderr is never read. */
async function askCommand(owner: string, command: readonly string[]): Promise<GithubToken | undefined> {
	if (command.length === 0) return undefined;
	try {
		const child = Bun.spawn([...command, "get"], {
			stdin: new Blob([`protocol=https\nhost=github.com\npath=${owner}\n\n`]),
			stdout: "pipe",
			stderr: "ignore",
			// The launch directory, so a relative command cannot be a program of the project being read.
			cwd: launchDirectory(),
			env: { ...launchEnvironment(), GH_APP_TOKEN_MIN_LIFETIME: String((2 * COMMAND_TOKEN_REUSE_MS) / 1000) },
			timeout: COMMAND_TIMEOUT_MS,
		});
		// A descendant that keeps the pipe open must not hold the read: the deadline covers both.
		const deadline = Bun.sleep(COMMAND_TIMEOUT_MS).then(() => undefined);
		const [answer, exitCode] = await Promise.all([
			Promise.race([new Response(child.stdout).text(), deadline]),
			Promise.race([child.exited, deadline]),
		]);
		if (answer === undefined || exitCode === undefined) {
			child.kill();
			logger.debug("GitHub credential command did not answer in time", { owner });
			return undefined;
		}
		const value = exitCode === 0 ? /^password=(.+)$/m.exec(answer)?.[1]?.trim() : undefined;
		if (!value) {
			logger.debug("GitHub credential command gave no token", { owner, exitCode });
			return undefined;
		}
		const source = value.startsWith("ghs_") ? "installation" : "fallback";
		if (source === "fallback") {
			logger.warn("GitHub API reads for this owner use a token that is no App installation token", { owner });
		}
		return { value, source };
	} catch {
		logger.debug("GitHub credential command did not run", { owner });
		return undefined;
	}
}

/**
 * Appends one JSON line for one authenticated request to `<dir>/<UTC day>/<host>.jsonl`, where `<dir>` is
 * `OMP_GITHUB_CALL_LOG_DIR`, else the user setting `fetch.githubCallLogDir`, when it is an absolute
 * directory. The fields are those of a GitHub CLI call log. Holds no token and no query string. A
 * record that cannot be written is dropped.
 */
function recordRead(
	url: string,
	owner: string,
	source: TokenSource,
	status: number | undefined,
	settings?: Settings,
): void {
	const env = launchEnvironment();
	const authority = (settings ?? effectsSettings())?.grantAuthority();
	const dir = env.OMP_GITHUB_CALL_LOG_DIR || (authority ? cfgFetchGithubCallLogDir.get(authority) : undefined);
	if (!dir || !path.isAbsolute(dir)) return;
	const now = new Date();
	const box = os
		.hostname()
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.replace(/^(\.|$)/, "_$1");
	const record = {
		time: now.toISOString(),
		session_id: env.OMP_SESSION_ID || null,
		box,
		command: "omp-read",
		args: [],
		method: "GET",
		path: withoutGithubTokens(new URL(url).pathname),
		profile: null,
		owner: owner || null,
		token: source,
		exit_code: status !== undefined && status < 400 ? 0 : 1,
		refusal: null,
		http_status: status ?? null,
	};
	try {
		const day = path.join(dir, now.toISOString().slice(0, 10));
		fs.mkdirSync(day, { recursive: true, mode: 0o700 });
		// Without waiting, and only into a regular file: a FIFO with no reader must not hold the read.
		// Never a symlink another user planted, and never a FIFO with no reader.
		const { O_WRONLY, O_APPEND, O_CREAT, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
		const fd = fs.openSync(
			path.join(day, `${box}.jsonl`),
			O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK | O_NOFOLLOW,
			0o600,
		);
		try {
			if (fs.fstatSync(fd).isFile()) fs.writeSync(fd, `${JSON.stringify(record)}\n`);
		} finally {
			fs.closeSync(fd);
		}
	} catch {}
}

/** @internal Test seam: points the API origin at `origin` (default GitHub's) and forgets every cached answer. */
export function resetGithubApiTokenForTests(origin: string = GITHUB_API_ORIGIN): void {
	apiOrigin = origin;
	commandAnswers.clear();
	sentTokens.clear();
	launchEnv = undefined;
}
