/**
 * The auth file the live-provider legs read (oauth.ts `resolveApiKey`), checked offline: a fresh stored OAuth login is
 * used as stored, and an expired one is refreshed once, as the product's AuthStorage refreshes one, and saved back. The
 * file gets the credentials the endpoint sent, never the mask a test reads. One kernel lock covers the read, the
 * refresh and the save, so a second writer, in this process or another, waits and uses what the first saved: the
 * endpoint is asked once. The system frees the lock of a writer that was killed, and a lock file's text (an old
 * helper's process id) holds nothing. A lock another process holds is never taken: the login is not refreshed or saved,
 * the files beside the auth file are named as not checked, and the loss names the lock. A login a writer that takes no
 * lock saved during the exchange is kept and used; one it saved after the last read is kept beside the file and the
 * loss is told, by the one-call swap and by the link-then-rename where a filesystem cannot swap.
 *
 * A save killed at each step, against an endpoint that rotates refresh tokens and revokes a login whose token is sent
 * again: once its whole new file is written (before the swap, inside it, between the hard link and the rename, in the
 * Windows recovery from error 1177, stood in for) the next process, or one that waited for the lock, finishes it and
 * uses its login, and never sends the exchanged token again; before that (after the exchange, before or during the
 * write) the next process sends nothing, gets no key, and is told why, until the marker is deleted. A login put at the
 * auth file's name while a recovery runs is never replaced: it is kept and used, and the killed save's login is kept
 * beside it and told; while that file still holds the login the refresh read, the marker stays and that login is not
 * refreshed. With no evidence that the auth file is the one the save replaced (it was removed, or the files are of
 * another shape), nothing is put back, and each file is told. A file a live save has not yet removed is not told. A
 * loss reaches a run's summary as a failing test of the file that asked for the login; a newer login used is a stderr
 * note. A refresh the endpoint refuses is reported without the refresh token. A reader never sees part of the file.
 */
