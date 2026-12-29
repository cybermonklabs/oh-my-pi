import { Database } from "bun:sqlite";
import * as nodeFs from "node:fs";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	createAuthBrokerClient,
	flushAuthBrokerSnapshotCacheWrites,
	openAuthCredentialStore,
	startAuthBroker,
	AuthBrokerCredentialFileError,
} from "@oh-my-pi/pi-ai/auth-broker";
import { logger } from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "../../utils/src/temp";

async function status(url: string, token?: string, route = "/v1/snapshot"): Promise<number> {
	const res = await fetch(`${url}${route}`, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
		signal: AbortSignal.timeout(1_000),
	});
	await res.body?.cancel();
	return res.status;
}

async function waitForStatus(url: string, token: string, expected: number, route?: string): Promise<void> {
	// The broker rereads the real digest file on its own timer; fake time cannot drive those reads.
	const deadline = Date.now() + 5_000;
	let observed: number | undefined;
	while (true) {
		// One probe slower than its own 1 s limit on a loaded machine says nothing yet; keep polling to the deadline.
		observed = await status(url, token, route).catch((error: unknown) => {
			if (typeof error === "object" && error !== null && "name" in error && error.name === "TimeoutError") {
				return undefined;
			}
			throw error;
		});
		if (observed === expected || Date.now() >= deadline) break;
		await Bun.sleep(25);
	}
	expect(observed).toBe(expected);
}

async function publish(file: string, ...tokens: string[]): Promise<void> {
	const pending = `${file}.new`;
	await Bun.write(pending, tokens.map(token => Bun.SHA256.hash(token, "hex")).join("\n"));
	await fs.rename(pending, file);
}

/** Run event-loop turns until `check` holds, at most 100 of them. No timer runs, so no clock decides the outcome. */
async function turnsUntil(check: () => boolean): Promise<void> {
	for (let turn = 0; turn < 100 && !check(); turn += 1) await nextTurn();
}

/**
 * The outcome of `promise` as text, or `undefined` while it is still pending after at most 100 event-loop turns.
 * Bounded, so the test's own `finally` still runs on a regression: Bun's `expect(promise).rejects` waits past the
 * test timeout for a promise that never settles, and a test that times out skips its `finally`.
 */
async function outcomeWithinTurns(promise: Promise<unknown>): Promise<string | undefined> {
	let outcome: string | undefined;
	void promise.then(String, String).then(text => {
		outcome = text;
	});
	await turnsUntil(() => outcome !== undefined);
	return outcome;
}

interface BrokerRequest {
	request: Request;
	response: Promise<Response>;
}

/** Record in `handled` each request the next broker's server receives, with its answer. Restore the spy after. */
function recordBrokerRequests(handled: BrokerRequest[]) {
	const serve = Bun.serve;
	return spyOn(Bun, "serve").mockImplementation(options => {
		const handle = options.fetch;
		if (!handle) throw new Error("expected the broker to serve through a fetch handler");
		return serve({
			...options,
			fetch(request, server): Promise<Response> {
				const response = Promise.resolve(Reflect.apply(handle, this, [request, server])).then(answer => {
					if (!(answer instanceof Response)) throw new Error("expected the broker to answer every request");
					return answer;
				});
				handled.push({ request, response });
				return response;
			},
		});
	});
}

/** Poll `check` for up to 5 s. It waits on a real socket's progress, which no fake clock drives. */
async function untilSocket(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check() && Date.now() < deadline) await Bun.sleep(10);
}

test("replaces the accepted bearers without restarting and closes retired streams", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "canary-current";
	const next = "canary-next";
	try {
		await publish(file, old);
		const handle = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [old],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		const signal = new AbortController();
		const client = new AuthBrokerClient({ url: handle.url, token: old });
		const stream = client.openSnapshotStream({ signal: signal.signal });
		try {
			expect(await status(handle.url, old)).toBe(200);
			expect(await status(handle.url, next)).toBe(401);
			expect(await status(handle.url)).toBe(401);
			expect((await stream.next()).value?.kind).toBe("snapshot");

			await publish(file, old, next);
			await waitForStatus(handle.url, next, 200);
			expect(await status(handle.url, old)).toBe(200);

			await publish(file, next);
			await waitForStatus(handle.url, old, 401);
			expect(await status(handle.url, old)).toBe(401);
			expect(await status(handle.url, next)).toBe(200);
			await expect(stream.next()).rejects.toThrow("stream ended unexpectedly");
		} finally {
			signal.abort();
			await handle.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 12_000);

test.each([
	"empty",
	"malformed",
	"padded with a space",
	"padded with a blank line",
	"the empty bearer's digest",
	"missing",
	"directory",
])(
	"revokes authorization and existing streams when the live digest file becomes %s",
	async kind => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-invalid-"));
		const file = path.join(dir, "bearers");
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const token = "fixture-bearer";
		try {
			await publish(file, token);
			const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
			const signal = new AbortController();
			const stream = new AuthBrokerClient({ url: broker.url, token }).openSnapshotStream({ signal: signal.signal });
			try {
				expect((await stream.next()).value?.kind).toBe("snapshot");
				switch (kind) {
					case "empty":
						await publish(file);
						break;
					case "malformed":
						await Bun.write(file, "not a digest");
						break;
					case "padded with a space":
						await Bun.write(file, `${Bun.SHA256.hash(token, "hex")} \n`);
						break;
					case "padded with a blank line":
						await Bun.write(file, `${Bun.SHA256.hash(token, "hex")}\n\n`);
						break;
					case "the empty bearer's digest":
						// The current bearer's digest stays: only the empty bearer's digest makes the file invalid.
						await Bun.write(file, `${Bun.SHA256.hash(token, "hex")}\n${Bun.SHA256.hash("", "hex")}\n`);
						break;
					case "missing":
						await fs.unlink(file);
						break;
					case "directory":
						await fs.unlink(file);
						await fs.mkdir(file);
						break;
				}
				await waitForStatus(broker.url, token, 401);
				expect(await status(broker.url)).toBe(401);
				await expect(stream.next()).rejects.toThrow("stream ended unexpectedly");
				if (kind === "directory") await fs.rmdir(file);
				await publish(file, token);
				await waitForStatus(broker.url, token, 200);
			} finally {
				signal.abort();
				await broker.close();
			}
		} finally {
			storage.close();
			await removeWithRetries(dir);
		}
	},
	12_000,
);

test("starts only on one or two digest lines, the last line's newline optional", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-format-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const one = Bun.SHA256.hash("fixture-format-one", "hex");
	const two = Bun.SHA256.hash("fixture-format-two", "hex");
	const empty = Bun.SHA256.hash("", "hex");
	// A broker that starts where it should refuse is closed here, whatever the assertion did.
	const started: AuthBrokerServerHandle[] = [];
	try {
		for (const text of [one, `${one}\n`, `${one}\n${two}`, `${one}\n${two}\n`]) {
			await Bun.write(file, text);
			await startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file }).close();
		}
		for (const text of [
			`${one} `,
			`${one}\n\n`,
			`\n${one}`,
			`${one}\r\n`,
			` ${one}`,
			`${one}\n${two}\n\n`,
			`${one}\n${empty}\n`,
		]) {
			await Bun.write(file, text);
			expect(() => {
				started.push(startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file }));
			}).toThrow("Invalid auth broker bearer digest file");
		}
	} finally {
		for (const broker of started) await broker.close();
		storage.close();
		await removeWithRetries(dir);
	}
});

