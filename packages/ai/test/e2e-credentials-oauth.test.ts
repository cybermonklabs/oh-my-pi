/**
 * The auth file the live-provider legs read (oauth.ts `resolveApiKey`), checked offline: a fresh stored OAuth login is
 * used as stored, and an expired one is refreshed once, as the product's AuthStorage refreshes one, and saved back. The
 * file gets the credentials the endpoint sent, never the mask a test reads. One kernel lock covers the read, the
 * refresh and the save, so a second writer, in this process or another, waits and uses what the first saved: the
 * endpoint is asked once. The system frees the lock of a writer that was killed, and a lock file's text (an old
 * helper's process id) holds nothing. A lock another process holds is never taken: the login is not refreshed or saved,
 * and the loss names the lock. A login a writer that takes no lock saved during the exchange is kept and used; one it
 * saved after the last read is kept beside the file and the loss is told, by the one-call swap and by the
 * link-then-rename where a filesystem cannot swap; a writer killed right after its swap leaves that login on disk, the
 * next save keeps it, and the next process tells it with what to do. A save killed in the Windows swap's recovery from
 * error 1177 (stood in for) leaves no auth file: the next process puts back the file it replaced, keeps the login it
 * got, and tells both; with no new file of that save beside it nothing is put back, and an auth file that is there is
 * never replaced. A file a live save has not yet removed is not told. A loss reaches a run's summary as a failing test
 * of the file that asked for the login; a newer login used is a stderr note. A refresh the endpoint refuses is reported
 * without the refresh token. A reader never sees part of the file, and the new file of a writer that was killed is
 * removed.
 */
