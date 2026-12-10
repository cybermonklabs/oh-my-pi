import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredential, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { removeWithRetries } from "../../utils/src/temp";
import { nextTask } from "./helpers";

const PROVIDER = "unit-oauth-rotating";
const TOKEN_URL = "https://auth.example.test/token";
const WHOAMI_URL = "https://api.example.test/whoami";
const TIMED_OUT = { message: `OAuth token refresh timed out for provider: ${PROVIDER}` };
const SHUTDOWN = { message: "OAuth refresh stopped during shutdown" };
const HOUR_MS = 3_600_000;

const oauth = (refresh: string, expires = Date.now() - 60_000): AuthCredential => ({
	type: "oauth",
	access: `access-${refresh}`,
	refresh,
	expires,
});
const rotated = (refresh: string) => ({ access: `access-${refresh}`, refresh, expires: Date.now() + HOUR_MS });

/**
 * Wait until `caller` sleeps on the fake clock, waiting on a lease another owner holds: it has
 * armed a timer beyond the `timersBefore` already armed. Fails when the caller settles instead.
 */
async function untilWaitingOnLease(caller: Promise<unknown>, timersBefore: number): Promise<void> {
	let settled = false;
	const settle = () => {
		settled = true;
	};
	void caller.then(settle, settle);
	while (vi.getTimerCount() <= timersBefore) {
		if (settled) throw new Error("The caller settled before it waited on the held lease");
		await nextTask();
	}
}

// Every test here hands the refresher a budget that the product measures with `Date.now()` and
// `setTimeout` from the call. They run it on a fake clock that moves only when the test moves it:
// on the real clock a loaded host spends the budget before the step under test is reached.