test("admits in digest mode only a bearer of visible ASCII", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-ascii-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const visible = "fixture-visible";
	// A Latin-1 character passes through an HTTP header; its digest is in the file, but the bearer is refused.
	const latin = "fixture-l\u00e4tin";
	try {
		await publish(file, visible, latin);
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		try {
			expect(await status(broker.url, visible)).toBe(200);
			expect(await status(broker.url, latin)).toBe(401);
			// A nonbreaking space after the right bearer is a different bearer; it is not trimmed away.
			expect(await status(broker.url, `${visible}\u00a0`)).toBe(401);
		} finally {
			await broker.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
});

test("applies a digest file replaced at once after the broker starts", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-first-sample-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-first-current";
	const next = "fixture-first-candidate";
	try {
		await publish(file, old);
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		try {
			// Replaced in the same turn as the start, before any timer or reread of the broker has run.
			nodeFs.writeFileSync(`${file}.new`, Bun.SHA256.hash(next, "hex"));
			nodeFs.renameSync(`${file}.new`, file);
			await waitForStatus(broker.url, next, 200);
			expect(await status(broker.url, old)).toBe(401);
		} finally {
			await broker.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 12_000);

test("reads at most one byte beyond two digest lines of the digest file in each reread, whatever its size", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-bounded-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const token = "fixture-bounded";
	// The bytes each open of the digest file read, recorded when that open closes.
	const loads: number[] = [];
	const open = fs.open;
	const openings = spyOn(fs, "open").mockImplementation(async (...args) => {
		const handle = await open(...args);
		if (args[0] === file) {
			let bytes = 0;
			const read = handle.read.bind(handle);
			const countedRead = async (...options: unknown[]) => {
				const result: fs.FileReadResult<Buffer> = await Reflect.apply(read, undefined, options);
				bytes += result.bytesRead;
				return result;
			};
			spyOn(handle, "read").mockImplementation(countedRead as fs.FileHandle["read"]);
			const close = handle.close.bind(handle);
			spyOn(handle, "close").mockImplementation(async () => {
				loads.push(bytes);
				await close();
			});
		}
		return handle;
	});
	try {
		await publish(file, token);
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		try {
			expect(await status(broker.url, token)).toBe(200);
			await Bun.write(`${file}.new`, `${Bun.SHA256.hash(token, "hex")}\n`.repeat(16_384));
			await fs.rename(`${file}.new`, file);
			await waitForStatus(broker.url, token, 401);
			// A reread of the large file fills the 131-byte buffer and stops; none reads more.
			expect(loads).toContain(131);
			expect(Math.max(...loads)).toBeLessThanOrEqual(131);
		} finally {
			await broker.close();
		}
	} finally {
		openings.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
}, 12_000);

test("rereads the digest file one at a time, keeps answering while a reread is held, and applies nothing from a reread that ends after close", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-held-reread-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const token = "fixture-held-reread";
	const gate = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	let heldOpens = 0;
	const open = fs.open;
	// The broker's reread opens the file and waits here, as on a filesystem that has stalled.
	const openings = spyOn(fs, "open").mockImplementation(async (...args) => {
		if (args[0] !== file) return open(...args);
		heldOpens += 1;
		await gate.promise;
		const handle = await open(...args).catch((error: unknown) => {
			ended.resolve();
			throw error;
		});
		const close = handle.close.bind(handle);
		spyOn(handle, "close").mockImplementation(async () => {
			await close();
			ended.resolve();
		});
		return handle;
	});
	// The test runs the broker's 500 ms poll itself, so a second tick lands while the first reread is held.
	const realSetInterval = globalThis.setInterval;
	let tick: (() => void) | undefined;
	const intervals = spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, ms?: number) => {
		if (ms !== 500) return realSetInterval(handler, ms);
		tick = handler;
		return realSetInterval(() => {}, 2 ** 31 - 1);
	}) as typeof setInterval);
	const warn = spyOn(logger, "warn");
	try {
		await publish(file, token);
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		try {
			expect(heldOpens).toBe(1);
			tick?.();
			tick?.();
			await turnsUntil(() => heldOpens > 1);
			expect(tick).toBeDefined();
			expect(heldOpens).toBe(1);
			expect(await status(broker.url, token)).toBe(200);
		} finally {
			await broker.close();
		}
		// The held reread now reads a file that is invalid, after the broker closed: it must not apply or report it.
		await Bun.write(file, "invalid");
		gate.resolve();
		await ended.promise;
		await nextTurn();
		expect(warn.mock.calls.filter(([message]) => message.includes("bearer digest file is invalid"))).toEqual([]);
	} finally {
		gate.resolve();
		warn.mockRestore();
		intervals.mockRestore();
		openings.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
});

