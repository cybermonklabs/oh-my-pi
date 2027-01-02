import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	AUTH_BROKER_BEARER_REJECTED_HEADER,
	AUTH_BROKER_VERSION_HEADER,
	AuthBrokerClient,
	RemoteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-broker";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { logger } from "@oh-my-pi/pi-utils";

const BEARER = "fixtureEchoedBrokerBearer42";
const BACKGROUND_FAILURE = "auth-broker background snapshot sync failed";
const STREAM_FAILURE = "auth-broker snapshot stream failed; backing off";
const VERSION_WARNING = "auth-broker runs a different omp version than this client";

/** A fetch that answers with `body`, a stream that fails with `reason` once read, under `status` and `headers`. */
function brokerFailingMidBody(reason: string, status = 200, headers: Record<string, string> = {}): typeof fetch {
	return Object.assign(
		async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.error(new Error(reason));
					},
				}),
				{ status, headers },
			),
		{ preconnect: fetch.preconnect },
	);
}

/** A fetch that throws `error` before any answer. */
function brokerUnreachable(error: Error): typeof fetch {
	return Object.assign(
		async () => {
			throw error;
		},
		{ preconnect: fetch.preconnect },
	);
}

/** A broker, or a proxy in front of it, that answers every request with `statusText` and `body`. */
function brokerAnswering(statusText: string, body: string): typeof fetch {
	return Object.assign(async () => new Response(body, { status: 502, statusText }), {
		preconnect: fetch.preconnect,
	});
}

function clientFor(fetchImpl: typeof fetch): AuthBrokerClient {
	return new AuthBrokerClient({ url: "http://broker.invalid", token: BEARER, maxRetries: 0, fetchImpl });
}

async function failureOf(run: () => Promise<unknown>): Promise<AuthBrokerError> {
	const error = await run().then(
		() => undefined,
		(err: unknown) => err,
	);
	expect(error).toBeInstanceOf(AuthBrokerError);
	return error as AuthBrokerError;
}

async function drain(client: AuthBrokerClient): Promise<void> {
	for await (const _event of client.openSnapshotStream()) {
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("auth broker client errors", () => {
	test("carry no bearer that a reason phrase or body echoes", async () => {
		const client = clientFor(brokerAnswering(`Bad Gateway for ${BEARER}`, `{"error":"bearer ${BEARER} refused"}`));
		for (const run of [() => client.fetchSnapshot(), () => drain(client)]) {
			const error = await failureOf(run);
			expect(error.status).toBe(502);
			expect(error.message).toContain("502 Bad Gateway for ");
			for (const shown of [String(error), Bun.inspect(error), error.body ?? ""]) {
				expect(shown).not.toContain(BEARER);
			}
		}
	});

	test("carry no bearer that a parser message quotes from a malformed answer", async () => {
		const answer = Object.assign(async () => new Response(BEARER, { status: 200 }), { preconnect: fetch.preconnect });
		const error = await failureOf(() => clientFor(answer).fetchSnapshot());
		expect(error.message).toBe("Auth broker returned malformed JSON");
		expect(error.cause).toBeInstanceOf(Error);
		expect(Bun.inspect(error)).not.toContain(BEARER);
	});

	test.each([
		["a part of the plain mask", "token_redacted]"],
		["a part of the plain mask and the text after it", "ted]tail"],
	])("carry no sent bearer that is %s, in the mask or beside it", async (_shape, bearer) => {
		const answer = brokerAnswering(`Bad Gateway for ${bearer}tail`, `{"error":"bearer ${bearer}tail refused"}`);
		const client = new AuthBrokerClient({
			url: "http://broker.invalid",
			token: bearer,
			maxRetries: 0,
			fetchImpl: answer,
		});
		for (const run of [() => client.fetchSnapshot(), () => drain(client)]) {
			const error = await failureOf(run);
			expect(error.status).toBe(502);
			for (const shown of [String(error), Bun.inspect(error), error.body ?? ""]) {
				expect(shown).not.toContain(bearer);
			}
		}
	});

	test("keep a reason phrase and a body that hold no bearer as the broker sent them", async () => {
		const client = clientFor(brokerAnswering("Bad Gateway", "upstream unavailable"));
		const polled = await failureOf(() => client.fetchSnapshot());
		expect(String(polled)).toBe("AuthBrokerError: Auth broker request failed: 502 Bad Gateway");
		expect(polled.body).toBe("upstream unavailable");
		const streamed = await failureOf(() => drain(client));
		expect(String(streamed)).toBe("AuthBrokerError: Auth broker stream failed: 502 Bad Gateway");
		expect(streamed.body).toBe("upstream unavailable");
	});

	test("reach the background sync log without the bearer", async () => {
		const logged = Promise.withResolvers<unknown>();
		vi.spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message === BACKGROUND_FAILURE) logged.resolve(details);
		});
		const store = new RemoteAuthCredentialStore({
			client: clientFor(brokerAnswering(`Bad Gateway for ${BEARER}`, "")),
			streamSnapshots: false,
		});
		try {
			const details = JSON.stringify(await logged.promise);
			expect(details).toContain("502 Bad Gateway for ");
			expect(details).not.toContain(BEARER);
		} finally {
			store.close();
		}
	});

	test("carry no bearer from a body read that fails after a successful answer", async () => {
		const error = await failureOf(() =>
			clientFor(brokerFailingMidBody(`socket closed while echoing ${BEARER}`)).fetchSnapshot(),
		);
		expect(error.message).toBe("Auth broker response body was cut off");
		expect(Bun.inspect(error)).not.toContain(BEARER);
	});

	test("carry no bearer from a snapshot stream that fails to connect or fails mid-read", async () => {
		const refused = await drain(clientFor(brokerUnreachable(new Error(`proxy refused ${BEARER}`)))).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(refused).toBeInstanceOf(Error);
		expect(Bun.inspect(refused)).not.toContain(BEARER);
		const sse = { "content-type": "text/event-stream" };
		const cut = await drain(clientFor(brokerFailingMidBody(`stream reset after ${BEARER}`, 200, sse))).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(cut).toBeInstanceOf(Error);
		expect(Bun.inspect(cut)).not.toContain(BEARER);
	});

	test("keep a connection failure without the bearer as the same error, for the caller's retry and abort checks", async () => {
		const failure = new TypeError("fetch failed");
		const caught = await drain(clientFor(brokerUnreachable(failure))).then(
			() => undefined,
			(err: unknown) => err,
		);
		expect(caught).toBe(failure);
	});

	test("reach the snapshot stream log without the bearer", async () => {
		const logged = Promise.withResolvers<unknown>();
		vi.spyOn(logger, "debug").mockImplementation((message: string, details?: unknown) => {
			if (message === STREAM_FAILURE) logged.resolve(details);
		});
		const store = new RemoteAuthCredentialStore({
			client: clientFor(brokerUnreachable(new Error(`proxy refused ${BEARER}`))),
			streamSnapshots: true,
		});
		try {
			const details = JSON.stringify(await logged.promise);
			expect(details).toContain("proxy refused ");
			expect(details).not.toContain(BEARER);
		} finally {
			store.close();
		}
	});

	test("log a broker version header without the bearer, and a clean one as sent", async () => {
		const warned: unknown[] = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, details?: unknown) => {
			if (message === VERSION_WARNING) warned.push(details);
		});
		for (const version of [`0.0.1-${BEARER}`, "0.0.1-other"]) {
			const answer = Object.assign(
				async () => Response.json({ ok: true }, { headers: { [AUTH_BROKER_VERSION_HEADER]: version } }),
				{ preconnect: fetch.preconnect },
			);
			await clientFor(answer)
				.healthz()
				.catch(() => undefined);
		}
		expect(warned).toHaveLength(2);
		expect(JSON.stringify(warned[0])).not.toContain(BEARER);
		expect(warned[1]).toMatchObject({ brokerVersion: "0.0.1-other" });
	});
});

