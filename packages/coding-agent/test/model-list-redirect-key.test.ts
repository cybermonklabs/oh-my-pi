// A model list at its vendor's own address that is redirected to another origin carries none of the
// request's headers there: Bun's own fetch drops only `authorization` at another origin and forwards
// the Anthropic key header (`x-api-key`). A 301, 302 or 303 of a POST goes on as a GET without its
// body, as in Bun's own fetch, and a 307 or 308 of a request with a body to another origin ends the
// list, so the key in Devin's list body stays behind too. A list at a redirected endpoint (a
// configured gateway) is covered in endpoint-list-headers.test.ts. Two real local servers on
// different ports, through Bun's own fetch; the first answers for the vendor's address.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const KEY_FIELD = "api" + "Key";
const KEY = "sk-ant-api03-redirect-boundary";
const DEVIN_KEY = "sk-ws-redirect-boundary";
const LIST = { data: [{ id: "claude-redirect-boundary", type: "model" }], has_more: false };
const VENDOR_HOST = "api.anthropic.com";

interface Arrival {
	path: string;
	method: string;
	apiKey: string | null;
	/** Whether the body holds the Devin key. */
	bodyKey: boolean;
}

interface ListServer {
	origin: string;
	arrivals: Arrival[];
}

let dir: string;
let auth: AuthStorage;
const servers: Bun.Server<undefined>[] = [];

