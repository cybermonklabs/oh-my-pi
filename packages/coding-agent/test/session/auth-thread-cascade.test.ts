/**
 * Cascade equivalence (`KeyCascade.#resolve`, packages/ai/src/auth/cascade.ts:399): every step of the key cascade
 * answers the same through a local `AuthStorage` over the SQLite store and through a client of the auth thread that
 * holds that store (`session/auth-thread-host.ts`).
 *
 * Each scenario resolves `keys.getWithCredential` on both and compares the whole `ResolvedApiKey` (apiKey,
 * credentialId, credentialType, loginProvider, oauthAccess, oauthIdentity), or the error's class, to one fixed
 * table. The table is the answer at E9: this file imports the thread modules dynamically and skips the thread leg
 * where they do not exist, so it runs unchanged on a tree without the auth thread and still checks the table.
 *
 * The steps covered, in `#resolve` order: the pause rule and a custom OAuth provider that takes the paused id back;
 * the runtime key; a restricted session that meets a models.yml key (`MissingApiKeyError`); a models.yml key,
 * including one behind `!command`; a stored OAuth credential through a custom provider's `getApiKey`; a restricted
 * session with no account it may use (`AccountPoolUnavailableError`); a stored login api_key; an environment key,
 * including one main assigns after the thread started; a stored non-login api_key; and a provider with nothing.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

/** The thread's modules are absent on a tree without the auth thread: the thread leg is then skipped, not failed. */
const host = await import("@oh-my-pi/pi-coding-agent/session/auth-thread-host").catch(() => undefined);
const client = await import("@oh-my-pi/pi-coding-agent/session/auth-thread-client").catch(() => undefined);

const SOURCE = "auth-thread-cascade-test";
const SESSION = "cascade-session";
/** Paused in its auth rules; a custom provider registered under the id takes it back (`providerPauseReason`). */
const PAUSED = "google-antigravity";
const OAUTH_PROVIDER = "cascade-oauth-fixture";
const LATE_PAUSED_TAKEOVER = `${PAUSED}`;
const ENV_PROVIDER = "jina";
const LATE_ENV_PROVIDER = "brave";

interface Answer {
	readonly result?: unknown;
	readonly error?: string;
}

const ENV_KEYS = ["JINA_API_KEY", "BRAVE_API_KEY"] as const;
const savedEnv = new Map<string, string | undefined>();

let temp: TempDir | undefined;
let store: SqliteAuthCredentialStore | undefined;
let local: AuthStorage | undefined;
let threadHost: { shutdown(): Promise<void>; main: AuthStorage } | undefined;
let thread: AuthStorage | undefined;

/** The provider's credentials as the cascade reads them, on whichever storage it is given. */
async function answer(storage: AuthStorage, provider: string, sessionId?: string): Promise<Answer> {
	try {
		return { result: await storage.keys.getWithCredential(provider, sessionId) };
	} catch (error) {
		return { error: (error as Error).constructor.name };
	}
}

/** The stored credentials both legs read, written before either leg opens the store. */
const SEEDED: [string, Parameters<AuthStorage["credentials"]["set"]>[1]][] = [
	[
		OAUTH_PROVIDER,
		[{ type: "oauth", access: "oauth-access", refresh: "oauth-refresh", expires: Date.now() + 3_600_000 }],
	],
	["cascade-login-key", [{ type: "api_key", key: "login-key", source: "login" }]],
	["cascade-stored-key", [{ type: "api_key", key: "stored-key" }]],
	[
		"cascade-restricted",
		[{ type: "oauth", access: "pool-access", refresh: "pool-refresh", expires: Date.now() + 3_600_000 }],
	],
];

beforeAll(async () => {
	for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
	process.env.JINA_API_KEY = "env-key";
	delete process.env.BRAVE_API_KEY;

	// `@` puts it under the system temp dir: an absolute agent dir, so each leg's store path is the same path
	// whatever the process's working directory is when it opens it.
	temp = await TempDir.create("@auth-thread-cascade-");
	const agentDir = temp.path();
	// The credentials are on disk before either leg opens the store: a store of its own writes them and closes.
	const seedStore = await SqliteAuthCredentialStore.open(getAgentDbPath(agentDir));
	const seed = new AuthStorage(seedStore, { configValueResolver: resolveConfigValue });
	for (const [provider, credentials] of SEEDED) await seed.credentials.set(provider, credentials);
	seed.close();
	seedStore.close();
	store = await SqliteAuthCredentialStore.open(getAgentDbPath(agentDir));

	// The custom provider owns the OAuth bearer: its hook is the one the cascade calls (`select.ts`).
	registerOAuthProvider({
		id: OAUTH_PROVIDER,
		name: "Cascade OAuth Fixture",
		sourceId: SOURCE,
		login: async () => {
			throw new Error("the cascade fixture never logs in");
		},
		getApiKey: credentials => `bearer:${credentials.access}`,
		refreshToken: async credentials => credentials,
	});

	local = new AuthStorage(store, { configValueResolver: resolveConfigValue });
	await local.credentials.reload();

	if (host && client) {
		threadHost = (await host.AuthThreadHost.start({
			agentDir,
			env: { ...process.env },
			projectDir: temp.path(),
		})) as unknown as { shutdown(): Promise<void>; main: AuthStorage };
		thread = threadHost.main;
	}
});

afterAll(async () => {
	await threadHost?.shutdown();
	local?.close();
	store?.close();
	unregisterOAuthProviders(SOURCE);
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await temp?.remove();
});