import { expect, it, spyOn } from "bun:test";
import type { PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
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
		leftovers: names.filter(name => /^auth\.json\.\d+\.[0-9a-f-]{36}\.(tmp|old|refresh)$/.test(name)),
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
		// The first writer stops inside its write, its lock held, its refresh marked and its new file made.
		const first = resolveInAnotherProcess(file, server.url.origin, "pause-in-write");
		let second: OAuthWorker | undefined;
		try {
			expect(await first.stoppedInWrite()).toBe("paused");
			expect({
				lock: await Bun.file(lock).exists(),
				leftovers: (await besideAuthFile(scratch.path())).leftovers
					.map(name => name.slice(name.lastIndexOf(".")))
					.sort(),
			}).toEqual({
				lock: true,
				leftovers: [".refresh", ".tmp"],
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
	it(`never shows a reader part of the auth file, frees the lock of a writer killed ${mode === "before-write" ? "before it wrote" : "half way through its write"}, removes its part of a file, and sends the refresh token that writer had exchanged only once its marker is deleted`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const writer = resolveInAnotherProcess(file, server.url.origin, mode);
		let recovery: OAuthWorker | undefined;
		let afterDelete: OAuthWorker | undefined;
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
			// The instrument: the killed writer had the endpoint exchange the refresh token, and left its new file.
			const left = (await besideAuthFile(scratch.path())).leftovers;
			expect({ sentTokens, newFile: left.some(name => name.endsWith(".tmp")) }).toEqual({
				sentTokens: [initialRefresh],
				newFile: true,
			});
			const started = performance.now();
			recovery = resolveInAnotherProcess(file, server.url.origin);
			const recovered = await recovery.result();
			const said = await recovery.said();
			const marker = (await besideAuthFile(scratch.path())).leftovers.filter(name => name.endsWith(".refresh"));
			expect({
				...recovered,
				sentTokens: [...sentTokens],
				lockHeld: isFileLockHeld(file),
				promptly: performance.now() - started < 10_000,
				saved: (await savedLogins(file))["openai-codex"].refresh,
				beside: await besideAuthFile(scratch.path()),
				toldMarker:
					marker.length === 1 &&
					said.includes(`(${join(scratch.path(), marker[0])} marks it`) &&
					said.includes(`log in again, or delete ${join(scratch.path(), marker[0])}`),
			}).toEqual({
				sentTokens: [initialRefresh],
				lockHeld: false,
				promptly: true,
				saved: initialRefresh,
				beside: { leftovers: [expect.stringMatching(/\.refresh$/)], kept: [] },
				toldMarker: true,
			});
			// A person deletes the marker (this endpoint does not rotate refresh tokens): the refresh runs.
			await fs.rm(join(scratch.path(), marker[0]));
			afterDelete = resolveInAnotherProcess(file, server.url.origin);
			const refreshed = await afterDelete.result();
			const saved = await savedLogins(file);
			expect({
				...refreshed,
				sentTokens,
				refresh: saved["openai-codex"].refresh,
				unrelated: saved.anthropic.key,
				beside: await besideAuthFile(scratch.path()),
				backup: await Bun.file(`${file}.backup`).exists(),
				notes: await Bun.file(join(scratch.path(), "notes.tmp")).exists(),
			}).toEqual({
				access: "fixture-access-2",
				sentTokens: [initialRefresh, initialRefresh],
				refresh: "fixture-refresh-2",
				unrelated: "fixture-unrelated",
				beside: { leftovers: [], kept: [] },
				backup: true,
				notes: true,
			});
		} finally {
			await writer.kill();
			await recovery?.kill();
			await afterDelete?.kill();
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

/**
 * A login a writer that takes no lock saves over `file`: a new file renamed over it by the real rename, or, `inPlace`,
 * the file itself written again, as an editor writes it.
 */
async function saveWithoutTheLock(file: string, rename: typeof fs.rename, inPlace = false): Promise<void> {
	const prior = await savedLogins(file);
	const text = JSON.stringify({
		...prior,
		"openai-codex": {
			type: "oauth",
			access: "manual-access",
			refresh: "manual-refresh",
			expires: Date.now() + 600_000,
		},
	});
	if (inPlace) {
		await fs.writeFile(file, text);
		return;
	}
	await Bun.write(`${file}.manual`, text);
	await rename(`${file}.manual`, file);
}

for (const [afterRead, inPlace] of [
	[false, false],
	[false, true],
	[true, false],
	[true, true],
] as const) {
	it(
		afterRead
			? `keeps, at a name beside the auth file, a login a writer that takes no lock saved ${inPlace ? "in place" : "by a rename"} after the refresh last read the file, and tells the loss with that name`
			: `uses a login a writer that takes no lock saved ${inPlace ? "in place" : "by a rename"} while the exchange ran, and tells no loss: only stderr says this refresh is not saved (control)`,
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
					let sameFileAfterWrite: boolean | undefined;
					try {
						await Promise.race([
							afterRead ? write.arrived.promise : entered.promise,
							outcome.then(result => {
								throw new Error(`the refresh ended first: ${result}`);
							}),
						]);
						const before = await fs.stat(file);
						await saveWithoutTheLock(file, write.rename, inPlace);
						// The instrument: the write in place keeps the file the name had; the rename puts another there.
						sameFileAfterWrite = (await fs.stat(file)).ino === before.ino;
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
						sameFileAfterWrite,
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
									sameFileAfterWrite: inPlace,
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
									sameFileAfterWrite: inPlace,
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
					// Not killed: the first kept it at its kept name. Killed: the first left it at the name of its new file,
					// where the exchange of names put it, and the next process moves it to a kept name of its own.
					keptName: kept.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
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
					keptName: [true],
					keptAsFirstLeftIt: !killed,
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

it("finishes a save killed in the Windows swap's recovery from ReplaceFileW error 1177 (stood in for), which left no auth file: the next process links that save's new file in, uses its login, and never sends the refresh token the endpoint exchanged again", async () => {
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
		// The instrument: the killed save left no auth file, the login it replaced beside it, and the login it got at
		// its new file.
		expect({
			authFile: await Bun.file(file).exists(),
			replaced: (await holding(directory, initialRefresh)).length > 0,
			got: (await holding(directory, "fixture-refresh-1")).map(name => name.endsWith(".tmp")),
		}).toEqual({ authFile: false, replaced: true, got: [true] });
		next = resolveInAnotherProcess(file, server.url.origin);
		const nextResult = await next.result();
		const nextSaid = await next.said();
		const saved = await savedLogins(file);
		expect({
			nextResult,
			sentTokens,
			saved: { refresh: saved["openai-codex"].refresh, unrelated: saved.anthropic.key },
			beside: await besideAuthFile(directory),
			toldFinished: nextSaid.includes(`that save is finished now, and ${file} holds that login`),
			losses: nextSaid.split("\n").filter(line => line.startsWith("oauth.ts:") && !line.includes("is finished now")),
		}).toEqual({
			nextResult: { access: "fixture-access-1" },
			sentTokens: [initialRefresh],
			saved: { refresh: "fixture-refresh-1", unrelated: "fixture-unrelated" },
			beside: { leftovers: [], kept: [] },
			toldFinished: true,
			losses: [],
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
			: "keeps the whole new file a killed save left with no marker beside an auth file that is there, never replaces that auth file, and tells each file kept (control)",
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
					const toldOf = (name: string): boolean =>
						losses.some(line =>
							line.includes(
								shape === "no auth file"
									? `${name} holds a login a save of ${file} left beside it, and there is no ${file}: nothing is put back: copy ${name} to ${file} if you want that login back, else delete it`
									: `${name} holds a login a save of ${file} left beside it: compare it with ${file}, copy any login you want to keep into ${file}, then delete ${name}`,
							),
						);
					expect({
						key,
						authFile: await Bun.file(file).exists(),
						keptThere: await Bun.file(kept).exists(),
						unsavedThere: await Bun.file(unsaved).exists(),
						keptUnsaved: keptUnsaved.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
						losses: losses.length,
						toldKept: toldOf(kept),
						toldUnsaved: keptUnsaved.length === 1 && toldOf(join(directory, keptUnsaved[0])),
						putBack: losses.some(line => line.includes("is put back there")),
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
									toldKept: true,
									toldUnsaved: false,
									putBack: false,
									sentTokens: [],
								}
							: {
									key: "fixture-access-1",
									authFile: true,
									keptThere: true,
									unsavedThere: false,
									keptUnsaved: [true],
									losses: 2,
									toldKept: true,
									toldUnsaved: true,
									putBack: false,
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
	// Stop the first save right after its swap, as it removes its refresh's marker, before it removes the file it
	// replaced.
	const arrived = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const rm = fs.rm.bind(fs);
	const rmSpy = spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (String(target).startsWith(`${file}.`) && String(target).endsWith(".refresh")) {
			arrived.resolve();
			await resume.promise;
		}
		return rm(target, options);
	});
	// Settles when the second refresh lists the directory and finds the first save's files there.
	const listed = Promise.withResolvers<void>();
	let watching = false;
	const readdir = fs.readdir.bind(fs);
	const listing = async (target: PathLike): Promise<string[]> => {
		const names = await readdir(target);
		if (watching && names.some(name => /^auth\.json\.\d+\.[0-9a-f-]{36}\.(refresh|old)$/.test(name))) {
			listed.resolve();
		}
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
						throw new Error("the first save never removed its refresh's marker");
					}),
				]);
				// The instrument: the marker and the replaced file are there while the first save is stopped.
				const during = (await besideAuthFile(directory)).leftovers.length;
				watching = true;
				second = resolveApiKey("openai-codex");
				// A bound on the failing path only: a helper with no check never lists the directory before the lock.
				await Promise.race([
					listed.promise,
					Bun.sleep(10_000).then(() => {
						throw new Error("the second refresh never listed the files beside the auth file");
					}),
				]);
				// Control: a check that recovers the files without the lock tells or moves them within this time, while
				// the first save is still stopped.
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
					during: 2,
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

for (const arm of ["newer login", "save fails", "mark fails"] as const) {
	it(
		arm === "save fails"
			? "turns a save that failed into a failing test of the file that asked for the login, named for the loss, which a run's summary shows, and keeps the refresh's marker"
			: arm === "mark fails"
				? "sends no refresh token when the refresh cannot be marked, and turns that into a failing test of the file that asked for the login, named for the loss"
				: "leaves the file that asked for the login passing when the refresh found a newer login and used it: stderr alone says so (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			// The auth file in a directory of its own, which a loss arm makes read-only once the lock file is there:
			// before the refresh (no marker can be made) or during the exchange (after the marker, before the save).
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
					`import * as fs from "node:fs/promises";`,
					`import { dirname } from "node:path";`,
					`import { resolveApiKey } from ${JSON.stringify(join(import.meta.dir, "oauth.ts"))};`,
					`const file = Bun.env.OMP_TEST_AUTH_DB!;`,
					`const realFetch = globalThis.fetch;`,
					`globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {`,
					`\tif (Bun.env.OMP_TEST_ROW_SAVE_DURING_EXCHANGE === "1") {`,
					`\t\tconst prior = await Bun.file(file).json();`,
					`\t\tprior["openai-codex"] = { type: "oauth", access: "newer-access", refresh: "newer-refresh", expires: Date.now() + 600_000 };`,
					`\t\tawait Bun.write(file, JSON.stringify(prior));`,
					`\t}`,
					`\tif (Bun.env.OMP_TEST_ROW_READ_ONLY_DURING_EXCHANGE === "1") await fs.chmod(dirname(file), 0o555);`,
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
			if (arm === "mark fails") await fs.chmod(authDir, 0o555);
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
							OMP_TEST_ROW_SAVE_DURING_EXCHANGE: arm === "newer login" ? "1" : "0",
							OMP_TEST_ROW_READ_ONLY_DURING_EXCHANGE: arm === "save fails" ? "1" : "0",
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
				const markers = (await fs.readdir(authDir)).filter(name => name.endsWith(".refresh"));
				expect({
					exit,
					failing: failing
						.map(name =>
							name.startsWith("oauth.ts: saving the openai-codex login this refresh got in ")
								? `<the failed save, by name${markers.length === 1 && name.includes(join(authDir, markers[0])) ? ", naming its marker" : ""}>`
								: name.startsWith("oauth.ts: marking a refresh of the openai-codex login in ")
									? "<the failed mark, by name>"
									: name,
						)
						.sort(),
					secretInNames: failing.some(name => /fixture-refresh|fixture-access|newer-/.test(name)),
					notSavedNote: stderr.includes("this refresh is not saved"),
					markers: markers.length,
					sentTokens,
				}).toEqual(
					arm === "save fails"
						? {
								exit: 1,
								failing: ["<the failed save, by name, naming its marker>"],
								secretInNames: false,
								notSavedNote: false,
								markers: 1,
								sentTokens: [initialRefresh],
							}
						: arm === "mark fails"
							? {
									exit: 1,
									failing: ["<the failed mark, by name>", "uses the login it asked for"],
									secretInNames: false,
									notSavedNote: false,
									markers: 0,
									sentTokens: [],
								}
							: {
									exit: 0,
									failing: [],
									secretInNames: false,
									notSavedNote: true,
									markers: 0,
									sentTokens: [initialRefresh],
								},
				);
			} finally {
				await fs.chmod(authDir, 0o755);
				await server.stop(true);
			}
		},
		60_000,
	);
}

/**
 * A loopback token endpoint that rotates refresh tokens and detects reuse (RFC 9700 section 4.14.2): each refresh
 * token it issued is exchanged once; one sent again, or any after that, is refused with invalid_grant and revokes every
 * token it issued. The first exchange gives `fixture-access-1` and `fixture-refresh-1`, and holds until `release` with
 * `holdFirst`.
 */
function rotatingEndpoint(holdFirst = false) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const sentTokens: string[] = [];
	const issued = new Set<string>([initialRefresh]);
	const consumed = new Set<string>();
	let revoked = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const sent = new URLSearchParams(await request.text()).get("refresh_token") ?? "<missing>";
			if (sentTokens.push(sent) === 1) {
				entered.resolve();
				if (holdFirst) await release.promise;
			}
			if (revoked || !issued.has(sent) || consumed.has(sent)) {
				revoked = true;
				return Response.json(
					{ error: "invalid_grant", error_description: "refresh token reused" },
					{ status: 400 },
				);
			}
			consumed.add(sent);
			const next = `fixture-refresh-${issued.size}`;
			issued.add(next);
			return Response.json({
				access_token: `fixture-access-${issued.size - 1}`,
				refresh_token: next,
				expires_in: 3600,
			});
		},
	});
	return {
		server,
		entered,
		release,
		sentTokens,
		/** Whether the endpoint would still exchange `token`. */
		usable: (token: string) => !revoked && issued.has(token) && !consumed.has(token),
		revoked: () => revoked,
	};
}

/** Each file in `directory`, the lock aside, that holds an openai-codex refresh token, with that token. */
async function refreshTokensOnDisk(directory: string): Promise<Record<string, string>> {
	const found: Record<string, string> = {};
	for (const name of await fs.readdir(directory)) {
		if (!name.startsWith("auth.json") || name.endsWith(".lock")) continue;
		try {
			const refresh = (await Bun.file(join(directory, name)).json())["openai-codex"]?.refresh;
			if (typeof refresh === "string") found[name] = refresh;
		} catch {
			// Not a whole JSON file.
		}
	}
	return found;
}

/** What the oauth.ts lines a process said are about: a save finished, a marker told, anything else. */
function noteKinds(said: string, file: string): string[] {
	return said
		.split("\n")
		.filter(line => line.startsWith("oauth.ts:"))
		.map(line =>
			line.includes(`that save is finished now, and ${file} holds that login`)
				? "finished"
				: line.includes("marks it, and holds") && line.includes("log in again, or delete")
					? "marker"
					: line,
		);
}

/** Kill points after the endpoint exchanged the refresh token: the whole new file is written in each of these. */
const killedWhole = ["save-at-1177-stop", "save-at-link-stop", "save-before-swap-stop", "save-after-exchange-stop"];
for (const mode of [...killedWhole, "after-exchange-stop", "before-write", "after-truncate"] as const) {
	const whole = killedWhole.includes(mode);
	it(`never sends again a refresh token the endpoint exchanged for a process killed ${mode === "after-exchange-stop" ? "once the endpoint answered" : `at ${mode}`}: the next process ${whole ? "uses the login that process got" : "gets no key and is told the marker"} (endpoint with rotation and reuse detection)`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const directory = scratch.path();
		const file = join(directory, "auth.json");
		await seedExpiredLogin(file);
		const endpoint = rotatingEndpoint();
		const killed = resolveInAnotherProcess(file, endpoint.server.url.origin, mode);
		let next: OAuthWorker | undefined;
		try {
			expect(await killed.stoppedInWrite()).toBe("ready for kill");
			await killed.kill();
			// The instrument: the killed process had the endpoint exchange the refresh token; with its whole new file
			// written, the login it got is on disk.
			const leftUsable = Object.values(await refreshTokensOnDisk(directory)).filter(token => endpoint.usable(token));
			next = resolveInAnotherProcess(file, endpoint.server.url.origin);
			const nextResult = await next.result();
			const said = await next.said();
			const onDisk = await refreshTokensOnDisk(directory);
			expect({
				leftUsable,
				nextResult,
				sentTokens: endpoint.sentTokens,
				revoked: endpoint.revoked(),
				saved: (await savedLogins(file))["openai-codex"].refresh,
				usableFiles: Object.entries(onDisk)
					.filter(([, token]) => endpoint.usable(token))
					.map(([name]) => name),
				beside: await besideAuthFile(directory),
				notes: noteKinds(said, file),
			}).toEqual(
				whole
					? {
							leftUsable: ["fixture-refresh-1"],
							nextResult: { access: "fixture-access-1" },
							sentTokens: [initialRefresh],
							revoked: false,
							saved: "fixture-refresh-1",
							usableFiles: ["auth.json"],
							beside: { leftovers: [], kept: [] },
							// A save killed after its swap's exchange of names put its file in: only its files are removed.
							notes: mode === "save-after-exchange-stop" ? [] : ["finished"],
						}
					: {
							leftUsable: [],
							nextResult: {},
							sentTokens: [initialRefresh],
							revoked: false,
							saved: initialRefresh,
							usableFiles: [],
							beside: { leftovers: [expect.stringMatching(/\.refresh$/)], kept: [] },
							notes: ["marker"],
						},
			);
		} finally {
			await killed.kill();
			await next?.kill();
			await endpoint.server.stop(true);
		}
	}, 60_000);
}

it("refreshes once and leaves a login the endpoint accepts in the auth file when no process is killed (control: endpoint with rotation and reuse detection)", async () => {
	using scratch = TempDir.createSync("e2e-credentials-oauth-");
	const directory = scratch.path();
	const file = join(directory, "auth.json");
	await seedExpiredLogin(file);
	const endpoint = rotatingEndpoint();
	const first = resolveInAnotherProcess(file, endpoint.server.url.origin);
	let next: OAuthWorker | undefined;
	try {
		const firstResult = await first.result();
		next = resolveInAnotherProcess(file, endpoint.server.url.origin);
		const nextResult = await next.result();
		const onDisk = await refreshTokensOnDisk(directory);
		expect({
			firstResult,
			nextResult,
			sentTokens: endpoint.sentTokens,
			revoked: endpoint.revoked(),
			usableFiles: Object.entries(onDisk)
				.filter(([, token]) => endpoint.usable(token))
				.map(([name]) => name),
			beside: await besideAuthFile(directory),
			notes: noteKinds(`${await first.said()}\n${await next.said()}`, file),
		}).toEqual({
			firstResult: { access: "fixture-access-1" },
			nextResult: { access: "fixture-access-1" },
			sentTokens: [initialRefresh],
			revoked: false,
			usableFiles: ["auth.json"],
			beside: { leftovers: [], kept: [] },
			notes: [],
		});
	} finally {
		await first.kill();
		await next?.kill();
		await endpoint.server.stop(true);
	}
}, 60_000);

for (const mode of ["save-at-link-stop", "save-at-1177-stop"] as const) {
	it(`a process that started while a save held the lock, and gets the lock once that save was killed ${mode === "save-at-link-stop" ? "between the hard link and the rename (filesystem cannot swap)" : "in the Windows recovery from ReplaceFileW error 1177 (stood in for)"}, checks the files beside the auth file under the lock: it finishes that save and uses its login`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const directory = scratch.path();
		const file = join(directory, "auth.json");
		await seedExpiredLogin(file);
		const endpoint = rotatingEndpoint(true);
		const killed = resolveInAnotherProcess(file, endpoint.server.url.origin, mode);
		let waiter: OAuthWorker | undefined;
		try {
			await Promise.race([
				endpoint.entered.promise,
				Bun.sleep(20_000).then(() => {
					throw new Error("the first process never asked the endpoint");
				}),
			]);
			// The first process holds the lock in its exchange: the waiter starts now, reads and waits for the lock.
			waiter = resolveInAnotherProcess(file, endpoint.server.url.origin);
			await waiter.resolving();
			await Bun.sleep(1000);
			// The instrument: the waiter still waits, and no save file is beside the auth file yet.
			const waiting = waiter.running();
			const besideBefore = await besideAuthFile(directory);
			endpoint.release.resolve();
			expect(await killed.stoppedInWrite()).toBe("ready for kill");
			await killed.kill();
			const waiterResult = await waiter.result();
			expect({
				waiting,
				besideBefore: besideBefore.leftovers.filter(name => !name.endsWith(".refresh")),
				waiterResult,
				notes: noteKinds(await waiter.said(), file),
				sentTokens: endpoint.sentTokens,
				revoked: endpoint.revoked(),
				saved: (await savedLogins(file))["openai-codex"].refresh,
				beside: await besideAuthFile(directory),
			}).toEqual({
				waiting: true,
				besideBefore: [],
				waiterResult: { access: "fixture-access-1" },
				notes: ["finished"],
				sentTokens: [initialRefresh],
				revoked: false,
				saved: "fixture-refresh-1",
				beside: { leftovers: [], kept: [] },
			});
		} finally {
			endpoint.release.resolve();
			await killed.kill();
			await waiter?.kill();
			await endpoint.server.stop(true);
		}
	}, 90_000);
}

/** A newer login plantNewerLogin puts at the auth file's name. */
interface PlantedLogin {
	/** Whether the login was put there. */
	planted(): boolean;
	/** Take back the stand-ins for link, rename, copy and swap. */
	restore(): void;
}

/**
 * Put a newer login at `file`, as a writer that takes no lock does (a new file renamed over it), at the first call that
 * would put a file at `file` or move it: a hard link, a rename, a copy, or a swap (`unsupported`: the swap answers that
 * the filesystem cannot swap, and the file is planted at the rename that moves it aside). `text`, when given, is the
 * file put there in place of a newer login.
 */
function plantNewerLogin(file: string, unsupported: boolean, text?: string): PlantedLogin {
	let planted = false;
	const rename = fs.rename.bind(fs);
	const link = fs.link.bind(fs);
	const copyFile = fs.copyFile.bind(fs);
	const plant = async (): Promise<void> => {
		if (planted) return;
		planted = true;
		await Bun.write(
			`${file}.planting`,
			text ??
				JSON.stringify({
					"openai-codex": {
						type: "oauth",
						access: "planted-access",
						refresh: "planted-refresh",
						expires: Date.now() + 600_000,
					},
					anthropic: { type: "api_key", key: "fixture-unrelated" },
				}),
		);
		await rename(`${file}.planting`, file);
	};
	const spies = [
		spyOn(fs, "link").mockImplementation(async (from, to) => {
			if (String(to) === file) await plant();
			return link(from, to);
		}),
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(from) === file || String(to) === file) await plant();
			return rename(from, to);
		}),
		spyOn(fs, "copyFile").mockImplementation(async (from, to, mode) => {
			if (String(to) === file) await plant();
			return copyFile(from, to, mode);
		}),
	];
	const swap = swapModule?.fileSwap;
	if (swap) {
		const swapInto = swap.swapInto.bind(swap);
		spies.push(
			spyOn(swap, "swapInto").mockImplementation(async (replacement, target, old) => {
				if (target === file) {
					if (unsupported) return "unsupported";
					await plant();
				}
				return swapInto(replacement, target, old);
			}),
		);
	}
	return {
		planted: () => planted,
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

for (const shape of ["1177", "before swap", "cannot swap"] as const) {
	it(`never replaces a login put at the auth file's name while the next process finishes a save killed ${shape === "1177" ? "in the Windows recovery from ReplaceFileW error 1177 (stood in for), which left no auth file" : shape === "before swap" ? "before its swap" : "before its swap, where the filesystem cannot swap"}: that login is kept and used, and the login the killed save got is kept beside it and told`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const directory = scratch.path();
		const file = join(directory, "auth.json");
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const killed = resolveInAnotherProcess(
			file,
			server.url.origin,
			shape === "1177" ? "save-at-1177-stop" : "save-before-swap-stop",
		);
		let plant: PlantedLogin | undefined;
		try {
			expect(await killed.stoppedInWrite()).toBe("ready for kill");
			await killed.kill();
			plant = plantNewerLogin(file, shape === "cannot swap");
			await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
				const key = await resolveApiKey("openai-codex");
				plant?.restore();
				const losses = told();
				const kept = await holding(directory, "fixture-refresh-1");
				expect({
					planted: plant?.planted(),
					key,
					saved: (await savedLogins(file))["openai-codex"].refresh,
					kept: kept.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
					toldKept:
						kept.length === 1 &&
						losses.some(
							line =>
								line.includes(
									`a login was put at ${file} after a save of it was killed: that login is kept in ${file}`,
								) && line.includes(`the login the killed save got is kept at ${join(directory, kept[0])}`),
						),
					losses: losses.length,
					leftovers: (await besideAuthFile(directory)).leftovers,
					sentTokens,
				}).toEqual({
					planted: true,
					key: "planted-access",
					saved: "planted-refresh",
					kept: [true],
					toldKept: true,
					losses: 1,
					leftovers: [],
					sentTokens: [initialRefresh],
				});
			});
		} finally {
			plant?.restore();
			await killed.kill();
			await server.stop(true);
		}
	}, 30_000);
}