import { expect, it, spyOn } from "bun:test";
import type { PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { isFileLockHeld, TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

it("uses a fresh stored OAuth login as stored, and refreshes an expired one once and saves it back", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const file = join(scratch.path(), "auth.json");
	const access = `oauth-access-${crypto.randomUUID()}`;
	const refresh = `oauth-refresh-${crypto.randomUUID()}`;
	const replacement = `oauth-replacement-${crypto.randomUUID()}`;
	await withEnv({ E2E: "1", OMP_TEST_AUTH_DB: file, OMP_TEST_OPENAI_API_KEY: "sk-oauth-row-key" }, async () => {
		// Loaded here, after OMP_TEST_AUTH_DB is set: a helper that read it when it loaded sees this file too.
		const { e2eApiKey, resolveApiKey } = await import("./oauth");
		// Wrap fetch for masking before this row swaps it, so the swap back restores the masking wrapper.
		e2eApiKey("OPENAI_API_KEY");
		const realFetch = globalThis.fetch;
		const tokenRequests: string[] = [];
		globalThis.fetch = Object.assign(
			async (input: Parameters<typeof fetch>[0]) => {
				const url = new URL(input instanceof Request ? input.url : input);
				tokenRequests.push(url.pathname);
				return Response.json({ access_token: replacement, refresh_token: refresh, expires_in: 3600 });
			},
			{ preconnect: realFetch.preconnect },
		);
		try {
			await Bun.write(
				file,
				JSON.stringify({ "openai-codex": { type: "oauth", access, refresh, expires: Date.now() + 600_000 } }),
			);
			expect((await resolveApiKey("openai-codex")) === access).toBe(true);
			expect(tokenRequests).toEqual([]);

			await Bun.write(
				file,
				JSON.stringify({ "openai-codex": { type: "oauth", access, refresh, expires: Date.now() - 600_000 } }),
			);
			const outcome = await resolveApiKey("openai-codex").then(
				key => ({ refreshed: key === replacement, error: undefined }),
				(error: Error) => ({ refreshed: false, error: error.message }),
			);
			expect({ ...outcome, tokenRequests }).toEqual({
				refreshed: true,
				error: undefined,
				tokenRequests: ["/oauth/token"],
			});
			const saved: unknown = await Bun.file(file).json();
			expect(JSON.stringify(saved).includes(replacement)).toBe(true);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

it("saves the credentials the endpoint sent, a refresh token it returned unchanged included, never a mask", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const file = join(scratch.path(), "auth.json");
	const requested: boolean[] = [];
	const access = `access-${crypto.randomUUID()}`;
	const sent = `refresh-sent-${crypto.randomUUID()}`;
	const rotated = `refresh-rotated-${crypto.randomUUID()}`;
	let replyWith = rotated;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requested.push(new URLSearchParams(await request.text()).get("refresh_token") === sent);
			return Response.json({ access_token: access, refresh_token: replyWith, expires_in: 3600 });
		},
	});
	try {
		await withEnv(
			{ E2E: "1", OMP_TEST_OPENAI_API_KEY: `sk-oauth-row-${crypto.randomUUID()}`, OMP_TEST_AUTH_DB: file },
			async () => {
				const { e2eApiKey, resolveApiKey } = await import("./oauth");
				// Wrap fetch for masking first: the endpoint's answer goes through the mask under the loopback shim below.
				expect(Boolean(e2eApiKey("OPENAI_API_KEY"))).toBe(true);
				const maskedFetch = globalThis.fetch;
				globalThis.fetch = Object.assign(
					(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
						const url = new URL(input instanceof Request ? input.url : input);
						if (url.hostname !== "auth.openai.com" || url.pathname !== "/oauth/token") {
							throw new Error("unexpected endpoint");
						}
						return maskedFetch(`http://127.0.0.1:${server.port}${url.pathname}`, init);
					},
					{ preconnect: maskedFetch.preconnect },
				);
				try {
					const expired = {
						type: "oauth",
						access: "expired-access",
						refresh: sent,
						expires: Date.now() - 600_000,
					};
					const outcomes = [];
					// The second exchange returns the refresh token it was sent; by then the mask knows it and the access token.
					for (const returned of [rotated, sent]) {
						replyWith = returned;
						await Bun.write(file, JSON.stringify({ "openai-codex": expired }));
						const returnedAccess = await resolveApiKey("openai-codex");
						const saved = (await Bun.file(file).json())["openai-codex"];
						outcomes.push({
							accessUsable: returnedAccess === access,
							accessPersisted: saved.access === access,
							tokenPersisted: saved.refresh === returned,
							maskPersisted: JSON.stringify(saved).includes("[openai-codex"),
						});
					}
					const persisted = {
						accessUsable: true,
						accessPersisted: true,
						tokenPersisted: true,
						maskPersisted: false,
					};
					expect({ requested, outcomes }).toEqual({ requested: [true, true], outcomes: [persisted, persisted] });
				} finally {
					globalThis.fetch = maskedFetch;
				}
			},
		);
	} finally {
		await server.stop(true);
	}
});

it("keeps another login a writer saved while the refresh exchange was pending", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const file = join(scratch.path(), "auth.json");
	const fresh = `new-access-${crypto.randomUUID()}`;
	const newOther = `new-other-${crypto.randomUUID()}`;
	const old = {
		"openai-codex": { type: "oauth", access: "old-access", refresh: "old-refresh", expires: Date.now() - 600_000 },
		anthropic: { type: "api_key", key: "old-other" },
	};
	await Bun.write(file, JSON.stringify(old));
	const entered = Promise.withResolvers<string>();
	const permit = Promise.withResolvers<void>();
	const originalFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: Parameters<typeof fetch>[0]) => {
			entered.resolve(new URL(input instanceof Request ? input.url : input).pathname);
			await permit.promise;
			return Response.json({ access_token: fresh, refresh_token: "new-refresh", expires_in: 3600 });
		},
		{ preconnect: originalFetch.preconnect },
	);
	try {
		await withEnv({ E2E: "1", OMP_TEST_AUTH_DB: file }, async () => {
			const { resolveApiKey } = await import("./oauth");
			const pending = resolveApiKey("openai-codex");
			try {
				const endpoint = await Promise.race([entered.promise, pending.then(() => "no exchange")]);
				expect(endpoint).toBe("/oauth/token");
				await Bun.write(file, JSON.stringify({ ...old, anthropic: { type: "api_key", key: newOther } }));
				expect((await Bun.file(file).json()).anthropic.key === newOther).toBe(true);
			} finally {
				permit.resolve();
			}
			expect((await pending) === fresh).toBe(true);
			const saved = await Bun.file(file).json();
			expect({
				codexUpdated: saved["openai-codex"].access === fresh,
				otherPreserved: saved.anthropic.key === newOther,
				lockReleased: !isFileLockHeld(file),
			}).toEqual({ codexUpdated: true, otherPreserved: true, lockReleased: true });
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

/** The refresh token of the expired login each process row starts from. */
const initialRefresh = "fixture-refresh-initial";

/**
 * ./helpers/swap-file.ts, which the auth-file write swaps the file in through; undefined where the helper replaces the
 * file another way.
 */
const swapModule = await import("./helpers/swap-file").catch(() => undefined);

/** A resolveApiKey call in a process of its own (./fixtures/e2e-credentials-oauth-worker.ts). */
interface OAuthWorker {
	result(): Promise<{ access?: string; error?: string }>;
	/** What the worker wrote to stderr, once it ended. */
	said(): Promise<string>;
	/** Whether the worker still runs. */
	running(): boolean;
	/** Settles when the worker is about to ask for the login. */
	resolving(): Promise<void>;
	/**
	 * What the worker said once it stopped inside its write (`ready for kill`, `paused`) or took the lock (`held`), or
	 * how it ended without stopping there.
	 */
	stoppedInWrite(): Promise<unknown>;
	/** Let a `pause-in-write` worker go on with its write. */
	resume(): void;
	kill(): Promise<number>;
}

async function seedExpiredLogin(file: string): Promise<void> {
	await Bun.write(
		file,
		JSON.stringify({
			"openai-codex": {
				type: "oauth",
				access: "fixture-expired",
				refresh: initialRefresh,
				expires: Date.now() - 600_000,
			},
			anthropic: { type: "api_key", key: "fixture-unrelated" },
		}),
	);
}

function resolveInAnotherProcess(file: string, origin: string, mode = "refresh"): OAuthWorker {
	const stopped = Promise.withResolvers<unknown>();
	const started = Promise.withResolvers<void>();
	const worker = join(import.meta.dir, "fixtures", "e2e-credentials-oauth-worker.ts");
	const child = Bun.spawn([process.execPath, worker, origin, mode], {
		env: { ...process.env, E2E: "1", OMP_TEST_AUTH_DB: file },
		stdout: "pipe",
		stderr: "pipe",
		ipc: message => (message === "resolving" ? started.resolve() : stopped.resolve(message)),
	});
	const exited = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return {
		async result() {
			const [code, stdout, stderr] = await exited;
			if (code !== 0) throw new Error(`OAuth worker exit ${code}: ${stderr}`);
			return JSON.parse(stdout) as { access?: string; error?: string };
		},
		async said() {
			return (await exited)[2];
		},
		running() {
			return child.exitCode === null && child.signalCode === null;
		},
		async resolving() {
			await Promise.race([
				started.promise,
				exited.then(([code, , stderr]) => {
					throw new Error(`the OAuth worker ended (${code}) before it asked for the login: ${stderr}`);
				}),
			]);
		},
		async stoppedInWrite() {
			return await Promise.race([stopped.promise, exited.then(([code, , stderr]) => ({ exited: code, stderr }))]);
		},
		resume() {
			// A worker that already ended has no channel left to send on.
			if (child.exitCode === null && child.signalCode === null) child.send("resume");
		},
		async kill() {
			if (child.exitCode === null) child.kill("SIGKILL");
			return (await exited)[0];
		},
	};
}

async function savedLogins(file: string) {
	return (await Bun.file(file).json()) as {
		"openai-codex": { access: string; refresh: string };
		anthropic: { key: string };
	};
}

/**
 * A loopback token endpoint that issues rotation `n` to its `n`th exchange, holding the first until released; with
 * `reuse`, it gives back the refresh token it was sent, as an endpoint that does not rotate it.
 */
function tokenEndpoint(holdFirst: boolean, reuse = false) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const sentTokens: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const sent = new URLSearchParams(await request.text()).get("refresh_token") ?? "<missing>";
			const n = sentTokens.push(sent);
			if (n === 1) {
				entered.resolve();
				if (holdFirst) await release.promise;
			}
			return Response.json({
				access_token: `fixture-access-${n}`,
				refresh_token: reuse ? sent : `fixture-refresh-${n}`,
				expires_in: 3600,
			});
		},
	});
	return { server, entered, release, sentTokens };
}

/**
 * Whether a second writer made an exchange of its own within `ms` (`sentTokens` grew past `before`): a writer that
 * waits for the lock asks the endpoint nothing.
 */
async function exchangedWithin(sentTokens: string[], before: number, ms: number): Promise<boolean> {
	const until = performance.now() + ms;
	while (sentTokens.length <= before && performance.now() < until) await Bun.sleep(10);
	return sentTokens.length > before;
}