test("rereads the bearer before retrying a failed connection", async () => {
	let active = "fixture-old";
	const seen: (string | null)[] = [];
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => active,
		maxRetries: 1,
		fetchImpl: (async (_url, init) => {
			const authorization = new Headers(init?.headers).get("Authorization");
			seen.push(authorization);
			if (seen.length === 1) {
				active = "fixture-next";
				throw new TypeError("fixture connection dropped before sending");
			}
			return new Response(null, { status: authorization === "Bearer fixture-next" ? 304 : 401 });
		}) as typeof fetch,
	});

	await expect(client.fetchSnapshot()).resolves.toMatchObject({ status: 304 });
	expect(seen).toEqual(["Bearer fixture-old", "Bearer fixture-next"]);
});

test("replays a request spanning retirement only after the live broker rejects it before routing", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-request-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const old = "fixture-current";
	const next = "fixture-candidate";
	let active = old;
	const observed: number[] = [];
	const signal = new AbortController();
	try {
		await publish(file, old, next);
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		try {
			const client = new AuthBrokerClient({
				url: broker.url,
				token: async () => active,
				fetchImpl: (async (input, init) => {
					if (observed.length === 0) {
						entered.resolve();
						await release.promise;
					}
					const res = await fetch(input, init);
					if (res.status === 401) {
						expect(res.headers.get("OMP-Auth-Broker-Bearer-Rejected")).toBe("1");
						expect(res.headers.get("Cache-Control")).toBe("no-store");
					}
					observed.push(res.status);
					return res;
				}) as typeof fetch,
			});
			const request = client.uploadCredential(
				"anthropic",
				{ type: "api_key", key: "fixture-provider-key" },
				signal.signal,
			);
			void request.catch(() => {});
			await entered.promise;
			active = next;
			await publish(file, next);
			await waitForStatus(broker.url, old, 401);
			expect(await status(broker.url, next)).toBe(200);
			release.resolve();
			await request;
			expect(observed).toEqual([401, 200]);
		} finally {
			release.resolve();
			signal.abort();
			await broker.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 10_000);

test("gives a snapshot long-poll that the broker rejected at retirement a fresh timeout for its replay", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-long-poll-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-poll-current";
	const next = "fixture-poll-candidate";
	let active = old;
	const sent: (string | null)[] = [];
	const answered: number[] = [];
	// Resolves once the broker has loaded the store for the poll. From there it reaches its wait with no
	// await, so no file watcher event can run first: the retirement below lands inside the wait.
	const credentials = storage.credentials;
	const reload = credentials.reload.bind(credentials);
	const loaded = Promise.withResolvers<void>();
	let armed = false;
	const gate = spyOn(credentials, "reload").mockImplementation(async () => {
		const result = await reload();
		if (armed) {
			armed = false;
			loaded.resolve();
		}
		return result;
	});
	try {
		await publish(file, old, next);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		try {
			const { generation } = await new AuthBrokerClient({ url: broker.url, token: old }).fetchSnapshot();
			const client = new AuthBrokerClient({
				url: broker.url,
				token: async () => active,
				// Each attempt's budget. The broker rejects the first poll only when its 3 s wait ends,
				// so the 2 s left of the first budget cannot hold the replay's own 3 s wait.
				timeoutMs: 5_000,
				fetchImpl: (async (input, init) => {
					sent.push(new Headers(init?.headers).get("Authorization"));
					const res = await fetch(input, init);
					answered.push(res.status);
					return res;
				}) as typeof fetch,
			});
			armed = true;
			const poll = client.fetchSnapshot({ ifGenerationGt: generation, waitMs: 3_000 });
			void poll.catch(() => {});
			await loaded.promise;
			active = next;
			await publish(file, next);
			await waitForStatus(broker.url, old, 401);
			await expect(poll).resolves.toMatchObject({ status: 304 });
			expect(sent).toEqual([`Bearer ${old}`, `Bearer ${next}`]);
			expect(answered).toEqual([401, 304]);
		} finally {
			await broker.close();
		}
	} finally {
		gate.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
}, 20_000);

test("rejects a stream whose bearer is retired while the broker loads its first snapshot, so the client reopens it", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-stream-start-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-stream-current";
	const next = "fixture-stream-candidate";
	let active = old;
	const sent: (string | null)[] = [];
	// Hold the broker's first store load after the stream opens, so retirement lands inside it.
	const credentials = storage.credentials;
	const reload = credentials.reload.bind(credentials);
	const loading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	const gate = spyOn(credentials, "reload").mockImplementation(async () => {
		if (armed) {
			armed = false;
			loading.resolve();
			await release.promise;
		}
		return reload();
	});
	const signal = new AbortController();
	try {
		await publish(file, old, next);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		try {
			const client = new AuthBrokerClient({
				url: broker.url,
				token: async () => active,
				fetchImpl: (async (input, init) => {
					sent.push(new Headers(init?.headers).get("Authorization"));
					return fetch(input, init);
				}) as typeof fetch,
			});
			armed = true;
			const first = client.openSnapshotStream({ signal: signal.signal }).next();
			void first.catch(() => {});
			await loading.promise;
			active = next;
			await publish(file, next);
			// The bearer check runs before routing and loads nothing, so this probe does not wait on the gate.
			await waitForStatus(broker.url, old, 401, "/v1/unrouted-probe");
			release.resolve();
			expect((await first).value?.kind).toBe("snapshot");
			expect(sent).toEqual([`Bearer ${old}`, `Bearer ${next}`]);
		} finally {
			release.resolve();
			signal.abort();
			await broker.close();
		}
	} finally {
		gate.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
}, 15_000);

test("opens no stream for a client that leaves while the broker loads its first snapshot", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-stream-leave-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const token = "fixture-leaving";
	const credentials = storage.credentials;
	const reload = credentials.reload.bind(credentials);
	const loading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	const gate = spyOn(credentials, "reload").mockImplementation(async () => {
		if (armed) {
			armed = false;
			loading.resolve();
			await release.promise;
		}
		return reload();
	});
	// The broker's own view of each request, to see when it learns that the client left.
	const handled: BrokerRequest[] = [];
	const serving = recordBrokerRequests(handled);
	const info = spyOn(logger, "info");
	try {
		await publish(file, token);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		try {
			armed = true;
			const leaving = new AbortController();
			const opened = fetch(`${broker.url}/v1/snapshot/stream`, {
				headers: { Authorization: `Bearer ${token}` },
				signal: leaving.signal,
			});
			void opened.catch(() => {});
			await loading.promise;
			const stream = handled.find(entry => new URL(entry.request.url).pathname === "/v1/snapshot/stream");
			expect(stream).toBeDefined();
			leaving.abort();
			await untilSocket(() => stream?.request.signal.aborted === true);
			expect(stream?.request.signal.aborted).toBe(true);
			release.resolve();
			expect((await stream?.response)?.status).toBe(499);
			expect(info.mock.calls.filter(([message]) => message === "auth-broker stream opened")).toEqual([]);
		} finally {
			release.resolve();
			await broker.close();
		}
	} finally {
		info.mockRestore();
		serving.mockRestore();
		gate.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
}, 15_000);

test("refuses a credential upload whose bearer is retired while its body is on the way, before it reaches storage", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-upload-retire-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-upload-current";
	const next = "fixture-upload-candidate";
	const provider = "fixture-upload-provider";
	const body = JSON.stringify({ provider, credential: { type: "api_key", key: "fixture-upload-key" } });
	const handled: BrokerRequest[] = [];
	const serving = recordBrokerRequests(handled);
	const encoder = new TextEncoder();
	const rest = Promise.withResolvers<void>();
	// The start of the body goes out with the headers; the rest waits until the old bearer is retired.
	const payload = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(body.slice(0, 10)));
		},
		async pull(controller) {
			await rest.promise;
			controller.enqueue(encoder.encode(body.slice(10)));
			controller.close();
		},
	});
	try {
		await publish(file, old, next);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		try {
			const headers = { "Content-Type": "application/json" };
			const upload = fetch(`${broker.url}/v1/credential`, {
				method: "POST",
				headers: { ...headers, Authorization: `Bearer ${old}` },
				body: payload,
				// Deadlines shorter than the test's own, so a broker that never answers still reaches the cleanup below.
				signal: AbortSignal.timeout(10_000),
			});
			void upload.catch(() => {});
			// The broker has the request, past its bearer check, and waits for the rest of the body.
			const reached = () => handled.some(entry => new URL(entry.request.url).pathname === "/v1/credential");
			await untilSocket(reached);
			expect(reached()).toBe(true);
			await publish(file, next);
			await waitForStatus(broker.url, old, 401);
			rest.resolve();
			const answer = await upload;
			await answer.body?.cancel();
			expect([answer.status, answer.headers.get("OMP-Auth-Broker-Bearer-Rejected")]).toEqual([401, "1"]);
			expect(await storage.keys.get(provider)).toBeUndefined();
			// The same upload with the accepted bearer reaches storage, so the check above can see a stored key.
			const accepted = await fetch(`${broker.url}/v1/credential`, {
				method: "POST",
				headers: { ...headers, Authorization: `Bearer ${next}` },
				body,
				signal: AbortSignal.timeout(5_000),
			});
			await accepted.body?.cancel();
			expect(accepted.ok).toBe(true);
			expect(await storage.keys.get(provider)).toBe("fixture-upload-key");
		} finally {
			rest.resolve();
			await broker.close();
		}
	} finally {
		serving.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
}, 20_000);