for (const shape of ["1177", "before swap"] as const) {
	it(`keeps the marker of a save killed ${shape === "1177" ? "in the Windows recovery from ReplaceFileW error 1177 (stood in for)" : "before its swap"} when a file put at the auth file's name while the next process finishes that save still holds the login its refresh read: that login is not refreshed again, the marker is told, and the login the killed save got is kept beside it and told`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const directory = scratch.path();
		const file = join(directory, "auth.json");
		await seedExpiredLogin(file);
		// What a writer that takes no lock puts there: the login the refresh read, as it read it, and a key changed.
		const stored = await Bun.file(file).json();
		stored.anthropic.key = "planted-unrelated";
		const sameLogin = JSON.stringify(stored);
		const endpoint = rotatingEndpoint();
		const killed = resolveInAnotherProcess(
			file,
			endpoint.server.url.origin,
			shape === "1177" ? "save-at-1177-stop" : "save-before-swap-stop",
		);
		let plant: PlantedLogin | undefined;
		try {
			expect(await killed.stoppedInWrite()).toBe("ready for kill");
			await killed.kill();
			plant = plantNewerLogin(file, false, sameLogin);
			await inThisProcess(file, endpoint.server.url.origin, async ({ resolveApiKey, told }) => {
				const key = await resolveApiKey("openai-codex");
				plant?.restore();
				const losses = told();
				const kept = await holding(directory, "fixture-refresh-1");
				const saved = await savedLogins(file);
				expect({
					planted: plant?.planted(),
					key,
					saved: { refresh: saved["openai-codex"].refresh, unrelated: saved.anthropic.key },
					kept: kept.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
					toldKept:
						kept.length === 1 &&
						losses.some(line =>
							line.includes(`the login the killed save got is kept at ${join(directory, kept[0])}`),
						),
					toldMarker: losses.some(line => line.includes("marks it, and holds")),
					losses: losses.length,
					leftovers: (await besideAuthFile(directory)).leftovers,
					sentTokens: endpoint.sentTokens,
					revoked: endpoint.revoked(),
				}).toEqual({
					planted: true,
					key: undefined,
					saved: { refresh: initialRefresh, unrelated: "planted-unrelated" },
					kept: [true],
					toldKept: true,
					toldMarker: true,
					losses: 2,
					leftovers: [expect.stringMatching(/\.refresh$/)],
					sentTokens: [initialRefresh],
					revoked: false,
				});
			});
		} finally {
			plant?.restore();
			await killed.kill();
			await endpoint.server.stop(true);
		}
	}, 30_000);
}