/** The names of the files beside the auth file a write left: new files, swapped-out files and kept logins. */
async function besideAuthFile(directory: string) {
	const names = await fs.readdir(directory);
	return {
		leftovers: names.filter(name => /^auth\.json\.\d+\.[0-9a-f-]{36}\.(tmp|old)$/.test(name)),
		kept: names.filter(name => name.startsWith("auth.json.replaced-")),
	};
}

for (const overlap of [false, true]) {
	it(`a second process that wants the login ${overlap ? "while the first refreshes it waits for the first's save" : "after the first saved it"} and uses it: the endpoint is asked once`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		await seedExpiredLogin(file);
		const { server, entered, release, sentTokens } = tokenEndpoint(overlap);
		const first = resolveInAnotherProcess(file, server.url.origin);
		let second: OAuthWorker | undefined;
		try {
			await Promise.race([
				entered.promise,
				first.result().then(outcome => {
					throw new Error(`no first exchange: ${JSON.stringify(outcome)}`);
				}),
			]);
			if (!overlap) expect((await first.result()).access).toBe("fixture-access-1");
			second = resolveInAnotherProcess(file, server.url.origin);
			await second.resolving();
			// Control: a second process that read the file now would make an exchange of its own within this time.
			const exchanged = await exchangedWithin(sentTokens, 1, 1500);
			release.resolve();
			const outcomes = { first: (await first.result()).access, second: (await second.result()).access };
			const saved = await savedLogins(file);
			expect({
				exchanged,
				outcomes,
				refresh: saved["openai-codex"].refresh,
				unrelated: saved.anthropic.key,
				sentTokens,
				said: {
					first: (await first.said()).includes("oauth.ts:"),
					second: (await second.said()).includes("oauth.ts:"),
				},
			}).toEqual({
				exchanged: false,
				outcomes: { first: "fixture-access-1", second: "fixture-access-1" },
				refresh: "fixture-refresh-1",
				unrelated: "fixture-unrelated",
				sentTokens: [initialRefresh],
				said: { first: false, second: false },
			});
		} finally {
			release.resolve();
			await first.kill();
			await second?.kill();
			await server.stop(true);
		}
	}, 30_000);
}

for (const aged of [false, true]) {
	it(`a second process waits while the first holds the lock inside its write, ${aged ? "however old the lock file" : "with a fresh lock file"}: it asks the endpoint nothing and uses the login the first saved`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		const lock = `${file}.lock`;
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		// The first writer stops inside its write, its lock held and its new file made.
		const first = resolveInAnotherProcess(file, server.url.origin, "pause-in-write");
		let second: OAuthWorker | undefined;
		try {
			expect(await first.stoppedInWrite()).toBe("paused");
			expect({
				lock: await Bun.file(lock).exists(),
				leftovers: (await besideAuthFile(scratch.path())).leftovers.length,
			}).toEqual({
				lock: true,
				leftovers: 1,
			});
			if (aged) {
				const stale = new Date(Date.now() - 3_600_000);
				await fs.utimes(lock, stale, stale);
			}
			second = resolveInAnotherProcess(file, server.url.origin);
			await second.resolving();
			// Control: a second process that read the file now would make an exchange of its own within this time.
			const exchanged = await exchangedWithin(sentTokens, 1, 1500);
			const waiting = {
				exchanged,
				second: second.running(),
				saved: (await savedLogins(file))["openai-codex"].refresh,
			};
			first.resume();
			const outcomes = { first: (await first.result()).access, second: (await second.result()).access };
			const saved = await savedLogins(file);
			expect({
				waiting,
				outcomes,
				refresh: saved["openai-codex"].refresh,
				unrelated: saved.anthropic.key,
				sentTokens,
				beside: await besideAuthFile(scratch.path()),
				lockHeld: isFileLockHeld(file),
				said: {
					first: (await first.said()).includes("oauth.ts:"),
					second: (await second.said()).includes("oauth.ts:"),
				},
			}).toEqual({
				waiting: { exchanged: false, second: true, saved: initialRefresh },
				outcomes: { first: "fixture-access-1", second: "fixture-access-1" },
				refresh: "fixture-refresh-1",
				unrelated: "fixture-unrelated",
				sentTokens: [initialRefresh],
				beside: { leftovers: [], kept: [] },
				lockHeld: false,
				said: { first: false, second: false },
			});
		} finally {
			first.resume();
			await first.kill();
			await second?.kill();
			await server.stop(true);
		}
	}, 30_000);
}

for (const mode of ["before-write", "after-truncate"] as const) {
	it(`never shows a reader part of the auth file, and frees the lock and removes the new file of a writer killed ${mode === "before-write" ? "before it wrote" : "half way through its write"}`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const writer = resolveInAnotherProcess(file, server.url.origin, mode);
		let recovery: OAuthWorker | undefined;
		try {
			expect(await writer.stoppedInWrite()).toBe("ready for kill");
			// What a reader opens while the writer is stopped: the whole file it replaces, not part of the new one.
			const during = await Bun.file(file).text();
			const whole = (() => {
				try {
					return (JSON.parse(during) as { "openai-codex"?: { refresh?: string } })["openai-codex"]?.refresh;
				} catch {
					return "<part of a file>";
				}
			})();
			expect(whole).toBe(initialRefresh);
			await writer.kill();
			await Bun.write(`${file}.backup`, "kept");
			await Bun.write(join(scratch.path(), "notes.tmp"), "kept");
			// Control: the killed writer left its new file.
			expect((await besideAuthFile(scratch.path())).leftovers.length).toBe(1);
			const started = performance.now();
			recovery = resolveInAnotherProcess(file, server.url.origin);
			const recovered = await recovery.result();
			expect({
				...recovered,
				sentTokens,
				lockHeld: isFileLockHeld(file),
				promptly: performance.now() - started < 10_000,
			}).toEqual({
				access: "fixture-access-2",
				sentTokens: [initialRefresh, initialRefresh],
				lockHeld: false,
				promptly: true,
			});
			const saved = await savedLogins(file);
			expect({ refresh: saved["openai-codex"].refresh, unrelated: saved.anthropic.key }).toEqual({
				refresh: "fixture-refresh-2",
				unrelated: "fixture-unrelated",
			});
			expect({
				beside: await besideAuthFile(scratch.path()),
				backup: await Bun.file(`${file}.backup`).exists(),
				notes: await Bun.file(join(scratch.path(), "notes.tmp")).exists(),
			}).toEqual({ beside: { leftovers: [], kept: [] }, backup: true, notes: true });
		} finally {
			await writer.kill();
			await recovery?.kill();
			await server.stop(true);
		}
	}, 30_000);
}