test("starts a body route's mutation in the same step as its bearer check, before any other job can run", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-same-step-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const token = "fixture-same-step";
	const provider = "fixture-same-step-provider";
	try {
		// Published before the hash is watched: publishing hashes the bearer too.
		await publish(file, token);
		// In digest mode each bearer check hashes the bearer. The second check of this request, after its body,
		// queues a job; in the broker a digest reread that applies a retirement is such a job. The write must start
		// before it runs.
		let checks = 0;
		let queuedJobRan = false;
		let jobRanBeforeWrite: boolean | undefined;
		const hash = Bun.SHA256.hash;
		const hashing = spyOn(Bun.SHA256, "hash").mockImplementation(((...args: unknown[]) => {
			if (args[0] === token) {
				checks += 1;
				if (checks === 2) {
					queueMicrotask(() => {
						queuedJobRan = true;
					});
				}
			}
			return Reflect.apply(hash, Bun.SHA256, args);
		}) as typeof Bun.SHA256.hash);
		const credentials = storage.credentials;
		const upsert = credentials.upsert.bind(credentials);
		const writes = spyOn(credentials, "upsert").mockImplementation((...args) => {
			jobRanBeforeWrite ??= queuedJobRan;
			return upsert(...args);
		});
		try {
			const broker = startAuthBroker({
				storage,
				bind: "127.0.0.1:0",
				bearerTokens: [],
				bearerDigestsFile: file,
				disableRefresher: true,
			});
			try {
				const answer = await fetch(`${broker.url}/v1/credential`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
					body: JSON.stringify({ provider, credential: { type: "api_key", key: "fixture-same-step-key" } }),
					signal: AbortSignal.timeout(5_000),
				});
				await answer.body?.cancel();
				expect(answer.ok).toBe(true);
				expect(checks).toBe(2);
				expect(jobRanBeforeWrite).toBe(false);
			} finally {
				await broker.close();
			}
		} finally {
			writes.mockRestore();
			hashing.mockRestore();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 15_000);

test("ends a source-backed stream without an error only when the broker says it retired the bearer", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-stream-retire-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-retire-current";
	const next = "fixture-retire-candidate";
	const signal = new AbortController();
	// Passes on the broker's stream up to its first event, then ends it: a close with no `retired` event.
	const endAfterFirstEvent = (async (input, init) => {
		const res = await fetch(input, init);
		const reader = res.body?.getReader();
		const decoder = new TextDecoder();
		let text = "";
		while (reader && !text.includes("\n\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		await reader?.cancel();
		return new Response(text.slice(0, text.indexOf("\n\n") + 2), { status: res.status, headers: res.headers });
	}) as typeof fetch;
	try {
		await publish(file, old, next);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: file,
			disableRefresher: true,
		});
		try {
			const sourced = new AuthBrokerClient({ url: broker.url, token: async () => old }).openSnapshotStream({
				signal: signal.signal,
			});
			const fixed = new AuthBrokerClient({ url: broker.url, token: old }).openSnapshotStream({
				signal: signal.signal,
			});
			let cutBearer = old;
			const cut = new AuthBrokerClient({
				url: broker.url,
				token: async () => cutBearer,
				fetchImpl: endAfterFirstEvent,
			}).openSnapshotStream({ signal: signal.signal });
			expect((await sourced.next()).value?.kind).toBe("snapshot");
			expect((await fixed.next()).value?.kind).toBe("snapshot");
			expect((await cut.next()).value?.kind).toBe("snapshot");
			// The cut client's source has moved to the new bearer, which the broker also accepts: an end without
			// `retired` is still a failure, however the source changed.
			cutBearer = next;
			await expect(cut.next()).rejects.toThrow("stream ended unexpectedly");
			await publish(file, next);
			await waitForStatus(broker.url, old, 401);
			expect(await sourced.next()).toEqual({ done: true, value: undefined });
			// A client with a fixed bearer announces no capability, so it gets no event it cannot parse.
			await expect(fixed.next()).rejects.toThrow("stream ended unexpectedly");
		} finally {
			signal.abort();
			await broker.close();
		}
	} finally {
		storage.close();
		await removeWithRetries(dir);
	}
}, 15_000);

