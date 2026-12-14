import { describe, expect, it } from "bun:test";
import { AbortError } from "@oh-my-pi/pi-utils/abortable";
import {
	attachSendCredential,
	bindSendCredential,
	type CredentialPatch,
	createSendCredentialSource,
	currentSendCredential,
	hasPreparationList,
	isCredentialFailure,
	markFinalStep,
	preparedFetch,
	readCredentialFailure,
	runPreparationList,
	type SendCredentialReread,
	type SendCredentialSource,
	unboundFetch,
} from "@oh-my-pi/pi-utils/send-credential";
import type { FetchImpl } from "@oh-my-pi/pi-utils/tls-fetch";

interface Sent {
	input: string | URL | Request;
	init: RequestInit | undefined;
}

const key = (n: number): string => ["key", n].join("-");

function recordingFetch(): { fetch: FetchImpl; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetch: FetchImpl = async (input, init) => {
		sent.push({ input, init });
		return new Response("ok");
	};
	return { fetch, sent };
}

/** A header of a physical send, read from the headers `fetch(input, init)` would send. */
function sentHeader(sent: Sent, name: string): string | null {
	const headers = sent.init?.headers ?? (sent.input instanceof Request ? sent.input.headers : undefined);
	return new Headers(headers).get(name);
}

function sentUrl(sent: Sent): string {
	return sent.input instanceof Request ? sent.input.url : String(sent.input);
}

function countingReread(keys: readonly string[]): { reread: SendCredentialReread; signals: unknown[] } {
	const signals: unknown[] = [];
	const reread: SendCredentialReread = async signal => {
		signals.push(signal);
		return { apiKey: keys[Math.min(signals.length, keys.length) - 1] };
	};
	return { reread, signals };
}

function sourceOf(reread: SendCredentialReread): SendCredentialSource {
	const source = createSendCredentialSource({ admitted: key(1), reread });
	expect(source).toBeDefined();
	return source!;
}

const apiKeyBuild = (apiKey: string): CredentialPatch => ({ headers: { set: { "X-Api-Key": apiKey } } });

const asBuiltHeaders = (): Record<string, string> => ({ "X-Api-Key": key(1) });

class CommandFailure extends Error {}

