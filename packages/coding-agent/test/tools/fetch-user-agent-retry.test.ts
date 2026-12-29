import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { loadPage } from "@oh-my-pi/pi-coding-agent/web/scrapers/types";

function makeSession(): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-user-agent-retry-artifacts");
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

const ARTICLE = `<html><head><title>Filing</title></head><body><main><h1>Quarterly report</h1>
<p>${"Revenue grew in the quarter while operating costs held steady across every segment. ".repeat(4)}</p>
</main></body></html>`;

describe("read URL refused for one user agent", () => {
	const servers: Bun.Server<undefined>[] = [];
	afterEach(() => {
		for (const server of servers) server.stop(true);
		servers.length = 0;
	});

	function serveRefusingCurl(refusal: () => Response): Bun.Server<undefined> {
		const server = Bun.serve({
			port: 0,
			fetch: request =>
				request.headers.get("user-agent")?.startsWith("curl/")
					? refusal()
					: new Response(ARTICLE, { headers: { "content-type": "text/html" } }),
		});
		servers.push(server);
		return server;
	}

	async function readText(server: Bun.Server<undefined>) {
		const result = await new ReadTool(makeSession()).execute("call", {
			path: `http://127.0.0.1:${server.port}/filing.htm`,
		});
		return { method: result.details?.method, text: result.content.find(block => block.type === "text")?.text };
	}

	it("reads the page from the next user agent when a bare 403 page names no bot check", async () => {
		const server = serveRefusingCurl(
			() =>
				new Response("<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>", {
					status: 403,
					headers: { "content-type": "text/html" },
				}),
		);

		const { method, text } = await readText(server);

		expect(method).not.toBe("failed");
		expect(text).toContain("Revenue grew in the quarter");
	});

	it("reads the page from the next user agent when curl receives a 200 challenge page", async () => {
		const server = serveRefusingCurl(
			() =>
				new Response('<html><body><form><input name="js_challenge" value="1"/></form></body></html>', {
					headers: { "content-type": "text/html" },
				}),
		);

		const { method, text } = await readText(server);

		expect(method).not.toBe("blocked");
		expect(text).toContain("Revenue grew in the quarter");
	});

	it("still tries the last user agent when the one after curl's challenge gets an error page", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const agent = request.headers.get("user-agent") ?? "";
				if (agent.startsWith("curl/")) {
					return new Response('<html><body><input name="js_challenge"/></body></html>', {
						headers: { "content-type": "text/html" },
					});
				}
				if (agent.includes("TextBot")) return new Response("Not Found", { status: 404 });
				return new Response(ARTICLE, { headers: { "content-type": "text/html" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/filing.htm`);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
	});

	const jsChallenge = () =>
		new Response('<html><body><input name="js_challenge"/></body></html>', {
			headers: { "content-type": "text/html" },
		});
	const cloudflareChallenge = () =>
		new Response("<html><head><title>Just a moment...</title></head></html>", {
			status: 403,
			headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
		});
	const refused = () => new Response("Forbidden", { status: 403 });
	const unreachable = () => Promise.withResolvers<Response>().promise;

	it.each([
		{
			wall: jsChallenge,
			later: "fail to connect",
			refuse: unreachable,
			stop: true,
			blockedBy: "JavaScript challenge",
			status: 200,
		},
		{
			wall: jsChallenge,
			later: "are refused",
			refuse: refused,
			stop: false,
			blockedBy: "JavaScript challenge",
			status: 200,
		},
		{
			wall: cloudflareChallenge,
			later: "are refused",
			refuse: refused,
			stop: false,
			blockedBy: "Cloudflare",
			status: 403,
		},
	])(
		"keeps curl's $blockedBy wall, never ok, when later user agents $later",
		async ({ wall, refuse, stop, blockedBy, status }) => {
			const server = Bun.serve({
				port: 0,
				fetch: request => {
					if (request.headers.get("user-agent")?.startsWith("curl/")) return wall();
					if (stop) server.stop(true);
					return refuse();
				},
			});
			servers.push(server);
			const url = `http://127.0.0.1:${server.port}/canonical`;

			const result = await loadPage(url);

			expect(result.blockedBy).toBe(blockedBy);
			expect(result.ok).toBe(false);
			expect(result.finalUrl).toBe(url);
			expect(result.status).toBe(status);
		},
	);

	it("reads the page from the next user agent before waiting out a 429's Retry-After", async () => {
		const server = serveRefusingCurl(
			() => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "10" } }),
		);

		const started = performance.now();
		const { method, text } = await readText(server);

		expect(method).not.toBe("failed");
		expect(text).toContain("Revenue grew in the quarter");
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("sends a caller's own User-Agent once instead of repeating a refused request, whatever its spelling", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				return new Response("Access denied by bot detection", { status: 403 });
			},
		});
		servers.push(server);

		for (const name of ["User-Agent", "user-agent"]) {
			const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { headers: { [name]: "omp/test" } });
			expect(result.ok).toBe(false);
			expect(result.status).toBe(403);
		}

		expect(agents).toEqual(["omp/test", "omp/test"]);
	});

	it("still retries a caller's own User-Agent after a transport error", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				// The first request never answers, so loadPage's own timeout ends it.
				if (agents.length === 1) return Promise.withResolvers<Response>().promise;
				return new Response("recovered", { headers: { "content-type": "text/plain" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 0.2,
		});

		expect(result.ok).toBe(true);
		expect(result.content).toBe("recovered");
		expect(agents).toEqual(["omp/test", "omp/test"]);
	});

	/** Answers every request with `answer` and records the user agent each one sent. */
	function serveEveryAgent(answer: () => Response) {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				return answer();
			},
		});
		servers.push(server);
		return { server, agents };
	}

	const apiRefusal = (status: number, headers: Record<string, string>) => () =>
		new Response('{"message":"API rate limit exceeded"}', {
			status,
			headers: { "content-type": "application/json", ...headers },
		});

	// GitHub's REST API sends its rate-limit counter on every answer. Each refusal below comes back
	// the same under every user agent, so asking again under another one only spends more quota.
	it.each<{ answer: string; status: number; headers: Record<string, string> }>([
		{
			answer: "GitHub's spent hourly quota",
			status: 403,
			headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798517611" },
		},
		{ answer: "GitHub's spent quota as a 429", status: 429, headers: { "x-ratelimit-remaining": "0" } },
		{
			answer: "GitHub's secondary rate limit",
			status: 403,
			headers: { "retry-after": "60", "x-ratelimit-remaining": "5" },
		},
		{ answer: "a refusal with quota left", status: 403, headers: { "x-ratelimit-remaining": "57" } },
		{ answer: "a counter padded with spaces", status: 403, headers: { "x-ratelimit-remaining": " 0 " } },
		{ answer: "an unavailable API with a counter", status: 503, headers: { "x-ratelimit-remaining": "12" } },
	])("returns $answer ($status) without asking under another user agent", async ({ status, headers }) => {
		const { server, agents } = serveEveryAgent(apiRefusal(status, headers));

		const result = await loadPage(`http://127.0.0.1:${server.port}/repos/owner/repo`);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(status);
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("reports a rate-limited API read as a failed fetch after one request", async () => {
		const { server, agents } = serveEveryAgent(apiRefusal(403, { "x-ratelimit-remaining": "0" }));

		const { method, text } = await readText(server);

		expect(method).toBe("failed");
		expect(text).toContain("Failed to fetch URL (HTTP 403)");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("stops at a rate-limited answer after curl's wall and reports the wall", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const agent = request.headers.get("user-agent");
				agents.push(agent);
				return agent?.startsWith("curl/")
					? cloudflareChallenge()
					: apiRefusal(403, { "x-ratelimit-remaining": "0" })();
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/repos/owner/repo`);

		expect(result.ok).toBe(false);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(agents).toHaveLength(2);
		expect(agents[1]).toContain("TextBot");
	});

	it.each([
		{ refusal: "a bare 403", status: 403, headers: {} },
		{ refusal: "a 503", status: 503, headers: {} },
		{ refusal: "a bare 429, as Yahoo Finance answers curl", status: 429, headers: {} },
		{ refusal: "a 429 whose Retry-After comes without a counter", status: 429, headers: { "retry-after": "10" } },
	])("still reads the page from the next user agent after $refusal", async ({ status, headers }) => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const agent = request.headers.get("user-agent");
				agents.push(agent);
				return agent?.startsWith("curl/")
					? new Response("Refused", { status, headers })
					: new Response(ARTICLE, { headers: { "content-type": "text/html" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/filing.htm`);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
		expect(agents[0]).toBe("curl/8.0");
		expect(agents[1]).toContain("TextBot");
	});
});
