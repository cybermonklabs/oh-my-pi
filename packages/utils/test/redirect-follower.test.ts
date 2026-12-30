/**
 * The shared redirect follower (`followingRedirects`, `sendFollowingRedirects`, `isCrossOriginRedirect`). Native fetch
 * follows an HTTP 307 or 308 inside one call and sends the POST again past every check of the step that called it, so
 * each model send step follows redirects through `followingRedirects`: each hop is a call of the step of its own. Every
 * row runs against real loopback servers: origin A on 127.0.0.1 and origin B on 127.0.0.2.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { followingRedirects, isCrossOriginRedirect, sendFollowingRedirects } from "@oh-my-pi/pi-utils/fetch-retry";
import type { FetchImpl } from "@oh-my-pi/pi-utils/tls-fetch";

/** Await a rejection and return what it rejected with, as it is. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("Expected the request to reject, and it resolved");
		},
		(error: unknown) => error,
	);
}

/** A refusal a model-call guard holds (`markHeldModelCall` sets this field). */
function heldRefusal(): Error {
	return Object.assign(new Error("Cost cap reached (redirect follower test)."), { heldByModelCallGuard: true });
}

type Origin = "A" | "B";

/** A request one of the loopback origins received. */
interface WireRequest {
	origin: Origin;
	path: string;
	method: string;
	body: string;
	authorization: string | null;
	cookie: string | null;
	proxyAuthorization: string | null;
	contentType: string | null;
	contentLanguage: string | null;
	contentLength: string | null;
	keep: string | null;
}

const servers: Bun.Server<undefined>[] = [];

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

/**
 * Two loopback origins: A on 127.0.0.1 and B on 127.0.0.2. Each request is recorded on `wire`, and `answer` gives the
 * response for its origin and path; it gets both origins' URLs, so a redirect can point at the other one.
 */
function twoOrigins(answer: (origin: Origin, path: string, urls: { a: URL; b: URL }) => Response) {
	const wire: WireRequest[] = [];
	const serve = (origin: Origin, hostname: string, urls: () => { a: URL; b: URL }) =>
		Bun.serve({
			hostname,
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				const headers = request.headers;
				wire.push({
					origin,
					path,
					method: request.method,
					body: await request.text(),
					authorization: headers.get("authorization"),
					cookie: headers.get("cookie"),
					proxyAuthorization: headers.get("proxy-authorization"),
					contentType: headers.get("content-type"),
					contentLanguage: headers.get("content-language"),
					contentLength: headers.get("content-length"),
					keep: headers.get("x-keep"),
				});
				return answer(origin, path, urls());
			},
		});
	const b = serve("B", "127.0.0.2", () => urls);
	const a = serve("A", "127.0.0.1", () => urls);
	servers.push(a, b);
	const urls = { a: a.url, b: b.url };
	return { ...urls, wire };
}

function redirect(status: number, location: string | URL): Response {
	return new Response(null, { status, headers: { location: String(location) } });
}

/** Origin A answers `/start` with an HTTP `status` redirect to its own `/next`, and every other path with "target". */
function redirectOnce(status = 307) {
	return twoOrigins((_origin, path) => (path === "/start" ? redirect(status, "/next") : new Response("target")));
}

/** A request the step was handed. */
interface StepCall {
	url: string;
	method: string;
	redirect: RequestInit["redirect"];
	crossOrigin: boolean;
}

/** A send step that records each call and sends it through native fetch, as a model send step does at its end. */
function recordingStep(before?: (call: number) => void) {
	const calls: StepCall[] = [];
	const step: FetchImpl = async (input, init) => {
		calls.push({
			url: input instanceof Request ? input.url : String(input),
			method: init?.method ?? (input instanceof Request ? input.method : "GET"),
			redirect: init?.redirect,
			crossOrigin: isCrossOriginRedirect(init),
		});
		before?.(calls.length);
		return fetch(input, init);
	};
	return { calls, step };
}

/** A step that records the `Host` each call is handed and sends without it: the Host rows read the step. */
function hostRecordingStep() {
	const hosts: (string | null)[] = [];
	const step: FetchImpl = async (input, init) => {
		const headers = new Headers(init?.headers);
		hosts.push(headers.get("host"));
		headers.delete("host");
		return fetch(input, { ...init, headers });
	};
	return { hosts, step };
}

/** A step whose first call waits on `gate` before it reads its init, as a dispatch hold or /pause does. */
function waitingStep(gate: Promise<void>) {
	const seen: { method: string | undefined; redirect: RequestInit["redirect"] }[] = [];
	const step: FetchImpl = async (input, init) => {
		if (seen.length === 0) await gate;
		seen.push({ method: init?.method, redirect: init?.redirect });
		return fetch(input, init);
	};
	return { seen, step };
}