/** Stored text with `key` as the openai-codex API key. */
const keyStorage = (key: string): string => JSON.stringify({ "openai-codex": { type: "api_key", key } });

/** A kept file and a new file of one save, by the names a save gives them, beside the auth file `file`. */
function keptPair(file: string, pid = "4812"): { kept: string; temporary: string } {
	const id = crypto.randomUUID();
	return { kept: `${file}.replaced-${id}`, temporary: `${file}.${pid}.${id}.tmp` };
}

for (const shape of ["linked then removed", "two callers", "unrelated name"] as const) {
	it(
		shape === "linked then removed"
			? "puts nothing back from a kept file and a new file of one save when another process removed the auth file after the save linked it aside: there is no evidence the swap took it, and each file is told"
			: shape === "two callers"
				? "puts nothing back from a kept file and a new file of one save with no auth file and no marker (the old shape of the 1177 recovery), for two callers at once: each file is told once"
				: "puts nothing back for a kept file when the new file beside it has a name no save gives (control: a person's backup is not a save's)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const file = join(scratch.path(), "auth.json");
			const { kept, temporary } = keptPair(file, shape === "unrelated name" ? "unrelated-backup" : "4812");
			if (shape === "linked then removed") {
				await Bun.write(file, keyStorage("old-key"));
				await Bun.write(temporary, keyStorage("new-key"));
				await fs.link(file, kept);
				await fs.unlink(file);
			} else {
				await Bun.write(kept, keyStorage("old-key"));
				await Bun.write(temporary, keyStorage("new-key"));
			}
			const { server, sentTokens } = tokenEndpoint(false);
			try {
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					const keys = await Promise.all(
						shape === "two callers"
							? [resolveApiKey("openai-codex"), resolveApiKey("openai-codex")]
							: [resolveApiKey("openai-codex")],
					);
					const losses = told();
					const newKept = (await holding(scratch.path(), "new-key")).filter(name => name.includes(".replaced-"));
					expect({
						keys,
						authFile: await Bun.file(file).exists(),
						keptThere: (await Bun.file(kept).exists()) && (await Bun.file(kept).text()) === keyStorage("old-key"),
						temporaryThere: await Bun.file(temporary).exists(),
						newKept: newKept.length,
						toldKept: losses.filter(line => line.includes(`${kept} holds a login`)).length,
						toldNew:
							newKept.length === 1
								? losses.filter(line => line.includes(`${join(scratch.path(), newKept[0])} holds a login`))
										.length
								: 0,
						putBack: losses.some(line => line.includes("is put back there")),
						losses: losses.length,
						sentTokens,
					}).toEqual({
						keys: shape === "two callers" ? [undefined, undefined] : [undefined],
						authFile: false,
						keptThere: true,
						temporaryThere: shape === "unrelated name",
						newKept: shape === "unrelated name" ? 0 : 1,
						toldKept: 1,
						toldNew: shape === "unrelated name" ? 0 : 1,
						putBack: false,
						losses: shape === "unrelated name" ? 1 : 2,
						sentTokens: [],
					});
				});
			} finally {
				await server.stop(true);
			}
		},
		30_000,
	);
}

