/**
 * The auth file the live-provider legs read (oauth.ts `resolveApiKey`), checked offline: a fresh stored OAuth login is
 * used as stored, and an expired one is refreshed once, as the product's AuthStorage refreshes one, and saved back. The
 * file gets the credentials the endpoint sent, never the mask a test reads, and a refresh saves its login only over the
 * login it started from: one another process saved meanwhile is kept, whether the endpoint rotated the refresh token or
 * reused it, and also when that process took over the lock of a writer that still runs. A refresh the endpoint refuses
 * is reported without the refresh token. A reader never sees part of the file, and the lock of a writer that was killed
 * is taken back and the new file it left is removed.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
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
				lockReleased: !(await Bun.file(`${file}.lock`).exists()),
			}).toEqual({ codexUpdated: true, otherPreserved: true, lockReleased: true });
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

/** The refresh token of the expired login each process row starts from. */
const initialRefresh = "fixture-refresh-initial";

/** A resolveApiKey call in a process of its own (./fixtures/e2e-credentials-oauth-worker.ts). */
interface OAuthWorker {
	result(): Promise<{ access?: string; error?: string }>;
	/** What the worker said once it stopped inside its write (`ready for kill`, `paused`), or how it ended without stopping there. */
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

/** `clock`, when given, is what `Date.now()` reads in the worker from start to end. */
function resolveInAnotherProcess(file: string, origin: string, mode = "refresh", clock?: number): OAuthWorker {
	const stopped = Promise.withResolvers<unknown>();
	const worker = join(import.meta.dir, "fixtures", "e2e-credentials-oauth-worker.ts");
	const child = Bun.spawn([process.execPath, worker, origin, mode, ...(clock === undefined ? [] : [String(clock)])], {
		env: { ...process.env, E2E: "1", OMP_TEST_AUTH_DB: file },
		stdout: "pipe",
		stderr: "pipe",
		ipc: message => stopped.resolve(message),
	});
	const exited = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return {
		async result() {
			const [code, stdout, stderr] = await exited;
			if (code !== 0) throw new Error(`OAuth worker exit ${code}: ${stderr}`);
			return JSON.parse(stdout) as { access?: string; error?: string };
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

for (const overlap of [false, true]) {
	it(`keeps the newest rotation of a login when a second process refreshes it ${overlap ? "while the first exchange is pending" : "after the first saved"}`, async () => {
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
			const secondOutcome = await second.result();
			expect(secondOutcome.access).toBe((await savedLogins(file))["openai-codex"].access);
			// Control: with the first exchange pending, the second process made an exchange of its own.
			expect(sentTokens).toEqual(overlap ? [initialRefresh, initialRefresh] : [initialRefresh]);
			release.resolve();
			const firstOutcome = await first.result();
			const saved = await savedLogins(file);
			expect({
				firstAccess: firstOutcome.access?.startsWith("fixture-access-"),
				unrelated: saved.anthropic.key,
				refresh: saved["openai-codex"].refresh,
			}).toEqual({
				firstAccess: true,
				unrelated: "fixture-unrelated",
				refresh: `fixture-refresh-${sentTokens.length}`,
			});
		} finally {
			release.resolve();
			await first.kill();
			await second?.kill();
			await server.stop(true);
		}
	}, 30_000);
}

for (const [label, offset] of [
	["a clock one millisecond ahead", 1],
	["the same clock reading", 0],
	["a clock five seconds behind", -5000],
] as const) {
	it(`keeps the rotation a second process saved while the first exchange was pending, and returns its key, with ${label}`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		await seedExpiredLogin(file);
		const clock = Date.now();
		const { server, entered, release, sentTokens } = tokenEndpoint(true);
		const first = resolveInAnotherProcess(file, server.url.origin, "refresh", clock);
		let second: OAuthWorker | undefined;
		try {
			await Promise.race([
				entered.promise,
				first.result().then(outcome => {
					throw new Error(`no first exchange: ${JSON.stringify(outcome)}`);
				}),
			]);
			second = resolveInAnotherProcess(file, server.url.origin, "refresh", clock + offset);
			expect((await second.result()).access).toBe("fixture-access-2");
			// Control: both exchanges sent the refresh token the file held, and the second saved rotation 2 first.
			expect(sentTokens).toEqual([initialRefresh, initialRefresh]);
			expect((await savedLogins(file))["openai-codex"].refresh).toBe("fixture-refresh-2");
			release.resolve();
			const outcome = await first.result();
			const saved = await savedLogins(file);
			expect({
				returned: outcome.access,
				kept: saved["openai-codex"].refresh,
				unrelated: saved.anthropic.key,
			}).toEqual({
				returned: "fixture-access-2",
				kept: "fixture-refresh-2",
				unrelated: "fixture-unrelated",
			});
		} finally {
			release.resolve();
			await first.kill();
			await second?.kill();
			await server.stop(true);
		}
	}, 30_000);
}

for (const reuse of [false, true]) {
	it(`keeps the login a second process saved while the first exchange was pending, and returns its key, when the endpoint ${reuse ? "reuses the refresh token" : "rotates the refresh token"}`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		await seedExpiredLogin(file);
		const { server, entered, release, sentTokens } = tokenEndpoint(true, reuse);
		const first = resolveInAnotherProcess(file, server.url.origin);
		let second: OAuthWorker | undefined;
		try {
			await Promise.race([
				entered.promise,
				first.result().then(outcome => {
					throw new Error(`no first exchange: ${JSON.stringify(outcome)}`);
				}),
			]);
			second = resolveInAnotherProcess(file, server.url.origin);
			expect((await second.result()).access).toBe("fixture-access-2");
			release.resolve();
			const outcome = await first.result();
			const saved = await savedLogins(file);
			expect({
				returned: outcome.access,
				access: saved["openai-codex"].access,
				refresh: saved["openai-codex"].refresh,
				sentTokens,
				unrelated: saved.anthropic.key,
			}).toEqual({
				returned: "fixture-access-2",
				access: "fixture-access-2",
				// Control: a rotated refresh token tells the two logins apart on its own.
				refresh: reuse ? initialRefresh : "fixture-refresh-2",
				sentTokens: [initialRefresh, initialRefresh],
				unrelated: "fixture-unrelated",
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
	it(`keeps the login a second process saved ${aged ? "after it took over the lock of a writer that still runs" : "once the first writer let go of its lock"}, and leaves that writer its new file`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		const lock = `${file}.lock`;
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const leftovers = async () =>
			(await fs.readdir(scratch.path())).filter(name => /^auth\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name));
		// The first writer stops inside its write, its lock held and its new file made.
		const first = resolveInAnotherProcess(file, server.url.origin, "pause-in-write");
		let second: OAuthWorker | undefined;
		try {
			expect(await first.stoppedInWrite()).toBe("paused");
			expect({ lock: await Bun.file(lock).exists(), leftovers: (await leftovers()).length }).toEqual({
				lock: true,
				leftovers: 1,
			});
			if (aged) {
				// Older than a writer may hold the lock: the second process takes it over while the first still runs.
				const stale = new Date(Date.now() - 12_000);
				await fs.utimes(lock, stale, stale);
			}
			second = resolveInAnotherProcess(file, server.url.origin);
			if (aged) {
				expect((await second.result()).access).toBe("fixture-access-2");
				expect({
					saved: (await savedLogins(file))["openai-codex"].refresh,
					// The first writer still runs: its new file is its own, not one a killed writer left.
					leftovers: (await leftovers()).length,
				}).toEqual({ saved: "fixture-refresh-2", leftovers: 1 });
			} else {
				// Control: the second process made its exchange and waits for the lock the first holds.
				while (sentTokens.length < 2) await Bun.sleep(10);
				await Bun.sleep(200);
			}
			first.resume();
			const outcomes = { first: (await first.result()).access, second: (await second.result()).access };
			const saved = await savedLogins(file);
			const winner = aged ? 2 : 1;
			expect({
				outcomes,
				refresh: saved["openai-codex"].refresh,
				unrelated: saved.anthropic.key,
				sentTokens,
				leftovers: await leftovers(),
				lockLeft: await Bun.file(lock).exists(),
			}).toEqual({
				outcomes: { first: `fixture-access-${winner}`, second: `fixture-access-${winner}` },
				refresh: `fixture-refresh-${winner}`,
				unrelated: "fixture-unrelated",
				sentTokens: [initialRefresh, initialRefresh],
				leftovers: [],
				lockLeft: false,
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
	it(`never shows a reader part of the auth file, and takes back the lock and removes the new file of a writer killed ${mode === "before-write" ? "before it wrote" : "half way through its write"}`, async () => {
		using scratch = TempDir.createSync("e2e-credentials-oauth-");
		const file = join(scratch.path(), "auth.json");
		const lock = `${file}.lock`;
		await seedExpiredLogin(file);
		const { server, sentTokens } = tokenEndpoint(false);
		const writer = resolveInAnotherProcess(file, server.url.origin, mode);
		let recovery: OAuthWorker | undefined;
		try {
			expect(await writer.stoppedInWrite()).toBe("ready for kill");
			expect(await Bun.file(lock).exists()).toBe(true);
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
			// The new files of a writer beside the auth file, and two files beside it a writer never makes.
			const leftovers = async () =>
				(await fs.readdir(scratch.path())).filter(name => /^auth\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name));
			await Bun.write(`${file}.backup`, "kept");
			await Bun.write(join(scratch.path(), "notes.tmp"), "kept");
			// Control: the killed writer left its new file.
			expect((await leftovers()).length).toBe(1);
			// The lock of the killed writer is older than any writer holds one.
			const stale = new Date(Date.now() - 11_000);
			await fs.utimes(lock, stale, stale);
			recovery = resolveInAnotherProcess(file, server.url.origin);
			const recovered = await recovery.result();
			expect({ ...recovered, sentTokens, lockLeft: await Bun.file(lock).exists() }).toEqual({
				access: "fixture-access-2",
				sentTokens: [initialRefresh, initialRefresh],
				lockLeft: false,
			});
			const saved = await savedLogins(file);
			expect({ refresh: saved["openai-codex"].refresh, unrelated: saved.anthropic.key }).toEqual({
				refresh: "fixture-refresh-2",
				unrelated: "fixture-unrelated",
			});
			expect({
				leftovers: await leftovers(),
				backup: await Bun.file(`${file}.backup`).exists(),
				notes: await Bun.file(join(scratch.path(), "notes.tmp")).exists(),
			}).toEqual({ leftovers: [], backup: true, notes: true });
		} finally {
			await writer.kill();
			await recovery?.kill();
			await server.stop(true);
		}
	}, 30_000);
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
	await withEnv({ E2E: "1", OMP_TEST_AUTH_DB: file, OMP_TEST_OPENAI_API_KEY: "sk-oauth-row-key" }, async () => {
		// Loaded here, after OMP_TEST_AUTH_DB is set, as the first row loads it: a helper that read it when it loaded
		// sees this file too.
		const { e2eApiKey, resolveApiKey } = await import("./oauth");
		// Wrap fetch for masking before this row swaps it, so the swap back restores the masking wrapper.
		e2eApiKey("OPENAI_API_KEY");
		const maskedFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.hostname !== "auth.openai.com" || url.pathname !== "/oauth/token") {
					throw new Error("unexpected OAuth endpoint");
				}
				return maskedFetch(`${server.url.origin}/oauth/token`, init);
			},
			{ preconnect: maskedFetch.preconnect },
		);
		try {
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
		} finally {
			globalThis.fetch = maskedFetch;
			await server.stop(true);
		}
	});
});
