/**
 * cowork-fetch logs a rejected request (status 400 or more) at debug level with its host and path and six diagnostic
 * response headers. A server or proxy that repeats a value of the request in one of those headers, or a gateway that
 * takes its key in the path, must not put a credential the request sent into that log: each row sends a credential,
 * has a local TLS server repeat it, and reads the line cowork-fetch logs. Each row holds its control: an ordinary
 * request-id, server name or path, logged as it came.
 *
 * A sent value is found however the server writes it: as it came, percent-encoded or form-encoded in any mix and any
 * number of times over, each character at a depth of its own, or decoded. The limits are stated on
 * `withoutSentCredentials` in cowork-fetch.ts.
 */
import { describe, expect, it, spyOn } from "bun:test";
import type * as http from "node:http";
import * as https from "node:https";
import { buildAnthropicHeaders } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import { getClaudeCodeUserAgent } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { selfSignedCertificate } from "./helpers/self-signed-cert";

type Handler = (request: http.IncomingMessage, response: http.ServerResponse) => void;

async function listen(server: http.Server): Promise<number> {
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no TCP address");
	return address.port;
}

async function withTls(handler: Handler, run: (port: number, cert: string) => Promise<void>): Promise<void> {
	const { cert, key } = selfSignedCertificate();
	const server = https.createServer({ cert, key }, handler);
	try {
		await run(await listen(server), cert);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

function cowork(port: number, cert: string, path: string, key: string): Promise<Response> {
	const init: RequestInit & { tls: { ca: string; serverName: string } } = {
		method: "POST",
		headers: { "content-type": "application/json", "x-api-key": key },
		body: "{}",
		// The certificate's own name: Bun refuses an IP address as a TLS server name.
		tls: { ca: cert, serverName: "localhost" },
	};
	return coworkFetch(`https://127.0.0.1:${port}${path}`, init);
}

/** `text` percent-encoded `times` times over, each time by `encodeURIComponent`. */
function encodedTimes(text: string, times: number): string {
	let encoded = text;
	for (let time = 0; time < times; time++) encoded = encodeURIComponent(encoded);
	return encoded;
}

/** Debug lines cowork-fetch logs for a rejected request, as JSON, while `run` runs. */
async function coworkRejections(run: () => Promise<void>): Promise<string[]> {
	const logged: string[] = [];
	const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
		if (message === "cowork transport rejected") logged.push(JSON.stringify(details));
	});
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return logged;
}