test("accepts `retired` only after the stream's snapshot, and reads nothing after it", async () => {
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const token = "fixture-retired-frames";
	const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
	try {
		const fetched = await new AuthBrokerClient({ url: broker.url, token }).fetchSnapshot();
		if (fetched.status !== 200) throw new Error(`expected a snapshot, got ${fetched.status}`);
		const { snapshot } = fetched;
		const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		const streamOf = (body: string) =>
			new AuthBrokerClient({
				url: broker.url,
				token: async () => token,
				fetchImpl: Object.assign(
					async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
					{ preconnect: fetch.preconnect },
				),
			}).openSnapshotStream();
		const early = streamOf(frame("retired", {}));
		await expect(early.next()).rejects.toThrow("did not start with snapshot");
		// An `entry` after `retired` would fail validation if the client read it.
		const late = streamOf(
			frame("snapshot", { kind: "snapshot", ...snapshot }) +
				frame("retired", {}) +
				frame("entry", { kind: "bogus" }),
		);
		expect((await late.next()).value?.kind).toBe("snapshot");
		expect(await late.next()).toEqual({ done: true, value: undefined });
	} finally {
		await broker.close();
		storage.close();
	}
});

test("answers a digest-mode stream whose store load fails with the broker's own versioned error", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-stream-error-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const token = "fixture-stream-error";
	const credentials = storage.credentials;
	let failing = false;
	const reload = credentials.reload.bind(credentials);
	const gate = spyOn(credentials, "reload").mockImplementation(async () => {
		if (failing) throw new Error("fixture store failure");
		return reload();
	});
	try {
		await publish(file, token);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: file,
			disableRefresher: true,
			version: "fixture-version",
		});
		try {
			failing = true;
			const res = await fetch(`${broker.url}/v1/snapshot/stream`, {
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(5_000),
			});
			expect(res.status).toBe(500);
			expect(res.headers.get("OMP-Auth-Broker-Version")).toBe("fixture-version");
			expect(await res.json()).toEqual({ error: "internal error" });
		} finally {
			await broker.close();
		}
	} finally {
		gate.mockRestore();
		storage.close();
		await removeWithRetries(dir);
	}
}, 10_000);