describe("a bearer source that fails after the client sent its bearer", () => {
	/**
	 * A client whose source returns `BEARER` for its first `failAt - 1` reads and then rejects with `failure`. The
	 * broker answers the first request 304 and each later one with the marked 401 of a retired bearer.
	 */
	function clientWithFailingSource(failAt: number, failure: Error): AuthBrokerClient {
		let reads = 0;
		let requests = 0;
		const fetchImpl = Object.assign(
			async () => {
				requests += 1;
				if (requests === 1) return new Response(null, { status: 304 });
				return Response.json(
					{ error: "unauthorized" },
					{ status: 401, headers: { [AUTH_BROKER_BEARER_REJECTED_HEADER]: "1" } },
				);
			},
			{ preconnect: fetch.preconnect },
		);
		return new AuthBrokerClient({
			url: "http://broker.invalid",
			token: async () => {
				reads += 1;
				if (reads >= failAt) throw failure;
				return BEARER;
			},
			maxRetries: 0,
			fetchImpl,
		});
	}

	async function secondRequestFailure(client: AuthBrokerClient): Promise<unknown> {
		expect(await client.fetchSnapshot({ ifGenerationGt: 1 })).toEqual({ status: 304, generation: 1 });
		return client.fetchSnapshot({ ifGenerationGt: 1 }).then(
			() => undefined,
			(err: unknown) => err,
		);
	}

	for (const [read, failAt] of [
		["the next request's read", 2],
		["the reread after a marked 401", 3],
	] as const) {
		test(`returns no sent bearer in its error from ${read}`, async () => {
			const error = await secondRequestFailure(
				clientWithFailingSource(failAt, new Error(`bearer file unreadable, it held ${BEARER}`)),
			);
			expect(error).toBeInstanceOf(Error);
			expect(String(error)).toContain("bearer file unreadable, it held ");
			for (const shown of [String(error), Bun.inspect(error)]) expect(shown).not.toContain(BEARER);
		});
	}

	test("keeps an error that quotes no bearer as the same object", async () => {
		for (const failAt of [2, 3]) {
			const failure = new Error("bearer file missing");
			expect(await secondRequestFailure(clientWithFailingSource(failAt, failure))).toBe(failure);
		}
	});
});