describe("cowork-fetch's rejection log", () => {
	it("names an ordinary request-id, and never a credential the request sent, a key no test registered included", async () => {
		const key = `sk-ant-unregistered-${crypto.randomUUID()}`;
		const logged = await coworkRejections(() =>
			withTls(
				(request, response) => {
					const given = String(request.headers["x-api-key"]);
					response.writeHead(401, { "request-id": request.url === "/control" ? "req_ordinary" : `echo ${given}` });
					response.end("denied");
				},
				async (port, cert) => {
					for (const path of ["/control", "/echo"]) await (await cowork(port, cert, path, key)).text();
				},
			),
		);
		expect({
			lines: logged.length,
			controlLogged: logged[0]?.includes("req_ordinary") ?? false,
			echoLogged: logged[1]?.includes("echo [redacted]") ?? false,
			keyInLog: logged.some(line => line.includes(key)),
		}).toEqual({ lines: 2, controlLogged: true, echoLogged: true, keyInLog: false });
	});

	it("names an ordinary request-id, and never a session cookie or a caller's gateway key the request sent", async () => {
		const cookie = `cookie-${crypto.randomUUID()}`;
		const gatewayKey = `gateway-${crypto.randomUUID()}`;
		const apiKey = `api-${crypto.randomUUID()}`;
		let requests = 0;
		const logged = await coworkRejections(() =>
			withTls(
				(request, response) => {
					const header = String(request.headers.cookie);
					const token = header
						.split("; ")
						.find(value => value.startsWith("session="))
						?.slice("session=".length);
					const sent = token === cookie && request.headers["x-gateway-key"] === gatewayKey;
					if (sent && request.headers["x-api-key"] === apiKey) requests++;
					const ids = {
						"/ordinary": "ordinary_request",
						"/api": apiKey,
						"/cookie": token,
						"/gateway": request.headers["x-gateway-key"],
					};
					response.writeHead(401, { "request-id": String(ids[request.url as keyof typeof ids]) });
					response.end("denied");
				},
				async (port, cert) => {
					for (const path of ["/ordinary", "/api", "/cookie", "/gateway"]) {
						const init = {
							method: "POST",
							headers: {
								cookie: `theme=light; session=${cookie}; locale=en`,
								"x-gateway-key": gatewayKey,
								"x-api-key": apiKey,
							},
							tls: { ca: cert, serverName: "localhost" },
						};
						const response = await coworkFetch(`https://127.0.0.1:${port}${path}`, init);
						expect(response.status).toBe(401);
						await response.text();
					}
				},
			),
		);
		expect({
			requests,
			logs: logged.length,
			ordinary: logged[0]?.includes("ordinary_request"),
			knownKeyHidden: !logged[1]?.includes(apiKey),
			cookieHidden: !logged[2]?.includes(cookie),
			gatewayHidden: !logged[3]?.includes(gatewayKey),
			redacted: logged.slice(1).every(line => line.includes("[redacted]")),
		}).toEqual({
			requests: 4,
			logs: 4,
			ordinary: true,
			knownKeyHidden: true,
			cookieHidden: true,
			gatewayHidden: true,
			redacted: true,
		});
	});

	/** The values the Cowork rows send: a bearer token, a quoted session cookie, a key under a header of any name, a PIN. */
	const sent = {
		token: "synthetic-token-for-the-log",
		cookie: "synthetic-cookie-for-the-log",
		clave: "synthetic-clave-for-the-log",
		pin: "5927184",
	};

	/**
	 * The request-id and server each rejection logs, for six requests that each send every value of `sent` and two of
	 * the product's own metadata headers, as their request-id names: an ordinary id that holds the metadata values,
	 * then the token, the PIN, the cookie's value without its quotes, the key, and an opaque id with the PIN inside it.
	 * Every response names its server `envoy`.
	 */
	async function loggedRejections() {
		const ids = ["req_0_cli_control", sent.token, sent.pin, sent.cookie, sent.clave, `id${sent.pin}tail`];
		const received: boolean[] = [];
		const logged: { id: unknown; server: unknown }[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message !== "cowork transport rejected") return;
			const headers = (details as { headers?: Record<string, unknown> } | undefined)?.headers ?? {};
			logged.push({ id: headers["request-id"], server: headers.server });
		});
		try {
			await withTls(
				(request, response) => {
					received.push(
						request.headers.authorization === `Bearer ${sent.token}` &&
							request.headers.cookie === `locale=en; session="${sent.cookie}"` &&
							request.headers["x-api-clave"] === sent.clave &&
							request.headers["x-session-pin"] === sent.pin,
					);
					response.writeHead(401, { "request-id": ids[Number(request.url?.slice(1))], server: "envoy" });
					response.end("denied");
				},
				async (port, cert) => {
					for (const index of ids.keys()) {
						const init: RequestInit & { tls: { ca: string; serverName: string } } = {
							method: "POST",
							headers: {
								authorization: `Bearer ${sent.token}`,
								cookie: `locale=en; session="${sent.cookie}"`,
								"x-api-clave": sent.clave,
								"x-session-pin": sent.pin,
								"x-stainless-retry-count": "0",
								"x-app": "cli",
							},
							tls: { ca: cert, serverName: "localhost" },
						};
						const response = await coworkFetch(`https://127.0.0.1:${port}/${index}`, init);
						expect(response.status).toBe(401);
						await response.text();
					}
				},
			);
		} finally {
			spy.mockRestore();
		}
		// Control: every request reached the server with every value, and each rejection was logged once.
		expect({ received: received.length === ids.length && received.every(Boolean), logs: logged.length }).toEqual({
			received: true,
			logs: ids.length,
		});
		return logged;
	}

	it("keeps an ordinary request-id and server name, and redacts a sent token or PIN the server repeats alone", async () => {
		const logged = await loggedRejections();
		expect({ ids: logged.slice(0, 3).map(line => line.id), servers: logged.map(line => line.server) }).toEqual({
			ids: ["req_0_cli_control", "[redacted]", "[redacted]"],
			servers: Array(6).fill("envoy"),
		});
	});

	for (const [kind, index, shown] of [
		["the value of a quoted cookie, repeated without its quotes", 3, "[redacted]"],
		["a key sent under a header whose name says nothing of a key (X-Api-Clave)", 4, "[redacted]"],
		["a seven-digit PIN inside a longer request-id", 5, "id[redacted]tail"],
	] as const) {
		it(`redacts ${kind}, and keeps an ordinary request-id and server name`, async () => {
			const logged = await loggedRejections();
			// Control: the ordinary request-id and every server name are logged as they came.
			expect({ id: logged[index]?.id, control: logged[0]?.id, servers: logged.map(line => line.server) }).toEqual({
				id: shown,
				control: "req_0_cli_control",
				servers: Array(6).fill("envoy"),
			});
		});
	}

	/**
	 * Send `headers` to `target` (a path, a query included) on a server that rejects the request with the request-id
	 * `id(value)`, where `value` is what it received in the header `name`, and its server named `envoy`; give back what
	 * it received, the target it was asked for, and the url (its host shown as `<host>`), request-id and server of the
	 * one rejection logged.
	 */
	async function rejectedAt(
		headers: Record<string, string>,
		name: string,
		target: string,
		id: (value: string) => string,
	) {
		let received: string | undefined;
		let asked: string | undefined;
		const logged: { url: unknown; id: unknown; server: unknown }[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message !== "cowork transport rejected") return;
			const line = (details ?? {}) as { url?: unknown; headers?: Record<string, unknown> };
			const shown = line.headers ?? {};
			logged.push({ url: line.url, id: shown["request-id"], server: shown.server });
		});
		try {
			await withTls(
				(request, response) => {
					received = String(request.headers[name]);
					asked = request.url;
					response.writeHead(401, { "request-id": id(received), server: "envoy" });
					response.end("denied");
				},
				async (port, cert) => {
					const init: RequestInit & { tls: { ca: string; serverName: string } } = {
						method: "POST",
						headers,
						tls: { ca: cert, serverName: "localhost" },
					};
					const response = await coworkFetch(`https://127.0.0.1:${port}${target}`, init);
					expect(response.status).toBe(401);
					await response.text();
				},
			);
		} finally {
			spy.mockRestore();
		}
		expect(logged.length).toBe(1);
		const [line] = logged;
		const url = String(line?.url).replace(/^127\.0\.0\.1:\d+/, "<host>");
		return { received, asked, url, id: line?.id, server: line?.server };
	}

	/** `rejectedAt` the path `/`: what the server received, and the request-id and server logged. */
	async function echoedRejection(headers: Record<string, string>, name: string, id: (value: string) => string) {
		const seen = await rejectedAt(headers, name, "/", id);
		return { received: seen.received, id: seen.id, server: seen.server };
	}

	const credential = "fixture-cowork-private-7812";
	for (const [name, value] of [
		["x-gateway-token", credential],
		["x-stainless-session-token", credential],
		["user-agent", `claude-cli/0.0.0 ${credential}`],
		["x-stainless-helper", credential],
	] as const) {
		it(`redacts a credential a caller sends as ${name} through the Anthropic OAuth headers`, async () => {
			const headers = buildAnthropicHeaders({
				apiKey: "fixture-not-a-live-key",
				isOAuth: true,
				baseUrl: "https://api.anthropic.com",
				modelHeaders: { [name]: value },
			});
			const seen = await echoedRejection(headers, name, sent => `request_${sent}`);
			expect(seen).toEqual({ received: value, id: "request_[redacted]", server: "envoy" });
		});
	}

	it("redacts each part of a caller's User-Agent the server repeats, on the API-key branch too, and a caller's x-stainless- token", async () => {
		const token = `fixture-ua-${crypto.randomUUID()}`;
		const stainless = `fixture-stainless-${crypto.randomUUID()}`;
		const gateway = `fixture-gateway-${crypto.randomUUID()}`;
		const headers = buildAnthropicHeaders({
			apiKey: "fixture-not-a-live-key",
			baseUrl: "https://api.anthropic.com",
			stream: true,
			modelHeaders: {
				"User-Agent": `claude-cli/9.9.9 (${token})`,
				"X-Stainless-Session-Token": stainless,
				"X-Gateway-Token": gateway,
			},
		});
		const seen = {
			// The server repeats the text of the User-Agent's comment alone.
			userAgent: await echoedRejection(
				headers,
				"user-agent",
				sent => `request_${sent.slice(sent.indexOf("(") + 1, -1)}`,
			),
			stainless: await echoedRejection(headers, "x-stainless-session-token", sent => `request_${sent}`),
			// Control: the same kind of value under a name no list holds.
			gateway: await echoedRejection(headers, "x-gateway-token", sent => `request_${sent}`),
		};
		expect(seen).toEqual({
			userAgent: { received: `claude-cli/9.9.9 (${token})`, id: "request_[redacted]", server: "envoy" },
			stainless: { received: stainless, id: "request_[redacted]", server: "envoy" },
			gateway: { received: gateway, id: "request_[redacted]", server: "envoy" },
		});
	});

	it("keeps a User-Agent the product writes itself, Claude Code's or omp's, and redacts one a caller changed", async () => {
		const oauthHeaders = buildAnthropicHeaders({
			apiKey: "fixture-not-a-live-key",
			isOAuth: true,
			baseUrl: "https://api.anthropic.com",
		});
		const seen = {
			claudeCode: await echoedRejection(oauthHeaders, "user-agent", sent => `request ${sent}`),
			omp: await echoedRejection({ "user-agent": USER_AGENT }, "user-agent", sent => `request ${sent}`),
			changed: await echoedRejection(
				{ "user-agent": `${USER_AGENT}-fixture` },
				"user-agent",
				sent => `request ${sent}`,
			),
		};
		expect(seen).toEqual({
			claudeCode: { received: getClaudeCodeUserAgent(), id: `request ${getClaudeCodeUserAgent()}`, server: "envoy" },
			omp: { received: USER_AGENT, id: `request ${USER_AGENT}`, server: "envoy" },
			changed: { received: `${USER_AGENT}-fixture`, id: "request [redacted]", server: "envoy" },
		});
	});

	it("redacts a sent value that begins inside another the server repeats, and keeps the text before it", async () => {
		const key = `s3cret-fixture-${crypto.randomUUID()}`;
		const headers = { "x-api-key": key, "x-flag": "yes" };
		// `id_ye` before the key makes `yes`, the flag, end on the key's first letter.
		const overlapping = await echoedRejection(headers, "x-api-key", sent => `id_ye${sent}`);
		// Control: no sent value ends inside the key.
		const apart = await echoedRejection(headers, "x-api-key", sent => `id_no${sent}`);
		expect({ overlapping: overlapping.id, apart: apart.id }).toEqual({
			overlapping: "id_[redacted]",
			apart: "id_no[redacted]",
		});
	});

	it("redacts two sent keys whole when the end of one is the start of the other", async () => {
		const first = `first-fixture-${crypto.randomUUID()}-SHARED`;
		const second = `SHARED-fixture-${crypto.randomUUID()}`;
		const seen = await echoedRejection(
			{ "x-api-key": first, "x-other-key": second },
			"x-api-key",
			sent => `id_${sent}${second.slice("SHARED".length)}`,
		);
		expect(seen.id).toBe("id_[redacted]");
	});

	it("redacts a key the server names whole when a sent value lies inside it", async () => {
		const seen = await echoedRejection(
			{ "x-flag": "fixture-mid" },
			"x-flag",
			sent => `id sk-ant-${"aB3".repeat(6)}${sent}${"Xy9".repeat(6)}`,
		);
		expect(seen.id).toBe("id [redacted]");
	});

	it("redacts a key-shaped value under a header known to carry no secret, and keeps its ordinary value", async () => {
		const keyShaped = `sk-ant-fixture-${"aB3".repeat(12)}`;
		const shaped = await echoedRejection({ "x-app": keyShaped }, "x-app", sent => `id ${sent}`);
		const ordinary = await echoedRejection({ "x-app": "cli" }, "x-app", sent => `id ${sent}`);
		expect({ shaped, ordinary }).toEqual({
			shaped: { received: keyShaped, id: "id [redacted]", server: "envoy" },
			ordinary: { received: "cli", id: "id cli", server: "envoy" },
		});
	});

	/** An opaque value no key shape matches and no ordinary log word holds (hexadecimal digits after a prefix). */
	const opaqueValue = () => `hyOpaque${crypto.randomUUID().replaceAll("-", "")}`;

	it("keeps Claude Code's User-Agent while its version override is a version, and redacts a credential written there", async () => {
		const opaque = opaqueValue();
		const read = async () => {
			const headers = buildAnthropicHeaders({
				apiKey: "fixture-not-a-live-key",
				isOAuth: true,
				baseUrl: "https://api.anthropic.com",
			});
			return {
				whole: await echoedRejection(headers, "user-agent", sent => `request ${sent}`),
				// The server repeats the version alone.
				alone: await echoedRejection(headers, "user-agent", sent => `request ${sent.split(/[/ ]/)[1]}`),
			};
		};
		const seen: Record<string, unknown> = {};
		await withEnv({ PI_AI_CLAUDE_CODE_VERSION: "2.1.326" }, async () => {
			seen.version = await read();
		});
		await withEnv({ PI_AI_CLAUDE_CODE_VERSION: opaque }, async () => {
			seen.credential = await read();
		});
		const version = "claude-cli/2.1.326 (external, cli)";
		const credential = `claude-cli/${opaque} (external, cli)`;
		expect(seen).toEqual({
			version: {
				whole: { received: version, id: `request ${version}`, server: "envoy" },
				alone: { received: version, id: "request 2.1.326", server: "envoy" },
			},
			credential: {
				whole: { received: credential, id: "request [redacted]", server: "envoy" },
				alone: { received: credential, id: "request [redacted]", server: "envoy" },
			},
		});
	});

	it("redacts the name or the opaque version of a caller's User-Agent product the server repeats alone, and keeps a version", async () => {
		const opaque = opaqueValue();
		const caller = { "user-agent": `hy-client/${opaque}` };
		const seen = {
			version: await echoedRejection(caller, "user-agent", sent => `request ${sent.split("/")[1]}`),
			name: await echoedRejection(caller, "user-agent", sent => `request ${sent.split("/")[0]} denied`),
			// Control: a version is no secret, and is logged as it came.
			number: await echoedRejection({ "user-agent": "hy-client/9.9.9" }, "user-agent", sent => {
				return `request ${sent.split("/")[1]}`;
			}),
		};
		expect(seen).toEqual({
			version: { received: `hy-client/${opaque}`, id: "request [redacted]", server: "envoy" },
			name: { received: `hy-client/${opaque}`, id: "request [redacted] denied", server: "envoy" },
			number: { received: "hy-client/9.9.9", id: "request 9.9.9", server: "envoy" },
		});
	});

	it("logs a path's endpoint and no segment a caller wrote before it, a path it did not build as its host alone, and never the query", async () => {
		const pathOnly = `hy-gateway-${crypto.randomUUID()}`;
		const shared = opaqueValue();
		const shaped = `sk-ant-${"hy".repeat(20)}`;
		const other = { "x-api-key": `hy-other-${crypto.randomUUID()}` };
		const ordinary = () => "req_ordinary";
		const seen = {
			// A gateway's key in the base path alone: the request's header carries a different key.
			pathOnly: await rejectedAt(other, "x-api-key", `/${pathOnly}/v1/messages`, ordinary),
			// The same value sent under a header too, after an ordinary segment.
			alsoSent: await rejectedAt({ "x-api-key": shared }, "x-api-key", `/gateway/${shared}/v1/messages`, ordinary),
			// A key-shaped value in the base path alone.
			shaped: await rejectedAt(other, "x-api-key", `/${shaped}/v1/messages`, ordinary),
			// A path the provider does not build (the key between the endpoint's segments): the host alone.
			unbuilt: await rejectedAt(other, "x-api-key", `/v1/${pathOnly}/messages`, ordinary),
			// Control: the endpoint itself is logged as it is; a query, here one that names the key, never is.
			endpoint: await rejectedAt({ "x-api-key": shared }, "x-api-key", `/v1/messages?capture=${shared}`, ordinary),
		};
		// The same target on a line that bypasses the transport (plain http, to a port that refuses).
		const bypassed: unknown[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message === "cowork transport bypassed") bypassed.push((details as { url?: unknown } | undefined)?.url);
		});
		try {
			await coworkFetch(`http://127.0.0.1:1/${pathOnly}/v1/messages`, { method: "POST", headers: other }).catch(
				() => undefined,
			);
		} finally {
			spy.mockRestore();
		}
		const shown = Object.fromEntries(
			Object.entries(seen).map(([arm, logged]) => [arm, { asked: logged.asked, url: logged.url, id: logged.id }]),
		);
		expect({ shown, bypassed }).toEqual({
			shown: {
				pathOnly: { asked: `/${pathOnly}/v1/messages`, url: "<host>/[redacted]/v1/messages", id: "req_ordinary" },
				alsoSent: {
					asked: `/gateway/${shared}/v1/messages`,
					url: "<host>/[redacted]/[redacted]/v1/messages",
					id: "req_ordinary",
				},
				shaped: { asked: `/${shaped}/v1/messages`, url: "<host>/[redacted]/v1/messages", id: "req_ordinary" },
				unbuilt: { asked: `/v1/${pathOnly}/messages`, url: "<host>", id: "req_ordinary" },
				endpoint: { asked: `/v1/messages?capture=${shared}`, url: "<host>/v1/messages", id: "req_ordinary" },
			},
			bypassed: ["127.0.0.1:1/[redacted]/v1/messages"],
		});
	});

	it("redacts a gateway key sent in the path alone that the server repeats, and logs an ordinary request-id as it came", async () => {
		const pathKey = `hy-path-${crypto.randomUUID()}`;
		const headers = { "x-api-key": `hy-other-${crypto.randomUUID()}` };
		const target = `/${pathKey}/v1/messages`;
		const echoed = await rejectedAt(headers, "x-api-key", target, () => `echo ${pathKey}`);
		// Control: the same request, answered with an ordinary request-id.
		const ordinary = await rejectedAt(headers, "x-api-key", target, () => "req_ordinary");
		expect({
			echoed: { asked: echoed.asked, url: echoed.url, id: echoed.id, server: echoed.server },
			ordinary: { id: ordinary.id, server: ordinary.server },
		}).toEqual({
			echoed: { asked: target, url: "<host>/[redacted]/v1/messages", id: "echo [redacted]", server: "envoy" },
			ordinary: { id: "req_ordinary", server: "envoy" },
		});
	});

	it("redacts a sent value the server decoded and repeated alone, its decoded blanks stripped by the HTTP parser (control: an ordinary request-id so stripped)", async () => {
		const value = `hy-blank-${crypto.randomUUID()}`;
		// What the server writes: the value it received with each `+` a space, percent-decoded twice; HTTP strips the
		// blanks at each end of the header value.
		const decoded = (received: string) => decodeURIComponent(decodeURIComponent(received.replaceAll("+", " ")));
		const seen: Record<string, unknown> = {};
		for (const sent of [`%20${value}%20`, `+${value}+`, `%2520${value}%2520`, `%09${value}%20`]) {
			const logged = await echoedRejection({ "x-api-key": sent }, "x-api-key", decoded);
			seen[sent] = { received: logged.received === sent, id: logged.id, server: logged.server };
		}
		const control = await echoedRejection({ "x-api-key": `%20${value}%20` }, "x-api-key", () => " req_ordinary ");
		expect({ seen, control: { id: control.id, server: control.server } }).toEqual({
			seen: Object.fromEntries(
				Object.keys(seen).map(sent => [sent, { received: true, id: "[redacted]", server: "envoy" }]),
			),
			control: { id: "req_ordinary", server: "envoy" },
		});
	});

	it("redacts a sent value the proxy host of a bypassed request carries, and logs another proxy host as it came", async () => {
		const key = `hy-proxy-${crypto.randomUUID()}`;
		const proxies: unknown[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message === "cowork transport bypassed") proxies.push((details as { proxy?: unknown } | undefined)?.proxy);
		});
		try {
			// Control: a proxy host that carries nothing the request sent.
			for (const proxy of [`http://${key}.invalid:3128`, "http://proxy.invalid:3128"]) {
				const init: RequestInit & { proxy: string } = {
					method: "POST",
					headers: { "x-api-key": key },
					proxy,
					// Nothing is sent: the line is logged before the bypass fetch, which the aborted signal ends.
					signal: AbortSignal.abort(),
				};
				await coworkFetch("https://127.0.0.1:1/v1/messages", init).catch(() => undefined);
			}
		} finally {
			spy.mockRestore();
		}
		expect(proxies).toEqual(["[redacted].invalid:3128", "proxy.invalid:3128"]);
	});

	it("redacts a gateway key of the base path that the destination host carries too, and logs another host as it came", async () => {
		const key = `hy-host-${crypto.randomUUID()}`;
		const headers = { "x-api-key": `hy-other-${crypto.randomUUID()}` };
		const urls: unknown[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message === "cowork transport bypassed") urls.push((details as { url?: unknown } | undefined)?.url);
		});
		try {
			// A proxied request and a plain-http one; the last is the control, a host that carries nothing the request sent.
			for (const [target, proxy] of [
				[`https://${key}.invalid/${key}/v1/messages`, "http://proxy.invalid:3128"],
				[`http://${key}.invalid/${key}/v1/messages`, undefined],
				[`https://gateway.invalid/${key}/v1/messages`, "http://proxy.invalid:3128"],
			] as const) {
				const init: RequestInit & { proxy?: string } = {
					method: "POST",
					headers,
					...(proxy && { proxy }),
					// Nothing is sent: the line is logged before the bypass fetch, which the aborted signal ends.
					signal: AbortSignal.abort(),
				};
				await coworkFetch(target, init).catch(() => undefined);
			}
		} finally {
			spy.mockRestore();
		}
		expect(urls).toEqual([
			"[redacted].invalid/[redacted]/v1/messages",
			"[redacted].invalid/[redacted]/v1/messages",
			"gateway.invalid/[redacted]/v1/messages",
		]);
	});

	it("logs an opaque value under a telemetry header's name as it came (the stated limit), and redacts it under a name no list holds", async () => {
		const unregistered = opaqueValue();
		const seen = {
			// The stated limit (PUBLIC_HEADERS in cowork-fetch.ts): a caller's opaque value under a telemetry name.
			unregistered: await echoedRejection({ "x-stainless-lang": unregistered }, "x-stainless-lang", sent => sent),
			// The same value under a name no list holds.
			custom: await echoedRejection({ "x-hy-token": unregistered }, "x-hy-token", sent => sent),
		};
		expect(seen).toEqual({
			unregistered: { received: unregistered, id: unregistered, server: "envoy" },
			custom: { received: unregistered, id: "[redacted]", server: "envoy" },
		});
	});

	it("redacts a sent credential a server repeats percent-encoded in any letter case or form-encoded, and one the path holds so", async () => {
		const spaced = `hy key=${opaqueValue()}`;
		const slashed = `hy/key/${opaqueValue()}`;
		/** `text` with every character a percent escape, the hex digits of each in alternating letter case. */
		const everyEscaped = (text: string) =>
			[...text]
				.map((char, index) => {
					const hex = char.charCodeAt(0).toString(16).padStart(2, "0");
					return `%${index % 2 === 0 ? hex.toLowerCase() : hex.toUpperCase()}`;
				})
				.join("");
		const lowerHex = (text: string) => encodeURIComponent(text).replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());
		/** What the server echoes in its request-id, for the value each arm's header sent. */
		const echoes: Record<string, [sent: string, echoed: string]> = {
			upper: [slashed, encodeURIComponent(slashed)],
			lower: [slashed, lowerHex(slashed)],
			every: [slashed, everyEscaped(slashed)],
			// As the URL parser writes a path: the space as %20, the "=" kept.
			parsed: [spaced, spaced.replace(" ", "%20")],
			// As a form encoder writes it: the space as "+".
			form: [spaced, spaced.replace(" ", "+")],
			// A key no header sent, its dashes escaped.
			keyShape: [slashed, `sk%2dant%2d${"aB3".repeat(12)}`],
			// Control: an ordinary request-id, escapes in it, is logged as it came.
			ordinary: [slashed, "ordinary%2fid+%20"],
		};
		const ids: Record<string, unknown> = {};
		for (const [arm, [sent, echoed]] of Object.entries(echoes)) {
			ids[arm] = (
				await rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => `req ${echoed} end`)
			).id;
		}
		// The key in the base path, as the URL parser writes it and in lower-case hex.
		const paths = {
			parsed: await rejectedAt({ "x-api-key": spaced }, "x-api-key", `/${spaced}/v1/messages`, () => "req_ordinary"),
			lowerHex: await rejectedAt(
				{ "x-api-key": slashed },
				"x-api-key",
				`/${lowerHex(slashed)}/v1/messages`,
				() => "req_ordinary",
			),
		};
		const redacted = "req [redacted] end";
		expect({
			ids,
			paths: { parsed: paths.parsed.url, lowerHex: paths.lowerHex.url },
			asked: [paths.parsed.asked, paths.lowerHex.asked],
		}).toEqual({
			ids: {
				upper: redacted,
				lower: redacted,
				every: redacted,
				parsed: redacted,
				form: redacted,
				keyShape: redacted,
				ordinary: "req ordinary%2fid+%20 end",
			},
			paths: { parsed: "<host>/[redacted]/v1/messages", lowerHex: "<host>/[redacted]/v1/messages" },
			asked: [`/${spaced.replace(" ", "%20")}/v1/messages`, `/${lowerHex(slashed)}/v1/messages`],
		});
	});

	it("redacts a sent credential a server repeats percent-encoded twice, 4 times over, or twice after a form encoder (control: encoded once)", async () => {
		const sent = `hy key/${opaqueValue()}+=`;
		const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase());
		/** What the server echoes in its request-id, for the value the header sent. */
		const echoes = {
			// Control: encoded once, which one decode reads.
			once: encodedTimes(sent, 1),
			twice: encodedTimes(sent, 2),
			fourTimes: encodedTimes(sent, 4),
			// Form-encoded (the space as "+"), then percent-encoded with lower-case hex digits.
			formTwice: lowerHex(encodeURIComponent(new URLSearchParams({ v: sent }).toString().slice(2))),
		};
		const ids: Record<string, unknown> = {};
		for (const [arm, echoed] of Object.entries(echoes)) {
			const seen = await rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => `req ${echoed} end`);
			ids[arm] = seen.id;
		}
		expect(ids).toEqual({
			once: "req [redacted] end",
			twice: "req [redacted] end",
			fourTimes: "req [redacted] end",
			formTwice: "req [redacted] end",
		});
	});

	it("redacts a sent credential a server repeats percent-encoded 5 or 9 times over: it decodes until no escape is left (control: an ordinary request-id with an escape)", async () => {
		const sent = `hy key/${opaqueValue()}+=`;
		const echoes = {
			fiveTimes: `req ${encodedTimes(sent, 5)} end`,
			nineTimes: `req ${encodedTimes(sent, 9)} end`,
			ordinary: "req%2Fordinary",
		};
		const ids: Record<string, unknown> = {};
		const received: unknown[] = [];
		for (const [arm, echoed] of Object.entries(echoes)) {
			const seen = await rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => echoed);
			ids[arm] = seen.id;
			received.push(seen.received);
		}
		expect({ ids, received }).toEqual({
			ids: { fiveTimes: "req [redacted] end", nineTimes: "req [redacted] end", ordinary: "req%2Fordinary" },
			received: [sent, sent, sent],
		});
	});

	it("redacts a sent credential a server repeats as a form value that wraps part-percent-encoded text, where a + stands for a space in one layer and for itself in another (control: an ordinary request-id)", async () => {
		const sent = `cowork alpha+${opaqueValue()}/end`;
		// The inner text keeps its space and its "+" and escapes the slash; a form encoder then writes the space as "+"
		// and the "+" as %2B.
		const mixed = new URLSearchParams({ v: sent.replace("/", "%2F") }).toString().slice(2);
		const echoes = {
			mixed: `req ${mixed} end`,
			mixedTwice: `req ${encodeURIComponent(mixed)} end`,
			ordinary: "req+ordinary%2Bid%2Fend",
		};
		const ids: Record<string, unknown> = {};
		const received: unknown[] = [];
		for (const [arm, echoed] of Object.entries(echoes)) {
			const seen = await rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => echoed);
			ids[arm] = seen.id;
			received.push(seen.received);
		}
		expect({
			// The instrument: the echo reads, form-decoded and then percent-decoded, as the value sent.
			decodes: decodeURIComponent(new URLSearchParams(`v=${mixed}`).get("v") ?? "") === sent,
			ids,
			received,
		}).toEqual({
			decodes: true,
			ids: { mixed: "req [redacted] end", mixedTwice: "req [redacted] end", ordinary: "req+ordinary%2Bid%2Fend" },
			received: [sent, sent, sent],
		});
	});

	it("redacts a sent credential that holds a percent escape of its own, repeated as a URL parser writes it or with one character encoded twice (control: the same without its own escape, and an ordinary request-id)", async () => {
		const own = `hy%2Fown{${opaqueValue()}}`;
		const uneven = `hy-tag%2F-tail/${opaqueValue()}`;
		const plain = `hy/plain{${opaqueValue()}}`;
		/** `value` as the URL parser writes it in a path: its own escape kept, each brace escaped. */
		const inPath = (value: string) => new URL(`https://h.example/${value}`).pathname.slice(1);
		/** What the server echoes in its request-id, for the value each arm's header sent. */
		const echoes: Record<string, [sent: string, echoed: string]> = {
			ownPath: [own, inPath(own)],
			// Its own escape as it came, and the slash encoded twice.
			uneven: [uneven, uneven.replace("/", encodedTimes("/", 2))],
			// Control: the same without an escape of its own.
			plainPath: [plain, inPath(plain)],
			// Control: an ordinary request-id with escapes, while the credential with its own escape is sent.
			ordinary: [own, "ordinary%2Fid%257B"],
		};
		const ids: Record<string, unknown> = {};
		const received: unknown[] = [];
		for (const [arm, [sent, echoed]] of Object.entries(echoes)) {
			const seen = await rejectedAt({ "x-api-key": sent }, "x-api-key", "/v1/messages", () => `req ${echoed} end`);
			ids[arm] = seen.id;
			received.push(seen.received);
		}
		expect({
			// The instrument: no echo is the value as it was sent.
			changed: [echoes.ownPath, echoes.uneven, echoes.plainPath].map(([sent, echoed]) => sent !== echoed),
			ids,
			received,
		}).toEqual({
			changed: [true, true, true],
			ids: {
				ownPath: "req [redacted] end",
				uneven: "req [redacted] end",
				plainPath: "req [redacted] end",
				ordinary: "req ordinary%2Fid%257B end",
			},
			received: [own, uneven, plain, own],
		});
	});
});