/** ./oauth.ts as a row in this process uses it. */
interface InThisProcess {
	resolveApiKey(provider: string): Promise<string | undefined>;
	/** The losses the helper told so far (none where the helper tells none). */
	told(): string[];
}

/**
 * Run `run` with resolveApiKey of ./oauth.ts in this process, the auth file `file`, and each token exchange sent to the
 * loopback endpoint at `origin`.
 */
async function inThisProcess(
	file: string,
	origin: string,
	run: (oauth: InThisProcess) => Promise<void>,
): Promise<void> {
	await withEnv({ E2E: "1", OMP_TEST_AUTH_DB: file, OMP_TEST_OPENAI_API_KEY: "sk-oauth-row-key" }, async () => {
		// Loaded here, after OMP_TEST_AUTH_DB is set, as the first row loads it: a helper that read it when it loaded
		// sees this file too.
		const oauth = await import("./oauth");
		// Wrap fetch for masking before this row swaps it, so the swap back restores the masking wrapper.
		oauth.e2eApiKey("OPENAI_API_KEY");
		const losses = (oauth as { authFileLosses?: () => readonly string[] }).authFileLosses;
		const before = losses?.().length ?? 0;
		const maskedFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.hostname !== "auth.openai.com" || url.pathname !== "/oauth/token") {
					throw new Error("unexpected OAuth endpoint");
				}
				return maskedFetch(`${origin}/oauth/token`, init);
			},
			{ preconnect: maskedFetch.preconnect },
		);
		try {
			await run({ resolveApiKey: oauth.resolveApiKey, told: () => [...(losses?.() ?? [])].slice(before) });
		} finally {
			globalThis.fetch = maskedFetch;
		}
	});
}

/**
 * Stop the first write over `file` just before it lands, after every read before it: in the swap
 * (./helpers/swap-file.ts), or in a rename over the file where the helper has no swap. With `unsupported`, the swap
 * then reports that the filesystem cannot swap, and the helper takes its other way.
 */
function stopAtTheWrite(file: string, unsupported = false) {
	const arrived = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let stops = 1;
	const stop = async () => {
		arrived.resolve();
		await resume.promise;
	};
	const rename = fs.rename.bind(fs);
	const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (to === file && stops > 0) {
			stops--;
			await stop();
		}
		return rename(from, to);
	});
	const swap = swapModule?.fileSwap;
	const swapInto = swap?.swapInto.bind(swap);
	/** What each swap over the file answered. */
	const swaps: string[] = [];
	const swapSpy =
		swap &&
		swapInto &&
		spyOn(swap, "swapInto").mockImplementation(async (replacement, target, old) => {
			if (target === file && stops > 0) {
				stops--;
				await stop();
				if (unsupported) {
					swaps.push("unsupported (the row's answer)");
					return "unsupported";
				}
			}
			const swapped = await swapInto(replacement, target, old);
			if (target === file) swaps.push(swapped);
			return swapped;
		});
	return {
		arrived,
		resume,
		swaps,
		/** A rename over the file that is not stopped. */
		rename,
		restore() {
			resume.resolve();
			swapSpy?.mockRestore();
			renameSpy.mockRestore();
		},
	};
}

it("reports a refresh the endpoint refuses with the endpoint's reason, and masks the refresh token it repeats", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const file = join(scratch.path(), "auth.json");
	const refresh = `oauth-refresh-${crypto.randomUUID()}`;
	let echo = false;
	const sentTokens: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const sent = new URLSearchParams(await request.text()).get("refresh_token") ?? "<missing>";
			sentTokens.push(sent);
			const reason = echo ? `endpoint refused ${sent}` : "endpoint refused the login";
			return Response.json({ error: "invalid_grant", error_description: reason }, { status: 400 });
		},
	});
	try {
		await inThisProcess(file, server.url.origin, async ({ resolveApiKey }) => {
			const refused = async (repeat: boolean) => {
				echo = repeat;
				await Bun.write(
					file,
					JSON.stringify({
						"openai-codex": { type: "oauth", access: "fixture-expired", refresh, expires: Date.now() - 600_000 },
					}),
				);
				const error = await resolveApiKey("openai-codex").then(
					() => undefined,
					(failure: unknown) => failure,
				);
				// What a test prints of the error: its text and every own property, the stack among them.
				const texts =
					error instanceof Error
						? [String(error), ...Reflect.ownKeys(error).map(key => String(Reflect.get(error, key)))]
						: [String(error)];
				return {
					reason: texts.some(text => text.includes("endpoint refused")),
					leaked: texts.some(text => text.includes(refresh)),
					masked: texts.some(text => text.includes("[openai-codex refresh token]")),
				};
			};
			// Control: a refusal that does not repeat the token is reported as the endpoint sent it.
			const plain = await refused(false);
			const echoed = await refused(true);
			expect({ plain, echoed, sentTokens }).toEqual({
				plain: { reason: true, leaked: false, masked: false },
				echoed: { reason: true, leaked: false, masked: true },
				sentTokens: [refresh, refresh],
			});
		});
	} finally {
		await server.stop(true);
	}
});

for (const aged of [false, true]) {
	it(`a second refresh in this process waits while the first is stopped at the write over the file, ${aged ? "however old the lock file" : "with a fresh lock file"}: it asks the endpoint nothing and uses the login the first saved`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		const lock = `${file}.lock`;
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const write = stopAtTheWrite(file);
		const said: string[] = [];
		const warnSpy = spyOn(console, "warn").mockImplementation((...line: unknown[]) => {
			said.push(line.join(" "));
		});
		try {
			await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
				const first = resolveApiKey("openai-codex");
				let second: Promise<string | undefined> | undefined;
				try {
					await Promise.race([
						write.arrived.promise,
						first.then(() => {
							throw new Error("the first refresh never reached its write");
						}),
					]);
					if (aged) {
						const stale = new Date(Date.now() - 3_600_000);
						await fs.utimes(lock, stale, stale);
					}
					let settled = false;
					second = resolveApiKey("openai-codex").finally(() => {
						settled = true;
					});
					// Control: a second refresh that read the file now would make an exchange of its own within this time.
					const exchanged = await exchangedWithin(sentTokens, 1, 1000);
					const waited = !settled;
					write.resume.resolve();
					const results = { first: await first, second: await second };
					const saved = await savedLogins(file);
					expect({
						exchanged,
						waited,
						results,
						refresh: saved["openai-codex"].refresh,
						sentTokens,
						said: said.filter(line => line.includes("oauth.ts:")),
						told: told(),
						lockHeld: isFileLockHeld(file),
					}).toEqual({
						exchanged: false,
						waited: true,
						results: { first: "fixture-access-1", second: "fixture-access-1" },
						refresh: "fixture-refresh-1",
						sentTokens: [initialRefresh],
						said: [],
						told: [],
						lockHeld: false,
					});
				} finally {
					write.resume.resolve();
					await Promise.allSettled([first, second]);
				}
			});
		} finally {
			warnSpy.mockRestore();
			write.restore();
			await server.stop(true);
		}
	}, 30_000);
}

