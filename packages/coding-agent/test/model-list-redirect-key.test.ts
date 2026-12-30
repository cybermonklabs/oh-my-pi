// A model list redirected to another origin carries none of the request's headers there: Bun's own
// fetch drops only `authorization` at another origin and forwards the Anthropic key header
// (`x-api-key`). A 301, 302 or 303 of a POST goes on as a GET without its body, as in Bun's own
// fetch, so the key in Devin's list body stays behind too. Two real local servers on different
// ports, through Bun's own fetch.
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

/** Bun's own fetch for the local servers; the shared catalog and every other host get a 404. */
const loopbackFetch: FetchImpl = Object.assign(
	async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname !== "127.0.0.1") return new Response("not found", { status: 404 });
		return fetch(input, init);
	},
	{ preconnect: fetch.preconnect },
);

async function listProvider(provider: string, baseUrl: string, key: string): Promise<void> {
	const modelsPath = path.join(dir, "models.yml");
	fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl, [KEY_FIELD]: key } } }));
	const registry = new ModelRegistry(auth, modelsPath, {
		fetch: loopbackFetch,
		cacheDbPath: path.join(dir, "models.db"),
	});
	await registry.refreshProvider(provider, "online");
}

function listAnthropic(baseUrl: string): Promise<void> {
	return listProvider("anthropic", baseUrl, KEY);
}

test.each([301, 302, 303, 307, 308])(
	"a %d redirect of the Anthropic model list to another origin leaves its key header behind",
	async status => {
		const second = listServer(url =>
			url.pathname === "/v1/models" ? Response.json(LIST) : new Response("not found", { status: 404 }),
		);
		const first = listServer(
			url => new Response(null, { status, headers: { location: `${second.origin}${url.pathname}${url.search}` } }),
		);
		await listAnthropic(`${first.origin}/v1`);
		// Controls: the list asked the first origin with the key, and the redirect reached the second.
		expect(first.arrivals.length).toBeGreaterThan(0);
		expect(first.arrivals[0]?.path).toBe("/v1/models");
		expect(first.arrivals[0]?.apiKey).toBe(KEY);
		expect(second.arrivals.length).toBeGreaterThan(0);
		expect(second.arrivals.map(arrival => arrival.apiKey)).toEqual(second.arrivals.map(() => null));
	},
);

test("a redirect of the Anthropic model list within its own origin keeps the key header", async () => {
	const only = listServer(url =>
		url.pathname === "/moved/v1/models"
			? Response.json(LIST)
			: new Response(null, { status: 307, headers: { location: `/moved${url.pathname}${url.search}` } }),
	);
	await listAnthropic(`${only.origin}/v1`);
	const moved = only.arrivals.filter(arrival => arrival.path === "/moved/v1/models");
	expect(only.arrivals[0]?.apiKey).toBe(KEY);
	expect(moved.length).toBeGreaterThan(0);
	expect(moved.map(arrival => arrival.apiKey)).toEqual(moved.map(() => KEY));
});

test("a redirect back to the first origin after another origin carries no key header", async () => {
	// The second server sends the list back to the first, whose origin is known once it listens.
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
	await listAnthropic(`${first.origin}/v1`);
	const back = first.arrivals.filter(arrival => arrival.path === "/back/v1/models");
	// Control: the first request carried the key.
	expect(first.arrivals[0]?.apiKey).toBe(KEY);
	expect(second.arrivals.length).toBeGreaterThan(0);
	expect(second.arrivals.map(arrival => arrival.apiKey)).toEqual(second.arrivals.map(() => null));
	expect(back.length).toBeGreaterThan(0);
	expect(back.map(arrival => arrival.apiKey)).toEqual(back.map(() => null));
});

test.each([301, 302, 303])(
	"a %d redirect of the Devin model list to another origin goes on as a GET without the key in its body",
	async status => {
		const second = listServer(() => new Response("not found", { status: 404 }));
		const first = listServer(
			url => new Response(null, { status, headers: { location: `${second.origin}${url.pathname}${url.search}` } }),
		);
		await listProvider("devin", first.origin, DEVIN_KEY);
		// Controls: the list POSTed the key to the first origin, and the redirect reached the second.
		expect(first.arrivals[0]?.method).toBe("POST");
		expect(first.arrivals[0]?.bodyKey).toBe(true);
		expect(second.arrivals.length).toBeGreaterThan(0);
		expect(second.arrivals.map(({ method, bodyKey }) => ({ method, bodyKey }))).toEqual(
			second.arrivals.map(() => ({ method: "GET", bodyKey: false })),
		);
	},
);
