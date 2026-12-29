/**
 * The token a read of GitHub's REST API sends: the one the session's `gh` would use, so the read
 * spends an authenticated budget, not the 60 requests an hour GitHub allows an address without one.
 *
 * Sources, in gh's order: `GH_TOKEN`, `GITHUB_TOKEN`, then the command the user setting
 * `fetch.githubCredentialCommand` names (unset by default). The command answers a git credential
 * request (`protocol`, `host=github.com`, `path=<owner>`) for the owner the URL names, as git's
 * credential helpers do. The token goes only to https://api.github.com, and only with the read the
 * caller asked for; `fetch` drops it on a redirect to another origin.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $env, filterChildShellEnv, logger } from "@oh-my-pi/pi-utils";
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
	/** Pending lookups never expire, so concurrent reads for one owner share one run. */
	expires: number;
}

let apiOrigin = GITHUB_API_ORIGIN;
const commandAnswers = new Map<string, CommandAnswer>();
let launchEnv: Record<string, string> | undefined;

/**
 * The environment omp was launched with, without values a project's `.env` added: a cloned
 * repository must not pick the command's helpers or where call records go.
 */
function launchEnvironment(): Record<string, string> {
	launchEnv ??= filterChildShellEnv(Bun.env);
	return launchEnv;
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
	send: (authorization: string | undefined) => Promise<T>,
): Promise<T> {
	const owner = githubApiOwner(url);
	if (owner === undefined) return send(undefined);
	const token = await findToken(owner);
	if (!token) return send(undefined);
	let result = await send(`Bearer ${token.value}`);
	recordRead(url, owner, token.source, result.status);
	if (result.status === 401) {
		commandAnswers.delete(owner.toLowerCase());
		const renewed = await findToken(owner);
		if (renewed && renewed.value !== token.value) {
			result = await send(`Bearer ${renewed.value}`);
			recordRead(url, owner, renewed.source, result.status);
		}
	}
	return result;
}

function findToken(owner: string): Promise<GithubToken | undefined> {
	const inherited = $env.GH_TOKEN || $env.GITHUB_TOKEN;
	if (inherited) return Promise.resolve({ value: inherited, source: "inherited" });
	if (!owner) return Promise.resolve(undefined);
	const key = owner.toLowerCase();
	const now = Date.now();
	for (const [cached, answer] of commandAnswers) {
		if (answer.expires <= now) commandAnswers.delete(cached);
	}
	const cached = commandAnswers.get(key);
	if (cached) return cached.token;
	const answer: CommandAnswer = { token: Promise.resolve(undefined), expires: Number.POSITIVE_INFINITY };
	answer.token = askCommand(owner).then(token => {
		answer.expires = Date.now() + (token ? COMMAND_TOKEN_REUSE_MS : NO_TOKEN_REUSE_MS);
		return token;
	});
	commandAnswers.set(key, answer);
	return answer.token;
}

/** Runs the configured command as a git credential helper's `get`; its stderr is never read. */
async function askCommand(owner: string): Promise<GithubToken | undefined> {
	const settings = effectsSettings()?.grantAuthority();
	const command = settings ? cfgFetchGithubCredentialCommand.get(settings) : [];
	if (command.length === 0) return undefined;
	try {
		const child = Bun.spawn([...command, "get"], {
			stdin: new Blob([`protocol=https\nhost=github.com\npath=${owner}\n\n`]),
			stdout: "pipe",
			stderr: "ignore",
			env: { ...launchEnvironment(), GH_APP_TOKEN_MIN_LIFETIME: String((2 * COMMAND_TOKEN_REUSE_MS) / 1000) },
			timeout: COMMAND_TIMEOUT_MS,
		});
		const [answer, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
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
 * Appends one JSON line for an authenticated read to `<dir>/<UTC day>/<host>.jsonl`, where `<dir>` is
 * `OMP_GITHUB_CALL_LOG_DIR`, else the user setting `fetch.githubCallLogDir`, when it is an absolute
 * directory. The fields are those of a GitHub CLI call log. Holds no token and no query string. A
 * record that cannot be written is dropped.
 */
function recordRead(url: string, owner: string, source: TokenSource, status: number | undefined): void {
	const env = launchEnvironment();
	const settings = effectsSettings()?.grantAuthority();
	const dir = env.OMP_GITHUB_CALL_LOG_DIR || (settings ? cfgFetchGithubCallLogDir.get(settings) : undefined);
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
		path: new URL(url).pathname,
		profile: null,
		owner: owner || null,
		token: source,
		exit_code: status !== undefined && status < 400 ? 0 : 1,
		refusal: null,
		http_status: status ?? null,
	};
	try {
		const day = path.join(dir, now.toISOString().slice(0, 10));
		fs.mkdirSync(day, { recursive: true });
		// Without waiting, and only into a regular file: a FIFO with no reader must not hold the read.
		const { O_WRONLY, O_APPEND, O_CREAT, O_NONBLOCK } = fs.constants;
		const fd = fs.openSync(path.join(day, `${box}.jsonl`), O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK, 0o644);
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
	launchEnv = undefined;
}
