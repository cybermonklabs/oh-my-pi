import { expect, it } from "bun:test";
import { type AuthCredential, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	type AuthExportEntry,
	AuthTransferError,
	exportAuthCredentials,
	importAuthCredentials,
	parseAuthExport,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import { TempDir } from "@oh-my-pi/pi-utils";

const apiKey: AuthCredential = { type: "api_key", key: "test-laptop-key" };
const login: OAuthCredential = {
	type: "oauth",
	access: "test-access",
	refresh: "test-refresh",
	expires: 1_900_000_000_000,
	email: "dev@example.com",
	accountId: "acct-1",
};
const other = { ...login, email: "other@example.com", accountId: "acct-2" };

it.each([[false], [true]])(
	"round-trips refreshable credentials and replaces matching accounts (seeded: %s)",
	async seeded => {
		using dir = TempDir.createSync("omp-auth-transfer-");
		const laptop = await SqliteAuthCredentialStore.open(dir.join("laptop.db"));
		const cloud = await SqliteAuthCredentialStore.open(dir.join("cloud.db"));
		try {
			await laptop.upsertAuthCredential("openai", apiKey);
			await laptop.upsertAuthCredential("anthropic", login);
			if (seeded) {
				await cloud.upsertAuthCredential("openai", { type: "api_key", key: "old-key" });
				await cloud.upsertAuthCredential("anthropic", {
					...login,
					access: "stale-access",
					refresh: "stale-refresh",
				});
				await cloud.upsertAuthCredential("anthropic", other);
			}
			const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(laptop)));
			expect((await importAuthCredentials(cloud, doc)).imported).toBe(2);
			const stored = (provider: string) => cloud.listAuthCredentials(provider).map(row => row.credential);
			expect(stored("openai")).toEqual([apiKey]);
			expect(stored("anthropic")).toEqual(seeded ? expect.arrayContaining([login, other]) : [login]);
			expect(stored("anthropic")).toHaveLength(seeded ? 2 : 1);
		} finally {
			laptop.close();
			cloud.close();
		}
	},
);

it("rejects a credential with a broker-owned refresh token", () => {
	const doc = JSON.stringify({
		version: 1,
		credentials: [{ provider: "anthropic", credential: { ...login, refresh: "__remote__" } }],
	});
	expect(() => parseAuthExport(doc)).toThrow(AuthTransferError);
	expect(() => parseAuthExport(doc)).toThrow(/credentials\[0\] \(anthropic\).*refresh token/);
});

const subscription: OAuthCredential = {
	type: "oauth",
	access: "subscription-access",
	refresh: "subscription-refresh",
	expires: 1_900_000_000_000,
	email: "dev@example.com",
	orgId: "org-shared",
};
// A later omp may keep a login under `anthropic` that this omp does not know, for
// the same email and organization, and record the login that minted it. This omp
// would refresh the grant through the subscription login, which cannot.
const laterLogin = {
	...subscription,
	access: "later-access",
	refresh: "later-refresh",
	loginProvider: "anthropic-later-login",
};
// An Anthropic Console sign-in is a workspace-scoped grant of its own, stored beside
// the subscription login of the same email and organization.
const consoleLogin = {
	...subscription,
	access: "console-access",
	refresh: "console-refresh",
	workspaceId: "wrkspc_fixture",
	loginProvider: "anthropic-console",
};

const entry = (credential: AuthCredential, provider = "anthropic"): AuthExportEntry => ({ provider, credential });

/** Store `stored`, import an export of `entries` over it, and return the summary and every stored credential. */
async function importOver(stored: AuthExportEntry[], entries: AuthExportEntry[]) {
	using dir = TempDir.createSync("omp-auth-transfer-");
	const store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	try {
		for (const { provider, credential } of stored) await store.upsertAuthCredential(provider, credential);
		const doc = parseAuthExport(JSON.stringify({ version: 1, credentials: entries }));
		const summary = await importAuthCredentials(store, doc);
		return { summary, stored: store.listAuthCredentials().map(row => entry(row.credential, row.provider)) };
	} finally {
		store.close();
	}
}

it.each([
	["later in the same export", [], [entry(subscription), entry(laterLogin)], 1],
	["already stored", [entry(subscription)], [entry(laterLogin)], 0],
] as const)(
	"keeps a login of the account that this omp can refresh over one it cannot (usable login %s)",
	async (_where, stored, entries, imported) => {
		const result = await importOver([...stored], [...entries]);
		expect(result.stored).toEqual([entry(subscription)]);
		expect(result.summary).toEqual({
			imported,
			providers: imported > 0 ? ["anthropic"] : [],
			skipped: [entry(laterLogin)],
		});
	},
);

it("still replaces a login of the same account when this omp can refresh both", async () => {
	const renewed = { ...subscription, access: "renewed-access", refresh: "renewed-refresh" };
	const result = await importOver([], [entry(subscription), entry(renewed)]);
	expect(result.stored).toEqual([entry(renewed)]);
	expect(result.summary.skipped).toEqual([]);
});

it.each([
	["alone", [entry(laterLogin)], laterLogin],
	["before a refreshable login of the account", [entry(laterLogin), entry(subscription)], subscription],
] as const)(
	"imports a login this omp cannot refresh as before when it replaces none it can (%s)",
	async (_case, entries, kept) => {
		const result = await importOver([], [...entries]);
		expect(result.stored).toEqual([entry(kept)]);
		expect(result.summary.skipped).toEqual([]);
	},
);

it.each([
	["Console login first", [], [entry(consoleLogin), entry(subscription)]],
	["subscription login first", [], [entry(subscription), entry(consoleLogin)]],
	["subscription login already stored", [entry(subscription)], [entry(consoleLogin)]],
	["Console login already stored", [entry(consoleLogin)], [entry(subscription)]],
] as const)(
	"keeps an Anthropic Console login beside the subscription login of its account (%s)",
	async (_case, stored, entries) => {
		const result = await importOver([...stored], [...entries]);
		expect(result.stored).toEqual(expect.arrayContaining([entry(subscription), entry(consoleLogin)]));
		expect(result.stored).toHaveLength(2);
		expect(result.summary.skipped).toEqual([]);
	},
);

it("lets a login from an alias this omp knows replace one of the account, as before", async () => {
	const codex: OAuthCredential = {
		type: "oauth",
		access: "codex-access",
		refresh: "codex-refresh",
		expires: 1_900_000_000_000,
		email: "dev@example.com",
	};
	// `openai-codex-device` stores under `openai-codex`, whose login refreshes its grants.
	const deviceLogin = {
		...codex,
		access: "device-access",
		refresh: "device-refresh",
		loginProvider: "openai-codex-device",
	};
	const result = await importOver([entry(codex, "openai-codex")], [entry(deviceLogin, "openai-codex")]);
	expect(result.stored).toEqual([entry(deviceLogin, "openai-codex")]);
	expect(result.summary.skipped).toEqual([]);
});
