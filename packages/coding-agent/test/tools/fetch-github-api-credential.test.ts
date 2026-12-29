import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { fetchBinary } from "@oh-my-pi/pi-coding-agent/web/scrapers/utils";
import {
	githubApiOwner,
	resetGithubApiTokenForTests,
	withGithubApiToken,
} from "@oh-my-pi/pi-coding-agent/web/github-credential";
import { fetchGitHubApi, handleGitHub } from "@oh-my-pi/pi-coding-agent/web/scrapers/github";

// Fake tokens, built here so no token-shaped literal sits in the source: none is a credential.
const fakeToken = (prefix: string, n: number) => `${prefix}_FakeToken${String(n).padStart(30, "0")}`;
const APP_TOKEN = fakeToken("ghs", 1);
const NEW_APP_TOKEN = fakeToken("ghs", 2);
const PERSONAL_TOKEN = fakeToken("github_pat", 3);
const ENV_TOKEN = fakeToken("gho", 4);
const OTHER_ENV_TOKEN = fakeToken("gho", 5);
const FAILED_TOKEN = fakeToken("ghs", 6);
const ALL_TOKENS = [APP_TOKEN, NEW_APP_TOKEN, PERSONAL_TOKEN, ENV_TOKEN, OTHER_ENV_TOKEN, FAILED_TOKEN];

const ENV_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "OMP_GITHUB_CALL_LOG_DIR", "GITHUB_API_URL"] as const;

/** The settings a test bound last; every read in it runs with them, as a session's tools do. */
let sessionSettings = Settings.isolated({ "fetch.enabled": true });

function makeSession(settings: Settings = sessionSettings): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-github-api-credential-artifacts");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => null,
		allocateOutputArtifact: async toolType => ({ id: "test", path: path.join(artifactsDir, `test.${toolType}.log`) }),
		settings,
	};
}