it("takes a lock file that names a process which runs but holds no lock (a reused process id) at once, and saves", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const file = join(scratch.path(), "auth.json");
	const lock = `${file}.lock`;
	await seedExpiredLogin(file);
	// A process that runs, holds no lock, and is named in an old lock file as an earlier helper wrote one.
	const unrelated = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
		stdout: "ignore",
		stderr: "ignore",
	});
	const { server, sentTokens } = tokenEndpoint(false);
	try {
		const named = `${unrelated.pid} ${crypto.randomUUID()}`;
		await Bun.write(lock, named);
		const stale = new Date(Date.now() - 3_600_000);
		await fs.utimes(lock, stale, stale);
		await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
			const started = performance.now();
			const outcome = await resolveApiKey("openai-codex").then(
				key => ({ key, error: undefined as string | undefined }),
				(error: Error) => ({ key: undefined, error: error.message }),
			);
			expect({
				...outcome,
				promptly: performance.now() - started < 5_000,
				unrelatedRuns: unrelated.exitCode === null && unrelated.signalCode === null,
				refresh: (await savedLogins(file))["openai-codex"].refresh,
				sentTokens,
				told: told(),
				lockHeld: isFileLockHeld(file),
			}).toEqual({
				key: "fixture-access-1",
				error: undefined,
				promptly: true,
				unrelatedRuns: true,
				refresh: "fixture-refresh-1",
				sentTokens: [initialRefresh],
				told: [],
				lockHeld: false,
			});
		});
	} finally {
		unrelated.kill("SIGKILL");
		await unrelated.exited;
		await server.stop(true);
	}
}, 60_000);

it("never takes the lock another process holds: after the wait the login is not refreshed or saved, and the loss names the lock", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const file = join(scratch.path(), "auth.json");
	const other = join(scratch.path(), "other.json");
	await seedExpiredLogin(file);
	const { server, sentTokens } = tokenEndpoint(false);
	const holders: OAuthWorker[] = [];
	const hold = async (target: string) => {
		const holder = resolveInAnotherProcess(target, server.url.origin, "hold-lock");
		holders.push(holder);
		return await holder.stoppedInWrite();
	};
	try {
		await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
			const attempt = async () => {
				const started = performance.now();
				const outcome = await resolveApiKey("openai-codex").then(
					key => ({ key, error: undefined as string | undefined }),
					(error: Error) => ({ key: undefined, error: error.message }),
				);
				return { ...outcome, seconds: Math.round((performance.now() - started) / 1000) };
			};
			// Control: a process that holds the lock of another file does not stop this one.
			expect(await hold(other)).toBe("held");
			const free = await attempt();
			expect({ ...free, seconds: free.seconds < 10, told: told(), sentTokens: [...sentTokens] }).toEqual({
				key: "fixture-access-1",
				error: undefined,
				seconds: true,
				told: [],
				sentTokens: [initialRefresh],
			});
			await seedExpiredLogin(file);
			expect(await hold(file)).toBe("held");
			const refused = await attempt();
			const losses = told();
			expect({
				key: refused.key,
				error: refused.error,
				waited: refused.seconds >= 25 && refused.seconds < 45,
				losses: losses.length,
				namesLock: losses[0]?.includes(`${file}.lock`) ?? false,
				notSaved: losses[0]?.includes("the openai-codex login is not refreshed or saved") ?? false,
				sentTokens,
				refresh: (await savedLogins(file))["openai-codex"].refresh,
			}).toEqual({
				key: undefined,
				error: undefined,
				waited: true,
				losses: 1,
				namesLock: true,
				notSaved: true,
				sentTokens: [initialRefresh],
				refresh: initialRefresh,
			});
		});
	} finally {
		for (const holder of holders) await holder.kill();
		await server.stop(true);
	}
}, 60_000);

/** A login a writer that takes no lock saves over `file`: a new file renamed over it, by the real rename. */
async function saveWithoutTheLock(file: string, rename: typeof fs.rename): Promise<void> {
	const prior = await savedLogins(file);
	await Bun.write(
		`${file}.manual`,
		JSON.stringify({
			...prior,
			"openai-codex": {
				type: "oauth",
				access: "manual-access",
				refresh: "manual-refresh",
				expires: Date.now() + 600_000,
			},
		}),
	);
	await rename(`${file}.manual`, file);
}