test("replays a marked rejection without waiting for the rejection's body to be cancelled", async () => {
	let active = "fixture-before";
	const sent: (string | null)[] = [];
	// The rejection's body cancels only after the replay has answered: a client that awaited it would never replay.
	const replayed = Promise.withResolvers<void>();
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => active,
		maxRetries: 0,
		fetchImpl: Object.assign(
			async (_input: unknown, init?: RequestInit) => {
				sent.push(new Headers(init?.headers).get("Authorization"));
				if (sent.length > 1) return new Response(null, { status: 304 });
				active = "fixture-after";
				const body = new ReadableStream({ cancel: () => replayed.promise });
				return new Response(body, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	try {
		// Real time bounds the wait: a client that awaited the cancel would wait here forever.
		const answered = await Promise.race([client.fetchSnapshot(), Bun.sleep(1_000).then(() => "still waiting")]);
		expect(answered).toMatchObject({ status: 304 });
		expect(sent).toEqual(["Bearer fixture-before", "Bearer fixture-after"]);
	} finally {
		replayed.resolve();
	}
}, 2_000);

test("sends the replay of a marked rejection with Connection: close, as the request after an error answer", async () => {
	let active = "fixture-before";
	const connection: (string | null)[] = [];
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => active,
		fetchImpl: Object.assign(
			async (_input: unknown, init?: RequestInit) => {
				connection.push(new Headers(init?.headers).get("Connection"));
				if (connection.length > 1) return new Response(null, { status: 304 });
				active = "fixture-after";
				return new Response(null, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	await expect(client.fetchSnapshot()).resolves.toMatchObject({ status: 304 });
	await expect(client.fetchSnapshot()).resolves.toMatchObject({ status: 304 });
	expect(connection).toEqual([null, "close", null]);
});

test.each([
	["GET", "a credential-file error"],
	["POST", "a credential-file error"],
	["GET", "undefined"],
] as const)(
	"reports a source failure during recovery as it is, without a transport retry (%s, %s)",
	async (method, kind) => {
		let reads = 0;
		const connection: (string | null)[] = [];
		let cancelled = false;
		const failure =
			kind === "undefined" ? undefined : new AuthBrokerCredentialFileError("does not name an existing file");
		const client = new AuthBrokerClient({
			url: "http://127.0.0.1:8765",
			token: async () => {
				reads += 1;
				if (reads === 2) throw failure;
				return "fixture-token";
			},
			fetchImpl: Object.assign(
				async (_input: unknown, init?: RequestInit) => {
					connection.push(new Headers(init?.headers).get("Connection"));
					if (connection.length > 1) return new Response(null, { status: 304 });
					const body = new ReadableStream({
						cancel() {
							cancelled = true;
						},
					});
					return new Response(body, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } });
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const request =
			method === "GET"
				? client.fetchSnapshot()
				: client.uploadCredential("anthropic", { type: "api_key", key: "fixture-provider-key" });
		await expect(request).rejects.toBe(failure);
		expect(reads).toBe(2);
		expect(cancelled).toBe(true);
		// The marked rejection was an error answer, so the next request drops its pooled connection.
		await expect(client.fetchSnapshot()).resolves.toMatchObject({ status: 304 });
		expect(connection).toEqual([null, "close"]);
	},
);

test.each(["the first read", "the reread after a marked rejection"])(
	"settles a request whose caller aborts while %s of the bearer is held, without another fetch",
	async which => {
		const held = Promise.withResolvers<string>();
		let reads = 0;
		let calls = 0;
		const client = new AuthBrokerClient({
			url: "http://127.0.0.1:8765",
			token: () => {
				reads += 1;
				return which === "the first read" || reads > 1 ? held.promise : Promise.resolve("fixture-token");
			},
			fetchImpl: Object.assign(
				async () => {
					calls += 1;
					return new Response(null, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } });
				},
				{ preconnect: fetch.preconnect },
			),
		});
		const caller = new AbortController();
		const request = client.fetchSnapshot({ signal: caller.signal });
		void request.catch(() => {});
		try {
			const started = which === "the first read" ? 1 : 2;
			await turnsUntil(() => reads >= started);
			expect(reads).toBe(started);
			caller.abort();
			expect(await outcomeWithinTurns(request)).toContain("Auth broker request aborted");
			expect(calls).toBe(which === "the first read" ? 0 : 1);
		} finally {
			held.resolve("fixture-late");
		}
	},
);

test("settles a stream open whose caller aborts while its bearer read is held", async () => {
	const held = Promise.withResolvers<string>();
	let reads = 0;
	let calls = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: () => {
			reads += 1;
			return held.promise;
		},
		fetchImpl: Object.assign(
			async () => {
				calls += 1;
				return new Response(null, { status: 500 });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	const caller = new AbortController();
	const stream = client.openSnapshotStream({ signal: caller.signal });
	const first = stream.next();
	void first.catch(() => {});
	try {
		await turnsUntil(() => reads >= 1);
		// The read has started, so the abort reaches the held read rather than the open's first check.
		expect(reads).toBe(1);
		caller.abort();
		expect(await outcomeWithinTurns(first)).toContain("Auth broker request aborted");
		expect(calls).toBe(0);
	} finally {
		held.resolve("fixture-late");
	}
});

test("bounds a timed request's bearer read by the request's timeout", async () => {
	const held = Promise.withResolvers<string>();
	let reads = 0;
	let calls = 0;
	const timeout = new AbortController();
	const timeoutSpy = spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: () => {
			reads += 1;
			return held.promise;
		},
		fetchImpl: Object.assign(
			async () => {
				calls += 1;
				return new Response(null, { status: 304 });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	try {
		const request = client.fetchSnapshot();
		void request.catch(() => {});
		await turnsUntil(() => reads >= 1);
		expect(reads).toBe(1);
		timeout.abort(new DOMException("The operation timed out.", "TimeoutError"));
		expect(await outcomeWithinTurns(request)).toContain("Auth broker bearer read timed out");
		expect(calls).toBe(0);
	} finally {
		timeoutSpy.mockRestore();
		held.resolve("fixture-late");
	}
});

test.each([
	["the first read", "its source fails"],
	["the first read", "its timeout passes"],
	["the reread after a marked rejection", "its source fails"],
	["the reread after a marked rejection", "its timeout passes"],
] as const)(
	"reports %s of the bearer by what ended it, when %s just before the caller aborts",
	async (which, ending) => {
		const held = Promise.withResolvers<string>();
		let reads = 0;
		const timeout = new AbortController();
		const timeoutSpy = spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
		const client = new AuthBrokerClient({
			url: "http://127.0.0.1:8765",
			token: () => {
				reads += 1;
				return which === "the first read" || reads > 1 ? held.promise : Promise.resolve("fixture-token");
			},
			fetchImpl: Object.assign(
				async () => new Response(null, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } }),
				{ preconnect: fetch.preconnect },
			),
		});
		const caller = new AbortController();
		const request = client.fetchSnapshot({ signal: caller.signal });
		void request.catch(() => {});
		try {
			await turnsUntil(() => reads >= (which === "the first read" ? 1 : 2));
			if (ending === "its source fails") held.reject(new Error("fixture source failure"));
			else timeout.abort(new DOMException("The operation timed out.", "TimeoutError"));
			caller.abort();
			expect(await outcomeWithinTurns(request)).toContain(
				ending === "its source fails" ? "fixture source failure" : "Auth broker bearer read timed out",
			);
		} finally {
			timeoutSpy.mockRestore();
			held.resolve("fixture-late");
		}
	},
);

test("gives a long-poll its whole transport timeout after a slow bearer read", async () => {
	// A virtual clock: each AbortSignal.timeout ends once the clock reaches its deadline.
	let now = 0;
	const timers: { deadline: number; controller: AbortController }[] = [];
	const advance = (ms: number): void => {
		now += ms;
		for (const timer of timers) {
			if (timer.deadline <= now)
				timer.controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
		}
	};
	const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
		const controller = new AbortController();
		timers.push({ deadline: now + ms, controller });
		return controller.signal;
	});
	let reads = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		// Each read of the credential file takes 1.5 s, more than the long-poll's one-second margin.
		token: async () => {
			reads += 1;
			advance(1_500);
			return "fixture-token";
		},
		fetchImpl: Object.assign(
			async (_input: unknown, init?: RequestInit) => {
				// The broker answers at the end of its 30 s wait, unless the request's timeout ended it first.
				advance(30_000);
				if (init?.signal?.aborted) throw init.signal.reason;
				return new Response(null, { status: 304 });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	try {
		const poll = client.fetchSnapshot({ ifGenerationGt: 1, waitMs: 30_000 });
		void poll.catch(() => {});
		expect(await outcomeWithinTurns(poll.then(result => result.status))).toBe("304");
		expect(reads).toBe(1);
	} finally {
		timeoutSpy.mockRestore();
	}
});

test("does not read the bearer again for a caller that aborted while the marked rejection was on its way", async () => {
	let reads = 0;
	const caller = new AbortController();
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: () => {
			reads += 1;
			return reads === 1 ? Promise.resolve("fixture-token") : Promise.reject(new Error("fixture source failure"));
		},
		fetchImpl: Object.assign(
			async () => {
				caller.abort();
				return new Response(null, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	const request = client.fetchSnapshot({ signal: caller.signal });
	void request.catch(() => {});
	expect(await outcomeWithinTurns(request)).toContain("Auth broker request aborted");
	expect(reads).toBe(1);
});

test("reports a caller abort as the caller's whatever its reason, NaN included", async () => {
	const held = Promise.withResolvers<string>();
	let reads = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: () => {
			reads += 1;
			return held.promise;
		},
		fetchImpl: Object.assign(async () => new Response(null, { status: 304 }), { preconnect: fetch.preconnect }),
	});
	const caller = new AbortController();
	const request = client.fetchSnapshot({ signal: caller.signal });
	void request.catch(() => {});
	try {
		await turnsUntil(() => reads >= 1);
		caller.abort(Number.NaN);
		expect(await outcomeWithinTurns(request)).toContain("Auth broker request aborted");
	} finally {
		held.resolve("fixture-late");
	}
});

test.each([
	["returns a promise it holds", (held: Promise<string>) => held],
	[
		"throws",
		(): Promise<string> => {
			throw new Error("fixture source failure");
		},
	],
	["returns a rejected promise", () => Promise.reject(new Error("fixture source failure"))],
])("reports a caller abort for a request whose bearer source aborts the caller, then %s", async (_case, after) => {
	const held = Promise.withResolvers<string>();
	let calls = 0;
	const caller = new AbortController();
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: () => {
			caller.abort();
			return after(held.promise);
		},
		fetchImpl: Object.assign(
			async () => {
				calls += 1;
				return new Response(null, { status: 304 });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	try {
		const request = client.fetchSnapshot({ signal: caller.signal });
		void request.catch(() => {});
		expect(await outcomeWithinTurns(request)).toContain("Auth broker request aborted");
		// An unhandled rejection is reported after the turn it happened in.
		await nextTurn();
		await nextTurn();
		expect(unhandled).toEqual([]);
		expect(calls).toBe(0);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		held.resolve("fixture-late");
	}
});

test("sends Connection: close on a request made while a marked rejection's bearer is read again", async () => {
	const held = Promise.withResolvers<string>();
	let reads = 0;
	const connections: (string | null)[] = [];
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: () => {
			reads += 1;
			if (reads === 1) return Promise.resolve("fixture-before");
			return reads === 2 ? held.promise : Promise.resolve("fixture-after");
		},
		fetchImpl: Object.assign(
			async (_input: unknown, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				connections.push(headers.get("connection"));
				return headers.get("authorization") === "Bearer fixture-before"
					? new Response(null, { status: 401, headers: { "OMP-Auth-Broker-Bearer-Rejected": "1" } })
					: new Response(null, { status: 304 });
			},
			{ preconnect: fetch.preconnect },
		),
	});
	const first = client.fetchSnapshot();
	void first.catch(() => {});
	try {
		await turnsUntil(() => reads >= 2);
		// The error answer has arrived and the first request is reading its bearer again: this request comes next.
		expect(await outcomeWithinTurns(client.fetchSnapshot().then(result => result.status))).toBe("304");
		held.resolve("fixture-after");
		expect(await outcomeWithinTurns(first.then(result => result.status))).toBe("304");
		expect(connections).toEqual([null, "close", "close"]);
	} finally {
		held.resolve("fixture-after");
	}
});

test("arms Connection: close for the next request in the step that receives an error answer, as on the base", async () => {
	const answer = Promise.withResolvers<Response>();
	const connections: (string | null)[] = [];
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: "fixture-static",
		fetchImpl: Object.assign(
			(_input: unknown, init?: RequestInit) => {
				connections.push(new Headers(init?.headers).get("connection"));
				return connections.length === 1 ? answer.promise : Promise.resolve(new Response(null, { status: 304 }));
			},
			{ preconnect: fetch.preconnect },
		),
	});
	const failed = client.fetchSnapshot();
	void failed.catch(() => {});
	await turnsUntil(() => connections.length === 1);
	let next: Promise<unknown> | undefined;
	// The step that receives the error answer is queued first; the next request is made in the step after it.
	answer.resolve(new Response("fixture failure", { status: 500 }));
	queueMicrotask(() => {
		next = client.fetchSnapshot().then(result => result.status);
	});
	expect(await outcomeWithinTurns(failed)).toContain("500");
	expect(await outcomeWithinTurns(next ?? Promise.reject(new Error("no next request")))).toBe("304");
	expect(connections).toEqual([null, "close"]);
});

test("a client that reads its bearer from a source follows no redirect, also for its health check", async () => {
	const redirects: RequestInit["redirect"][] = [];
	const fetchImpl = Object.assign(
		async (_input: unknown, init?: RequestInit) => {
			redirects.push(init?.redirect);
			return Response.json({ ok: true, version: "fixture" });
		},
		{ preconnect: fetch.preconnect },
	);
	await new AuthBrokerClient({ url: "http://127.0.0.1:8765", token: async () => "fixture", fetchImpl }).healthz();
	await new AuthBrokerClient({ url: "http://127.0.0.1:8765", token: "fixture", fetchImpl }).healthz();
	expect(redirects).toEqual(["error", undefined]);
});

test("a file-backed client reads its credential again when a replacement lands between the link check and the open", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-replaced-"));
	const file = path.join(dir, "client.json");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-replaced-current";
	const next = "fixture-replaced-candidate";
	const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [next], disableRefresher: true });
	const writeClient = async (token: string) => {
		await fs.writeFile(`${file}.new`, JSON.stringify({ url: broker.url, token }), { mode: 0o600 });
		await fs.rename(`${file}.new`, file);
	};
	// Platforms without O_NOFOLLOW check the path with lstat before they open it.
	const noFollow = Object.getOwnPropertyDescriptor(nodeFs.constants, "O_NOFOLLOW");
	const lstat = fs.lstat;
	let replaced = false;
	const linkCheck = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
		const stats = await lstat(...args);
		if (!replaced && args[0] === file) {
			replaced = true;
			await writeClient(next);
		}
		return stats;
	}) as unknown as typeof fs.lstat);
	try {
		await writeClient(old);
		const client = createAuthBrokerClient({ url: broker.url, token: old, credentialFile: file });
		Object.defineProperty(nodeFs.constants, "O_NOFOLLOW", {
			configurable: true,
			enumerable: true,
			writable: true,
			...noFollow,
			value: 0,
		});
		try {
			expect((await client.fetchSnapshot()).status).toBe(200);
		} finally {
			if (noFollow) Object.defineProperty(nodeFs.constants, "O_NOFOLLOW", noFollow);
			else Reflect.deleteProperty(nodeFs.constants, "O_NOFOLLOW");
		}
		expect(replaced).toBe(true);
	} finally {
		linkCheck.mockRestore();
		await broker.close();
		storage.close();
		await removeWithRetries(dir);
	}
}, 10_000);

test("does not replay a rotating bearer mutation after an ambiguous transport failure", async () => {
	let calls = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => "fixture-token",
		fetchImpl: Object.assign(
			async () => {
				calls += 1;
				throw new TypeError("connection closed before the write outcome arrived");
			},
			{ preconnect: fetch.preconnect },
		),
	});
	await expect(
		client.uploadCredential("anthropic", { type: "api_key", key: "fixture-provider-key" }),
	).rejects.toThrow();
	expect(calls).toBe(1);
});