beforeEach(async () => {
	dir = path.join(os.tmpdir(), `model-list-redirect-key-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	auth = await AuthStorage.create(":memory:");
});

afterEach(async () => {
	for (const server of servers.splice(0)) await server.stop(true);
	auth.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

/** A server on its own loopback port that records each request and answers with `answer`. */
function listServer(answer: (url: URL) => Response): ListServer {
	const arrivals: Arrival[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const body = await request.text();
			arrivals.push({
				path: url.pathname,
				method: request.method,
				apiKey: request.headers.get("x-api-key"),
				bodyKey: body.includes(DEVIN_KEY),
			});
			return answer(url);
		},
	});
	servers.push(server);
	return { origin: server.url.origin, arrivals };
}

/**
 * Bun's own fetch for the local servers, with a request to the Anthropic vendor's address sent to
 * `vendor` when one is given; a redirect it follows itself goes where the location says. The shared
 * catalog and every other host get a 404.
 */
function loopbackFetch(vendor?: ListServer): FetchImpl {
	return Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (vendor && url.hostname === VENDOR_HOST) {
				return fetch(`${vendor.origin}${url.pathname}${url.search}`, init);
			}
			if (url.hostname !== "127.0.0.1") return new Response("not found", { status: 404 });
			return fetch(input, init);
		},
		{ preconnect: fetch.preconnect },
	);
}

/** Lists `provider`'s models, with `entry` as its models.yml entry, through `fetchImpl`. */
async function listProvider(provider: string, entry: Record<string, string>, fetchImpl: FetchImpl): Promise<void> {
	const modelsPath = path.join(dir, "models.yml");
	fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: entry } }));
	const registry = new ModelRegistry(auth, modelsPath, {
		fetch: fetchImpl,
		cacheDbPath: path.join(dir, "models.db"),
	});
	await registry.refreshProvider(provider, "online");
}

/** Lists the Anthropic models at the vendor's own address, with no `baseUrl` configured. */
function listAnthropicAtVendor(vendor: ListServer): Promise<void> {
	return listProvider("anthropic", { [KEY_FIELD]: KEY }, loopbackFetch(vendor));
}

test.each([301, 302, 303, 307, 308])(
	"a %d redirect of the Anthropic model list at its vendor's address to another origin leaves its key header behind",
	async status => {
		const second = listServer(url =>
			url.pathname === "/v1/models" ? Response.json(LIST) : new Response("not found", { status: 404 }),
		);
		const vendor = listServer(
			url => new Response(null, { status, headers: { location: `${second.origin}${url.pathname}${url.search}` } }),
		);
		await listAnthropicAtVendor(vendor);
		// Controls: the list asked the vendor's address with the key, and the redirect reached the second.
		expect(vendor.arrivals.length).toBeGreaterThan(0);
		expect(vendor.arrivals[0]?.path).toBe("/v1/models");
		expect(vendor.arrivals[0]?.apiKey).toBe(KEY);
		expect(second.arrivals.length).toBeGreaterThan(0);
		expect(second.arrivals.map(arrival => arrival.apiKey)).toEqual(second.arrivals.map(() => null));
	},
);

test("a redirect of the Anthropic model list within its vendor's origin keeps the key header", async () => {
	const vendor = listServer(url =>
		url.pathname === "/moved/v1/models"
			? Response.json(LIST)
			: new Response(null, { status: 307, headers: { location: `/moved${url.pathname}${url.search}` } }),
	);
	await listAnthropicAtVendor(vendor);
	const moved = vendor.arrivals.filter(arrival => arrival.path === "/moved/v1/models");
	expect(vendor.arrivals[0]?.apiKey).toBe(KEY);
	expect(moved.length).toBeGreaterThan(0);
	expect(moved.map(arrival => arrival.apiKey)).toEqual(moved.map(() => KEY));
});

test("a redirect back to the first origin after another origin carries no key header", async () => {
	// Listed at a configured endpoint: at the vendor's address, the hop back would go to the vendor's
	// real host. The second server sends the list back to the first, whose origin is known once it
	// listens.
	const firstOrigin = { value: "" };
	const second = listServer(
		url => new Response(null, { status: 307, headers: { location: `${firstOrigin.value}/back${url.pathname}` } }),
	);
	const first = listServer(url =>
		url.pathname === "/back/v1/models"
			? Response.json(LIST)
			: new Response(null, { status: 307, headers: { location: `${second.origin}${url.pathname}${url.search}` } }),
	);
	firstOrigin.value = first.origin;
	await listProvider("anthropic", { baseUrl: `${first.origin}/v1`, [KEY_FIELD]: KEY }, loopbackFetch());
	const back = first.arrivals.filter(arrival => arrival.path === "/back/v1/models");
	// Control: the first request carried the key.
	expect(first.arrivals[0]?.apiKey).toBe(KEY);
	expect(second.arrivals.length).toBeGreaterThan(0);
	expect(second.arrivals.map(arrival => arrival.apiKey)).toEqual(second.arrivals.map(() => null));
	expect(back.length).toBeGreaterThan(0);
	expect(back.map(arrival => arrival.apiKey)).toEqual(back.map(() => null));
});

/** Lists the Devin models at `baseUrl`, whose list POSTs its key in the body. */
function listDevin(baseUrl: string): Promise<void> {
	return listProvider("devin", { baseUrl, [KEY_FIELD]: DEVIN_KEY }, loopbackFetch());
}

test.each([301, 302, 303])(
	"a %d redirect of the Devin model list to another origin goes on as a GET without the key in its body",
	async status => {
		const second = listServer(() => new Response("not found", { status: 404 }));
		const first = listServer(
			url => new Response(null, { status, headers: { location: `${second.origin}${url.pathname}${url.search}` } }),
		);
		await listDevin(first.origin);
		// Controls: the list POSTed the key to the first origin, and the redirect reached the second.
		expect(first.arrivals[0]?.method).toBe("POST");
		expect(first.arrivals[0]?.bodyKey).toBe(true);
		expect(second.arrivals.length).toBeGreaterThan(0);
		expect(second.arrivals.map(({ method, bodyKey }) => ({ method, bodyKey }))).toEqual(
			second.arrivals.map(() => ({ method: "GET", bodyKey: false })),
		);
	},
);

test.each([307, 308])(
	"a %d redirect of the Devin model list to another origin is not followed, so its body never goes there",
	async status => {
		const second = listServer(() => new Response("not found", { status: 404 }));
		const first = listServer(
			url => new Response(null, { status, headers: { location: `${second.origin}${url.pathname}${url.search}` } }),
		);
		await listDevin(first.origin);
		// Control: the list POSTed the key to the first origin, which redirected it.
		expect(first.arrivals[0]?.method).toBe("POST");
		expect(first.arrivals[0]?.bodyKey).toBe(true);
		expect(second.arrivals).toEqual([]);
	},
);

test("a 307 redirect of the Devin model list within its origin goes on as a POST with its body", async () => {
	const only = listServer(url =>
		url.pathname.startsWith("/moved/")
			? new Response("not found", { status: 404 })
			: new Response(null, { status: 307, headers: { location: `/moved${url.pathname}${url.search}` } }),
	);
	await listDevin(only.origin);
	const moved = only.arrivals.filter(arrival => arrival.path.startsWith("/moved/"));
	expect(only.arrivals[0]?.bodyKey).toBe(true);
	expect(moved.length).toBeGreaterThan(0);
	expect(moved.map(({ method, bodyKey }) => ({ method, bodyKey }))).toEqual(
		moved.map(() => ({ method: "POST", bodyKey: true })),
	);
});