const BODY = '{"model":"m"}';
const CREDENTIALS = { authorization: "Bearer k", cookie: "session=s", "proxy-authorization": "Basic p" };

/** The POST with body headers the 303/307 rows send, as its first request arrives. */
const POST_WITH_BODY_HEADERS = {
	method: "POST",
	body: BODY,
	contentType: "application/json",
	contentLanguage: "en",
	contentLength: String(BODY.length),
	keep: "1",
};

describe("followingRedirects", () => {
	it.each([307, 308])(
		"runs the step once per hop of an HTTP %i, each hop with redirect manual, and the target answers",
		async status => {
			const origins = redirectOnce(status);
			const { calls, step } = recordingStep();
			const response = await followingRedirects(step)(new URL("/start", origins.a), {
				method: "POST",
				body: BODY,
				headers: { "content-type": "application/json" },
			});
			expect({
				status: response.status,
				text: await response.text(),
				calls,
				wire: origins.wire.map(({ origin, path, method, body }) => ({ origin, path, method, body })),
			}).toEqual({
				status: 200,
				text: "target",
				calls: [
					{ url: new URL("/start", origins.a).href, method: "POST", redirect: "manual", crossOrigin: false },
					{ url: new URL("/next", origins.a).href, method: "POST", redirect: "manual", crossOrigin: false },
				],
				wire: [
					{ origin: "A", path: "/start", method: "POST", body: BODY },
					{ origin: "A", path: "/next", method: "POST", body: BODY },
				],
			});
		},
	);

	it("ends on the held error the step throws at the hop, as that same object: one request went out", async () => {
		const origins = redirectOnce();
		const held = heldRefusal();
		const { calls, step } = recordingStep(call => {
			if (call > 1) throw held;
		});
		const error = await rejectionOf(
			followingRedirects(step)(new URL("/start", origins.a), { method: "POST", body: BODY }),
		);
		expect(error).toBe(held);
		expect({ calls: calls.length, wire: origins.wire.map(({ path }) => path) }).toEqual({
			calls: 2,
			wire: ["/start"],
		});
	});

	it("sends a caller's redirect manual through the step once and returns the 3xx", async () => {
		const origins = redirectOnce();
		const { calls, step } = recordingStep();
		const response = await followingRedirects(step)(new URL("/start", origins.a), {
			method: "POST",
			body: BODY,
			redirect: "manual",
		});
		expect({
			status: response.status,
			calls: calls.map(({ redirect }) => redirect),
			wire: origins.wire.map(({ path }) => path),
		}).toEqual({ status: 307, calls: ["manual"], wire: ["/start"] });
	});

	it("sends a caller's redirect error through the step once, where native fetch rejects the 3xx", async () => {
		const origins = redirectOnce();
		const { calls, step } = recordingStep();
		const error = await rejectionOf(
			followingRedirects(step)(new URL("/start", origins.a), { method: "POST", body: BODY, redirect: "error" }),
		);
		expect({
			error: error instanceof TypeError,
			calls: calls.map(({ redirect }) => redirect),
			wire: origins.wire.map(({ path }) => path),
		}).toEqual({ error: true, calls: ["error"], wire: ["/start"] });
	});

	it("sends a GET Request through the step once, and native fetch follows its redirect", async () => {
		const origins = redirectOnce();
		const { calls, step } = recordingStep();
		const response = await followingRedirects(step)(new Request(new URL("/start", origins.a).href));
		expect({
			status: response.status,
			text: await response.text(),
			calls: calls.map(({ method, redirect }) => ({ method, redirect })),
			wire: origins.wire.map(({ path, method }) => `${method} ${path}`),
		}).toEqual({
			status: 200,
			text: "target",
			calls: [{ method: "GET", redirect: undefined }],
			wire: ["GET /start", "GET /next"],
		});
	});

	it("sends a POST Request through the step once and returns its redirect unfollowed", async () => {
		const origins = redirectOnce();
		const { calls, step } = recordingStep();
		const response = await followingRedirects(step)(
			new Request(new URL("/start", origins.a).href, { method: "POST", body: BODY }),
		);
		expect({
			status: response.status,
			calls: calls.map(({ method, redirect }) => ({ method, redirect })),
			wire: origins.wire.map(({ path, method }) => `${method} ${path}`),
		}).toEqual({ status: 307, calls: [{ method: "POST", redirect: "manual" }], wire: ["POST /start"] });
	});

	it.each([
		[303, { method: "GET", body: "", contentType: null, contentLanguage: null, contentLength: null, keep: "1" }],
		[307, POST_WITH_BODY_HEADERS],
	] as const)(
		"sends the hop of an HTTP %i of a POST as native fetch does (303: a GET without the body headers)",
		async (status, hop) => {
			const origins = redirectOnce(status);
			const { calls, step } = recordingStep();
			const response = await followingRedirects(step)(new URL("/start", origins.a), {
				method: "POST",
				body: BODY,
				headers: { "content-type": "application/json", "content-language": "en", "x-keep": "1" },
			});
			expect({
				status: response.status,
				calls: calls.map(({ method }) => method),
				wire: origins.wire.map(({ method, body, contentType, contentLanguage, contentLength, keep }) => ({
					method,
					body,
					contentType,
					contentLanguage,
					contentLength,
					keep,
				})),
			}).toEqual({ status: 200, calls: ["POST", hop.method], wire: [POST_WITH_BODY_HEADERS, hop] });
		},
	);

	it("marks a hop to another origin and every hop after it (A->B->B), and drops the first origin's credentials there", async () => {
		const origins = twoOrigins((origin, path, urls) => {
			if (origin === "A" && path === "/start") return redirect(307, new URL("/one", urls.b));
			if (origin === "B" && path === "/one") return redirect(307, "/two");
			return new Response("target");
		});
		const { calls, step } = recordingStep();
		const response = await followingRedirects(step)(new URL("/start", origins.a), {
			method: "POST",
			body: BODY,
			headers: CREDENTIALS,
		});
		expect({
			status: response.status,
			crossOrigin: calls.map(({ crossOrigin }) => crossOrigin),
			wire: origins.wire.map(({ origin, path, authorization, cookie, proxyAuthorization }) => ({
				at: `${origin}${path}`,
				credentials: [authorization, cookie, proxyAuthorization],
			})),
		}).toEqual({
			status: 200,
			crossOrigin: [false, true, true],
			wire: [
				{ at: "A/start", credentials: ["Bearer k", "session=s", "Basic p"] },
				{ at: "B/one", credentials: [null, null, null] },
				{ at: "B/two", credentials: [null, null, null] },
			],
		});
	});

	it("control: marks no hop that stays on its origin (A->A->A), and every hop keeps the credentials", async () => {
		const origins = twoOrigins((_origin, path) => {
			if (path === "/start") return redirect(307, "/one");
			if (path === "/one") return redirect(307, "/two");
			return new Response("target");
		});
		const { calls, step } = recordingStep();
		const response = await followingRedirects(step)(new URL("/start", origins.a), {
			method: "POST",
			body: BODY,
			headers: CREDENTIALS,
		});
		expect({
			status: response.status,
			crossOrigin: calls.map(({ crossOrigin }) => crossOrigin),
			wire: origins.wire.map(({ origin, path, authorization, cookie, proxyAuthorization }) => ({
				at: `${origin}${path}`,
				credentials: [authorization, cookie, proxyAuthorization],
			})),
		}).toEqual({
			status: 200,
			crossOrigin: [false, false, false],
			wire: ["A/start", "A/one", "A/two"].map(at => ({ at, credentials: ["Bearer k", "session=s", "Basic p"] })),
		});
		expect([isCrossOriginRedirect(undefined), isCrossOriginRedirect({ method: "POST" })]).toEqual([false, false]);
	});

	it("drops a Host the caller set at the hop to another origin (A->B): native fetch sends the target's", async () => {
		const origins = twoOrigins((origin, path, urls) =>
			origin === "A" && path === "/start" ? redirect(307, new URL("/one", urls.b)) : new Response("target"),
		);
		const { hosts, step } = hostRecordingStep();
		const response = await followingRedirects(step)(new URL("/start", origins.a), {
			method: "POST",
			body: BODY,
			headers: { host: "api.example.test" },
		});
		expect({
			status: response.status,
			hosts,
			at: origins.wire.map(({ origin, path }) => `${origin}${path}`),
		}).toEqual({ status: 200, hosts: ["api.example.test", null], at: ["A/start", "B/one"] });
	});

	it("control: keeps a Host the caller set at a hop that stays on its origin (A->A)", async () => {
		const origins = redirectOnce();
		const { hosts, step } = hostRecordingStep();
		const response = await followingRedirects(step)(new URL("/start", origins.a), {
			method: "POST",
			body: BODY,
			headers: { host: "api.example.test" },
		});
		expect({
			status: response.status,
			hosts,
			at: origins.wire.map(({ origin, path }) => `${origin}${path}`),
		}).toEqual({ status: 200, hosts: ["api.example.test", "api.example.test"], at: ["A/start", "A/next"] });
	});

	it("keeps the step's preconnect, and adds none to a step without one", () => {
		const preconnect: NonNullable<FetchImpl["preconnect"]> = () => {};
		const send = (input: string | URL | Request, init?: RequestInit) => fetch(input, init);
		const withPreconnect: FetchImpl = Object.assign(send, { preconnect });
		const without: FetchImpl = (input, init) => fetch(input, init);
		expect([followingRedirects(withPreconnect).preconnect, followingRedirects(without).preconnect]).toEqual([
			preconnect,
			undefined,
		]);
	});
});