for (const shape of ["nothing beside", "kept file, two callers"] as const) {
	it(
		shape === "nothing beside"
			? "gives a stored key silently when no file is beside the auth file (control)"
			: "gives a stored key to two callers at once and tells a kept file beside the auth file once",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const file = join(scratch.path(), "auth.json");
			const { kept } = keptPair(file);
			await Bun.write(file, keyStorage("live-key"));
			if (shape !== "nothing beside") await Bun.write(kept, keyStorage("old-key"));
			const { server } = tokenEndpoint(false);
			try {
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					const keys = await Promise.all([resolveApiKey("openai-codex"), resolveApiKey("openai-codex")]);
					const losses = told();
					expect({
						keys,
						keptText: (await Bun.file(kept).exists()) ? await Bun.file(kept).text() : null,
						losses: losses.length,
						namesKept: losses.filter(line => line.includes(kept)).length,
					}).toEqual({
						keys: ["live-key", "live-key"],
						keptText: shape === "nothing beside" ? null : keyStorage("old-key"),
						losses: shape === "nothing beside" ? 0 : 1,
						namesKept: shape === "nothing beside" ? 0 : 1,
					});
				});
			} finally {
				await server.stop(true);
			}
		},
		30_000,
	);
}

for (const pairBeside of [false, true]) {
	it(
		pairBeside
			? "when the auth file's lock cannot be taken, names each file a save left beside it as not checked, touches none of them, and does not refresh or save the login"
			: "when the auth file's lock cannot be taken and no file is beside it, tells one loss that names the lock, and does not refresh or save the login (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const file = join(scratch.path(), "auth.json");
			const login = JSON.stringify({
				"openai-codex": {
					type: "oauth",
					access: "lock-access",
					refresh: "lock-refresh",
					expires: Date.now() + 600_000,
				},
			});
			const { kept, temporary } = keptPair(file);
			await Bun.write(file, login);
			if (pairBeside) {
				await Bun.write(kept, keyStorage("old-key"));
				await Bun.write(temporary, keyStorage("new-key"));
			}
			// A directory at the lock file's name: the lock cannot be taken.
			await fs.mkdir(`${file}.lock`);
			const { server, sentTokens } = tokenEndpoint(false);
			try {
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					const key = await resolveApiKey("openai-codex");
					const losses = told();
					expect({
						key,
						authText: await Bun.file(file).text(),
						keptText: pairBeside ? await Bun.file(kept).text() : null,
						temporaryText: pairBeside ? await Bun.file(temporary).text() : null,
						losses: losses.map(line =>
							line.includes("could not lock") && line.includes("are not checked")
								? `not checked${[kept, temporary].every(name => line.includes(basename(name))) ? ", each named" : ""}`
								: line.includes("could not lock") &&
									  line.includes("the openai-codex login is not refreshed or saved")
									? "not refreshed"
									: line,
						),
						sentTokens,
					}).toEqual({
						key: undefined,
						authText: login,
						keptText: pairBeside ? keyStorage("old-key") : null,
						temporaryText: pairBeside ? keyStorage("new-key") : null,
						losses: pairBeside ? ["not checked, each named", "not refreshed"] : ["not refreshed"],
						sentTokens: [],
					});
				});
			} finally {
				await server.stop(true);
			}
		},
		30_000,
	);
}