for (const afterRead of [false, true]) {
	it(
		afterRead
			? "keeps, at a name beside the auth file, a login a writer that takes no lock saved after the refresh last read the file, and tells the loss with that name"
			: "uses a login a writer that takes no lock saved while the exchange ran, and tells no loss: only stderr says this refresh is not saved (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const file = join(scratch.path(), "auth.json");
			await seedExpiredLogin(file);
			const { server, entered, release, sentTokens } = tokenEndpoint(!afterRead);
			const write = stopAtTheWrite(file);
			const said: string[] = [];
			const warnSpy = spyOn(console, "warn").mockImplementation((...line: unknown[]) => {
				said.push(line.join(" "));
			});
			try {
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					const outcome = resolveApiKey("openai-codex").catch((error: Error) => `error: ${error.message}`);
					try {
						await Promise.race([
							afterRead ? write.arrived.promise : entered.promise,
							outcome.then(result => {
								throw new Error(`the refresh ended first: ${result}`);
							}),
						]);
						await saveWithoutTheLock(file, write.rename);
						expect((await savedLogins(file))["openai-codex"].refresh).toBe("manual-refresh");
					} finally {
						release.resolve();
						write.resume.resolve();
					}
					const returned = await outcome;
					const { kept } = await besideAuthFile(scratch.path());
					const keptRefresh = await Promise.all(
						kept.map(async name => (await savedLogins(join(scratch.path(), name)))["openai-codex"].refresh),
					);
					const losses = told();
					expect({
						returned,
						saved: (await savedLogins(file))["openai-codex"].refresh,
						keptRefresh,
						losses: losses.length,
						namesKept: kept.length === 1 && (losses[0]?.includes(join(scratch.path(), kept[0])) ?? false),
						namesProvider: losses[0]?.includes("openai-codex") ?? false,
						secretInLoss: losses.some(line => /manual-|fixture-refresh|fixture-access/.test(line)),
						notSavedNote: said.some(line => line.includes("this refresh is not saved")),
						sentTokens,
						// The one call swapped the file in here: the link-then-rename did not stand in for it.
						swaps: write.swaps,
					}).toEqual(
						afterRead
							? {
									returned: "fixture-access-1",
									saved: "fixture-refresh-1",
									keptRefresh: ["manual-refresh"],
									losses: 1,
									namesKept: true,
									namesProvider: true,
									secretInLoss: false,
									notSavedNote: false,
									sentTokens: [initialRefresh],
									swaps: ["swapped"],
								}
							: {
									returned: "manual-access",
									saved: "manual-refresh",
									keptRefresh: [],
									losses: 0,
									namesKept: false,
									namesProvider: false,
									secretInLoss: false,
									notSavedNote: true,
									sentTokens: [initialRefresh],
									swaps: [],
								},
					);
				});
			} finally {
				release.resolve();
				warnSpy.mockRestore();
				write.restore();
				await server.stop(true);
			}
		},
		30_000,
	);
}

/** The names of the files in `directory`, the auth file `auth.json` aside, that hold the refresh token `refresh`. */
async function holding(directory: string, refresh: string): Promise<string[]> {
	const names: string[] = [];
	for (const name of await fs.readdir(directory)) {
		if (name !== "auth.json" && (await Bun.file(join(directory, name)).text()).includes(refresh)) names.push(name);
	}
	return names;
}

for (const killed of [false, true]) {
	it(
		killed
			? "keeps on disk, through the next save, a login a writer that takes no lock saved after the last read, when the refresh that replaced it is killed right after its swap, and the next process tells it with what to do"
			: "keeps on disk, through the next save, a login a writer that takes no lock saved after the last read, and tells the loss, and the next process tells it again (control: the refresh that replaced it is not killed)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const directory = scratch.path();
			const file = join(directory, "auth.json");
			await seedExpiredLogin(file);
			const { server, sentTokens } = tokenEndpoint(false);
			const first = resolveInAnotherProcess(file, server.url.origin, killed ? "save-at-swap-stop" : "save-at-swap");
			let next: OAuthWorker | undefined;
			try {
				// Killed: where the first stopped, right after its swap: the login the auth file held then, and the files
				// beside it that held the lockless login (the instrument: the swap had replaced it).
				const stopped = killed ? await first.stoppedInWrite() : undefined;
				if (killed) await first.kill();
				const firstResult = killed ? "killed" : await first.result();
				const firstSaid = await first.said();
				const keptByFirst = await holding(directory, "lockless-refresh");
				// The next save: the login the first saved, made expired by a write while no writer runs.
				const stored = await Bun.file(file).json();
				stored["openai-codex"].expires = Date.now() - 600_000;
				await Bun.write(`${file}.expire`, JSON.stringify(stored));
				await fs.rename(`${file}.expire`, file);
				next = resolveInAnotherProcess(file, server.url.origin);
				const nextResult = await next.result();
				const nextSaid = await next.said();
				const kept = await holding(directory, "lockless-refresh");
				expect({
					stopped,
					firstResult,
					firstTold: keptByFirst.some(name => firstSaid.includes(`which is kept at ${join(directory, name)}`)),
					nextResult,
					nextTold:
						kept.length === 1 &&
						nextSaid.includes(
							`${join(directory, kept[0])} holds a login a save of ${file} left beside it: compare it with ${file}, copy any login you want to keep into ${file}, then delete ${join(directory, kept[0])}`,
						),
					saved: (await savedLogins(file))["openai-codex"].refresh,
					sentTokens,
					kept: kept.length,
					keptAsFirstLeftIt: kept.length === 1 && keptByFirst.length === 1 && kept[0] === keptByFirst[0],
				}).toEqual({
					stopped: killed ? { held: "fixture-refresh-1", lockless: [expect.any(String)] } : undefined,
					firstResult: killed ? "killed" : { access: "fixture-access-1" },
					firstTold: !killed,
					nextResult: { access: "fixture-access-2" },
					nextTold: true,
					saved: "fixture-refresh-2",
					sentTokens: [initialRefresh, "fixture-refresh-1"],
					kept: 1,
					keptAsFirstLeftIt: true,
				});
			} finally {
				await first.kill();
				await next?.kill();
				await server.stop(true);
			}
		},
		30_000,
	);
}

it("puts back the auth file a save killed in the Windows swap's recovery from ReplaceFileW error 1177 took away (stood in for), keeps the login that save got, and tells both", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const directory = scratch.path();
	const file = join(directory, "auth.json");
	await seedExpiredLogin(file);
	const { server, sentTokens } = tokenEndpoint(false);
	const killed = resolveInAnotherProcess(file, server.url.origin, "save-at-1177-stop");
	let next: OAuthWorker | undefined;
	try {
		expect(await killed.stoppedInWrite()).toBe("ready for kill");
		await killed.kill();
		// The instrument: the killed save left no auth file, the login it replaced at its kept name, and the login it got
		// at its new file.
		const left = {
			authFile: await Bun.file(file).exists(),
			replaced: await holding(directory, initialRefresh),
			got: await holding(directory, "fixture-refresh-1"),
		};
		expect({
			authFile: left.authFile,
			replaced: left.replaced.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
			got: left.got.map(name => /^auth\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name)),
		}).toEqual({ authFile: false, replaced: [true], got: [true] });
		next = resolveInAnotherProcess(file, server.url.origin);
		const nextResult = await next.result();
		const nextSaid = await next.said();
		const saved = await savedLogins(file);
		const keptGot = await holding(directory, "fixture-refresh-1");
		expect({
			nextResult,
			// The login put back was the expired one the killed save replaced: the next process refreshed it again.
			sentTokens,
			saved: { refresh: saved["openai-codex"].refresh, unrelated: saved.anthropic.key },
			beside: await besideAuthFile(directory),
			keptGot: keptGot.length,
			toldPutBack: nextSaid.includes(
				`left no ${file}: the login it replaced is put back there from ${join(directory, left.replaced[0])}`,
			),
			toldGot:
				keptGot.length === 1 &&
				nextSaid.includes(
					`the login that save got is kept at ${join(directory, keptGot[0])}: compare it with ${file}, copy any login you want to keep into ${file}, then delete ${join(directory, keptGot[0])}`,
				),
		}).toEqual({
			nextResult: { access: "fixture-access-2" },
			sentTokens: [initialRefresh, initialRefresh],
			saved: { refresh: "fixture-refresh-2", unrelated: "fixture-unrelated" },
			beside: { leftovers: [], kept: [expect.stringMatching(/^auth\.json\.replaced-/)] },
			keptGot: 1,
			toldPutBack: true,
			toldGot: true,
		});
	} finally {
		await killed.kill();
		await next?.kill();
		await server.stop(true);
	}
}, 30_000);