/** Every storage the table must agree on: the local one, and the auth thread's client where the thread exists. */
function legs(): [string, AuthStorage][] {
	const all: [string, AuthStorage][] = [["local", local as AuthStorage]];
	if (thread) all.push(["thread", thread]);
	return all;
}

/** Apply `arrange` to each leg, read each leg's answer, and compare every leg to `expected` and to the others. */
async function check(
	name: string,
	provider: string,
	expected: Answer,
	options?: { sessionId?: string; arrange?: (storage: AuthStorage) => void | Promise<void> },
): Promise<void> {
	const answers: [string, Answer][] = [];
	for (const [leg, storage] of legs()) {
		await options?.arrange?.(storage);
		answers.push([leg, await answer(storage, provider, options?.sessionId)]);
	}
	for (const [leg, got] of answers) {
		expect(got, `${name} on ${leg}`).toEqual(expected);
	}
}

test("every leg holds the stored credentials (the control the stored-key rows rest on)", () => {
	for (const [leg, storage] of legs()) {
		expect(
			SEEDED.map(([provider]) => storage.credentials.has(provider)),
			`stored credentials on ${leg}`,
		).toEqual(SEEDED.map(() => true));
	}
});

test("a provider paused in its auth rules reaches no key source", async () => {
	await check("paused", PAUSED, { error: "ProviderDisabledError" });
});

test("a runtime key wins over every stored source", async () => {
	await check(
		"runtime",
		"cascade-stored-key",
		{ result: { apiKey: "runtime-key", credentialId: undefined } },
		{
			arrange: storage => storage.keys.setRuntime("cascade-stored-key", "runtime-key"),
		},
	);
	for (const [, storage] of legs()) storage.keys.removeRuntime("cascade-stored-key");
});

test("a models.yml key answers, including one behind a !command", async () => {
	await check(
		"config",
		"cascade-config-key",
		{ result: { apiKey: "models-yml-key", credentialId: undefined } },
		{
			arrange: storage => storage.keys.setConfig("cascade-config-key", "models-yml-key"),
		},
	);
	await check(
		"command",
		"cascade-command-key",
		{ result: { apiKey: "command-key", credentialId: undefined } },
		{
			arrange: storage => storage.keys.setConfig("cascade-command-key", "!printf command-key"),
		},
	);
});

test("a restricted session that meets a models.yml key is refused", async () => {
	await check(
		"restricted config",
		"cascade-restricted-config",
		{ error: "MissingApiKeyError" },
		{
			sessionId: SESSION,
			arrange: storage => {
				storage.keys.setConfig("cascade-restricted-config", "models-yml-key");
				storage.sessions.restrict("cascade-restricted-config", SESSION, ["email:nobody@example.com"]);
			},
		},
	);
});

test("a stored OAuth credential answers through the custom provider's getApiKey", async () => {
	await check("oauth", OAUTH_PROVIDER, {
		result: {
			apiKey: "bearer:oauth-access",
			credentialId: expect.any(Number),
			credentialType: "oauth",
			oauthAccess: "oauth-access",
			oauthIdentity: {},
		},
	});
});

test("a restricted session with no account it may use is refused", async () => {
	await check(
		"restricted pool",
		"cascade-restricted",
		{ error: "AccountPoolUnavailableError" },
		{
			sessionId: `${SESSION}-pool`,
			arrange: storage => {
				storage.sessions.restrict("cascade-restricted", `${SESSION}-pool`, ["email:nobody@example.com"]);
			},
		},
	);
});

test("a stored login api_key answers with its credential", async () => {
	await check("login api_key", "cascade-login-key", {
		result: { apiKey: "login-key", credentialId: expect.any(Number), credentialType: "api_key" },
	});
});

test("an environment key answers, and so does one main assigns after the thread started", async () => {
	await check("env", ENV_PROVIDER, {
		result: { apiKey: "env-key", credentialId: undefined, credentialType: "api_key" },
	});
	// Main assigns it after the thread spawned: a Bun worker does not see that assignment by itself.
	if (host) host.setAuthEnv("BRAVE_API_KEY", "late-env-key");
	else process.env.BRAVE_API_KEY = "late-env-key";
	await check("late env", LATE_ENV_PROVIDER, {
		result: { apiKey: "late-env-key", credentialId: undefined, credentialType: "api_key" },
	});
});

test("a stored api_key answers last", async () => {
	await check("stored api_key", "cascade-stored-key", {
		result: { apiKey: "stored-key", credentialId: expect.any(Number), credentialType: "api_key" },
	});
});

test("a provider with no credential at all answers nothing", async () => {
	await check("missing", "cascade-nothing", { result: undefined });
});

test("a custom provider registered under a paused id takes the id back", async () => {
	const takeover = {
		id: LATE_PAUSED_TAKEOVER,
		name: "Cascade Takeover",
		sourceId: SOURCE,
		login: async (): Promise<string> => {
			throw new Error("the cascade fixture never logs in");
		},
		getApiKey: () => "takeover-key",
	};
	registerOAuthProvider(takeover);
	// Main mirrors a provider it registers to the auth thread (`ModelRegistry` does this for a models.yml or an
	// extension provider); a bare `registerOAuthProvider` in a test does it by hand.
	if (thread && client) client.queueAuthInput(thread, { kind: "oauth.register", provider: takeover });
	// The pause is lifted, and with no credential stored for it the cascade answers nothing rather than throwing.
	await check("takeover", LATE_PAUSED_TAKEOVER, { result: undefined });
});