for (const interleave of [false, true]) {
	it(
		interleave
			? "gives the stored key it read, or tells what it found, when a save's files appear beside the auth file just after it listed them"
			: "gives the stored key it read when nothing appears beside the auth file (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const root = scratch.path();
			const file = join(root, "auth.json");
			const { kept, temporary } = keptPair(file, "4918");
			await Bun.write(file, keyStorage("key-before-swap"));
			const readdir = fs.readdir.bind(fs);
			let reached = false;
			const listing = async (target: PathLike): Promise<string[]> => {
				const names = await readdir(target);
				if (String(target) === root && interleave && !reached) {
					// The directory as the Windows recovery from error 1177 leaves it, appearing after this listing.
					await Bun.write(temporary, keyStorage("key-not-put-in"));
					await fs.rename(file, kept);
					reached = true;
				}
				return names;
			};
			const readdirSpy = spyOn(fs, "readdir").mockImplementation(listing as typeof fs.readdir);
			const { server } = tokenEndpoint(false);
			try {
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					const key = await resolveApiKey("openai-codex");
					readdirSpy.mockRestore();
					const toldKept = told().some(line => line.includes(kept));
					expect({ reached, keyOrTold: key === "key-before-swap" || toldKept }).toEqual({
						reached: interleave,
						keyOrTold: true,
					});
				});
			} finally {
				readdirSpy.mockRestore();
				await server.stop(true);
			}
		},
		30_000,
	);
}