for (const shape of ["no auth file", "auth file there"] as const) {
	it(
		shape === "no auth file"
			? "tells a login a save left beside an auth file that is gone, with no new file of that save beside it, and puts nothing back (control: a person may have removed the auth file)"
			: "keeps the new file a killed save left beside its kept file, never replaces an auth file that is there, and tells both (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const directory = scratch.path();
			const file = join(directory, "auth.json");
			const id = crypto.randomUUID();
			const kept = `${file}.replaced-${id}`;
			const unsaved = `${file}.4242.${id}.tmp`;
			await seedExpiredLogin(file);
			if (shape === "no auth file") {
				await fs.rename(file, kept);
			} else {
				await fs.copyFile(file, kept);
				const got = await savedLogins(file);
				await Bun.write(
					unsaved,
					JSON.stringify({
						...got,
						"openai-codex": { type: "oauth", access: "unsaved-access", refresh: "unsaved-refresh", expires: 0 },
					}),
				);
			}
			const { server, sentTokens } = tokenEndpoint(false);
			try {
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					const key = await resolveApiKey("openai-codex");
					const losses = told();
					const keptUnsaved = await holding(directory, "unsaved-refresh");
					expect({
						key,
						authFile: await Bun.file(file).exists(),
						keptThere: await Bun.file(kept).exists(),
						unsavedThere: await Bun.file(unsaved).exists(),
						keptUnsaved: keptUnsaved.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
						losses: losses.length,
						namesKept: losses[0]?.includes(kept) ?? false,
						namesUnsaved:
							keptUnsaved.length === 1 && (losses[0]?.includes(join(directory, keptUnsaved[0])) ?? false),
						saysWhatToDo:
							losses[0]?.includes(
								shape === "no auth file"
									? `there is no ${file}: copy ${kept} to ${file} if you want that login back, else delete it`
									: `copy any login you want to keep into ${file}, then delete both`,
							) ?? false,
						sentTokens,
					}).toEqual(
						shape === "no auth file"
							? {
									key: undefined,
									authFile: false,
									keptThere: true,
									unsavedThere: false,
									keptUnsaved: [],
									losses: 1,
									namesKept: true,
									namesUnsaved: false,
									saysWhatToDo: true,
									sentTokens: [],
								}
							: {
									key: "fixture-access-1",
									authFile: true,
									keptThere: true,
									unsavedThere: false,
									keptUnsaved: [true],
									losses: 1,
									namesKept: true,
									namesUnsaved: true,
									saysWhatToDo: true,
									sentTokens: [initialRefresh],
								},
					);
				});
			} finally {
				await server.stop(true);
			}
		},
		30_000,
	);
}

it("tells no file a live save has not yet removed: the check waits for the auth file's lock, and the save then removes it (control)", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const directory = scratch.path();
	const file = join(directory, "auth.json");
	await seedExpiredLogin(file);
	const { server, sentTokens } = tokenEndpoint(false);
	// Stop the first save right after its swap, as it removes the replaced file that holds what it read.
	const arrived = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const rm = fs.rm.bind(fs);
	const rmSpy = spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (String(target).startsWith(`${file}.replaced-`)) {
			arrived.resolve();
			await resume.promise;
		}
		return rm(target, options);
	});
	// Settles when the second refresh lists the directory and finds the replaced file there.
	const listed = Promise.withResolvers<void>();
	let watching = false;
	const readdir = fs.readdir.bind(fs);
	const listing = async (target: PathLike): Promise<string[]> => {
		const names = await readdir(target);
		if (watching && names.some(name => name.startsWith("auth.json.replaced-"))) listed.resolve();
		return names;
	};
	// The helper lists a directory by its path alone: the stand-in takes that form of readdir.
	const readdirSpy = spyOn(fs, "readdir").mockImplementation(listing as typeof fs.readdir);
	try {
		await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
			const first = resolveApiKey("openai-codex");
			let second: Promise<string | undefined> | undefined;
			try {
				await Promise.race([
					arrived.promise,
					first.then(() => {
						throw new Error("the first save never removed its replaced file");
					}),
				]);
				// The instrument: the replaced file is there while the first save is stopped.
				const during = (await besideAuthFile(directory)).kept.length;
				watching = true;
				second = resolveApiKey("openai-codex");
				// A bound on the failing path only: a helper with no check never lists the directory before the lock.
				await Promise.race([
					listed.promise,
					Bun.sleep(10_000).then(() => {
						throw new Error("the second refresh never listed the files beside the auth file");
					}),
				]);
				// Control: a check that lists the files again without the lock tells the replaced file within this time,
				// while the first save is still stopped.
				const until = performance.now() + 1000;
				while (told().length === 0 && performance.now() < until) await Bun.sleep(10);
				const toldWhileStopped = told().length;
				resume.resolve();
				const results = { first: await first, second: await second };
				expect({
					during,
					toldWhileStopped,
					results,
					told: told(),
					beside: await besideAuthFile(directory),
					sentTokens,
				}).toEqual({
					during: 1,
					toldWhileStopped: 0,
					results: { first: "fixture-access-1", second: "fixture-access-1" },
					told: [],
					beside: { leftovers: [], kept: [] },
					sentTokens: [initialRefresh],
				});
			} finally {
				resume.resolve();
				await Promise.allSettled([first, second]);
			}
		});
	} finally {
		readdirSpy.mockRestore();
		rmSpy.mockRestore();
		await server.stop(true);
	}
}, 30_000);

