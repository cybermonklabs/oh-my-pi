import { afterEach, describe, expect, it, vi } from "bun:test";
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
		vi.restoreAllMocks();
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

	it("spends one attempt on a stall that reaches the timeout, not one per user agent", async () => {
		const server = Bun.serve({
			port: 0,
			// Never answers: another User-Agent cannot cure a stall.
			fetch: () => Promise.withResolvers<Response>().promise,
		});
		servers.push(server);
		// Counting fetch calls, not arrivals at the server, keeps the count independent of how
		// fast a request reaches it.
		const realFetch = globalThis.fetch;
		let calls = 0;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(((
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			calls++;
			return realFetch(input, init);
		}) as typeof fetch);

		try {
			const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { timeout: 0.3 });

			expect(result.ok).toBe(false);
			expect(result.error).toBeTruthy();
			expect(calls).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("returns a 429 at once when its Retry-After is longer than the time left", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "10" } });
			},
		});
		servers.push(server);

		// A Retry-After of 10 s cannot fit in a 3 s budget: the 429 comes back after one request,
		// where the old code waited the 10 s out (longer than bun's 5 s test limit) and asked again.
		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 3,
		});

		expect(result.ok).toBe(false);
		expect(result.status).toBe(429);
		expect(result.content).toBe("Too Many Requests");
		expect(hits).toBe(1);
	});

	it("retries a 429 once when its Retry-After fits in the time left", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				if (hits === 1) return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
				return new Response("recovered", { headers: { "content-type": "text/plain" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 5,
		});

		expect(result.ok).toBe(true);
		expect(result.content).toBe("recovered");
		expect(hits).toBe(2);
	});

	it("returns the latest plain refusal's status when the deadline ends the user-agent rotation", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			// Two user agents are refused at once with different statuses; the third stalls until the
			// deadline ends it.
			fetch: () => {
				hits++;
				if (hits === 1) return new Response("Forbidden", { status: 403 });
				if (hits === 2) return new Response("Unavailable", { status: 503 });
				return Promise.withResolvers<Response>().promise;
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { timeout: 3 });

		expect(result.ok).toBe(false);
		expect(result.status).toBe(503);
		expect(hits).toBe(3);
		// The test waits out the 3 s budget; its own limit leaves room for a loaded runner.
	}, 10_000);

	it("prefers a refusal that names its bot wall over a later plain refusal", async () => {
		// A wall says why the page was refused, which a plain 503 does not, so it is the answer even
		// though the plain refusal came later and the third user agent got no response. The third
		// attempt fails at once (a reset), so the test waits out no budget.
		let calls = 0;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation((async () => {
			calls++;
			if (calls === 1) {
				return new Response("<html>Just a moment...</html>", {
					status: 403,
					headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
				});
			}
			if (calls === 2) return new Response("Unavailable", { status: 503 });
			throw new TypeError("connection reset");
		}) as unknown as typeof fetch);

		try {
			const result = await loadPage("https://example.test/api", { timeout: 3 });

			expect(result.status).toBe(403);
			expect(result.blockedBy).toBe("Cloudflare");
			expect(calls).toBe(3);
		} finally {
			spy.mockRestore();
		}
	});

	it("reports a served page whose body stalls after a walled refusal as a timeout, not as the wall", async () => {
		const statuses: number[] = [];
		const server = Bun.serve({
			port: 0,
			// curl meets a Cloudflare challenge; the next user agent is served, and its body never ends.
			fetch: () => {
				const response =
					statuses.length === 0
						? new Response("<html>Just a moment...</html>", {
								status: 403,
								headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
							})
						: stalledBody(200);
				statuses.push(response.status);
				return response;
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { timeout: 3 });

		expect(statuses).toEqual([403, 200]);
		expect(result.status).toBeUndefined();
		expect(result.blockedBy).toBeUndefined();
		expect(result.error).toBeTruthy();
	}, 10_000);

	it("keeps the wall a waited-out 429's headers name when the retry gets no response", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				if (hits === 1) {
					return new Response("<html>Just a moment...</html>", {
						status: 429,
						headers: { "content-type": "text/html", "cf-mitigated": "challenge", "retry-after": "0" },
					});
				}
				return Promise.withResolvers<Response>().promise;
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 3,
		});

		expect(hits).toBe(2);
		expect(result.status).toBe(429);
		expect(result.blockedBy).toBe("Cloudflare");
	}, 10_000);

	it("keeps its deadline on the monotonic clock when the wall clock steps", async () => {
		// The clocks move while the first user agent is refused: the monotonic clock by 100 ms of a
		// 1 s budget, the wall clock by an hour. A step forward must not end the read early; a step
		// back must not stretch it past the budget.
		let mono = 1_000_000;
		let wall = 1_700_000_000_000;
		vi.spyOn(performance, "now").mockImplementation(() => mono);
		vi.spyOn(Date, "now").mockImplementation(() => wall);
		for (const step of [3_600_000, -3_600_000]) {
			let hits = 0;
			const server = Bun.serve({
				port: 0,
				fetch: () => {
					hits++;
					if (hits === 1) {
						mono += 100;
						wall += 100 + step;
						return new Response("Forbidden", { status: 403 });
					}
					// After a step forward the next user agent is served; after a step back it stalls, so
					// only the 0.9 s left on the monotonic clock can end it.
					return step > 0
						? new Response("served", { headers: { "content-type": "text/plain" } })
						: Promise.withResolvers<Response>().promise;
				},
			});
			servers.push(server);

			const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { timeout: 1 });

			expect(hits).toBe(2);
			if (step > 0) {
				expect(result.ok).toBe(true);
				expect(result.content).toBe("served");
			} else {
				expect(result.status).toBe(403);
			}
		}
	}, 10_000);

	it("keeps a 429's status when its body stalls past the deadline", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			// The status line and headers go out; the body never ends.
			fetch: () => {
				hits++;
				const body = new ReadableStream({
					start: controller => controller.enqueue(new TextEncoder().encode("Too")),
				});
				return new Response(body, { status: 429, headers: { "retry-after": "10", "content-type": "text/plain" } });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 3,
		});

		expect(result.ok).toBe(false);
		expect(result.status).toBe(429);
		expect(hits).toBe(1);
	}, 10_000);

	/** A response whose status line and headers go out and whose body never ends. */
	const stalledBody = (status: number, headers: Record<string, string> = {}) =>
		new Response(new ReadableStream({ start: controller => controller.enqueue(new TextEncoder().encode("<")) }), {
			status,
			headers: { "content-type": "text/html", ...headers },
		});

	it("reports a served page whose body stalls after a refusal as a timeout, not as the refusal", async () => {
		const statuses: number[] = [];
		const server = Bun.serve({
			port: 0,
			// curl is refused; the next user agent is served, and its body never finishes.
			fetch: () => {
				const response = statuses.length === 0 ? new Response("Forbidden", { status: 403 }) : stalledBody(200);
				statuses.push(response.status);
				return response;
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { timeout: 3 });

		expect(statuses).toEqual([403, 200]);
		expect(result.ok).toBe(false);
		expect(result.status).toBeUndefined();
		expect(result.error).toBeTruthy();
	}, 10_000);

	it("reports a served page whose body stalls after a waited-out 429 as a timeout", async () => {
		const statuses: number[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				const response =
					statuses.length === 0
						? new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } })
						: stalledBody(200);
				statuses.push(response.status);
				return response;
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 3,
		});

		expect(statuses).toEqual([429, 200]);
		expect(result.status).toBeUndefined();
		expect(result.error).toBeTruthy();
	}, 10_000);

	it("keeps the bot wall a refusal's headers name when its body stalls", async () => {
		let hits = 0;
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				hits++;
				return stalledBody(403, { "cf-mitigated": "challenge" });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
			headers: { "User-Agent": "omp/test" },
			timeout: 3,
		});

		expect(result.ok).toBe(false);
		expect(result.status).toBe(403);
		expect(result.blockedBy).toBe("Cloudflare");
		expect(hits).toBe(1);
	}, 10_000);

	it("still tries every user agent when each one is refused", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				return new Response("Forbidden", { status: 403 });
			},
		});
		servers.push(server);

		const result = await loadPage(`http://127.0.0.1:${server.port}/api`, { timeout: 5 });

		expect(result.status).toBe(403);
		expect(new Set(agents).size).toBe(3);
	});

	it("still retries a caller's own User-Agent after a transport error that leaves time", async () => {
		const agents: (string | null)[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				agents.push(request.headers.get("user-agent"));
				return new Response("recovered", { headers: { "content-type": "text/plain" } });
			},
		});
		servers.push(server);
		const realFetch = globalThis.fetch;
		let calls = 0;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(((
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			calls++;
			// The first connection fails at once (a reset), well inside the timeout.
			if (calls === 1) return Promise.reject(new TypeError("connection reset"));
			return realFetch(input, init);
		}) as typeof fetch);

		try {
			const result = await loadPage(`http://127.0.0.1:${server.port}/api`, {
				headers: { "User-Agent": "omp/test" },
				timeout: 5,
			});

			expect(result.ok).toBe(true);
			expect(result.content).toBe("recovered");
			expect(calls).toBe(2);
			expect(agents).toEqual(["omp/test"]);
		} finally {
			spy.mockRestore();
		}
	});
});