for (const interleave of [false, true]) {
	it(
		interleave
			? "gives a reader that finds no auth file, while a recovery where the filesystem cannot swap has it aside, the login that recovery finishes, when the recovery ends before the reader lists the files beside it"
			: "gives a reader that finds no auth file, while a recovery where the filesystem cannot swap has it aside, the login that recovery finishes (control: the reader lists the recovery's files and waits for the lock)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const directory = scratch.path();
			const file = join(directory, "auth.json");
			await seedExpiredLogin(file);
			const { server, sentTokens } = tokenEndpoint(false);
			const killed = resolveInAnotherProcess(file, server.url.origin, "save-before-swap-stop");
			const spies: { mockRestore(): void }[] = [];
			try {
				expect(await killed.stoppedInWrite()).toBe("ready for kill");
				await killed.kill();
				// The recovery's swap answers that the filesystem cannot swap, and the recovery stops where it links its
				// new file in at the empty name.
				const atLink = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				const link = fs.link.bind(fs);
				spies.push(
					spyOn(fs, "link").mockImplementation(async (from, to) => {
						if (String(to) === file && String(from).endsWith(".tmp")) {
							atLink.resolve();
							await resume.promise;
						}
						return link(from, to);
					}),
				);
				const swap = swapModule?.fileSwap;
				if (swap) {
					const swapInto = swap.swapInto.bind(swap);
					spies.push(
						spyOn(swap, "swapInto").mockImplementation(async (replacement, target, old) =>
							target === file ? "unsupported" : swapInto(replacement, target, old),
						),
					);
				}
				let watching = false;
				let recovering: Promise<string | undefined> | undefined;
				const readdir = fs.readdir.bind(fs);
				const listing = async (target: PathLike): Promise<string[]> => {
					if (watching && interleave) {
						watching = false;
						// The recovery ends between the reader's read of the auth file and its listing.
						resume.resolve();
						await recovering;
					}
					return await readdir(target);
				};
				spies.push(spyOn(fs, "readdir").mockImplementation(listing as typeof fs.readdir));
				await inThisProcess(file, server.url.origin, async ({ resolveApiKey, told }) => {
					recovering = resolveApiKey("openai-codex");
					let reader: Promise<string | undefined> | undefined;
					try {
						await Promise.race([
							atLink.promise,
							recovering.then(() => {
								throw new Error("the recovery never linked its new file in");
							}),
						]);
						// The instrument: the recovery has the auth file aside, so the reader finds none.
						const gap = !(await Bun.file(file).exists());
						watching = true;
						reader = resolveApiKey("openai-codex");
						if (!interleave) {
							await Bun.sleep(200);
							resume.resolve();
						}
						const results = { recovery: await recovering, reader: await reader };
						expect({
							gap,
							results,
							told: told(),
							sentTokens,
							saved: (await savedLogins(file))["openai-codex"].refresh,
							beside: await besideAuthFile(directory),
						}).toEqual({
							gap: true,
							results: { recovery: "fixture-access-1", reader: "fixture-access-1" },
							told: [],
							sentTokens: [initialRefresh],
							saved: "fixture-refresh-1",
							beside: { leftovers: [], kept: [] },
						});
					} finally {
						resume.resolve();
						await Promise.allSettled([recovering, reader]);
					}
				});
			} finally {
				for (const spy of spies) spy.mockRestore();
				await killed.kill();
				await server.stop(true);
			}
		},
		30_000,
	);
}