describe("send credential through preparedFetch", () => {
	it("sends the call's built request first and resolves the source for a later send of the same call", async () => {
		const rereads = countingReread([key(2)]);
		const builds: Array<[string, number]> = [];
		const raw = recordingFetch();
		const fetch = bindSendCredential(raw.fetch, sourceOf(rereads.reread), apiKey => {
			builds.push([apiKey, rereads.signals.length]);
			return apiKeyBuild(apiKey);
		});
		const init = { headers: { "X-Api-Key": key(1), "X-Caller": "c" } };

		await fetch("https://api.example/v1/chat", init);
		expect(rereads.signals).toHaveLength(0);
		await fetch("https://api.example/v1/chat", init);

		expect(raw.sent.map(sent => [sentHeader(sent, "x-api-key"), sentHeader(sent, "x-caller")])).toEqual([
			[key(1), "c"],
			[key(2), "c"],
		]);
		expect(rereads.signals).toHaveLength(1);
		expect(builds).toEqual([
			[key(1), 0],
			[key(2), 1],
		]);
	});

	it("lets the first of two requests prepared as built go as built and sends the other round again with the resolved key", async () => {
		const rereads = countingReread([key(2)]);
		const raw = recordingFetch();
		const fetch = bindSendCredential(raw.fetch, sourceOf(rereads.reread), apiKeyBuild);
		const send = (name: string) => fetch(`https://api.example/${name}`, { headers: asBuiltHeaders() });

		await Promise.all([send("lead"), send("trail")]);

		expect(raw.sent.map(sent => [sentUrl(sent), sentHeader(sent, "x-api-key")])).toEqual([
			["https://api.example/lead", key(1)],
			["https://api.example/trail", key(2)],
		]);
		expect(rereads.signals).toHaveLength(1);
	});

	it("takes the admitted key's patch at the as-built round, so a later send whose old derived credential expired builds only from the resolved key", async () => {
		const rereads = countingReread([key(2)]);
		const raw = recordingFetch();
		const exchangeFailure = new Error("token exchange answered 503");
		let firstTokenExpired = false;
		const builds: string[] = [];
		const fetch = bindSendCredential(raw.fetch, sourceOf(rereads.reread), async apiKey => {
			builds.push(apiKey);
			// A build from the admitted key after its derived token expired needs an exchange, and that exchange fails.
			if (apiKey === key(1) && firstTokenExpired) throw exchangeFailure;
			return apiKeyBuild(apiKey);
		});

		await fetch("https://api.example/v1/chat", { headers: asBuiltHeaders() });
		firstTokenExpired = true;
		await fetch("https://api.example/v1/chat", { headers: asBuiltHeaders() });

		expect(raw.sent.map(sent => sentHeader(sent, "x-api-key"))).toEqual([key(1), key(2)]);
		expect(builds).toEqual([key(1), key(2)]);
		expect(rereads.signals).toHaveLength(1);
	});

	it("builds the admitted key's patch inside the marking path for a binding whose first round resolves", async () => {
		const rereads = countingReread([key(2)]);
		const source = sourceOf(rereads.reread);
		const exchangeFailure = new Error("token exchange answered 503");
		await bindSendCredential(recordingFetch().fetch, source, apiKeyBuild)("https://api.example/first", {
			headers: asBuiltHeaders(),
		});
		const raw = recordingFetch();
		const later = bindSendCredential(raw.fetch, source, apiKey => {
			if (apiKey === key(1)) throw exchangeFailure;
			return apiKeyBuild(apiKey);
		});

		const failure: unknown = await later("https://api.example/later", { headers: asBuiltHeaders() }).catch(
			error => error,
		);

		expect(failure).toBe(exchangeFailure);
		expect(readCredentialFailure(failure)).toEqual({ sendWentOut: true });
		expect(raw.sent).toHaveLength(0);
	});

	it("takes an attach's named as-built fields as its snapshot and never builds from the admitted key", async () => {
		const rereads = countingReread([key(2)]);
		const source = sourceOf(rereads.reread);
		const raw = recordingFetch();
		await bindSendCredential(raw.fetch, source, apiKeyBuild)("https://api.example/first", {
			headers: asBuiltHeaders(),
		});
		const builds: string[] = [];
		const init = attachSendCredential(
			{ headers: { "X-Api-Key": key(1), "X-Caller": "c" } },
			source,
			(apiKey): CredentialPatch => {
				builds.push(apiKey);
				return { headers: { set: { Authorization: `Bearer ${apiKey}` } } };
			},
			{ headers: { set: { "X-Api-Key": key(1) } } },
		);

		await preparedFetch(raw.fetch)("https://api.example/handshake", init);

		expect(builds).toEqual([key(2)]);
		expect(Object.fromEntries(new Headers(raw.sent[1].init?.headers))).toEqual({
			authorization: `Bearer ${key(2)}`,
			"x-caller": "c",
		});
	});

	it("lets a request aborted before its send step consume no claim and surface its abort", async () => {
		const rereads = countingReread([key(2)]);
		const raw = recordingFetch();
		const fetch = bindSendCredential(raw.fetch, sourceOf(rereads.reread), apiKeyBuild);
		const controller = new AbortController();
		const reason = new Error("caller cancelled");
		controller.abort(reason);

		await expect(
			fetch("https://api.example/a", { headers: asBuiltHeaders(), signal: controller.signal }),
		).rejects.toBe(reason);
		await fetch("https://api.example/b", { headers: asBuiltHeaders() });

		expect(raw.sent.map(sent => [sentUrl(sent), sentHeader(sent, "x-api-key")])).toEqual([
			["https://api.example/b", key(1)],
		]);
		expect(rereads.signals).toHaveLength(0);
	});

	it("keeps the claim taken when a send is aborted in flight, so the next send resolves", async () => {
		const rereads = countingReread([key(2)]);
		const sent: Sent[] = [];
		const firstSent = Promise.withResolvers<void>();
		const raw: FetchImpl = (input, init) => {
			sent.push({ input, init });
			if (sent.length > 1) return Promise.resolve(new Response("ok"));
			firstSent.resolve();
			const response = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => response.reject(init.signal?.reason), { once: true });
			return response.promise;
		};
		const fetch = bindSendCredential(raw, sourceOf(rereads.reread), apiKeyBuild);
		const controller = new AbortController();
		const reason = new Error("caller cancelled");

		const first = fetch("https://api.example/a", { headers: asBuiltHeaders(), signal: controller.signal });
		await firstSent.promise;
		controller.abort(reason);
		await expect(first).rejects.toBe(reason);
		await fetch("https://api.example/b", { headers: asBuiltHeaders() });

		expect(sent.map(each => sentHeader(each, "x-api-key"))).toEqual([key(1), key(2)]);
		expect(rereads.signals).toHaveLength(1);
	});

	it("moves a Request to a new origin and keeps its path, query, method, headers, body, redirect and signal", async () => {
		const rereads = countingReread([key(2)]);
		const originOf = (apiKey: string) => (apiKey === key(1) ? "https://old.example" : "https://new.example");
		const seen: Array<Record<string, unknown>> = [];
		const sendSignals: AbortSignal[] = [];
		const secondArrived = Promise.withResolvers<void>();
		const raw: FetchImpl = async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			seen.push({
				url: request.url,
				method: request.method,
				headers: Object.fromEntries(request.headers),
				body: await request.text(),
				redirect: request.redirect,
			});
			sendSignals.push(request.signal);
			if (seen.length === 1) return new Response("ok");
			secondArrived.resolve();
			const response = Promise.withResolvers<Response>();
			request.signal.addEventListener("abort", () => response.reject(request.signal.reason), { once: true });
			return response.promise;
		};
		const fetch = bindSendCredential(raw, sourceOf(rereads.reread), apiKey => ({
			input: originOf(apiKey),
			headers: { set: { "X-Api-Key": apiKey } },
		}));
		await fetch("https://old.example/v1/items", { headers: asBuiltHeaders() });
		const controller = new AbortController();
		const request = new Request("https://old.example/v1/items?page=2&q=a%20b", {
			method: "POST",
			headers: { "X-Api-Key": key(1), "X-Caller": "c", "Content-Type": "text/plain" },
			body: "payload bytes",
			redirect: "manual",
			signal: controller.signal,
		});

		const second = fetch(request);
		await secondArrived.promise;
		const reason = new Error("caller cancelled");
		controller.abort(reason);

		expect(seen[1]).toEqual({
			url: "https://new.example/v1/items?page=2&q=a%20b",
			method: "POST",
			headers: { "content-type": "text/plain", "x-api-key": key(2), "x-caller": "c" },
			body: "payload bytes",
			redirect: "manual",
		});
		expect(sendSignals[1].aborted).toBe(true);
		await expect(second).rejects.toBe(reason);
	});

	it("patches a later send's init.headers, which replace a moved Request's own, and keeps the Request's body, method, redirect and signal", async () => {
		const rereads = countingReread([key(2)]);
		const seen: Array<Record<string, unknown>> = [];
		const sendSignals: AbortSignal[] = [];
		const secondArrived = Promise.withResolvers<void>();
		const raw: FetchImpl = async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			seen.push({
				url: request.url,
				method: request.method,
				headers: Object.fromEntries(request.headers),
				body: await request.text(),
				redirect: request.redirect,
			});
			sendSignals.push(request.signal);
			if (seen.length === 1) return new Response("ok");
			secondArrived.resolve();
			const response = Promise.withResolvers<Response>();
			request.signal.addEventListener("abort", () => response.reject(request.signal.reason), { once: true });
			return response.promise;
		};
		const fetch = bindSendCredential(raw, sourceOf(rereads.reread), apiKey => ({
			input: apiKey === key(1) ? "https://old.example" : "https://new.example",
			headers: { set: { "X-Api-Key": apiKey } },
		}));
		await fetch("https://old.example/v1/items", { headers: asBuiltHeaders() });
		const controller = new AbortController();
		const request = new Request("https://old.example/v1/items?page=2", {
			method: "POST",
			headers: { "X-Api-Key": key(1), "X-Request-Only": "r" },
			body: "payload bytes",
			redirect: "manual",
			signal: controller.signal,
		});

		const second = fetch(request, { headers: { "X-Api-Key": key(1), "X-Init": "i" } });
		await secondArrived.promise;
		const reason = new Error("caller cancelled");
		controller.abort(reason);

		expect(seen[1]).toEqual({
			url: "https://new.example/v1/items?page=2",
			method: "POST",
			headers: { "x-api-key": key(2), "x-init": "i" },
			body: "payload bytes",
			redirect: "manual",
		});
		expect(sendSignals[1].aborted).toBe(true);
		await expect(second).rejects.toBe(reason);
	});

	it("sets a query key by name and keeps every other parameter byte for byte", async () => {
		const rereads = countingReread([key(2)]);
		const raw = recordingFetch();
		const fetch = bindSendCredential(raw.fetch, sourceOf(rereads.reread), apiKey => ({
			query: { set: { key: apiKey } },
		}));
		const url = `https://api.example/v1/models?pageSize=50&key=${key(1)}&q=a%20b`;

		await fetch(url);
		await fetch(url);

		expect(raw.sent.map(sentUrl)).toEqual([url, `https://api.example/v1/models?pageSize=50&key=${key(2)}&q=a%20b`]);
	});

	it("removes names the call's build owned and the new build does not, and leaves an equal caller value alone", async () => {
		const token = ["tok", 2].join("-");
		const rereads = countingReread([token]);
		const raw = recordingFetch();
		const fetch = bindSendCredential(raw.fetch, sourceOf(rereads.reread), (apiKey): CredentialPatch =>
			apiKey.startsWith("key-")
				? { headers: { set: { "X-Api-Key": apiKey } } }
				: { headers: { set: { Authorization: `Bearer ${apiKey}` } } },
		);
		const init = { headers: { "x-api-key": key(1), "X-Echo": key(1), Accept: "a" } };

		await fetch("https://api.example/v1/chat", init);
		await fetch("https://api.example/v1/chat", init);

		expect(Object.fromEntries(new Headers(raw.sent[1].init?.headers))).toEqual({
			accept: "a",
			authorization: `Bearer ${token}`,
			"x-echo": key(1),
		});
	});

	it("passes a request with no list through unchanged, and binds nothing without a source", async () => {
		const raw = recordingFetch();
		const input = new URL("https://api.example/v1/chat");
		const init = { method: "POST", body: "b" };
		const build = (): CredentialPatch => {
			throw new Error("no source builds no patch");
		};

		await preparedFetch(raw.fetch)(input, init);

		expect(raw.sent).toHaveLength(1);
		expect(raw.sent[0].input).toBe(input);
		expect(raw.sent[0].init).toBe(init);
		expect(createSendCredentialSource({ admitted: key(1), reread: undefined })).toBeUndefined();
		expect(bindSendCredential(raw.fetch, undefined, build)).toBe(raw.fetch);
		expect(attachSendCredential(init, undefined, build)).toBe(init);
	});

	it("delegates preconnect through a binding to the base fetch", () => {
		const preconnected: Array<string | URL> = [];
		const raw: FetchImpl = Object.assign(recordingFetch().fetch, {
			preconnect: (url: string | URL) => {
				preconnected.push(url);
			},
		});

		bindSendCredential(raw, sourceOf(countingReread([key(2)]).reread), apiKeyBuild).preconnect?.(
			"https://api.example",
		);

		expect(preconnected).toEqual(["https://api.example"]);
	});

	it("only attaches over a stamped final step, and runs the list before a raw fetch", async () => {
		const transportStamp = Symbol("transport");
		const finalSent: Sent[] = [];
		const finalStep = markFinalStep(
			Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					finalSent.push({ input, init });
					return new Response("ok");
				},
				{ [transportStamp]: true },
			),
		);
		const raw = recordingFetch();

		const overFinalStep = bindSendCredential(finalStep, sourceOf(countingReread([key(2)]).reread), apiKeyBuild);
		await overFinalStep("https://api.example/a", { headers: asBuiltHeaders() });
		await bindSendCredential(
			raw.fetch,
			sourceOf(countingReread([key(2)]).reread),
			apiKeyBuild,
		)("https://api.example/b", { headers: asBuiltHeaders() });

		expect(Reflect.get(overFinalStep, transportStamp)).toBe(true);
		expect(hasPreparationList(finalSent[0].init)).toBe(true);
		expect(hasPreparationList(raw.sent[0].init)).toBe(false);
		expect(sentHeader(raw.sent[0], "x-api-key")).toBe(key(1));
	});

	it("takes the binding off for a derived step, which carries no entry and takes no claim", async () => {
		const rereads = countingReread([key(2)]);
		const raw = recordingFetch();
		const bound = bindSendCredential(raw.fetch, sourceOf(rereads.reread), apiKeyBuild);

		await unboundFetch(bound)("https://auth.example/exchange", { headers: asBuiltHeaders() });
		await bound("https://api.example/chat", { headers: asBuiltHeaders() });

		expect(raw.sent.map(sent => [sentUrl(sent), sentHeader(sent, "x-api-key")])).toEqual([
			["https://auth.example/exchange", key(1)],
			["https://api.example/chat", key(1)],
		]);
		expect(rereads.signals).toHaveLength(0);
		expect(unboundFetch(raw.fetch)).toBe(raw.fetch);
	});
});