for (const writeBefore of [false, true]) {
	it(`where the filesystem cannot swap, links the auth file aside before it renames the new file over it, and tells as a loss a login a writer that takes no lock saved after the last read${writeBefore ? "" : " (control: no such writer, nothing kept or told)"}`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const write = stopAtTheWrite(file, true);
		const said: string[] = [];
		const warnSpy = spyOn(console, "warn").mockImplementation((...line: unknown[]) => {
			said.push(line.join(" "));
		});
		try {
			await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
				const outcome = resolveApiKey("openai-codex").catch((error: Error) => `error: ${error.message}`);
				try {
					// The swap is asked, and will answer that this filesystem cannot swap.
					const reached = await Promise.race([
						write.arrived.promise.then(() => "swap asked"),
						outcome.then(result => `the refresh ended first: ${result}`),
					]);
					expect(reached).toBe("swap asked");
					if (writeBefore) await saveWithoutTheLock(file, write.rename);
				} finally {
					write.resume.resolve();
				}
				const returned = await outcome;
				const beside = await besideAuthFile(scratch.path());
				const keptRefresh = await Promise.all(
					beside.kept.map(async name => (await savedLogins(join(scratch.path(), name)))["openai-codex"].refresh),
				);
				const losses = told();
				expect({
					returned,
					saved: (await savedLogins(file))["openai-codex"].refresh,
					keptRefresh,
					leftovers: beside.leftovers,
					losses: losses.length,
					namesKept: beside.kept.length === 1 && (losses[0]?.includes(beside.kept[0]) ?? false),
					stderr: said.filter(line => line.includes("oauth.ts:")).length,
					sentTokens,
				}).toEqual({
					returned: "fixture-access-1",
					saved: "fixture-refresh-1",
					keptRefresh: writeBefore ? ["manual-refresh"] : [],
					leftovers: [],
					losses: writeBefore ? 1 : 0,
					namesKept: writeBefore,
					stderr: writeBefore ? 1 : 0,
					sentTokens: [initialRefresh],
				});
			});
		} finally {
			warnSpy.mockRestore();
			write.restore();
			await server.stop(true);
		}
	}, 30_000);
}

/** The failing tests a `bun test` JUnit report names; `<no report>` when there is none. */
function failingTests(report: string | undefined): string[] {
	if (report === undefined) return ["<no report>"];
	const failing: string[] = [];
	for (const testCase of report.split("<testcase ").slice(1)) {
		const name = /^name="([^"]*)"/.exec(testCase)?.[1];
		if (name !== undefined && /<failure[\s>]/.test(testCase.split("</testcase>")[0])) {
			failing.push(
				name.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">"),
			);
		}
	}
	return failing;
}

for (const loss of [false, true]) {
	it(
		loss
			? "turns a save that failed into a failing test of the file that asked for the login, named for the loss, which a run's summary shows"
			: "leaves the file that asked for the login passing when the refresh found a newer login and used it: stderr alone says so (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			// The auth file in a directory of its own, which the loss arm makes read-only once the lock file is there.
			const authDir = join(scratch.path(), "auth");
			await fs.mkdir(authDir);
			const file = join(authDir, "auth.json");
			await seedExpiredLogin(file);
			await Bun.write(`${file}.lock`, "");
			const { server, sentTokens } = tokenEndpoint(false);
			// A live leg as the live files are written: it asks for its login while bun test loads it.
			const asking = join(scratch.path(), "asks-for-a-login.test.ts");
			await Bun.write(
				asking,
				[
					`import { expect, it } from "bun:test";`,
					`import { resolveApiKey } from ${JSON.stringify(join(import.meta.dir, "oauth.ts"))};`,
					`const file = Bun.env.OMP_TEST_AUTH_DB!;`,
					`const realFetch = globalThis.fetch;`,
					`globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {`,
					`\tif (Bun.env.OMP_TEST_ROW_SAVE_DURING_EXCHANGE === "1") {`,
					`\t\tconst prior = await Bun.file(file).json();`,
					`\t\tprior["openai-codex"] = { type: "oauth", access: "newer-access", refresh: "newer-refresh", expires: Date.now() + 600_000 };`,
					`\t\tawait Bun.write(file, JSON.stringify(prior));`,
					`\t}`,
					`\treturn realFetch(\`\${Bun.env.OMP_TEST_ROW_TOKEN_ORIGIN}/oauth/token\`, init);`,
					`}, { preconnect: realFetch.preconnect });`,
					`const key = await resolveApiKey("openai-codex");`,
					`it("uses the login it asked for", () => {`,
					`\texpect(typeof key).toBe("string");`,
					`});`,
					"",
				].join("\n"),
			);
			const junit = join(scratch.path(), "junit.xml");
			if (loss) await fs.chmod(authDir, 0o555);
			try {
				const child = Bun.spawn(
					[process.execPath, "test", "--reporter=junit", `--reporter-outfile=${junit}`, asking],
					{
						cwd: join(import.meta.dir, ".."),
						env: {
							...process.env,
							E2E: "1",
							OMP_TEST_AUTH_DB: file,
							OMP_TEST_ROW_TOKEN_ORIGIN: server.url.origin,
							OMP_TEST_ROW_SAVE_DURING_EXCHANGE: loss ? "0" : "1",
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [exit, , stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				const report = (await Bun.file(junit).exists()) ? await Bun.file(junit).text() : undefined;
				const failing = failingTests(report);
				expect({
					exit,
					failing: failing.map(name =>
						name.startsWith("oauth.ts: saving the openai-codex login this refresh got in ")
							? "<the failed save, by name>"
							: name,
					),
					secretInNames: failing.some(name => /fixture-refresh|fixture-access|newer-/.test(name)),
					notSavedNote: stderr.includes("this refresh is not saved"),
					sentTokens,
				}).toEqual(
					loss
						? {
								exit: 1,
								failing: ["<the failed save, by name>"],
								secretInNames: false,
								notSavedNote: false,
								sentTokens: [initialRefresh],
							}
						: { exit: 0, failing: [], secretInNames: false, notSavedNote: true, sentTokens: [initialRefresh] },
				);
			} finally {
				await fs.chmod(authDir, 0o755);
				await server.stop(true);
			}
		},
		60_000,
	);
}