test.each([
	{ preRoute: false, changes: true, attempts: 1 },
	{ preRoute: true, changes: false, attempts: 1 },
	{ preRoute: true, changes: true, attempts: 2 },
])("limits replay to a marked rejection and a changed bearer: %o", async ({ preRoute, changes, attempts }) => {
	let calls = 0;
	const client = new AuthBrokerClient({
		url: "http://127.0.0.1:8765",
		token: async () => `fixture-${changes ? calls : 0}`,
		fetchImpl: Object.assign(
			async () => {
				calls++;
				return new Response(null, {
					status: 401,
					headers: preRoute ? { "OMP-Auth-Broker-Bearer-Rejected": "1" } : {},
				});
			},
			{ preconnect: fetch.preconnect },
		),
	});
	await expect(
		client.uploadCredential("anthropic", { type: "api_key", key: "fixture-provider-key" }),
	).rejects.toHaveProperty("status", 401);
	expect(calls).toBe(attempts);
});

test("does not start unauthenticated when an explicit digest file is empty", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-empty-"));
	const file = path.join(dir, "bearers");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	let handle: AuthBrokerServerHandle | undefined;
	try {
		await publish(file);
		expect(() => {
			handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [], bearerDigestsFile: file });
		}).toThrow("bearer digest file");
	} finally {
		await handle?.close();
		storage.close();
		await removeWithRetries(dir);
	}
});