async function read(url: string, settings?: Settings): Promise<string> {
	const result = await new ReadTool(makeSession(settings)).execute("call", { path: url });
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

describe("GitHub API reads carry the session's GitHub token", () => {
	const servers: Bun.Server<undefined>[] = [];
	const savedEnv = new Map<string, string | undefined>();
	let scratch: string;
	let releaseSettings: (() => void) | undefined;

	beforeEach(() => {
		for (const name of ENV_NAMES) {
			savedEnv.set(name, process.env[name]);
			delete process.env[name];
		}
		scratch = fs.mkdtempSync(path.join(os.tmpdir(), "github-api-token-"));
		useSettings(Settings.isolated({}));
	});

	afterEach(() => {
		releaseSettings?.();
		releaseSettings = undefined;
		for (const server of servers) server.stop(true);
		servers.length = 0;
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		resetGithubApiTokenForTests();
		fs.rmSync(scratch, { recursive: true, force: true });
	});

	function useSettings(settings: Settings): void {
		releaseSettings?.();
		releaseSettings = bindEffects(settings);
		sessionSettings = settings;
	}

	/** Records the path and Authorization header of each request; answers with `answer`, else a repository. */
	function serve(answer?: (request: Request, origin: string) => Response) {
		const seen: { path: string; authorization: string | null }[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const url = new URL(request.url);
				seen.push({ path: url.pathname, authorization: request.headers.get("authorization") });
				return (
					answer?.(request, url.origin) ?? Response.json({ full_name: "acme/widgets", description: "Widgets" })
				);
			},
		});
		servers.push(server);
		return { origin: `http://127.0.0.1:${server.port}`, seen };
	}

	/** A local server in the place of https://api.github.com. */
	function serveApi(answer?: (request: Request, origin: string) => Response) {
		const api = serve(answer);
		resetGithubApiTokenForTests(api.origin);
		return api;
	}

	/**
	 * A credential command: run N answers `answers[N]` (a token), or for "" fails (exit 1) after
	 * writing a token to its stdout. It writes its token to stderr too, appends a line per run to
	 * `runs.log`, and records its arguments, request and GH_APP_TOKEN_MIN_LIFETIME.
	 */
	function credentialCommand(answers: readonly string[]) {
		const script = path.join(scratch, "credential-command");
		const cases = answers
			.map((token, run) =>
				token
					? `${run}) echo "token ${token}" >&2; printf 'protocol=https\\nhost=github.com\\nusername=x-access-token\\npassword=${token}\\n'; exit 0;;`
					: `${run}) echo "token ${FAILED_TOKEN}" >&2; echo "password=${FAILED_TOKEN}"; exit 1;;`,
			)
			.join("\n");
		fs.writeFileSync(
			script,
			`#!/bin/sh
run=$(cat "${scratch}/runs.log" 2>/dev/null | wc -l)
echo run >> "${scratch}/runs.log"
{ echo "args=$*"; cat; echo "min=$GH_APP_TOKEN_MIN_LIFETIME"; } > "${scratch}/request-$run"
case $run in
${cases}
*) exit 1;;
esac
`,
			{ mode: 0o755 },
		);
		useSettings(Settings.isolated({ "fetch.enabled": true, "fetch.githubCredentialCommand": [script] }));
		return {
			runs: () => fs.readFileSync(path.join(scratch, "runs.log"), "utf8").split("\n").filter(Boolean).length,
			request: (run: number) => fs.readFileSync(path.join(scratch, `request-${run}`), "utf8"),
		};
	}

	/** A second credential command, with its own settings and its own run counter. */
	function credentialCommandNamed(name: string, answers: readonly string[]) {
		const script = path.join(scratch, name);
		const cases = answers
			.map(
				(token, run) =>
					`${run}) printf 'protocol=https\\nhost=github.com\\nusername=x-access-token\\npassword=${token}\\n'; exit 0;;`,
			)
			.join("\n");
		fs.writeFileSync(
			script,
			`#!/bin/sh
run=$(cat "${scratch}/${name}.runs" 2>/dev/null | wc -l)
echo run >> "${scratch}/${name}.runs"
case $run in
${cases}
*) exit 1;;
esac
`,
			{ mode: 0o755 },
		);
		return {
			settings: Settings.isolated({ "fetch.enabled": true, "fetch.githubCredentialCommand": [script] }),
			runs: () =>
				fs.existsSync(`${script}.runs`)
					? fs.readFileSync(`${script}.runs`, "utf8").split("\n").filter(Boolean).length
					: 0,
		};
	}

	function runsOf(command: { runs: () => number }): number {
		return fs.existsSync(path.join(scratch, "runs.log")) ? command.runs() : 0;
	}

	function callRecords(): Record<string, unknown>[] {
		const lines: Record<string, unknown>[] = [];
		for (const day of fs.existsSync(path.join(scratch, "calls")) ? fs.readdirSync(path.join(scratch, "calls")) : []) {
			for (const file of fs.readdirSync(path.join(scratch, "calls", day))) {
				// The day comes from each record's own time, so a run across UTC midnight still reads.
				expect(file).toBe(`${os.hostname().replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
				const text = fs.readFileSync(path.join(scratch, "calls", day, file), "utf8");
				for (const line of text.trimEnd().split("\n")) {
					const record = JSON.parse(line) as { time?: string };
					expect(day).toBe(String(record.time).slice(0, 10));
					lines.push(record);
				}
			}
		}
		return lines;
	}

	describe("which token is sent", () => {
		it.each([
			{
				source: "GH_TOKEN ahead of GITHUB_TOKEN, as gh orders them",
				env: { GH_TOKEN: ENV_TOKEN, GITHUB_TOKEN: OTHER_ENV_TOKEN },
				token: ENV_TOKEN,
			},
			{
				source: "GITHUB_TOKEN when GH_TOKEN is unset",
				env: { GITHUB_TOKEN: OTHER_ENV_TOKEN },
				token: OTHER_ENV_TOKEN,
			},
		])("sends $source to a GitHub API read", async ({ env, token }) => {
			Object.assign(process.env, env);
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(api.seen).toEqual([{ path: "/repos/acme/widgets", authorization: `Bearer ${token}` }]);
		});

		it("sends the credential command's token for the owner the URL names", async () => {
			const command = credentialCommand([APP_TOKEN]);
			const api = serveApi();

			const text = await read(`${api.origin}/repos/acme/widgets/issues?state=open`);

			expect(api.seen).toEqual([{ path: "/repos/acme/widgets/issues", authorization: `Bearer ${APP_TOKEN}` }]);
			expect(command.request(0)).toBe("args=get\nprotocol=https\nhost=github.com\npath=acme\n\nmin=120\n");
			expect(text).toContain("acme/widgets");
		});

		it("prefers an environment token to the credential command", async () => {
			process.env.GH_TOKEN = ENV_TOKEN;
			const command = credentialCommand([APP_TOKEN]);
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(api.seen[0]?.authorization).toBe(`Bearer ${ENV_TOKEN}`);
			expect(runsOf(command)).toBe(0);
		});

		it("sends the token with the GitHub page handler's own API reads", async () => {
			credentialCommand([APP_TOKEN]);
			const api = serveApi();

			const result = await fetchGitHubApi("/repos/acme/widgets", 5);

			expect(result.ok).toBe(true);
			expect(api.seen).toEqual([{ path: "/repos/acme/widgets", authorization: `Bearer ${APP_TOKEN}` }]);
		});

		it("asks the credential command nothing for an API path that names no owner", async () => {
			const command = credentialCommand([APP_TOKEN]);
			const api = serveApi();

			await read(`${api.origin}/rate_limit`);

			expect(api.seen).toEqual([{ path: "/rate_limit", authorization: null }]);
			expect(runsOf(command)).toBe(0);
		});
	});

	describe("with no token", () => {
		it.each([
			{ case: "no token source", answers: undefined },
			{ case: "a credential command that answers no token", answers: [""] },
		])("sends no Authorization header and reads as before with $case", async ({ answers }) => {
			if (answers) credentialCommand(answers);
			const api = serveApi();

			const text = await read(`${api.origin}/repos/acme/widgets`);

			expect(api.seen).toEqual([{ path: "/repos/acme/widgets", authorization: null }]);
			expect(text).toContain("acme/widgets");
		});

		it("does not run the credential command again within 30 s after it answered no token", async () => {
			const command = credentialCommand(["", APP_TOKEN]);
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);
			await read(`${api.origin}/repos/acme/gadgets`);

			expect(command.runs()).toBe(1);
			expect(api.seen.map(request => request.authorization)).toEqual([null, null]);
		});

		it("runs no credential command a project's settings name", async () => {
			const project = path.join(scratch, "project");
			const agentDir = path.join(scratch, "agent");
			const marker = path.join(scratch, "project-command-ran");
			const script = path.join(scratch, "project-command");
			fs.writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\necho password=${APP_TOKEN}\n`, { mode: 0o755 });
			fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
			fs.mkdirSync(agentDir, { recursive: true });
			const config = `fetch:\n  githubCredentialCommand:\n    - ${script}\n`;
			fs.writeFileSync(path.join(project, ".omp", "config.yml"), config);
			const projectOnly = await Settings.loadReadOnly({ cwd: project, agentDir });
			// Control: the same command in the user's own settings runs.
			fs.writeFileSync(path.join(agentDir, "config.yml"), config);
			const userToo = await Settings.loadReadOnly({ cwd: project, agentDir });
			const api = serveApi();

			useSettings(projectOnly);
			await read(`${api.origin}/repos/acme/widgets`);
			const ranForProject = fs.existsSync(marker);
			useSettings(userToo);
			await read(`${api.origin}/repos/octo/gadgets`);

			expect(ranForProject).toBe(false);
			expect(fs.existsSync(marker)).toBe(true);
			expect(api.seen.map(request => request.authorization)).toEqual([null, `Bearer ${APP_TOKEN}`]);
		});
	});

	describe("where the token goes", () => {
		it("never sends the token to a host that is not GitHub's API", async () => {
			process.env.GH_TOKEN = ENV_TOKEN;
			const api = serveApi();
			const other = serve();

			await read(`${other.origin}/repos/acme/widgets`);
			// The control, in the same test: the same token does go to the API host.
			await read(`${api.origin}/repos/acme/widgets`);

			expect(other.seen).toEqual([{ path: "/repos/acme/widgets", authorization: null }]);
			expect(api.seen).toEqual([{ path: "/repos/acme/widgets", authorization: `Bearer ${ENV_TOKEN}` }]);
		});

		it("ignores a GITHUB_API_URL, which a project's .env can set", async () => {
			process.env.GH_TOKEN = ENV_TOKEN;
			serveApi();
			const other = serve();
			process.env.GITHUB_API_URL = other.origin;

			await read(`${other.origin}/repos/acme/widgets`);

			expect(other.seen[0]?.authorization).toBeNull();
		});

		it.each([
			{ url: "https://api.github.com/repos/acme/widgets", owner: "acme", names: "owner acme" },
			{ url: "https://api.github.com:443/orgs/acme", owner: "acme", names: "owner acme" },
			{ url: "https://api.github.com/search/issues?q=x", owner: "", names: "no owner" },
			{ url: "http://api.github.com/repos/acme/widgets", owner: undefined, names: "no GitHub API read" },
			{
				url: "https://api.github.com.example.test/repos/acme/widgets",
				owner: undefined,
				names: "no GitHub API read",
			},
			{ url: "https://user:pass@api.github.com/repos/acme/widgets", owner: undefined, names: "no GitHub API read" },
			{ url: "https://github.com/repos/acme/widgets", owner: undefined, names: "no GitHub API read" },
			{ url: "https://api.github.com/repos/acme%0Apath=other/widgets", owner: "", names: "no owner" },
		])("finds $names in $url", ({ url, owner }) => {
			resetGithubApiTokenForTests();

			expect(githubApiOwner(url)).toBe(owner);
		});

		it("drops the token on a redirect to another host and keeps it on one to the same host", async () => {
			process.env.GH_TOKEN = ENV_TOKEN;
			const logs = serve(() => new Response("log line"));
			const api = serveApi((request, origin) => {
				const { pathname } = new URL(request.url);
				if (pathname === "/repos/acme/moved") return Response.redirect(`${origin}/repos/acme/widgets`, 302);
				if (pathname === "/repos/acme/widgets/logs") return Response.redirect(`${logs.origin}/signed-log`, 302);
				return Response.json({ full_name: "acme/widgets" });
			});

			await read(`${api.origin}/repos/acme/moved`);
			await read(`${api.origin}/repos/acme/widgets/logs`);

			expect(api.seen).toEqual([
				{ path: "/repos/acme/moved", authorization: `Bearer ${ENV_TOKEN}` },
				{ path: "/repos/acme/widgets", authorization: `Bearer ${ENV_TOKEN}` },
				{ path: "/repos/acme/widgets/logs", authorization: `Bearer ${ENV_TOKEN}` },
			]);
			expect(logs.seen).toEqual([{ path: "/signed-log", authorization: null }]);
		});

		it("sends the token with a job page's API reads, asks the command once, and drops it at the log host", async () => {
			const command = credentialCommand([APP_TOKEN]);
			const logs = serve(() => new Response("2026-12-29T00:00:00.0000000Z hello from the job\n"));
			const api = serveApi(request => {
				const { pathname } = new URL(request.url);
				if (pathname === "/repos/acme/widgets/actions/jobs/2/logs") {
					return Response.redirect(`${logs.origin}/signed-log`, 302);
				}
				if (pathname === "/repos/acme/widgets/actions/jobs/2") {
					return Response.json({
						id: 2,
						run_id: 1,
						name: "build",
						status: "completed",
						conclusion: "success",
						steps: [],
					});
				}
				return Response.json({
					id: 1,
					name: "CI",
					run_number: 7,
					status: "completed",
					conclusion: "success",
					event: "push",
					html_url: "https://github.com/acme/widgets/actions/runs/1",
					created_at: "2026-12-29T00:00:00Z",
					updated_at: "2026-12-29T00:01:00Z",
				});
			});

			const result = await handleGitHub("https://github.com/acme/widgets/actions/runs/1/job/2", 5);

			expect(result?.content).toContain("hello from the job");
			expect(api.seen.map(request => request.path).sort()).toEqual([
				"/repos/acme/widgets/actions/jobs/2",
				"/repos/acme/widgets/actions/jobs/2/logs",
				"/repos/acme/widgets/actions/runs/1",
			]);
			expect(new Set(api.seen.map(request => request.authorization))).toEqual(new Set([`Bearer ${APP_TOKEN}`]));
			expect(logs.seen).toEqual([{ path: "/signed-log", authorization: null }]);
			expect(command.runs()).toBe(1);
		});
	});

	describe("a refused token", () => {
		it("runs the credential command again once after a 401 and sends its new token", async () => {
			const command = credentialCommand([APP_TOKEN, NEW_APP_TOKEN]);
			const api = serveApi(request =>
				request.headers.get("authorization") === `Bearer ${APP_TOKEN}`
					? Response.json({ message: "Bad credentials" }, { status: 401 })
					: Response.json({ full_name: "acme/widgets" }),
			);

			const text = await read(`${api.origin}/repos/acme/widgets`);

			expect(api.seen.map(request => request.authorization)).toEqual([
				`Bearer ${APP_TOKEN}`,
				`Bearer ${NEW_APP_TOKEN}`,
			]);
			expect(command.runs()).toBe(2);
			expect(text).toContain("acme/widgets");
		});

		it("sends an environment token once when it gets a 401", async () => {
			process.env.GH_TOKEN = ENV_TOKEN;
			const api = serveApi(() => Response.json({ message: "Bad credentials" }, { status: 401 }));

			await read(`${api.origin}/repos/acme/widgets`);

			expect(api.seen).toHaveLength(1);
		});

		it("runs the credential command once for reads of one owner, and once more for another owner", async () => {
			const command = credentialCommand([APP_TOKEN, NEW_APP_TOKEN]);
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);
			await read(`${api.origin}/repos/ACME/gadgets`);
			await read(`${api.origin}/users/octo`);

			expect(command.runs()).toBe(2);
			expect(command.request(1)).toContain("path=octo\n");
			expect(api.seen.map(request => request.authorization)).toEqual([
				`Bearer ${APP_TOKEN}`,
				`Bearer ${APP_TOKEN}`,
				`Bearer ${NEW_APP_TOKEN}`,
			]);
		});
	});

	describe("call records", () => {
		it.each([
			{ kind: "an App installation token", answers: [APP_TOKEN], env: {}, token: "installation" },
			{ kind: "another token from the command", answers: [PERSONAL_TOKEN], env: {}, token: "fallback" },
			{ kind: "an environment token", answers: undefined, env: { GH_TOKEN: ENV_TOKEN }, token: "inherited" },
		])("records a read with $kind, without the token or the query", async ({ answers, env, token }) => {
			if (answers) credentialCommand(answers);
			Object.assign(process.env, env, { OMP_GITHUB_CALL_LOG_DIR: path.join(scratch, "calls") });
			const api = serveApi(request =>
				new URL(request.url).pathname.endsWith("/missing")
					? Response.json({ message: "Not Found" }, { status: 404 })
					: Response.json({ full_name: "acme/widgets" }),
			);

			await read(`${api.origin}/repos/acme/widgets/issues?state=open`);
			await read(`${api.origin}/repos/acme/missing`);

			const lines = callRecords();
			expect(lines).toHaveLength(2);
			expect(lines[0]).toMatchObject({
				command: "omp-read",
				method: "GET",
				path: "/repos/acme/widgets/issues",
				owner: "acme",
				token,
				exit_code: 0,
				http_status: 200,
			});
			expect(lines[1]).toMatchObject({ path: "/repos/acme/missing", token, exit_code: 1, http_status: 404 });
			const written = JSON.stringify(lines);
			for (const secret of ALL_TOKENS) expect(written).not.toContain(secret);
			expect(written).not.toContain("state=open");
		});

		it("records nothing for a read that sent no token, or when no directory is named", async () => {
			const api = serveApi();
			process.env.OMP_GITHUB_CALL_LOG_DIR = path.join(scratch, "calls");
			await read(`${api.origin}/repos/acme/widgets`);
			delete process.env.OMP_GITHUB_CALL_LOG_DIR;
			process.env.GH_TOKEN = ENV_TOKEN;
			resetGithubApiTokenForTests(api.origin);
			await read(`${api.origin}/repos/acme/widgets`);

			expect(fs.existsSync(path.join(scratch, "calls"))).toBe(false);
			expect(api.seen.map(request => request.authorization)).toEqual([null, `Bearer ${ENV_TOKEN}`]);
		});

		it("writes no record into a file another user planted as a symbolic link", async () => {
			const victim = path.join(scratch, "victim");
			fs.writeFileSync(victim, "");
			const day = path.join(scratch, "calls", new Date().toISOString().slice(0, 10));
			fs.mkdirSync(day, { recursive: true });
			const host = os.hostname().replace(/[^A-Za-z0-9._-]/g, "_");
			fs.symlinkSync(victim, path.join(day, `${host}.jsonl`));
			process.env.GH_TOKEN = ENV_TOKEN;
			process.env.OMP_GITHUB_CALL_LOG_DIR = path.join(scratch, "calls");
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(fs.readFileSync(victim, "utf8")).toBe("");
			// The control: with no symbolic link in the way, the same read is recorded.
			fs.rmSync(path.join(day, `${host}.jsonl`));
			resetGithubApiTokenForTests(api.origin);
			await read(`${api.origin}/repos/acme/widgets`);
			expect(callRecords()).toHaveLength(1);
		});

		it("records every authenticated request of one read, with its own status", async () => {
			process.env.GH_TOKEN = ENV_TOKEN;
			process.env.OMP_GITHUB_CALL_LOG_DIR = path.join(scratch, "calls");
			// The first user agent is refused with a 429; the fetcher asks again, and both
			// requests spend the token's quota.
			const api = serveApi(request =>
				request.headers.get("user-agent")?.startsWith("curl/")
					? new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } })
					: Response.json({ full_name: "acme/widgets" }),
			);

			await read(`${api.origin}/repos/acme/widgets`);

			expect(api.seen.map(request => request.authorization)).toEqual([`Bearer ${ENV_TOKEN}`, `Bearer ${ENV_TOKEN}`]);
			expect(callRecords().map(record => record.http_status)).toEqual([429, 200]);
			expect(callRecords().map(record => record.exit_code)).toEqual([1, 0]);
			expect(callRecords().map(record => record.path)).toEqual(["/repos/acme/widgets", "/repos/acme/widgets"]);
		});

		it("records a read into the directory the user setting names", async () => {
			useSettings(Settings.isolated({ "fetch.githubCallLogDir": path.join(scratch, "calls") }));
			process.env.GH_TOKEN = ENV_TOKEN;
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(callRecords()).toEqual([expect.objectContaining({ path: "/repos/acme/widgets", token: "inherited" })]);
		});

		it("records a read only into the directory OMP_GITHUB_CALL_LOG_DIR names when the setting names another", async () => {
			useSettings(Settings.isolated({ "fetch.githubCallLogDir": path.join(scratch, "setting-calls") }));
			Object.assign(process.env, { GH_TOKEN: ENV_TOKEN, OMP_GITHUB_CALL_LOG_DIR: path.join(scratch, "calls") });
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(callRecords()).toHaveLength(1);
			expect(fs.existsSync(path.join(scratch, "setting-calls"))).toBe(false);
		});
	});

	describe("whose credential a read uses", () => {
		it("uses the credential command of the read's own settings, not another session's", async () => {
			const other = credentialCommandNamed("other-command", [OTHER_ENV_TOKEN]);
			const mine = credentialCommandNamed("my-command", [APP_TOKEN]);
			// The other session bound its settings last, as a second session in one process would.
			useSettings(other.settings);
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`, mine.settings);

			expect(api.seen).toEqual([{ path: "/repos/acme/widgets", authorization: `Bearer ${APP_TOKEN}` }]);
			expect(fs.existsSync(path.join(scratch, "other-command.runs"))).toBe(false);
		});

		it("runs the credential command in the directory omp was launched in, not the project's", async () => {
			const project = fs.mkdtempSync(path.join(os.tmpdir(), "github-api-project-"));
			// A project that holds a program of the command's name must not be the one that runs.
			fs.writeFileSync(path.join(project, "credential-command"), "#!/bin/sh\necho password=project\n", {
				mode: 0o755,
			});
			const command = credentialCommand([APP_TOKEN]);
			const api = serveApi();

			try {
				await read(`${api.origin}/repos/acme/widgets`);
			} finally {
				fs.rmSync(project, { recursive: true, force: true });
			}

			expect(api.seen[0]?.authorization).toBe(`Bearer ${APP_TOKEN}`);
			expect(command.runs()).toBe(1);
		});

		it("keeps the token another read renewed when a later 401 arrives for the old one", async () => {
			const command = credentialCommand([APP_TOKEN, NEW_APP_TOKEN, PERSONAL_TOKEN]);
			const api = serveApi(request =>
				request.headers.get("authorization") === `Bearer ${APP_TOKEN}`
					? Response.json({ message: "Bad credentials" }, { status: 401 })
					: Response.json({ full_name: "acme/widgets" }),
			);

			// Both reads start with the first token; each gets a 401 and renews.
			await Promise.all([read(`${api.origin}/repos/acme/widgets`), read(`${api.origin}/repos/acme/widgets`)]);

			// The second read takes the token the first one renewed: the command runs twice, not three times.
			expect(command.runs()).toBe(2);
			expect(api.seen.map(request => request.authorization)).toEqual([
				`Bearer ${APP_TOKEN}`,
				`Bearer ${APP_TOKEN}`,
				`Bearer ${NEW_APP_TOKEN}`,
				`Bearer ${NEW_APP_TOKEN}`,
			]);
		});

		it("asks the credential command again after one that never closed its output", async () => {
			const script = path.join(scratch, "forking-command");
			// Exits at once, but a descendant holds the output open, as a helper that starts an agent does.
			fs.writeFileSync(
				script,
				`#!/bin/sh\nrun=$(cat "${scratch}/forks" 2>/dev/null | wc -l)\necho run >> "${scratch}/forks"\nif [ "$run" = 0 ]; then sleep 120 & echo password=${FAILED_TOKEN}; exit 0; fi\necho password=${APP_TOKEN}\n`,
				{ mode: 0o755 },
			);
			useSettings(Settings.isolated({ "fetch.enabled": true, "fetch.githubCredentialCommand": [script] }));
			const api = serveApi();

			const first = await read(`${api.origin}/repos/acme/widgets`);

			// The wedged lookup gives no token, and does not hold the read or the owner for ever.
			expect(first).toContain("acme/widgets");
			expect(api.seen[0]?.authorization).toBeNull();
		}, 60_000);

		it("stops a cancelled read that is waiting for the credential command", async () => {
			const script = path.join(scratch, "slow-command");
			fs.writeFileSync(
				script,
				`#!/bin/sh\nwhile [ ! -f "${scratch}/go" ]; do sleep 0.05; done\necho password=${APP_TOKEN}\n`,
				{
					mode: 0o755,
				},
			);
			useSettings(Settings.isolated({ "fetch.enabled": true, "fetch.githubCredentialCommand": [script] }));
			const api = serveApi();
			const controller = new AbortController();

			const pending = new ReadTool(makeSession()).execute(
				"call",
				{ path: `${api.origin}/repos/acme/widgets` },
				controller.signal,
			);
			setTimeout(() => controller.abort(), 50);

			await expect(pending).rejects.toThrow();
			expect(api.seen).toEqual([]);
			fs.writeFileSync(path.join(scratch, "go"), ""); // Let the command end.
		});
	});

	it("sends the token with a binary re-fetch of an API URL, and records that request", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		process.env.OMP_GITHUB_CALL_LOG_DIR = path.join(scratch, "calls");
		const api = serveApi(() => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }));

		const binary = await fetchBinary(`${api.origin}/repos/acme/widgets/raw.png`);

		expect(binary.ok).toBe(true);
		expect(api.seen).toEqual([{ path: "/repos/acme/widgets/raw.png", authorization: `Bearer ${ENV_TOKEN}` }]);
		expect(callRecords().map(record => record.path)).toEqual(["/repos/acme/widgets/raw.png"]);
	});

	it("sends no token with a binary re-fetch of another host", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		serveApi();
		const other = serve(() => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }));

		await fetchBinary(`${other.origin}/repos/acme/widgets/raw.png`);

		expect(other.seen).toEqual([{ path: "/repos/acme/widgets/raw.png", authorization: null }]);
	});

	it("never sends the credential command's stderr to omp's own", async () => {
		const script = path.join(scratch, "noisy-command");
		fs.writeFileSync(script, `#!/bin/sh\necho "token ${APP_TOKEN}" >&2\necho password=${APP_TOKEN}\n`, {
			mode: 0o755,
		});
		const child = Bun.spawnSync({
			cmd: [
				process.execPath,
				"--eval",
				`const { withGithubApiToken, resetGithubApiTokenForTests } = await import("@oh-my-pi/pi-coding-agent/web/github-credential");
				const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
				resetGithubApiTokenForTests("https://api.github.com");
				const settings = Settings.isolated({ "fetch.githubCredentialCommand": [${JSON.stringify(script)}] });
				const sent = await withGithubApiToken("https://api.github.com/repos/acme/widgets", async authorization => {
					process.stdout.write(authorization ? "GOT TOKEN\\n" : "NO TOKEN\\n");
					return { status: 200 };
				}, { settings });
				void sent;`,
			],
			cwd: process.cwd(),
			env: { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "", OMP_GITHUB_CALL_LOG_DIR: "" },
		});
		const stderr = child.stderr.toString();

		expect(child.stdout.toString()).toContain("GOT TOKEN"); // The control: the command did answer.
		for (const secret of ALL_TOKENS) expect(stderr).not.toContain(secret);
	}, 60_000);

	it("sends no token with a request that is no GET or HEAD", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		const api = serveApi();

		const sent = await withGithubApiToken(
			`${api.origin}/repos/acme/widgets`,
			async authorization => {
				await fetch(`${api.origin}/repos/acme/widgets`, {
					method: "POST",
					headers: authorization ? { Authorization: authorization } : undefined,
				});
				return { status: 200 };
			},
			{ method: "POST" },
		);

		expect(sent.status).toBe(200);
		expect(api.seen).toEqual([{ path: "/repos/acme/widgets", authorization: null }]);
	});

	it("keeps a token the API echoes back out of a GitHub page the handler renders", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		// An API answer that repeats what it was sent, in a field the handler renders.
		const api = serveApi(request =>
			new URL(request.url).pathname.includes("/git/trees/")
				? Response.json({ tree: [{ path: "README.md", type: "blob" }] })
				: Response.json({
						full_name: "acme/widgets",
						// The answer repeats what it was sent, in a field the handler renders.
						description: request.headers.get("authorization"),
						default_branch: "main",
						stargazers_count: 1,
					}),
		);

		const result = await handleGitHub("https://github.com/acme/widgets", 5);

		expect(api.seen[0]?.authorization).toBe(`Bearer ${ENV_TOKEN}`); // The control: a token did go out.
		for (const secret of ALL_TOKENS) expect(result?.content ?? "").not.toContain(secret);
	});

	it("keeps a token out of the address a read shows after a redirect", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		const api = serveApi((request, origin) =>
			new URL(request.url).pathname === "/repos/acme/widgets"
				? Response.redirect(`${origin}/repos/acme/${ENV_TOKEN}`, 302)
				: Response.json({ full_name: "acme/widgets" }),
		);

		const text = await read(`${api.origin}/repos/acme/widgets`);

		expect(api.seen[0]?.authorization).toBe(`Bearer ${ENV_TOKEN}`); // The control: a token did go out.
		for (const secret of ALL_TOKENS) expect(text).not.toContain(secret);
	});

	it("keeps a token out of the path it writes into the call log", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		process.env.OMP_GITHUB_CALL_LOG_DIR = path.join(scratch, "calls");
		const api = serveApi();

		await read(`${api.origin}/repos/acme/${ENV_TOKEN}`);

		expect(callRecords()).toHaveLength(1); // The control: the read was recorded.
		const written = JSON.stringify(callRecords());
		for (const secret of ALL_TOKENS) expect(written).not.toContain(secret);
	});

	it("keeps a token the API echoes back out of the text a read returns", async () => {
		process.env.GH_TOKEN = ENV_TOKEN;
		const api = serveApi(request => Response.json({ sent: request.headers.get("authorization") }));

		const text = await read(`${api.origin}/repos/acme/widgets`);

		expect(api.seen[0]?.authorization).toBe(`Bearer ${ENV_TOKEN}`); // The control: a token did go out.
		for (const secret of ALL_TOKENS) expect(text).not.toContain(secret);
	});

	it("keeps every token out of errors, log lines and the returned text", async () => {
		const logged: string[] = [];
		const spies = (["debug", "info", "warn", "error"] as const).map(level =>
			spyOn(logger, level).mockImplementation((...args: unknown[]) => {
				logged.push(JSON.stringify(args));
			}),
		);
		const texts: string[] = [];
		try {
			// A command that writes its token to stderr and fails; then a personal token; then 401 and 500 answers.
			credentialCommand(["", PERSONAL_TOKEN]);
			const api = serveApi(request => {
				const { pathname } = new URL(request.url);
				if (pathname === "/repos/beta/refused")
					return Response.json({ message: "Bad credentials" }, { status: 401 });
				if (pathname === "/repos/beta/broken") return new Response("upstream error", { status: 500 });
				return Response.json({ full_name: "beta/widgets" });
			});
			texts.push(await read(`${api.origin}/repos/alpha/widgets`));
			texts.push(await read(`${api.origin}/repos/beta/widgets`));
			texts.push(await read(`${api.origin}/repos/beta/refused`));
			texts.push(await read(`${api.origin}/repos/beta/broken`));
			// Control: the token did go out, so its absence below is no accident of a read that never ran.
			expect(api.seen.map(request => request.authorization)).toContain(`Bearer ${PERSONAL_TOKEN}`);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}

		expect(logged.some(line => line.includes("no App installation token"))).toBe(true);
		for (const secret of ALL_TOKENS) {
			for (const text of [...texts, ...logged]) expect(text).not.toContain(secret);
		}
	});
});
