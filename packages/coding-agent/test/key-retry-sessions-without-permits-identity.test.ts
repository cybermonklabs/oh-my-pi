/**
 * A custom `SessionsApi` may lack `permitsIdentity`. A turn's key retry then cannot tell which disabled logins the
 * account pool of a restricted session holds: it waits for none of them in that session, and says so in one warning
 * per provider in each thread, whatever registry or worker asked, while an unrestricted session still waits for one.
 * A subagent's worker thread, whose own sessions API answers through the main thread's, behaves the same.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import {
	AuthStorage,
	type AuthStorageBackend,
	resolveCredentialIdentityKey,
	type SessionsApi,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry, resetUnreadablePoolWarningsForTests } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { authService } from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import type { AuthProbe } from "./fixtures/auth-service-worker";
import { startServiceWorker } from "./helpers/service-worker";

// The subagent-thread tests cold-start a worker whose fixture loads much of the coding agent's source module graph,
// which on a CPU-contended box takes longer than Bun's 5s default. A file's default replaces the runner's `--timeout`,
// so it is no lower than CI's 120s.
setDefaultTimeout(120_000);

const cleanups: Array<() => unknown> = [];

// The thread warns once per provider for as long as it runs: each test starts, and leaves the next file, with no
// provider warned.
beforeEach(() => resetUnreadablePoolWarningsForTests());

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	resetUnreadablePoolWarningsForTests();
});

/** `local` behind a sessions API that an SDK host wrote before `permitsIdentity` existed. */
function withSessionsWithoutPermitsIdentity(local: AuthStorage): AuthStorage {
	const sessions: SessionsApi = {
		pin: (provider, sessionId, credentialId, options) =>
			local.sessions.pin(provider, sessionId, credentialId, options),
		inherit: (source, target, include) => local.sessions.inherit(source, target, include),
		restrict: (provider, sessionId, identityKeys) => local.sessions.restrict(provider, sessionId, identityKeys),
		unrestrict: (provider, sessionId, lease) => local.sessions.unrestrict(provider, sessionId, lease),
		permits: (provider, sessionId, credentialId) => local.sessions.permits(provider, sessionId, credentialId),
		release: (provider, sessionId) => local.sessions.release(provider, sessionId),
	};
	const backend: AuthStorageBackend = {
		get credentials() {
			return local.credentials;
		},
		get keys() {
			return local.keys;
		},
		get oauth() {
			return local.oauth;
		},
		sessions,
		get usage() {
			return local.usage;
		},
		get health() {
			return local.health;
		},
		get limits() {
			return local.limits;
		},
		get resets() {
			return local.resets;
		},
		get blocks() {
			return local.blocks;
		},
		setAccountPolicies: config => local.setAccountPolicies(config),
		replaceStore: (store, options) => local.replaceStore(store, options),
		close: () => local.close(),
	};
	return new AuthStorage(backend);
}

/**
 * A registry over that sessions API and a store whose only anthropic login, account A, a refresh failure disabled.
 * Sessions `pooled` and `pooled-too` are restricted to an account pool of account A; session `free` is not restricted.
 */
async function openRegistry() {
	const temp = await TempDir.create("@key-retry-sessions-without-permits-identity-");
	cleanups.push(() => temp.remove());
	const local = new AuthStorage(await SqliteAuthCredentialStore.open(temp.join("auth.db")));
	cleanups.push(() => local.close());
	const login = {
		type: "oauth" as const,
		access: "access-a",
		refresh: "refresh-a",
		expires: Date.now() + 60_000,
		email: "a@example.test",
	};
	await local.credentials.set("anthropic", [login]);
	await local.credentials.disable(local.credentials.list("anthropic")[0]!.id, "oauth refresh failed: invalid_grant");
	const authStorage = withSessionsWithoutPermitsIdentity(local);
	const accountA = resolveCredentialIdentityKey("anthropic", login);
	if (!accountA) throw new Error("Expected account A's identity key");
	for (const sessionId of ["pooled", "pooled-too"]) authStorage.sessions.restrict("anthropic", sessionId, [accountA]);
	return new ModelRegistry(authStorage, temp.join("models.yml"));
}

/** Silences `logger.warn`; the function it returns reads the warnings that a pool's disabled logins are unreadable. */
function captureUnreadablePoolWarnings() {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	return () => warn.mock.calls.filter(([message]) => String(message).includes("permitsIdentity"));
}

describe("a turn's key retry over a SessionsApi without permitsIdentity", () => {
	it("does not wait for a disabled login in a session restricted to an account pool, and warns once for the provider in the thread", async () => {
		// If this regresses, the key lookup of a pooled session on such a host throws instead of ending the turn on
		// its missing key, waits for a login it cannot place in the session's pool without saying why, or logs a
		// warning for every pooled session, or every registry, of a long-lived host.
		const unreadablePoolWarnings = captureUnreadablePoolWarnings();
		const registries = [await openRegistry(), await openRegistry()];

		for (const registry of registries) {
			for (const sessionId of ["pooled", "pooled", "pooled-too"]) {
				expect(await registry.missingKeyMayRecover("anthropic", sessionId)).toBe(false);
			}
		}
		expect(unreadablePoolWarnings()).toEqual([[expect.any(String), { provider: "anthropic", sessionId: "pooled" }]]);
	});

	it("still waits for the disabled login in an unrestricted session", async () => {
		// If this regresses, every session of such a host ends its turn on a key that a new login brings back.
		const unreadablePoolWarnings = captureUnreadablePoolWarnings();
		const registry = await openRegistry();

		expect(await registry.missingKeyMayRecover("anthropic", "free")).toBe(true);
		expect(unreadablePoolWarnings()).toEqual([]);
	});
});

describe("a subagent thread's key retry over a host SessionsApi without permitsIdentity", () => {
	/** A worker thread running the auth service over `registry`'s storage, as a subagent's thread does. */
	async function startAuthWorker(registry: ModelRegistry): Promise<AuthProbe> {
		const { probe, stop } = await startServiceWorker<AuthProbe>(
			new URL("./fixtures/auth-service-worker.ts", import.meta.url),
			[authService],
			{ storage: registry.authStorage },
		);
		cleanups.push(stop);
		return probe;
	}

	it("still waits for the disabled login in an unrestricted session", async () => {
		// If this regresses, every subagent of such a host ends its turn on a key that a new login brings back.
		const unreadablePoolWarnings = captureUnreadablePoolWarnings();
		const registry = await openRegistry();
		const worker = await startAuthWorker(registry);

		expect(await worker.turnKeyFailure(registry, "anthropic", "free")).toEqual({
			name: "CredentialUnavailableError",
			retryable: true,
		});
		expect(unreadablePoolWarnings()).toEqual([]);
	});

	it("does not wait for a disabled login in a session restricted to an account pool, and warns once for the provider in the main thread", async () => {
		// If this regresses, a pooled subagent of such a host waits for a login it cannot place in its pool, ends
		// its turn on the missing key without saying why, or the main thread warns again for each worker or registry.
		const unreadablePoolWarnings = captureUnreadablePoolWarnings();
		const registry = await openRegistry();
		const worker = await startAuthWorker(registry);

		for (const sessionId of ["pooled", "pooled", "pooled-too"]) {
			expect(await worker.turnKeyFailure(registry, "anthropic", sessionId)).toEqual({
				name: "AccountPoolUnavailableError",
				retryable: false,
			});
		}
		expect(await registry.missingKeyMayRecover("anthropic", "pooled")).toBe(false);
		expect(unreadablePoolWarnings()).toEqual([[expect.any(String), { provider: "anthropic", sessionId: "pooled" }]]);
	});
});
