import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { type AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
import type { KeysApi } from "../src/auth/types";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const PROVIDER = "unit-selection";
const OTHER = "unit-selection-other";

/** Every call a selection listener got, with what `keys.describe` answered inside it. */
function recordSelections(auth: AuthStorage): { calls: unknown[][]; seen: Array<[string, string | undefined]> } {
	const calls: unknown[][] = [];
	const seen: Array<[string, string | undefined]> = [];
	auth.keys.onSelectionChange((...args: unknown[]) => {
		calls.push(args);
		const provider = String(args[0]);
		seen.push([provider, auth.keys.describe(provider)]);
	});
	return { calls, seen };
}

type KeysStep = (keys: KeysApi) => void;
const none: KeysStep = () => {};

describe("keys.onSelectionChange on override and config changes", () => {
	const fixture = diskAuthFixture();

	test.each<[string, KeysStep, KeysStep, string | undefined]>([
		["setRuntime sets a key", none, keys => keys.setRuntime(PROVIDER, "k1"), "runtime override (--api-key)"],
		[
			"setRuntime replaces the key",
			keys => keys.setRuntime(PROVIDER, "k1"),
			keys => keys.setRuntime(PROVIDER, "k2"),
			"runtime override (--api-key)",
		],
		[
			"removeRuntime drops the key",
			keys => keys.setRuntime(PROVIDER, "k1"),
			keys => keys.removeRuntime(PROVIDER),
			undefined,
		],
		["setConfig sets an override", none, keys => keys.setConfig(PROVIDER, "c1"), "config override (models.yml)"],
		[
			"setConfig changes the override",
			keys => keys.setConfig(PROVIDER, "c1"),
			keys => keys.setConfig(PROVIDER, "c2"),
			"config override (models.yml)",
		],
		[
			"setConfig moves the value to the fallback tier",
			keys => keys.setConfig(PROVIDER, "c1"),
			keys => keys.setConfig(PROVIDER, "c1", { fallback: true }),
			"provider config (fallback)",
		],
		[
			"setConfig moves the value to the override tier",
			keys => keys.setConfig(PROVIDER, "c1", { fallback: true }),
			keys => keys.setConfig(PROVIDER, "c1"),
			"config override (models.yml)",
		],
		[
			"removeConfig drops an override",
			keys => keys.setConfig(PROVIDER, "c1"),
			keys => keys.removeConfig(PROVIDER),
			undefined,
		],
		[
			"removeConfig drops a fallback",
			keys => keys.setConfig(PROVIDER, "c1", { fallback: true }),
			keys => keys.removeConfig(PROVIDER),
			undefined,
		],
		[
			"clearConfig drops the provider's value",
			keys => keys.setConfig(PROVIDER, "c1"),
			keys => keys.clearConfig(),
			undefined,
		],
	])("fires once, after the change, when %s", (_label, setup, act, describedAfter) => {
		setup(fixture.auth.keys);
		const { seen } = recordSelections(fixture.auth);
		act(fixture.auth.keys);
		expect(seen).toEqual([[PROVIDER, describedAfter]]);
	});

	test.each<[string, KeysStep, KeysStep]>([
		["setRuntime repeats the key", keys => keys.setRuntime(PROVIDER, "k1"), keys => keys.setRuntime(PROVIDER, "k1")],
		["removeRuntime finds no key", keys => keys.setConfig(PROVIDER, "c1"), keys => keys.removeRuntime(PROVIDER)],
		[
			"setConfig repeats the override",
			keys => keys.setConfig(PROVIDER, "c1"),
			keys => keys.setConfig(PROVIDER, "c1"),
		],
		[
			"setConfig repeats the fallback",
			keys => keys.setConfig(PROVIDER, "c1", { fallback: true }),
			keys => keys.setConfig(PROVIDER, "c1", { fallback: true }),
		],
		["removeConfig finds no key", keys => keys.setRuntime(PROVIDER, "k1"), keys => keys.removeConfig(PROVIDER)],
		["clearConfig finds no key", keys => keys.setRuntime(PROVIDER, "k1"), keys => keys.clearConfig()],
	])("fires nothing when %s", (_label, setup, act) => {
		setup(fixture.auth.keys);
		const { calls } = recordSelections(fixture.auth);
		act(fixture.auth.keys);
		expect(calls).toEqual([]);
	});

	test("clearConfig fires once for each provider it changes, after both tiers are empty", () => {
		const keys = fixture.auth.keys;
		keys.setConfig(PROVIDER, "c1");
		keys.setConfig(OTHER, "c2", { fallback: true });
		keys.setRuntime("unit-selection-runtime-only", "k1");
		const { seen } = recordSelections(fixture.auth);
		keys.clearConfig();
		expect(seen.toSorted(([left], [right]) => left.localeCompare(right))).toEqual([
			[PROVIDER, undefined],
			[OTHER, undefined],
		]);
	});

	test("a listener that throws or rejects does not stop the ones after it", () => {
		const order: string[] = [];
		fixture.auth.keys.onSelectionChange(() => {
			order.push("throws");
			throw new Error("listener failure");
		});
		fixture.auth.keys.onSelectionChange(async () => {
			order.push("rejects");
			throw new Error("async listener failure");
		});
		fixture.auth.keys.onSelectionChange(provider => {
			order.push(`records ${provider}`);
		});
		fixture.auth.keys.setRuntime(PROVIDER, "k1");
		fixture.auth.keys.setConfig(OTHER, "c1");
		expect(order).toEqual(["throws", "rejects", `records ${PROVIDER}`, "throws", "rejects", `records ${OTHER}`]);
	});

	test("an unsubscribe run twice stops only its own subscription", () => {
		const seen: string[] = [];
		const listener = (provider: string) => {
			seen.push(provider);
		};
		const first = fixture.auth.keys.onSelectionChange(listener);
		const second = fixture.auth.keys.onSelectionChange(listener);
		first();
		first();
		fixture.auth.keys.setRuntime(PROVIDER, "k1");
		expect(seen).toEqual([PROVIDER]);
		second();
		second();
		fixture.auth.keys.setRuntime(PROVIDER, "k2");
		expect(seen).toEqual([PROVIDER]);
	});

	test("a listener unsubscribed by an earlier one during a change is not called", () => {
		const seen: string[] = [];
		let stopLater = () => {};
		fixture.auth.keys.onSelectionChange(() => stopLater());
		stopLater = fixture.auth.keys.onSelectionChange(provider => {
			seen.push(provider);
		});
		fixture.auth.keys.setRuntime(PROVIDER, "k1");
		expect(seen).toEqual([]);
	});
});

describe("keys.onSelectionChange payload", () => {
	const resolver = vi.fn(async (config: string) => `resolved ${config}`);
	const fixture = diskAuthFixture({ configValueResolver: resolver });

	test("carries the provider name only and resolves no key", async () => {
		resolver.mockClear();
		const { calls } = recordSelections(fixture.auth);
		const keys = fixture.auth.keys;
		keys.setRuntime(PROVIDER, "sk-secret-runtime");
		keys.setConfig(PROVIDER, "!printf sk-secret-command");
		keys.setConfig(PROVIDER, "SK_SECRET_ENV_NAME", { fallback: true });
		keys.removeConfig(PROVIDER);
		keys.removeRuntime(PROVIDER);
		await fixture.auth.credentials.set(PROVIDER, [
			{ type: "api_key", key: "sk-secret-login", source: "login" },
			oauthCredential("secret-oauth", { accountId: "acc-secret" }),
		]);
		await fixture.auth.credentials.remove(PROVIDER);

		expect(calls).toEqual(Array.from({ length: 7 }, () => [PROVIDER]));
		const payload = JSON.stringify(calls);
		for (const secret of ["sk-secret", "SK_SECRET", "access-secret", "refresh-secret", "acc-secret"]) {
			expect(payload).not.toContain(secret);
		}
		expect(resolver).not.toHaveBeenCalled();
	});
});

describe("keys.onSelectionChange on stored login changes", () => {
	const fixture = diskAuthFixture();

	test("fires after a login is stored and after a logout", async () => {
		const { calls } = recordSelections(fixture.auth);
		await fixture.auth.credentials.set(PROVIDER, [{ type: "api_key", key: "sk-one", source: "login" }]);
		expect(calls).toEqual([[PROVIDER]]);
		await fixture.auth.credentials.remove(PROVIDER);
		expect(calls).toEqual([[PROVIDER], [PROVIDER]]);
	});

	test("fires after one of several logins is removed or disabled", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			oauthCredential("a", { accountId: "acc-a" }),
			oauthCredential("b", { accountId: "acc-b" }),
			oauthCredential("c", { accountId: "acc-c" }),
		]);
		const [a, b] = fixture.auth.credentials.list(PROVIDER);
		if (!a || !b) throw new Error("expected stored logins");
		const { calls } = recordSelections(fixture.auth);
		expect(await fixture.auth.credentials.removeById(PROVIDER, a.id)).toBe(true);
		expect(calls).toEqual([[PROVIDER]]);
		expect(await fixture.auth.credentials.disable(b.id, "revoked in test")).toBe(true);
		expect(calls).toEqual([[PROVIDER], [PROVIDER]]);
	});

	test("fires after a reload adopts a login another process stored", async () => {
		const { calls } = recordSelections(fixture.auth);
		const otherProcess = await SqliteAuthCredentialStore.open(fixture.dbPath);
		try {
			await otherProcess.upsertAuthCredential(
				PROVIDER,
				oauthCredential("elsewhere", { accountId: "acc-elsewhere" }),
			);
		} finally {
			otherProcess.close();
		}
		expect(calls).toEqual([]);
		await fixture.auth.credentials.reload();
		expect(calls).toEqual([[PROVIDER]]);
	});

	test("fires nothing when an unexpired token of the same account is refreshed", async () => {
		await fixture.auth.credentials.upsert(
			PROVIDER,
			oauthCredential("old", { accountId: "acc-a", email: "a@x.test" }),
		);
		const { calls } = recordSelections(fixture.auth);
		await fixture.auth.credentials.upsert(
			PROVIDER,
			oauthCredential("new", {
				accountId: "acc-a",
				email: "a@x.test",
				expires: Date.now() + 7_200_000,
				refreshExpires: Date.now() + 86_400_000,
				tokenBasedBilling: true,
			}),
		);
		const [row] = fixture.auth.credentials.list(PROVIDER);
		expect(fixture.auth.credentials.list(PROVIDER)).toHaveLength(1);
		expect(row?.credential.type === "oauth" && row.credential.access).toBe("access-new");
		expect(calls).toEqual([]);
	});

	test("fires when an expired token of the same account is refreshed", async () => {
		await fixture.auth.credentials.upsert(
			PROVIDER,
			oauthCredential("old", { accountId: "acc-a", expires: Date.now() - 60_000 }),
		);
		const { calls } = recordSelections(fixture.auth);
		await fixture.auth.credentials.upsert(PROVIDER, oauthCredential("new", { accountId: "acc-a" }));
		expect(fixture.auth.credentials.list(PROVIDER)).toHaveLength(1);
		expect(calls).toEqual([[PROVIDER]]);
	});

	test("fires when only the stored login's account fields change", async () => {
		const login = oauthCredential("a", { accountId: "acc-a", region: "us" });
		await fixture.auth.credentials.upsert(PROVIDER, login);
		const { calls } = recordSelections(fixture.auth);
		await fixture.auth.credentials.upsert(PROVIDER, { ...login, region: "eu" });
		const rows = fixture.auth.credentials.list(PROVIDER);
		expect(rows.map(row => row.credential.type === "oauth" && row.credential.region)).toEqual(["eu"]);
		expect(calls).toEqual([[PROVIDER]]);
	});

	test("a billing mode stored on an unchanged login reaches the pool's row", async () => {
		const login = oauthCredential("a", { accountId: "acc-a" });
		await fixture.auth.credentials.upsert(PROVIDER, login);
		await fixture.auth.credentials.upsert(PROVIDER, { ...login, tokenBasedBilling: true });
		const rows = fixture.auth.credentials.list(PROVIDER);
		expect(rows.map(row => row.credential.type === "oauth" && row.credential.tokenBasedBilling)).toEqual([true]);
	});

	test("fires when a credential source lends a login", async () => {
		const { promise: fired, resolve } = Promise.withResolvers<string>();
		fixture.auth.keys.onSelectionChange(resolve);
		fixture.auth.credentials.setSource(PROVIDER, {
			list: async () => [{ key: "lent", credential: { access: "token-lent", expires: Date.now() + 3_600_000 } }],
			fetch: async () => null,
		});
		expect(await fired).toBe(PROVIDER);
		expect(fixture.auth.credentials.list(PROVIDER)).toHaveLength(1);
	});

	test("a store replacement fires per provider whose logins differ, and listeners keep working after it", async () => {
		const same = { type: "api_key" as const, key: "sk-same" };
		await fixture.auth.credentials.set(PROVIDER, [same]);
		await fixture.auth.credentials.set(OTHER, [{ type: "api_key", key: "sk-before" }]);
		const replacement = await SqliteAuthCredentialStore.open(
			path.join(path.dirname(fixture.dbPath), "replacement.db"),
		);
		await replacement.replaceAuthCredentials(PROVIDER, [same]);
		await replacement.replaceAuthCredentials(OTHER, [{ type: "api_key", key: "sk-after" }]);
		await replacement.replaceAuthCredentials("unit-selection-new", [{ type: "api_key", key: "sk-new" }]);
		expect(fixture.auth.credentials.list(PROVIDER).map(row => row.id)).toEqual(
			replacement.listAuthCredentials(PROVIDER).map(row => row.id),
		);
		const { calls } = recordSelections(fixture.auth);

		await fixture.auth.replaceStore(replacement);
		expect(calls.map(([provider]) => String(provider)).toSorted()).toEqual(["unit-selection-new", OTHER]);

		fixture.auth.keys.setRuntime(PROVIDER, "k1");
		await fixture.auth.credentials.remove("unit-selection-new");
		expect(calls.slice(2)).toEqual([[PROVIDER], ["unit-selection-new"]]);
	});
});