describe("sendFollowingRedirects", () => {
	it("ends on what beforeHop throws, as that same object: one request went out", async () => {
		const origins = redirectOnce();
		const held = heldRefusal();
		let hops = 0;
		const error = await rejectionOf(
			sendFollowingRedirects(fetch, new URL("/start", origins.a), { method: "POST", body: BODY }, () => {
				hops++;
				throw held;
			}),
		);
		expect(error).toBe(held);
		expect({ hops, wire: origins.wire.map(({ path }) => path) }).toEqual({ hops: 1, wire: ["/start"] });
	});

	it("control: runs beforeHop before each hop, and the target answers", async () => {
		const origins = twoOrigins((_origin, path) => {
			if (path === "/start") return redirect(307, "/one");
			if (path === "/one") return redirect(308, "/two");
			return new Response("target");
		});
		const hopsSeen: number[] = [];
		const post = { method: "POST", body: BODY };
		const response = await sendFollowingRedirects(fetch, new URL("/start", origins.a), post, () => {
			hopsSeen.push(origins.wire.length);
		});
		expect({
			status: response.status,
			text: await response.text(),
			hopsSeen,
			wire: origins.wire.map(({ path, method, body }) => `${method} ${path} ${body}`),
		}).toEqual({
			status: 200,
			text: "target",
			hopsSeen: [1, 2],
			wire: [`POST /start ${BODY}`, `POST /one ${BODY}`, `POST /two ${BODY}`],
		});
	});

	it.each([
		[20, "follows them all, and the target answers"],
		[21, "stops at the 21st with no request for it"],
	] as const)("with %i redirects in a row %s (at most 20 hops)", async (redirects, _label) => {
		const origins = twoOrigins((_origin, path) => {
			const hop = Number(path.slice("/hop/".length));
			return hop < redirects ? redirect(307, `/hop/${hop + 1}`) : new Response("target");
		});
		let hops = 0;
		const post = { method: "POST", body: BODY };
		const outcome = await sendFollowingRedirects(fetch, new URL("/hop/0", origins.a), post, () => {
			hops++;
		}).then(
			async response => `${response.status} ${await response.text()}`,
			(error: unknown) => (error instanceof TypeError ? `TypeError: ${error.message}` : `other: ${String(error)}`),
		);
		expect({ outcome, hops, wire: origins.wire.length }).toEqual({
			outcome: redirects === 20 ? "200 target" : "TypeError: Redirect count exceeded: more than 20 redirects",
			hops: 20,
			wire: 21,
		});
	});

	it("hands the step the caller's init as it is when the step reads it: a GET turned into a POST while the step waits goes out as one", async () => {
		const origins = redirectOnce();
		const gate = Promise.withResolvers<void>();
		const { seen, step } = waitingStep(gate.promise);
		const init: RequestInit = { method: "GET" };
		const pending = sendFollowingRedirects(step, new URL("/start", origins.a), init);
		init.method = "POST";
		init.body = BODY;
		gate.resolve();
		const response = await pending;
		expect({
			status: response.status,
			seen,
			wire: origins.wire.map(({ method, path, body }) => `${method} ${path} ${body}`),
			callerRedirect: init.redirect,
		}).toEqual({
			status: 200,
			seen: [
				{ method: "POST", redirect: "manual" },
				{ method: "POST", redirect: "manual" },
			],
			wire: [`POST /start ${BODY}`, `POST /next ${BODY}`],
			callerRedirect: undefined,
		});
	});

	it("control: sends a frozen init as a copy with redirect manual, and the hop follows", async () => {
		const origins = redirectOnce();
		const gate = Promise.withResolvers<void>();
		const { seen, step } = waitingStep(gate.promise);
		const pending = sendFollowingRedirects(
			step,
			new URL("/start", origins.a),
			Object.freeze({ method: "POST", body: BODY }),
		);
		gate.resolve();
		const response = await pending;
		expect({
			status: response.status,
			seen,
			wire: origins.wire.map(({ method, path, body }) => `${method} ${path} ${body}`),
		}).toEqual({
			status: 200,
			seen: [
				{ method: "POST", redirect: "manual" },
				{ method: "POST", redirect: "manual" },
			],
			wire: [`POST /start ${BODY}`, `POST /next ${BODY}`],
		});
	});
});