describe("a sent value written at depths of its own, or decoded, in the Cowork log", () => {
	/** A seeded stream of numbers in [0, 1): a row draws the same cases on each run. */
	function seeded(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	/** `c`'s UTF-8 bytes as escapes, each hex digit in a letter case drawn at random. */
	function escaped(c: string, draw: () => number): string {
		return [...Buffer.from(c, "utf8")]
			.map(byte => {
				const hex = byte.toString(16).padStart(2, "0");
				return `%${[...hex].map(digit => (draw() < 0.5 ? digit.toUpperCase() : digit.toLowerCase())).join("")}`;
			})
			.join("");
	}

	/**
	 * `value` written by `depth` layers, each of which writes each character of what the layer before wrote as itself,
	 * percent-encoded (`encodeShare` of them), or a space as `+`. Whether each layer reads back as the one before is kept.
	 */
	function perCharacter(value: string, depth: number, draw: () => number, encodeShare: number) {
		let current = value;
		let readsBack = true;
		const changedPerLayer: number[] = [];
		for (let layer = 0; layer < depth; layer++) {
			const pairs: [string, string][] = [];
			for (const c of current) {
				const r = draw();
				if (c === " " && r < 0.25) pairs.push([c, "+"]);
				else if (r < encodeShare) pairs.push([c, escaped(c, draw)]);
				else pairs.push([c, c]);
			}
			readsBack &&= pairs.map(([read]) => read).join("") === current;
			changedPerLayer.push(pairs.filter(([read, wrote]) => read !== wrote).length);
			current = pairs.map(([, wrote]) => wrote).join("");
		}
		return { encoded: current, readsBack, layers: changedPerLayer.length };
	}

	/** `count` cases of `value`, each written by 1 to `maxDepth` layers. */
	function drawCases(value: string, count: number, maxDepth: number, seed: number) {
		const draw = seeded(seed);
		return Array.from({ length: count }, () =>
			perCharacter(value, 1 + Math.floor(draw() * maxDepth), draw, 0.2 + draw() * 0.4),
		);
	}

	/** The request-id each rejection cowork-fetch logs, for requests that send `sent` and get `echoes` back. */
	async function rejectedRequestIds(sent: string, echoes: readonly string[]) {
		const logged: unknown[] = [];
		const received: string[] = [];
		const spy = spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message !== "cowork transport rejected") return;
			logged.push(((details ?? {}) as { headers?: Record<string, unknown> }).headers?.["request-id"]);
		});
		try {
			await withTls(
				(request, response) => {
					received.push(String(request.headers["x-api-key"]));
					const index = Number((request.url ?? "/0").slice(1));
					response.writeHead(401, { "request-id": echoes[index] ?? "none" });
					response.end("denied");
				},
				async (port, cert) => {
					for (const index of echoes.keys()) {
						const response = await cowork(port, cert, `/${index}`, sent);
						await response.text();
					}
				},
			);
		} finally {
			spy.mockRestore();
		}
		return { logged, received };
	}

	// ASCII only: a header value carries no other character.
	const coworkSecret = "cw%2Fdepth key+x/y=z%7Eq5";
	const coworkOrdinary = "ord%2Finary id+x/y=w%7E";

	it("redacts in the Cowork log a sent value written one character at a time at a depth of its own (1 to 5 layers, 40 cases)", async () => {
		const drawn = drawCases(coworkSecret, 40, 5, 909);
		const { logged, received } = await rejectedRequestIds(
			coworkSecret,
			drawn.map(item => `req ${item.encoded} end`),
		);
		expect({
			readsBack: drawn.every(item => item.readsBack),
			received: received.length === 40 && received.every(value => value === coworkSecret),
			logged: logged.length,
			leaks: drawn.filter((_, index) => logged[index] !== "req [redacted] end").map(item => item.encoded),
		}).toEqual({ readsBack: true, received: true, logged: 40, leaks: [] });
	}, 90_000);

	it("logs ordinary request-ids written the same way as they came in the Cowork log (control, 20 cases)", async () => {
		const drawn = drawCases(coworkOrdinary, 20, 5, 31);
		const echoes = drawn.map(item => `req ${item.encoded} end`);
		expect((await rejectedRequestIds(coworkSecret, echoes)).logged).toEqual(echoes);
	}, 90_000);

	it("redacts in the Cowork log a sent value the server decoded (its own escape as the byte it writes), and one whose UTF-8 bytes are encoded at depths of their own; logs an ordinary request-id as it came (control)", async () => {
		const own = "cw%2Fdecoded{4d2e91b0}";
		const decoded = await rejectedRequestIds(own, [`req ${decodeURIComponent(own)} end`, "ordinary+id%25x"]);
		const latin = "cw%2Fheader é+mark";
		const deep = await rejectedRequestIds(latin, ["before cw%2Fheader+%C3%25A9%252Bmark after", latin]);
		// The instrument: the server got the value's UTF-8 bytes, whether it reads them as UTF-8 or as Latin-1 (é as Ã©).
		const utf8 = Buffer.from(latin);
		const received = deep.received.map(
			value => utf8.equals(Buffer.from(value, "utf8")) || utf8.equals(Buffer.from(value, "latin1")),
		);
		expect({ decoded: decoded.logged, deep: deep.logged, received }).toEqual({
			decoded: ["req [redacted] end", "ordinary+id%25x"],
			deep: ["before [redacted] after", "[redacted]"],
			received: [true, true],
		});
	}, 60_000);
});
