import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { githubApiOwner, resetGithubApiTokenForTests } from "@oh-my-pi/pi-coding-agent/web/github-credential";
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

function makeSession(): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-github-api-credential-artifacts");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => null,
		allocateOutputArtifact: async toolType => ({ id: "test", path: path.join(artifactsDir, `test.${toolType}.log`) }),
		settings: Settings.isolated({ "fetch.enabled": true }),
	};
}

async function read(url: string): Promise<string> {
	const result = await new ReadTool(makeSession()).execute("call", { path: url });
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
		useSettings(Settings.isolated({ "fetch.githubCredentialCommand": [script] }));
		return {
			runs: () => fs.readFileSync(path.join(scratch, "runs.log"), "utf8").split("\n").filter(Boolean).length,
			request: (run: number) => fs.readFileSync(path.join(scratch, `request-${run}`), "utf8"),
		};
	}

	function runsOf(command: { runs: () => number }): number {
		return fs.existsSync(path.join(scratch, "runs.log")) ? command.runs() : 0;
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
			serveApi();
			const other = serve();

			await read(`${other.origin}/repos/acme/widgets`);

			expect(other.seen).toEqual([{ path: "/repos/acme/widgets", authorization: null }]);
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
		function records(): Record<string, unknown>[] {
			const lines: Record<string, unknown>[] = [];
			for (const day of fs.existsSync(path.join(scratch, "calls"))
				? fs.readdirSync(path.join(scratch, "calls"))
				: []) {
				for (const file of fs.readdirSync(path.join(scratch, "calls", day))) {
					expect(day).toBe(new Date().toISOString().slice(0, 10));
					expect(file).toBe(`${os.hostname().replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
					const text = fs.readFileSync(path.join(scratch, "calls", day, file), "utf8");
					for (const line of text.trimEnd().split("\n")) lines.push(JSON.parse(line));
				}
			}
			return lines;
		}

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

			const lines = records();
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

		it("records a read into the directory the user setting names", async () => {
			useSettings(Settings.isolated({ "fetch.githubCallLogDir": path.join(scratch, "calls") }));
			process.env.GH_TOKEN = ENV_TOKEN;
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(records()).toEqual([expect.objectContaining({ path: "/repos/acme/widgets", token: "inherited" })]);
		});

		it("records a read only into the directory OMP_GITHUB_CALL_LOG_DIR names when the setting names another", async () => {
			useSettings(Settings.isolated({ "fetch.githubCallLogDir": path.join(scratch, "setting-calls") }));
			Object.assign(process.env, { GH_TOKEN: ENV_TOKEN, OMP_GITHUB_CALL_LOG_DIR: path.join(scratch, "calls") });
			const api = serveApi();

			await read(`${api.origin}/repos/acme/widgets`);

			expect(records()).toHaveLength(1);
			expect(fs.existsSync(path.join(scratch, "setting-calls"))).toBe(false);
		});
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