test("a file-backed client follows its file's bearer, keeps its broker URL and writes no snapshot cache", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-file-"));
	const digests = path.join(dir, "bearers");
	const file = path.join(dir, "client.json");
	const cachePath = path.join(dir, "snapshot.enc");
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const old = "fixture-file-current";
	const next = "fixture-file-next";
	const writeClient = async (url: string, token: string) => {
		await fs.writeFile(`${file}.new`, JSON.stringify({ url, token }), { mode: 0o600 });
		await fs.rename(`${file}.new`, file);
	};
	const savedTtl = process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS;
	try {
		await publish(digests, old);
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			bearerDigestsFile: digests,
			disableRefresher: true,
		});
		try {
			await writeClient(broker.url, old);
			const config = { url: broker.url, token: old, credentialFile: file };
			// A cache that would be written for a static bearer.
			process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "60000";
			const { store } = await openAuthCredentialStore({ brokerConfig: config, cachePath, agentDir: dir });
			try {
				const client = createAuthBrokerClient(config);
				await publish(digests, next);
				await waitForStatus(broker.url, old, 401);
				await writeClient(broker.url, next);
				expect((await client.fetchSnapshot()).status).toBe(200);
				await flushAuthBrokerSnapshotCacheWrites();
				expect(await Bun.file(cachePath).exists()).toBe(false);

				await writeClient("http://127.0.0.1:1", next);
				await expect(client.fetchSnapshot()).rejects.toThrow("changed its broker URL");
			} finally {
				store.close();
			}
		} finally {
			await broker.close();
		}
	} finally {
		if (savedTtl === undefined) delete process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS;
		else process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = savedTtl;
		storage.close();
		await removeWithRetries(dir);
	}
}, 10_000);

test.each(["/", "/ "])(
	"a file-backed client takes its configured broker URL with %j added as its file's, and sends to it",
	async suffix => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-bearers-file-url-"));
		const file = path.join(dir, "client.json");
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		const token = "fixture-file-url";
		try {
			const broker = startAuthBroker({
				storage,
				bind: "127.0.0.1:0",
				bearerTokens: [token],
				disableRefresher: true,
			});
			try {
				await fs.writeFile(file, JSON.stringify({ url: broker.url, token }), { mode: 0o600 });
				const client = createAuthBrokerClient({ url: `${broker.url}${suffix}`, token, credentialFile: file });
				expect((await client.fetchSnapshot()).status).toBe(200);
			} finally {
				await broker.close();
			}
		} finally {
			storage.close();
			await removeWithRetries(dir);
		}
	},
);