describe("OAuth refresh budget", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore;
	let auth: AuthStorage;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-oauth-refresh-budget-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		auth = new AuthStorage(store, {});
	});

	afterEach(async () => {
		if (vi.isFakeTimers()) {
			// A failed test can leave a refresh waiting on the fake clock. Fire what is pending so it
			// settles: a refresh that never settles holds the process at exit for its shutdown drain.
			vi.runOnlyPendingTimers();
			vi.useRealTimers();
		}
		vi.restoreAllMocks();
		store.close();
		await removeWithRetries(tempDir);
	});

	async function seed(...credentials: AuthCredential[]): Promise<number[]> {
		await auth.credentials.set(PROVIDER, credentials);
		return store.listAuthCredentials(PROVIDER).map(row => row.id);
	}

	const peerCanLease = (id: number) => store.tryAcquireCredentialRefreshLease(id, "peer", Date.now() + 15_000);

	async function reopenedCredential(): Promise<unknown> {
		const reopened = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		try {
			return reopened.listAuthCredentials(PROVIDER)[0]?.credential;
		} finally {
			reopened.close();
		}
	}

	/** Forced refresh of `credentialId` with a 20ms budget; reports whether the exchange started. */
	function budgetedRefresh(credentialId: number, refreshTimeoutMs = 20) {
		const state = { exchanged: false };
		const promise = auth.oauth.refreshStored(PROVIDER, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs,
			refresh: async () => {
				state.exchanged = true;
				return rotated("r1");
			},
		});
		return { promise, state };
	}

	test("persists a refresh token the provider rotated when post-exchange work outlasts the budget", async () => {
		vi.useFakeTimers();
		const budgetMs = 50;
		// Token endpoint that rotates the refresh token on every grant, so the
		// previous one is dead server-side as soon as the grant answers.
		const validRefreshTokens = new Set(["r0"]);
		let rotations = 0;
		// Post-exchange work (e.g. an org lookup) stays pending until the caller has given up.
		const whoamiRequested = Promise.withResolvers<void>();
		const whoamiGate = Promise.withResolvers<void>();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
					const url = String(input);
					if (url === TOKEN_URL) {
						const presented = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
						if (!validRefreshTokens.delete(presented))
							return Response.json({ error: "invalid_grant" }, { status: 400 });
						const next = `r${++rotations}`;
						validRefreshTokens.add(next);
						return Response.json({ access_token: `access-${next}`, refresh_token: next, expires_in: 3600 });
					}
					whoamiRequested.resolve();
					// Like a real request, the lookup ends early if the exchange is aborted.
					const aborted = Promise.withResolvers<never>();
					init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason), { once: true });
					await Promise.race([whoamiGate.promise, aborted.promise]);
					return Response.json({ orgId: "org-1" });
				},
				{ preconnect: fetch.preconnect },
			),
		);

		const [credentialId] = await seed(oauth("r0"));
		const leaseReleased = Promise.withResolvers<void>();
		const release = store.releaseCredentialRefreshLease.bind(store);
		vi.spyOn(store, "releaseCredentialRefreshLease").mockImplementation((id, owner) => {
			release(id, owner);
			leaseReleased.resolve();
		});

		let exchangeSignal: AbortSignal | undefined;
		const failures: unknown[] = [];
		const refresh = auth.oauth.refreshStored(PROVIDER, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs: budgetMs,
			onRefreshFailure: error => failures.push(error),
			refresh: async (credential, signal) => {
				exchangeSignal = signal;
				const grant = await fetch(TOKEN_URL, {
					method: "POST",
					body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credential.refresh }),
					signal,
				});
				if (!grant.ok) throw new Error(`token endpoint ${grant.status}`);
				const tokens = (await grant.json()) as { access_token: string; refresh_token: string; expires_in: number };
				const whoami = (await (await fetch(WHOAMI_URL, { signal })).json()) as { orgId: string };
				return {
					access: tokens.access_token,
					refresh: tokens.refresh_token,
					expires: Date.now() + tokens.expires_in * 1000,
					orgId: whoami.orgId,
				};
			},
		});

		// The grant has answered and the post-exchange work is pending: only now does the budget run out.
		const firstEvent = await Promise.race([
			whoamiRequested.promise.then(() => "post-exchange work started"),
			refresh.then(
				() => "refresh resolved",
				() => "refresh rejected",
			),
		]);
		expect(firstEvent).toBe("post-exchange work started");
		expect(validRefreshTokens).toEqual(new Set(["r1"]));
		vi.advanceTimersByTime(budgetMs);

		// The caller stops waiting at the budget and sees the timeout.
		await expect(refresh).rejects.toMatchObject(TIMED_OUT);
		expect(failures).toHaveLength(1);

		// The exchange itself runs on and still holds the lease.
		expect(exchangeSignal?.aborted).toBe(false);
		expect(peerCanLease(credentialId!)).toBe(false);
		expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({ refresh: "r0" });

		// Once the post-exchange work answers, the rotated token is persisted and the lease released.
		whoamiGate.resolve();
		await leaseReleased.promise;
		expect(exchangeSignal?.aborted).toBe(false);
		expect(store.listAuthCredentials(PROVIDER)[0]?.credential).toMatchObject({
			type: "oauth",
			access: "access-r1",
			refresh: "r1",
			orgId: "org-1",
		});
		expect(peerCanLease(credentialId!)).toBe(true);
	});

	test("a peer waiting on a held lease gives up at its budget", async () => {
		vi.useFakeTimers();
		const budgetMs = 50;
		const [credentialId] = await seed(oauth("r0"));
		const exchangeStarted = Promise.withResolvers<void>();
		const hung = Promise.withResolvers<never>();
		const first = auth.oauth.refreshStored(PROVIDER, {
			credentialId,
			credentialFromRow: row => row,
			forceRefresh: true,
			refreshTimeoutMs: budgetMs,
			refresh: () => {
				exchangeStarted.resolve();
				return hung.promise;
			},
		});
		await exchangeStarted.promise;
		vi.advanceTimersByTime(budgetMs);
		await expect(first).rejects.toMatchObject(TIMED_OUT);

		const timersBefore = vi.getTimerCount();
		const peer = budgetedRefresh(credentialId!, budgetMs);
		await untilWaitingOnLease(peer.promise, timersBefore);
		vi.advanceTimersByTime(budgetMs);
		await nextTask();
		expect(vi.getTimerCount()).toBe(timersBefore);
		await expect(peer.promise).rejects.toMatchObject(TIMED_OUT);
		expect(peer.state.exchanged).toBe(false);
		hung.reject(new Error("done"));
	});

	test("closing auth storage mid-exchange still saves the rotated token and refuses new refreshes", async () => {
		vi.useFakeTimers();
		await seed(oauth("r0", 0));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refresh = auth.oauth.refreshStored(PROVIDER, {
			credentialFromRow: row => row,
			refreshTimeoutMs: 1_000,
			refresh: async () => {
				started.resolve();
				await release.promise;
				return rotated("r1");
			},
		});
		await started.promise;
		auth.close();
		await expect(
			auth.oauth.refreshStored(PROVIDER, {
				credentialFromRow: row => row,
				forceRefresh: true,
				refresh: async () => {
					throw new Error("a closed auth storage must not start an exchange");
				},
			}),
		).rejects.toMatchObject(SHUTDOWN);
		release.resolve();
		await expect(refresh).resolves.toMatchObject({ refreshed: true, credential: { refresh: "r1" } });
		vi.useRealTimers();
		expect(await reopenedCredential()).toMatchObject({ type: "oauth", refresh: "r1" });
	});

	test("closing auth storage mid-refresh on a store without leases still saves the rotated token", async () => {
		vi.useFakeTimers();
		// A store without the durable lease concern refreshes outside `refreshStored`.
		const leaseless = new Proxy(store, {
			get(target, key) {
				if (typeof key === "string" && key.endsWith("RefreshLease")) return undefined;
				if (key === "getCredentialRefreshLeaseExpiresAt") return undefined;
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		auth = new AuthStorage(leaseless, {
			refreshOAuthCredential: async () => {
				started.resolve();
				await release.promise;
				return rotated("r1");
			},
		});
		const [credentialId] = await seed(oauth("r0", 0));
		const refresh = auth.oauth.refresh(credentialId!);
		await started.promise;
		auth.close();
		await expect(auth.oauth.refresh(credentialId!)).rejects.toMatchObject(SHUTDOWN);
		release.resolve();
		await refresh;
		vi.useRealTimers();
		expect(await reopenedCredential()).toMatchObject({ type: "oauth", refresh: "r1" });
	});

	test.each([
		{ outcome: "succeeding", fails: false, result: { refreshed: true }, pooled: [0, 2] },
		{ outcome: "failing", fails: true, result: { removed: true }, pooled: [2] },
	])(
		"a credential removed while a $outcome exchange ran is not restored to the pool",
		async ({ fails, result, pooled }) => {
			vi.useFakeTimers();
			const ids = await seed(oauth("a0"), oauth("b0", Date.now() + HOUR_MS), oauth("c0", Date.now() + HOUR_MS));
			const exchangeStarted = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const refresh = auth.oauth.refreshStored(PROVIDER, {
				credentialId: ids[0],
				credentialFromRow: row => row,
				forceRefresh: true,
				isDefinitiveFailure: () => true,
				refresh: async () => {
					exchangeStarted.resolve();
					await gate.promise;
					if (fails) throw new Error("invalid_grant");
					return rotated("a1");
				},
			});
			await exchangeStarted.promise;
			await store.deleteAuthCredential(ids[1]!, "deleted by user");
			gate.resolve();
			await expect(refresh).resolves.toMatchObject(result);
			expect(auth.credentials.list(PROVIDER).map(entry => entry.id)).toEqual(pooled.map(index => ids[index]!));
		},
	);

	test("a waiter whose budget ran out does not take a lease that frees up", async () => {
		vi.useFakeTimers();
		const budgetMs = 20;
		const [credentialId] = await seed(oauth("r0"));
		expect(peerCanLease(credentialId!)).toBe(true);
		const timersBefore = vi.getTimerCount();
		const waiter = budgetedRefresh(credentialId!, budgetMs);
		await untilWaitingOnLease(waiter.promise, timersBefore);
		store.releaseCredentialRefreshLease(credentialId!, "peer");
		vi.advanceTimersByTime(budgetMs);
		await expect(waiter.promise).rejects.toMatchObject(TIMED_OUT);
		expect(waiter.state.exchanged).toBe(false);
	});

	test("a caller whose lease acquisition outlasts its budget does not start the exchange", async () => {
		vi.useFakeTimers();
		const [credentialId] = await seed(oauth("r0"));
		// Simulate a SQLite busy wait that spends more than the caller's 20ms budget.
		const acquire = store.tryAcquireCredentialRefreshLease.bind(store);
		vi.spyOn(store, "tryAcquireCredentialRefreshLease").mockImplementation((id, owner, expiresAt) => {
			const acquired = acquire(id, owner, expiresAt);
			vi.advanceTimersByTime(30);
			return acquired;
		});
		const caller = budgetedRefresh(credentialId!);
		await expect(caller.promise).rejects.toMatchObject(TIMED_OUT);
		expect(caller.state.exchanged).toBe(false);
		expect(acquire(credentialId!, "peer", Date.now() + 15_000)).toBe(true);
	});
});