for (const changed of [false, true]) {
	it(
		changed
			? "never finishes a killed save over a change a writer that takes no lock wrote in place between that save's last read and its new file: the change stays, the login that save got is kept beside it and told, and the refresh token is not sent again"
			: "finishes a killed save over an auth file nobody wrote since its refresh read it (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const directory = scratch.path();
			const file = join(directory, "auth.json");
			await seedExpiredLogin(file);
			const endpoint = rotatingEndpoint();
			const killed = resolveInAnotherProcess(file, endpoint.server.url.origin, "save-before-swap-stop");
			let next: OAuthWorker | undefined;
			try {
				expect(await killed.stoppedInWrite()).toBe("ready for kill");
				await killed.kill();
				const made = (await fs.readdir(directory)).find(name => name.endsWith(".tmp"));
				const before = await fs.stat(file);
				if (changed && made) {
					const stored = await Bun.file(file).json();
					stored.anthropic.key = "in-place-key";
					const madeAt = (await fs.stat(join(directory, made))).mtime;
					await fs.writeFile(file, JSON.stringify(stored));
					// As the write would be had it come before the save wrote its new file: the auth file's time is set
					// before the new file's.
					await fs.utimes(file, madeAt, new Date(madeAt.getTime() - 5));
				}
				// The instrument: the killed save left its whole new file, and the auth file is still the same file.
				const instrument = { made: made !== undefined, sameFile: (await fs.stat(file)).ino === before.ino };
				next = resolveInAnotherProcess(file, endpoint.server.url.origin);
				const nextResult = await next.result();
				const said = await next.said();
				const saved = await savedLogins(file);
				const keptGot = await holding(directory, "fixture-refresh-1");
				expect({
					instrument,
					nextResult,
					sentTokens: endpoint.sentTokens,
					revoked: endpoint.revoked(),
					saved: { refresh: saved["openai-codex"].refresh, unrelated: saved.anthropic.key },
					keptGot: keptGot.map(name => /^auth\.json\.replaced-[0-9a-f-]{36}$/.test(name)),
					toldGot:
						keptGot.length === 1 &&
						said.includes(`${join(directory, keptGot[0])} holds a login a save of ${file} left beside it`),
					notes: noteKinds(said, file).filter(kind => kind === "finished" || kind === "marker"),
				}).toEqual(
					changed
						? {
								instrument: { made: true, sameFile: true },
								nextResult: {},
								sentTokens: [initialRefresh],
								revoked: false,
								saved: { refresh: initialRefresh, unrelated: "in-place-key" },
								keptGot: [true],
								toldGot: true,
								notes: ["marker"],
							}
						: {
								instrument: { made: true, sameFile: true },
								nextResult: { access: "fixture-access-1" },
								sentTokens: [initialRefresh],
								revoked: false,
								saved: { refresh: "fixture-refresh-1", unrelated: "fixture-unrelated" },
								keptGot: [],
								toldGot: false,
								notes: ["finished"],
							},
				);
			} finally {
				await killed.kill();
				await next?.kill();
				await endpoint.server.stop(true);
			}
		},
		60_000,
	);
}

for (const relogin of [false, true]) {
	it(
		relogin
			? "refreshes a login a person wrote in place after a refresh was killed once the endpoint answered: the killed refresh's marker guards only the login that refresh read, and is kept and told"
			: "refreshes nothing while a refresh killed once the endpoint answered guards the login it read, and tells its marker (control)",
		async () => {
			using scratch = TempDir.createSync("e2e-credentials-oauth-");
			const directory = scratch.path();
			const file = join(directory, "auth.json");
			await seedExpiredLogin(file);
			const { server, sentTokens } = tokenEndpoint(false);
			const killed = resolveInAnotherProcess(file, server.url.origin, "after-exchange-stop");
			let next: OAuthWorker | undefined;
			try {
				expect(await killed.stoppedInWrite()).toBe("ready for kill");
				await killed.kill();
				const before = await fs.stat(file);
				if (relogin) {
					const stored = await Bun.file(file).json();
					stored["openai-codex"] = {
						type: "oauth",
						access: "person-access",
						refresh: "person-refresh",
						expires: Date.now() - 600_000,
					};
					await fs.writeFile(file, JSON.stringify(stored));
				}
				// The instrument: the auth file is still the same file, written in place.
				const sameFile = (await fs.stat(file)).ino === before.ino;
				next = resolveInAnotherProcess(file, server.url.origin);
				const nextResult = await next.result();
				const said = await next.said();
				const keptMarker = (await holding(directory, initialRefresh)).filter(name => name.includes(".replaced-"));
				expect({
					sameFile,
					nextResult,
					sentTokens,
					saved: (await savedLogins(file))["openai-codex"].refresh,
					leftovers: (await besideAuthFile(directory)).leftovers,
					keptMarker: keptMarker.length,
					toldKeptMarker:
						keptMarker.length === 1 &&
						said.includes(`${join(directory, keptMarker[0])} holds a login a save of ${file} left beside it`),
					notes: noteKinds(said, file).filter(kind => kind === "marker"),
				}).toEqual(
					relogin
						? {
								sameFile: true,
								nextResult: { access: "fixture-access-2" },
								sentTokens: [initialRefresh, "person-refresh"],
								saved: "fixture-refresh-2",
								leftovers: [],
								keptMarker: 1,
								toldKeptMarker: true,
								notes: [],
							}
						: {
								sameFile: true,
								nextResult: {},
								sentTokens: [initialRefresh],
								saved: initialRefresh,
								leftovers: [expect.stringMatching(/\.refresh$/)],
								keptMarker: 0,
								toldKeptMarker: false,
								notes: ["marker"],
							},
				);
			} finally {
				await killed.kill();
				await next?.kill();
				await server.stop(true);
			}
		},
		60_000,
	);
}