describe("send credential list runner and send step", () => {
	it("decides an as-built request at its send step, after every wait, not at the end of its list run", async () => {
		const rereads = countingReread([key(2)]);
		const raw = recordingFetch();
		const source = sourceOf(rereads.reread);
		const initA = attachSendCredential({ headers: asBuiltHeaders() }, source, apiKeyBuild);
		const initB = attachSendCredential({ headers: asBuiltHeaders() }, source, apiKeyBuild);

		const roundA = await runPreparationList("https://api.example/a", initA);
		// A's final step still waits (a slow debug snapshot) while B prepares and reaches its send step.
		const roundB = await runPreparationList("https://api.example/b", initB);
		const sentB = roundB.send(raw.fetch);
		const sentA = roundA.send(raw.fetch);
		expect(sentA).toBeUndefined();
		await sentB;
		await (await runPreparationList("https://api.example/a", initA)).send(raw.fetch);

		expect(raw.sent.map(sent => [sentUrl(sent), sentHeader(sent, "x-api-key")])).toEqual([
			["https://api.example/b", key(1)],
			["https://api.example/a", key(2)],
		]);
		expect(rereads.signals).toHaveLength(1);
	});

	it("resolves an entry that runs a second time for the same request, before any send", async () => {
		const rereads = countingReread([key(2)]);
		const init = attachSendCredential({ headers: asBuiltHeaders() }, sourceOf(rereads.reread), apiKeyBuild);

		const first = await runPreparationList("https://api.example/a", init);
		const second = await runPreparationList("https://api.example/a", init);

		expect([first, second].map(round => new Headers(round.init.headers).get("x-api-key"))).toEqual([key(1), key(2)]);
		expect(rereads.signals).toHaveLength(1);
	});

	it("keeps each round's key with its prepared request while derived steps read the source's latest key", async () => {
		const rereads = countingReread([key(2), key(3)]);
		const source = sourceOf(rereads.reread);
		const raw = recordingFetch();
		expect(await currentSendCredential(source)).toBe(key(1));
		expect(await currentSendCredential(undefined)).toBeUndefined();
		await bindSendCredential(
			raw.fetch,
			source,
			apiKeyBuild,
		)("https://api.example/first", {
			headers: asBuiltHeaders(),
		});

		const roundA = await runPreparationList(
			"https://api.example/a",
			attachSendCredential({ headers: asBuiltHeaders() }, source, apiKeyBuild),
		);
		const roundB = await runPreparationList(
			"https://api.example/b",
			attachSendCredential({ headers: asBuiltHeaders() }, source, apiKeyBuild),
		);

		expect(
			[roundA, roundB].map(round => [round.keyOf(source), new Headers(round.init.headers).get("x-api-key")]),
		).toEqual([
			[key(2), key(2)],
			[key(3), key(3)],
		]);
		expect(await currentSendCredential(source)).toBe(key(3));
	});
});

