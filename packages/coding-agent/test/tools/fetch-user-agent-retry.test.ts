import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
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
	const listeners: Bun.TCPSocketListener<{ request: string }>[] = [];
	const realFetch = globalThis.fetch;

	afterEach(() => {
		// A read that never settles would leave its wrapper in place for every later test.
		globalThis.fetch = realFetch;
		vi.restoreAllMocks(); // A test that times out leaves its spy installed otherwise.
		for (const server of servers) server.stop(true);
		servers.length = 0;
		for (const listener of listeners) listener.stop(true);
		listeners.length = 0;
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

	/** Answers each request with `answer` and records the user agent each one sent. */
	function serveAgents(answer: (agent: string, request: Request) => Response | Promise<Response>) {
		const agents: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const agent = request.headers.get("user-agent") ?? "";
				agents.push(agent);
				return answer(agent, request);
			},
		});
		servers.push(server);
		return { url: `http://127.0.0.1:${server.port}/repos/owner/repo`, server, agents };
	}

	const article = () => new Response(ARTICLE, { headers: { "content-type": "text/html" } });
	/** A local read that waits for nothing returns well inside this; a wait of 1 s does not. */
	const RETURN_DEADLINE_MS = 500;
	/**
	 * A read that never settles would hold the file past Bun's timeout, with afterEach never run and
	 * the fixture's server and fetch left in place. Every cancellation case is bounded here instead,
	 * inside the fetch wrapper, so the wrapper is put back as the bound fires rather than whenever
	 * the read settles. A cancelled read of a loopback fixture returns in milliseconds, and the
	 * bound stays under Bun's own default timeout, so the failure is this one and it is named.
	 */
	function within<T>(work: Promise<T>, ms = 2_000): Promise<T> {
		return Promise.race([
			work,
			Bun.sleep(ms).then<never>(() => {
				throw new Error(`no answer within ${ms} ms`);
			}),
		]);
	}
	const counter = { "x-ratelimit-remaining": "0" };
	const apiRefusal = (status: number, headers: Record<string, string>) => () =>
		new Response('{"message":"API rate limit exceeded"}', {
			status,
			headers: { "content-type": "application/json", ...headers },
		});

	/** Runs `run` while every response passes through `observe` before loadPage gets it. */
	async function observingFetch<T>(observe: (response: Response) => Response, run: () => Promise<T>): Promise<T> {
		const realFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => observe(await realFetch(input, init)),
			{ preconnect: realFetch.preconnect },
		);
		try {
			return await run();
		} finally {
			globalThis.fetch = realFetch;
		}
	}

	// Each refusal in this table carries a rate-limit counter, and this fixture answers every user
	// agent the same.
	it.each<{ answer: string; status: number; headers: Record<string, string> }>([
		{
			answer: "GitHub's spent hourly quota",
			status: 403,
			headers: {
				"content-type": "application/json; charset=utf-8",
				"x-ratelimit-limit": "60",
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": "1798517611",
			},
		},
		{ answer: "GitHub's spent quota as a 429", status: 429, headers: counter },
		{ answer: "a 429 whose counter has requests left", status: 429, headers: { "x-ratelimit-remaining": "5" } },
		{
			answer: "GitHub's secondary rate limit",
			status: 403,
			headers: { "retry-after": "60", "x-ratelimit-remaining": "5" },
		},
		{ answer: "a refusal whose counter is no number", status: 403, headers: { "x-ratelimit-remaining": "unknown" } },
		{ answer: "an unavailable API with a counter", status: 503, headers: { "x-ratelimit-remaining": "12" } },
		{
			answer: "a 429 with a counter and a Retry-After of 10 s",
			status: 429,
			headers: { "retry-after": "10", ...counter },
		},
		{
			answer: "an unavailable API with a counter and a Retry-After of 1 s",
			status: 503,
			headers: { "retry-after": "1", ...counter },
		},
	])(
		"returns HTTP $status after one request, with no wait, when the answer is $answer",
		async ({ status, headers }) => {
			let answered = 0;
			const { url, agents } = serveAgents(() => {
				answered = performance.now();
				return apiRefusal(status, headers)();
			});
			const wait = vi.spyOn(scheduler, "wait");

			const result = await loadPage(url);

			expect(result.ok).toBe(false);
			expect(result.status).toBe(status);
			expect(result.contentType).toBe("application/json");
			expect(result.content).toBe('{"message":"API rate limit exceeded"}');
			expect(result.truncated).toBe(false);
			expect(result.error).toBeUndefined();
			expect(agents).toEqual(["curl/8.0"]);
			expect(wait).not.toHaveBeenCalled();
			// The answer comes back without any wait: RETURN_DEADLINE_MS covers the headers and the
			// body read of a loopback answer, and nothing else.
			expect(performance.now() - answered).toBeLessThan(RETURN_DEADLINE_MS);
		},
	);

	it("reports a rate-limited API read as a failed fetch after one request", async () => {
		const { server, agents } = serveAgents(apiRefusal(403, counter));

		const { method, text } = await readText(server);

		expect(method).toBe("failed");
		expect(text).toContain("Failed to fetch URL (HTTP 403)");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("stops at a rate-limited answer after curl's wall and reports the wall", async () => {
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/") ? cloudflareChallenge() : apiRefusal(403, counter)(),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(agents).toHaveLength(2);
		expect(agents[1]).toContain("TextBot");
	});

	it("returns the wall a refusal with an empty counter names in its body after one request", async () => {
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/")
				? new Response("<html><script>window._cf_chl_opt={}</script></html>", {
						status: 403,
						headers: { "content-type": "text/html", "x-ratelimit-remaining": "" },
					})
				: article(),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(403);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it.each<{
		wall: string;
		first: () => Response;
		second: () => Response;
		status: number;
		blockedBy: string;
		content: string;
	}>([
		{
			wall: "the rate-limited refusal's own wall, not curl's refusal wall",
			first: cloudflareChallenge,
			second: () =>
				new Response('<html><script src="https://ct.captcha-delivery.com/c.js"></script></html>', {
					status: 503,
					headers: { "content-type": "text/html", ...counter },
				}),
			status: 503,
			blockedBy: "DataDome",
			content: '<html><script src="https://ct.captcha-delivery.com/c.js"></script></html>',
		},
		{
			wall: "curl's 200 challenge, not the rate-limited refusal's own wall",
			first: jsChallenge,
			second: () =>
				new Response("<html><script>window._cf_chl_opt={}</script></html>", {
					status: 403,
					headers: { "content-type": "text/html", ...counter },
				}),
			status: 200,
			blockedBy: "JavaScript challenge",
			content: '<html><body><input name="js_challenge"/></body></html>',
		},
		{
			wall: "curl's 201 challenge, not the rate-limited refusal's own wall",
			first: () =>
				new Response('<html><body><input name="js_challenge"/></body></html>', {
					status: 201,
					headers: { "content-type": "text/html" },
				}),
			second: () =>
				new Response("<html><script>window._cf_chl_opt={}</script></html>", {
					status: 503,
					headers: { "content-type": "text/html", ...counter },
				}),
			status: 201,
			blockedBy: "JavaScript challenge",
			content: '<html><body><input name="js_challenge"/></body></html>',
		},
	])("returns $wall when both answers are walls", async ({ first, second, status, blockedBy, content }) => {
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/") ? first() : agent.includes("TextBot") ? second() : article(),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(status);
		expect(result.blockedBy).toBe(blockedBy);
		// The wall that wins keeps its own body, not the other answer's.
		expect(result.content).toBe(content);
		expect(agents).toHaveLength(2);
	});

	it("returns curl's wall when the next agent's rate-limited refusal has no body", async () => {
		const { url, agents } = serveAgents(agent => {
			if (agent.startsWith("curl/")) return cloudflareChallenge();
			if (agent.includes("TextBot")) return apiRefusal(403, counter)();
			return article();
		});

		// A HEAD answer has no body.
		const result = await loadPage(url, { method: "HEAD" });

		expect(result.ok).toBe(false);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(agents).toHaveLength(2);
	});

	it("reports a rate-limited refusal to a HEAD request as a failure with its status and redirect target", async () => {
		const { url, agents } = serveAgents((_agent, request) =>
			new URL(request.url).pathname === "/moved"
				? Response.redirect(new URL("/repos/owner/repo", request.url).href, 302)
				: apiRefusal(503, counter)(),
		);

		// A HEAD answer has no body.
		const result = await loadPage(url.replace("/repos/owner/repo", "/moved"), { method: "HEAD" });

		expect(result.ok).toBe(false);
		expect(result.status).toBe(503);
		expect(result.finalUrl).toBe(url);
		expect(result.contentType).toBe("application/json");
		expect(result.content).toBe("");
		expect(result.bodySkipped).toBeUndefined();
		expect(agents).toEqual(["curl/8.0", "curl/8.0"]);
	});

	it("reads a rate-limited refusal whole without asking a caller's body filter, after one request", async () => {
		const asked: string[] = [];
		const { url, agents } = serveAgents(apiRefusal(403, counter));

		const result = await loadPage(url, {
			skipBodyForContentType: contentType => {
				asked.push(contentType);
				return true;
			},
		});

		expect(result.ok).toBe(false);
		expect(result.status).toBe(403);
		expect(result.content).toBe('{"message":"API rate limit exceeded"}');
		expect(result.bodySkipped).toBeUndefined();
		expect(asked).toEqual([]);
		expect(agents).toEqual(["curl/8.0"]);
	});

	/** An answer written on the wire. */
	type RawWritten = { head: string; body: string; breaksOff?: boolean; stalls?: boolean };
	/** An answer written on the wire, or a connection that closes with none. */
	type RawAnswer = RawWritten | { drops: true };

	/**
	 * Serves raw HTTP/1.1, so a test writes the status line itself (a `Response` refuses LinkedIn's
	 * 999) and can promise more body bytes than it sends, then close the connection (a body that
	 * breaks off) or keep it open (a body that stalls). A dropped connection closes before any
	 * answer, which is the transport error a caller sees. Records the user agent of each request.
	 */
	function serveRaw(answer: (agent: string, path: string) => RawAnswer) {
		const agents: string[] = [];
		const listener = Bun.listen<{ request: string }>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(socket) {
					socket.data = { request: "" };
				},
				data(socket, chunk) {
					if (socket.data.request.includes("\r\n\r\n")) return; // Answered already.
					socket.data.request += chunk.toString("latin1");
					if (!socket.data.request.includes("\r\n\r\n")) return;
					const agent = /^user-agent:\s*(.*)$/im.exec(socket.data.request)?.[1]?.trim() ?? "";
					const path = /^\S+ (\S+)/.exec(socket.data.request)?.[1] ?? "";
					agents.push(agent);
					const written = answer(agent, path);
					if ("drops" in written) return void socket.end(); // No answer: the read fails in transport.
					const { head, body, breaksOff, stalls } = written;
					// A body that breaks off or stalls promises more bytes than it sends.
					const bytes = Buffer.byteLength(body);
					const length = breaksOff || stalls ? bytes + 1024 : bytes;
					const message = `${head}\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`;
					if (stalls) socket.write(message);
					else socket.end(message);
				},
			},
		});
		listeners.push(listener);
		return { url: `http://127.0.0.1:${listener.port}/repos/owner/repo`, agents };
	}

	const rawArticle: RawWritten = { head: "HTTP/1.1 200 OK\r\nContent-Type: text/html", body: ARTICLE };
	const rawBare403: RawWritten = { head: "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html", body: "Forbidden" };
	const rawCloudflareWall: RawWritten = {
		head: "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html\r\ncf-mitigated: challenge",
		body: "<html><head><title>Just a moment...</title></head></html>",
	};
	const rawJsChallenge: RawWritten = {
		head: "HTTP/1.1 200 OK\r\nContent-Type: text/html",
		body: '<html><body><input name="js_challenge"/></body></html>',
	};
	const rawRateLimited = (status: string): RawWritten => ({
		head: `HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nX-RateLimit-Remaining: 0`,
		body: '{"message":"API rate limit exceeded"}',
	});
	/** A refusal whose media type needs normalizing. */
	const rawLatinRefusal: RawWritten = {
		head: "HTTP/1.1 403 Forbidden\r\nContent-Type: Text/Plain; charset=windows-1252\r\nX-RateLimit-Remaining: 0",
		body: "Refused",
	};
	const rawRateLimited429WithoutWait: RawWritten = {
		head: "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nX-RateLimit-Remaining: 0\r\nRetry-After: 0",
		body: '{"message":"API rate limit exceeded"}',
	};
	/** A connection that closes before any answer: the transport error a caller sees. */
	const rawDroppedConnection: RawAnswer = { drops: true };
	/** Answers the given responses in turn, then the article for every request after them. */
	function inTurn(...answers: RawAnswer[]): () => RawAnswer {
		let next = 0;
		return () => answers[next++] ?? rawArticle;
	}

	/** The error fetch gives for a body that outlasts the read's timeout, which loadPage passes on. */
	async function stalledBodyError(): Promise<string> {
		const { url } = serveRaw(() => ({ ...rawRateLimited("503 Service Unavailable"), stalls: true }));
		const message = await fetch(url, { signal: AbortSignal.timeout(1000) })
			.then(response => response.arrayBuffer())
			.then(
				() => undefined,
				(error: Error) => error.message,
			);
		if (message === undefined) throw new Error("The stalled body was read whole");
		return message;
	}

	/** The error fetch gives for a body that breaks off, which loadPage passes on. */
	async function brokenBodyError(): Promise<string> {
		const { url } = serveRaw(() => ({ ...rawRateLimited("403 Forbidden"), breaksOff: true }));
		const response = await fetch(url);
		const message = await response.arrayBuffer().then(
			() => undefined,
			(error: Error) => error.message,
		);
		if (message === undefined) throw new Error("The short body was read whole");
		return message;
	}

	it("returns LinkedIn's 999 with a counter after one request", async () => {
		const { url, agents } = serveRaw(agent =>
			agent.startsWith("curl/") ? rawRateLimited("999 Request denied") : rawArticle,
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(999);
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("still reads the page from the next user agent after a bare 999", async () => {
		const { url, agents } = serveRaw(agent =>
			agent.startsWith("curl/")
				? { head: "HTTP/1.1 999 Request denied\r\nContent-Type: text/html", body: "<html>denied</html>" }
				: rawArticle,
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
	});

	it.each<{
		outcome: string;
		headers?: Record<string, string>;
		before?: RawAnswer[];
		marks?: string[];
		status: string;
		code: number;
		blockedBy?: string;
		contentType: string;
		content?: string;
		readError: boolean;
	}>([
		{ outcome: "its HTTP 403", status: "403 Forbidden", code: 403, contentType: "application/json", readError: true },
		{
			outcome: "its HTTP 429",
			status: "429 Too Many Requests",
			code: 429,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 503",
			status: "503 Service Unavailable",
			code: 503,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "LinkedIn's 999",
			status: "999 Request denied",
			code: 999,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 403 under a caller's own User-Agent",
			headers: { "User-Agent": "omp/test" },
			status: "403 Forbidden",
			code: 403,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 429 to a caller's own User-Agent after the wait",
			headers: { "User-Agent": "omp/test" },
			before: [rawRateLimited429WithoutWait],
			status: "429 Too Many Requests",
			code: 429,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 429 to the last user agent after the wait",
			before: [rawBare403, rawBare403, rawRateLimited429WithoutWait],
			status: "429 Too Many Requests",
			code: 429,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 503 to the last user agent",
			before: [rawBare403, rawBare403],
			status: "503 Service Unavailable",
			code: 503,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 503 to the second user agent, with no wall saved",
			before: [rawBare403],
			marks: ["curl/", "TextBot"],
			status: "503 Service Unavailable",
			code: 503,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "its HTTP 503 after an earlier agent's connection dropped",
			before: [rawDroppedConnection],
			marks: ["curl/", "TextBot"],
			status: "503 Service Unavailable",
			code: 503,
			contentType: "application/json",
			readError: true,
		},
		{
			outcome: "curl's wall before it",
			before: [rawCloudflareWall],
			status: "403 Forbidden",
			code: 403,
			blockedBy: "Cloudflare",
			contentType: "text/html",
			readError: false,
		},
		{
			outcome: "curl's 200 challenge before it",
			before: [rawJsChallenge],
			status: "403 Forbidden",
			code: 200,
			blockedBy: "JavaScript challenge",
			contentType: "text/html",
			content: rawJsChallenge.body,
			readError: false,
		},
	])(
		"reports $outcome when a rate-limited refusal's body breaks off, asking again under no agent",
		async ({
			headers = {},
			before = [],
			marks = [],
			status,
			code,
			blockedBy,
			contentType,
			content = "",
			readError,
		}) => {
			const { url, agents } = serveRaw(inTurn(...before, { ...rawRateLimited(status), breaksOff: true }));

			const result = await loadPage(url, { headers });

			expect(result.ok).toBe(false);
			expect(result.status).toBe(code);
			expect(result.blockedBy).toBe(blockedBy);
			expect(result.contentType).toBe(contentType);
			expect(result.content).toBe(content);
			// A body that breaks off is not a body cut at maxBytes. These exits leave the key out,
			// so the check is that nothing marks the answer truncated, not that the key is present.
			expect(result.truncated).toBeFalsy();
			expect(result.error).toBe(readError ? await brokenBodyError() : undefined);
			expect(agents).toHaveLength(before.length + 1);
			// Where the row names them, the agents that asked, in order.
			for (const [sent, mark] of marks.entries()) expect(agents[sent]).toContain(mark);
		},
	);

	it("returns the last user agent's second counted 429 with its own body, after the wait", async () => {
		const { url, agents } = serveRaw(
			inTurn(rawBare403, rawBare403, rawRateLimited429WithoutWait, {
				head: "HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/plain\r\nX-RateLimit-Remaining: 0",
				body: "still limited",
			}),
		);
		const wait = vi.spyOn(scheduler, "wait");

		const result = await loadPage(url);

		// The answer to the retry is the one reported, with the explanation it carries.
		expect(result.status).toBe(429);
		expect(result.content).toBe("still limited");
		expect(result.contentType).toBe("text/plain");
		expect(result.truncated).toBe(false);
		expect(result.error).toBeUndefined();
		expect(wait).toHaveBeenCalledTimes(1);
		expect(agents).toHaveLength(4);
	});

	it.each([
		{ body: "arrives whole", breaksOff: false },
		{ body: "breaks off", breaksOff: true },
	])("reports the redirect target of a rate-limited refusal whose body $body", async ({ breaksOff }) => {
		const { url, agents } = serveRaw((_agent, path) =>
			path === "/moved"
				? { head: "HTTP/1.1 302 Found\r\nLocation: /repos/owner/repo", body: "" }
				: { ...rawRateLimited("403 Forbidden"), breaksOff },
		);

		const result = await loadPage(url.replace("/repos/owner/repo", "/moved"));

		expect(result.status).toBe(403);
		expect(result.finalUrl).toBe(url);
		expect(agents).toEqual(["curl/8.0", "curl/8.0"]);
	});

	it.each<{ outcome: string; before: RawAnswer[]; code: number; blockedBy?: string; readError: boolean }>([
		{ outcome: "its HTTP 503", before: [], code: 503, readError: true },
		{
			outcome: "curl's wall before it",
			before: [rawCloudflareWall],
			code: 403,
			blockedBy: "Cloudflare",
			readError: false,
		},
	])(
		"reports $outcome when a rate-limited refusal's body outlasts the timeout",
		async ({ before, code, blockedBy, readError }) => {
			const { url, agents } = serveRaw(
				inTurn(...before, { ...rawRateLimited("503 Service Unavailable"), stalls: true }),
			);

			const result = await loadPage(url, { timeout: 1 });

			expect(result.ok).toBe(false);
			expect(result.status).toBe(code);
			expect(result.blockedBy).toBe(blockedBy);
			expect(result.error).toBe(readError ? await stalledBodyError() : undefined);
			expect(agents).toHaveLength(before.length + 1);
		},
	);

	it("still reads the page from the next user agent when a 500 with a counter breaks off", async () => {
		const { url, agents } = serveRaw(agent =>
			agent.startsWith("curl/")
				? {
						head: "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/html\r\nX-RateLimit-Remaining: 0",
						body: "<html>",
						breaksOff: true,
					}
				: rawArticle,
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
	});

	it("normalizes the media type of a rate-limited refusal and reads its body in the stated charset", async () => {
		const { url, agents } = serveAgents(
			() =>
				// "Café" in Windows-1252, which is no valid UTF-8.
				new Response(new Uint8Array([0x43, 0x61, 0x66, 0xe9]), {
					status: 403,
					headers: { "content-type": "Text/Plain; charset=windows-1252", ...counter },
				}),
		);

		const result = await loadPage(url);

		expect(result.status).toBe(403);
		expect(result.contentType).toBe("text/plain");
		expect(result.content).toBe("Café");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("normalizes the media type of a rate-limited refusal whose body breaks off", async () => {
		const { url, agents } = serveRaw(() => ({ ...rawLatinRefusal, breaksOff: true }));

		const result = await loadPage(url);

		expect(result.status).toBe(403);
		expect(result.contentType).toBe("text/plain");
		expect(result.content).toBe("");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("gives a rate-limited refusal that states no media type an empty one", async () => {
		const { url, agents } = serveRaw(() => ({
			head: "HTTP/1.1 403 Forbidden\r\nX-RateLimit-Remaining: 0",
			body: "Forbidden",
		}));

		const result = await loadPage(url);

		expect(result.status).toBe(403);
		expect(result.contentType).toBe("");
		expect(result.content).toBe("Forbidden");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("gives a rate-limited refusal that states no media type an empty one, also when its body breaks off", async () => {
		const { url, agents } = serveRaw(() => ({
			head: "HTTP/1.1 503 Service Unavailable\r\nX-RateLimit-Remaining: 0",
			body: "Service Unavailable",
			breaksOff: true,
		}));

		const result = await loadPage(url);

		expect(result.status).toBe(503);
		// The read that broke off names no media type either: it does not become a binary answer.
		expect(result.contentType).toBe("");
		expect(result.content).toBe("");
		expect(result.error).toBe(await brokenBodyError());
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("gives a rate-limited refusal the media type its header states, without the spacing", async () => {
		// The space before the charset is the server's own; the media type the caller reads has none.
		const { url, agents } = serveRaw(() => ({
			head: "HTTP/1.1 403 Forbidden\r\nContent-Type: Text/Plain ; charset=UTF-8\r\nX-RateLimit-Remaining: 0",
			body: "Refused",
		}));

		const result = await loadPage(url);

		expect(result.status).toBe(403);
		expect(result.contentType).toBe("text/plain");
		expect(result.content).toBe("Refused");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("normalizes the media type of a bodyless rate-limited refusal, and names no wall for it", async () => {
		const { url, agents } = serveAgents(
			() =>
				new Response(null, {
					status: 503,
					headers: { "content-type": "Text/Html; charset=UTF-8", "cf-mitigated": "challenge", ...counter },
				}),
		);

		const result = await loadPage(url, { method: "HEAD" });

		expect(result.status).toBe(503);
		expect(result.contentType).toBe("text/html");
		// A counted refusal is read as itself: a wall its header names is reported only where the
		// rotation saved it, so the bodyless answer carries none of its own.
		expect(result.blockedBy).toBeUndefined();
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("reports the wall a complete rate-limited refusal names in its header alone", async () => {
		const { url, agents } = serveAgents(
			() =>
				new Response("Forbidden", {
					status: 403,
					headers: { "content-type": "text/html", "cf-mitigated": "challenge", ...counter },
				}),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(agents).toEqual(["curl/8.0"]);
	});

	it("names no wall for a counted refusal whose header states one and whose body breaks off", async () => {
		const { url, agents } = serveRaw(() => ({
			head: "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html\r\ncf-mitigated: challenge\r\nX-RateLimit-Remaining: 0",
			body: "<html><head><title>Just a moment...</title></head></html>",
			breaksOff: true,
		}));

		const result = await loadPage(url);

		expect(result.status).toBe(403);
		expect(result.error).toBe(await brokenBodyError());
		// The wall a header names reaches the caller from the answer that was read whole, or from
		// the rotation that saved it. A counted refusal whose body never arrives has neither, and
		// is returned as itself.
		expect(result.blockedBy).toBeUndefined();
		expect(agents).toEqual(["curl/8.0"]);
	});

	it.each<{ exit: string; second: RawAnswer; method?: string }>([
		{ exit: "a complete body", second: rawRateLimited("503 Service Unavailable") },
		{ exit: "a body that breaks off", second: { ...rawRateLimited("503 Service Unavailable"), breaksOff: true } },
	])(
		"returns curl's whole saved wall, not the counted refusal's own, when the refusal has $exit",
		async ({ second }) => {
			const { url, agents } = serveRaw((agent, path) => {
				if (!agent.startsWith("curl/")) return second;
				return path === "/repos/owner/repo"
					? { head: "HTTP/1.1 302 Found\r\nLocation: /wall", body: "" }
					: rawCloudflareWall;
			});

			const result = await loadPage(url);

			// curl is redirected to /wall and refused there; the second agent's counted 503 does not replace it.
			expect(result.status).toBe(403);
			expect(result.blockedBy).toBe("Cloudflare");
			expect(result.finalUrl).toBe(url.replace("/repos/owner/repo", "/wall"));
			expect(result.contentType).toBe("text/html");
			expect(result.error).toBeUndefined();
			// The saved wall's own body, which the rotation never read, not the refusal's.
			expect(result.content).toBe("");
			expect(agents).toHaveLength(3); // curl, curl again after the redirect, then TextBot.
			expect(agents[2]).toContain("TextBot");
		},
	);

	it("returns curl's saved 200 challenge whole when a counted refusal follows it", async () => {
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/") ? jsChallenge() : apiRefusal(429, counter)(),
		);

		const result = await loadPage(url);

		// The saved challenge is the whole answer the caller gets: body, media type and truncation.
		expect(result.status).toBe(200);
		expect(result.blockedBy).toBe("JavaScript challenge");
		expect(result.content).toBe('<html><body><input name="js_challenge"/></body></html>');
		expect(result.contentType).toBe("text/html");
		expect(result.truncated).toBe(false);
		expect(result.error).toBeUndefined();
		expect(agents).toHaveLength(2);
	});

	it("returns curl's saved 200 challenge with its own truncation when a counted refusal follows it", async () => {
		const long = `<html><body><input name="js_challenge"/>${"x".repeat(4_000)}</body></html>`;
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/")
				? new Response(long, { headers: { "content-type": "text/html" } })
				: apiRefusal(429, counter)(),
		);

		const result = await loadPage(url, { maxBytes: 100 });

		expect(result.blockedBy).toBe("JavaScript challenge");
		expect(result.truncated).toBe(true);
		// The challenge's own first 100 bytes, not an empty body and not the refusal's.
		expect(result.content).toBe(long.slice(0, 100));
		expect(agents).toHaveLength(2);
	});

	it("returns curl's whole saved wall when the counted refusal has no body", async () => {
		const { url, agents } = serveAgents((agent, request) => {
			if (agent.startsWith("curl/")) {
				return new URL(request.url).pathname === "/repos/owner/repo"
					? Response.redirect(new URL("/wall", request.url).href, 302)
					: cloudflareChallenge();
			}
			return apiRefusal(503, counter)();
		});

		const result = await loadPage(url, { method: "HEAD" });

		expect(result.status).toBe(403);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(result.finalUrl).toBe(url.replace("/repos/owner/repo", "/wall"));
		// Curl's own wall, not the counted refusal's: its media type, and no read error of its own.
		// The wall's body was never read, since curl's refusal was not the answer at the time.
		expect(result.contentType).toBe("text/html");
		expect(result.content).toBe("");
		expect(result.error).toBeUndefined();
		expect(agents).toHaveLength(3);
		expect(agents[2]).toContain("TextBot");
	});

	it("reads at most maxBytes of a rate-limited refusal", async () => {
		const { url, agents } = serveAgents(apiRefusal(403, counter));

		const result = await loadPage(url, { maxBytes: 4 });

		expect(result.status).toBe(403);
		expect(result.content).toBe('{"me');
		expect(result.truncated).toBe(true);
		expect(agents).toEqual(["curl/8.0"]);
	});

	it.each<{ when: string; before: RawAnswer[]; refusal: RawAnswer }>([
		{ when: "", before: [], refusal: rawBare403 },
		{
			when: " after the wait for its 429 with a counter",
			before: [rawRateLimited429WithoutWait],
			refusal: { head: "HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/html", body: "Too Many Requests" },
		},
	])(
		"asks a caller's own User-Agent again when an uncounted refusal's body breaks off$when",
		async ({ before, refusal }) => {
			const { url, agents } = serveRaw(inTurn(...before, { ...refusal, breaksOff: true }));

			const result = await loadPage(url, { headers: { "User-Agent": "omp/test" } });

			expect(result.ok).toBe(true);
			expect(result.content).toContain("Revenue grew in the quarter");
			expect(agents).toEqual(Array(before.length + 2).fill("omp/test"));
		},
	);

	it("returns a rate-limited refusal whose body breaks off while the caller's signal is still live", async () => {
		const controller = new AbortController();
		const { url, agents } = serveRaw(() => ({ ...rawRateLimited("403 Forbidden"), breaksOff: true }));

		const result = await loadPage(url, { signal: controller.signal });

		expect(controller.signal.aborted).toBe(false);
		expect(result.status).toBe(403);
		expect(result.error).toBe(await brokenBodyError());
		expect(agents).toEqual(["curl/8.0"]);
	});

	it.each<{ when: string; before: RawAnswer[] }>([
		{ when: "", before: [] },
		{ when: ", also when an earlier agent's wall is saved", before: [rawCloudflareWall] },
	])(
		"stops when the caller cancels while a rate-limited refusal's body is still arriving$when",
		async ({ before }) => {
			const controller = new AbortController();
			const { url, agents } = serveRaw(inTurn(...before, { ...rawRateLimited("403 Forbidden"), stalls: true }));
			// The caller cancels at loadPage's first read of the refusal's body, after it saw the headers.
			const cancelAtBody = (response: Response) =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(stream) {
								controller.abort();
								stream.error(new Error("cancelled"));
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: response.status, headers: response.headers },
				);

			await expect(
				observingFetch(cancelAtBody, () => within(loadPage(url, { signal: controller.signal }))),
			).rejects.toBeInstanceOf(ToolAbortError);
			expect(agents).toHaveLength(before.length + 1);
		},
	);

	it.each<{ when: string; before: RawAnswer[] }>([
		{ when: "", before: [] },
		{ when: ", also after an uncounted refusal saved no wall", before: [rawBare403] },
		{ when: ", also after an earlier agent's wall was saved", before: [rawCloudflareWall] },
	])(
		"stops at the caller's cancel while a rate-limited refusal's body stalls, with no wait for the read$when",
		async ({ before }) => {
			const controller = new AbortController();
			const { url, agents } = serveRaw(inTurn(...before, { ...rawRateLimited("403 Forbidden"), stalls: true }));
			// Nothing here replaces the body: the stalled read ends because the caller's signal reaches
			// fetch itself. A read that does not carry the signal waits out its own timeout instead.
			let answered = 0;
			const cancelAfter = (response: Response) => {
				// The counted refusal is the answer to cancel in; an earlier wall is not.
				if (response.headers.has("x-ratelimit-remaining")) {
					answered = performance.now();
					controller.abort();
				}
				return response;
			};

			await expect(
				observingFetch(cancelAfter, () => within(loadPage(url, { signal: controller.signal }))),
			).rejects.toBeInstanceOf(ToolAbortError);
			expect(performance.now() - answered).toBeLessThan(RETURN_DEADLINE_MS);
			expect(agents).toHaveLength(before.length + 1);
		},
	);

	it("stops waiting out the last built-in user agent's counted 429 when the caller cancels", async () => {
		const controller = new AbortController();
		const { url, agents } = serveRaw(
			inTurn(rawBare403, rawBare403, {
				head: "HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/html\r\nX-RateLimit-Remaining: 0\r\nRetry-After: 10",
				body: "Too Many Requests",
			}),
		);
		// The cancel lands in the wait the last agent's 429 asks for, which no other agent follows.
		const cancelAfter = (response: Response) => {
			if (response.status === 429) setTimeout(() => controller.abort(), 0);
			return response;
		};
		const wait = vi.spyOn(scheduler, "wait");
		const started = performance.now();

		await expect(
			observingFetch(cancelAfter, () => within(loadPage(url, { signal: controller.signal }))),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(wait).toHaveBeenCalledTimes(1);
		expect(wait.mock.calls[0]?.[0]).toBe(10_000);
		expect(performance.now() - started).toBeLessThan(RETURN_DEADLINE_MS);
		expect(agents).toHaveLength(3);
	});

	it.each<{ when: string; before: RawWritten | { drops: true }; status: string; code: number }>([
		{ when: "an uncounted refusal", before: rawBare403, status: "403 Forbidden", code: 403 },
		{ when: "a connection that dropped", before: rawDroppedConnection, status: "503 Service Unavailable", code: 503 },
	])("returns a complete counted refusal to the second user agent after $when", async ({ before, status, code }) => {
		const { url, agents } = serveRaw(inTurn(before, rawRateLimited(status)));

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(code);
		expect(result.content).toBe('{"message":"API rate limit exceeded"}');
		expect(result.contentType).toBe("application/json");
		expect(result.finalUrl).toBe(url);
		// The refusal arrived whole: what happened to the first agent is not its cause.
		expect(result.error).toBeUndefined();
		expect(result.truncated).toBe(false);
		expect(agents).toHaveLength(2);
		expect(agents[1]).toContain("TextBot");
	});

	it("returns a rate-limited answer to a POST after one request", async () => {
		const requests: string[] = [];
		const { url } = serveAgents(async (agent, request) => {
			requests.push(`${request.method} ${await request.text()} ${agent}`);
			return apiRefusal(403, counter)();
		});

		const result = await loadPage(url, { method: "POST", body: "{}" });

		expect(result.ok).toBe(false);
		expect(result.status).toBe(403);
		expect(requests).toEqual(["POST {} curl/8.0"]);
	});

	it.each<{
		agent: string;
		headers: Record<string, string>;
		counted: boolean;
		agentsBefore: number;
		retryAfter: string;
	}>([
		{
			agent: "a caller's own User-Agent",
			headers: { "User-Agent": "omp/test" },
			counted: false,
			agentsBefore: 0,
			retryAfter: "0",
		},
		{
			agent: "a caller's own User-Agent with a counter",
			headers: { "User-Agent": "omp/test" },
			counted: true,
			agentsBefore: 0,
			retryAfter: "0",
		},
		{ agent: "the last user agent", headers: {}, counted: false, agentsBefore: 2, retryAfter: "0" },
		{
			agent: "the last user agent with a counter and a Retry-After of 0.1 s",
			headers: {},
			counted: true,
			agentsBefore: 2,
			retryAfter: "0.1",
		},
	])(
		"asks again once after a persistent 429 under $agent, which no other user agent follows",
		async ({ headers, counted, agentsBefore, retryAfter }) => {
			const times: number[] = [];
			const { url, agents } = serveAgents(() => {
				times.push(performance.now());
				// A request past the one retry gets a different answer, so the test fails without a timeout.
				if (agents.length > agentsBefore + 2) return new Response("Unexpected request", { status: 409 });
				// The counter comes only with the answers to the agent that no other follows.
				const answerCounter = counted && agents.length > agentsBefore ? counter : {};
				return new Response("Too Many Requests", {
					status: 429,
					headers: { "retry-after": retryAfter, ...answerCounter },
				});
			});

			const result = await loadPage(url, { headers });

			expect(result.ok).toBe(false);
			expect(result.status).toBe(429);
			expect(agents).toHaveLength(agentsBefore + 2);
			expect(agents.at(-1)).toBe(agents.at(-2));
			// The second request waits for the Retry-After (timers may fire up to 1 ms early).
			expect(times.at(-1)! - times.at(-2)!).toBeGreaterThanOrEqual(Number(retryAfter) * 1000 - 1);
		},
	);

	it("asks the last user agent again after its 429 with a counter when an earlier agent's wall is saved", async () => {
		const { url, agents } = serveAgents(agent => {
			if (agent.startsWith("curl/")) return cloudflareChallenge();
			if (agent.includes("TextBot")) return new Response("Forbidden", { status: 403 });
			return agents.filter(sent => sent === agent).length === 1
				? new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0", ...counter } })
				: article();
		});

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(4);
		expect(agents[3]).toBe(agents[2]);
	});

	it("returns curl's whole wall when the second user agent's 429 with a counter follows it, with no wait", async () => {
		let answered = 0;
		const { url, agents } = serveAgents(agent => {
			answered = performance.now();
			return agent.startsWith("curl/")
				? cloudflareChallenge()
				: new Response("Too Many Requests", {
						status: 429,
						headers: { "content-type": "text/plain", "retry-after": "0", ...counter },
					});
		});
		const wait = vi.spyOn(scheduler, "wait");

		const result = await loadPage(url);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(403);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(result.contentType).toBe("text/html");
		// The wall's body was never read: a refusal that names its wall in a header costs one read.
		expect(result.content).toBe("");
		expect(result.error).toBeUndefined();
		expect(agents).toHaveLength(2);
		expect(agents[1]).toContain("TextBot");
		expect(wait).not.toHaveBeenCalled();
		expect(performance.now() - answered).toBeLessThan(RETURN_DEADLINE_MS);
	});

	it("returns a rate-limited 429 to the second user agent without asking again, and with no wait", async () => {
		let answered = 0;
		const { url, agents } = serveAgents(agent => {
			answered = performance.now();
			return new Response("Too Many Requests", {
				status: 429,
				headers: {
					"content-type": "text/plain",
					"retry-after": "0",
					...(agent.startsWith("curl/") ? {} : counter),
				},
			});
		});
		const wait = vi.spyOn(scheduler, "wait");

		const result = await loadPage(url);

		expect(result.status).toBe(429);
		expect(result.content).toBe("Too Many Requests");
		expect(result.contentType).toBe("text/plain");
		expect(agents).toHaveLength(2);
		expect(agents[1]).toContain("TextBot");
		expect(wait).not.toHaveBeenCalled();
		expect(performance.now() - answered).toBeLessThan(RETURN_DEADLINE_MS);
	});

	it.each([
		{ answer: "a 429", headers: {} },
		{ answer: "a 429 with a counter", headers: counter },
	])("stops waiting out $answer when the caller cancels", async ({ headers }) => {
		const controller = new AbortController();
		const { url, agents } = serveAgents(
			() => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "10", ...headers } }),
		);
		// The cancel comes once loadPage has the 429, so it lands during the wait.
		const cancelAfter = (response: Response) => {
			setTimeout(() => controller.abort(), 0);
			return response;
		};
		const wait = vi.spyOn(scheduler, "wait");
		const started = performance.now();

		await expect(
			observingFetch(cancelAfter, () =>
				within(loadPage(url, { headers: { "User-Agent": "omp/test" }, signal: controller.signal })),
			),
		).rejects.toBeInstanceOf(ToolAbortError);
		// The cancel lands inside the wait the Retry-After asked for, which is where it must.
		expect(wait).toHaveBeenCalledTimes(1);
		expect(wait.mock.calls[0]?.[0]).toBe(10_000);
		expect(performance.now() - started).toBeLessThan(RETURN_DEADLINE_MS);
		expect(agents).toEqual(["omp/test"]);
	});

	it.each([
		{
			challenge: "a 200 challenge",
			answer: () =>
				new Response('<html><body><input name="js_challenge"/></body></html>', {
					headers: { "content-type": "text/html", ...counter },
				}),
		},
		{
			challenge: "a 500 challenge",
			answer: () =>
				new Response("<html><script>window._cf_chl_opt={}</script></html>", {
					status: 500,
					headers: { "content-type": "text/html", ...counter },
				}),
		},
	])("still reads the page from the next user agent after $challenge that carries a counter", async ({ answer }) => {
		const { url, agents } = serveAgents(agent => (agent.startsWith("curl/") ? answer() : article()));

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
	});

	it.each([
		{
			other: "an `X-RateLimit-Limit` without the remaining counter",
			status: 403,
			headers: { "x-ratelimit-limit": "60" },
		},
		{
			other: "a `RateLimit-Remaining` counter, which is another header",
			status: 429,
			headers: { "ratelimit-remaining": "0" },
		},
	])("still reads the page from the next user agent after a refusal with $other", async ({ status, headers }) => {
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/") ? new Response("Refused", { status, headers }) : article(),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
	});

	it("still reads the page from the next user agent after a 418 wall that carries a counter", async () => {
		// The counter rule covers the four statuses a site refuses a user agent with: 403, 429, 503
		// and 999. A 418 is none of them, so the rotation goes on.
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/")
				? new Response("<html><script>window._cf_chl_opt={}</script></html>", {
						status: 418,
						headers: { "content-type": "text/html", ...counter },
					})
				: article(),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
	});

	it.each([
		{ refusal: "a bare 403", status: 403, headers: {} },
		{ refusal: "a 503", status: 503, headers: {} },
		{ refusal: "a bare 429, as Yahoo Finance answers curl", status: 429, headers: {} },
		{ refusal: "a 429 whose Retry-After comes without a counter", status: 429, headers: { "retry-after": "10" } },
	])("still reads the page from the next user agent after $refusal", async ({ status, headers }) => {
		const { url, agents } = serveAgents(agent =>
			agent.startsWith("curl/") ? new Response("Refused", { status, headers }) : article(),
		);

		const result = await loadPage(url);

		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
		expect(agents[0]).toBe("curl/8.0");
		expect(agents[1]).toContain("TextBot");
	});
});