describe("credential preparation failure mark", () => {
	it("marks a resolution failure on the original error and records whether a send of the call went out", async () => {
		const failures: CommandFailure[] = [];
		const source = sourceOf(async () => {
			const failure = new CommandFailure("key command exited 1");
			failures.push(failure);
			throw failure;
		});
		const raw = recordingFetch();
		const fetch = bindSendCredential(raw.fetch, source, apiKeyBuild);
		const init = attachSendCredential({ headers: asBuiltHeaders() }, source, apiKeyBuild);

		await runPreparationList("https://api.example/a", init);
		const beforeSend: unknown = await runPreparationList("https://api.example/a", init).catch(error => error);
		await fetch("https://api.example/b", { headers: asBuiltHeaders() });
		const afterSend: unknown = await fetch("https://api.example/c", { headers: asBuiltHeaders() }).catch(
			error => error,
		);

		expect(beforeSend).toBe(failures[0]);
		expect(afterSend).toBe(failures[1]);
		expect(afterSend).toBeInstanceOf(CommandFailure);
		expect((afterSend as Error).message).toBe("key command exited 1");
		expect(Object.keys(afterSend as Error)).toEqual([]);
		expect(readCredentialFailure(beforeSend)).toEqual({ sendWentOut: false });
		expect(readCredentialFailure(afterSend)).toEqual({ sendWentOut: true });
		expect(isCredentialFailure(new Error("provider stream failed", { cause: afterSend }))).toBe(true);
		expect(raw.sent).toHaveLength(1);
	});

	it("keeps the mark across a copy of the error's own string-keyed fields, as a thread hop makes", async () => {
		const source = sourceOf(async () => {
			throw new CommandFailure("key command exited 1");
		});
		const fetch = bindSendCredential(recordingFetch().fetch, source, apiKeyBuild);
		await fetch("https://api.example/a", { headers: asBuiltHeaders() });
		const failure = (await fetch("https://api.example/b", { headers: asBuiltHeaders() }).catch(
			error => error,
		)) as Error;

		const hopped = new Error(failure.message);
		for (const name of Object.getOwnPropertyNames(failure)) {
			if (name === "message" || name === "stack") continue;
			Object.defineProperty(hopped, name, {
				value: structuredClone(Reflect.get(failure, name)),
				enumerable: false,
				configurable: true,
				writable: true,
			});
		}

		expect(isCredentialFailure(failure)).toBe(true);
		expect(readCredentialFailure(hopped)).toEqual({ sendWentOut: true });
	});

	it("marks a failure of the build from the resolved key and of applying its patch", async () => {
		const mintFailure = new Error("token exchange answered 503");
		const minting = bindSendCredential(recordingFetch().fetch, sourceOf(countingReread([key(2)]).reread), apiKey => {
			if (apiKey === key(2)) throw mintFailure;
			return apiKeyBuild(apiKey);
		});
		const moving = bindSendCredential(recordingFetch().fetch, sourceOf(countingReread([key(2)]).reread), apiKey => ({
			input: apiKey === key(1) ? "https://old.example" : "not a url",
		}));
		await minting("https://old.example/a", { headers: asBuiltHeaders() });
		await moving("https://old.example/a", { headers: asBuiltHeaders() });

		const mintSend: unknown = await minting("https://old.example/b", { headers: asBuiltHeaders() }).catch(
			error => error,
		);
		const moveSend: unknown = await moving("https://old.example/b", { headers: asBuiltHeaders() }).catch(
			error => error,
		);

		expect(mintSend).toBe(mintFailure);
		expect(moveSend).toBeInstanceOf(TypeError);
		expect([mintSend, moveSend].map(readCredentialFailure)).toEqual([{ sendWentOut: true }, { sendWentOut: true }]);
	});

	it("does not mark a failure of a physical send, and marks a failure of the call's own build at the later send that needs it, after the as-built send went out", async () => {
		const rereads = countingReread([key(2)]);
		const builtFailure = new Error("as-built build failed");
		const sendFailure = new TypeError("fetch failed");
		let sends = 0;
		const raw: FetchImpl = async () => {
			sends++;
			if (sends === 1) throw sendFailure;
			return new Response("ok");
		};
		const fetch = bindSendCredential(raw, sourceOf(rereads.reread), apiKey => {
			if (apiKey === key(1)) throw builtFailure;
			return apiKeyBuild(apiKey);
		});
		const resolvedSendFailure = new TypeError("fetch failed");
		const resolvedFetch = bindSendCredential(
			async () => {
				throw resolvedSendFailure;
			},
			sourceOf(countingReread([key(2)]).reread),
			apiKeyBuild,
		);

		const asBuiltSend: unknown = await fetch("https://api.example/a", { headers: asBuiltHeaders() }).catch(
			error => error,
		);
		const laterSend: unknown = await fetch("https://api.example/b", { headers: asBuiltHeaders() }).catch(
			error => error,
		);
		await resolvedFetch("https://api.example/c", { headers: asBuiltHeaders() }).catch(() => undefined);
		const resolvedSend: unknown = await resolvedFetch("https://api.example/d", { headers: asBuiltHeaders() }).catch(
			error => error,
		);

		expect(asBuiltSend).toBe(sendFailure);
		expect(laterSend).toBe(builtFailure);
		expect(resolvedSend).toBe(resolvedSendFailure);
		expect(sends).toBe(1);
		expect([asBuiltSend, laterSend, resolvedSend].map(readCredentialFailure)).toEqual([
			undefined,
			{ sendWentOut: true },
			undefined,
		]);
	});

	it("does not mark an abort of the resolution", async () => {
		const rereadStarted = Promise.withResolvers<void>();
		const source = sourceOf(signal => {
			const resolution = Promise.withResolvers<{ apiKey: string }>();
			signal?.addEventListener("abort", () => resolution.reject(new AbortError(signal)), { once: true });
			rereadStarted.resolve();
			return resolution.promise;
		});
		const fetch = bindSendCredential(recordingFetch().fetch, source, apiKeyBuild);
		const controller = new AbortController();
		await fetch("https://api.example/a", { headers: asBuiltHeaders() });

		const later = fetch("https://api.example/b", { headers: asBuiltHeaders(), signal: controller.signal });
		await rereadStarted.promise;
		controller.abort(new Error("caller cancelled"));
		const failure: unknown = await later.catch(error => error);

		expect(failure).toBeInstanceOf(AbortError);
		expect(isCredentialFailure(failure)).toBe(false);
	});
});
