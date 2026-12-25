import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	allowAuthBrokerForTests,
	AuthBrokerCredentialFileError,
	discoverAuthStorage,
	loadAuthAccountPolicyConfig,
	resolveAuthBrokerConfig,
} from "@oh-my-pi/pi-ai/auth-broker";
import { writeAuthBrokerSnapshotCache } from "@oh-my-pi/pi-ai/auth-broker/snapshot-cache";
import { type AuthAccountPolicies, DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const BROKER_ENV_KEYS = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_TOKEN_FILE",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_ENCRYPT",
];
const EMPTY_POLICY_CONFIG = { accountPolicies: [], defaultReservePct: DEFAULT_USAGE_RESERVE_PCT };

/** YAML is a JSON superset, so policy fixtures are written as JSON. */
const policiesYaml = (accountPolicies: unknown, extra: object = {}) =>
	JSON.stringify({ auth: { accountPolicies }, ...extra });
/** One openai-codex policy with `fields` overriding its defaults. */
const policyYaml = (fields: object) =>
	policiesYaml([{ provider: "openai-codex", account: { email: "preferred@example.com" }, ...fields }]);
const P0 = "auth.accountPolicies[0]";

describe("resolveAuthBrokerConfig config discovery", () => {
	let temp: TempDir;
	let agentDir = "";
	let savedEnv: Record<string, string | undefined> = {};
	const writeConfig = (content: string) => Bun.write(path.join(agentDir, "config.yml"), content);

	beforeEach(async () => {
		temp = await TempDir.create("@pi-ai-auth-broker-config-");
		agentDir = temp.path();
		savedEnv = Object.fromEntries(BROKER_ENV_KEYS.map(key => [key, Bun.env[key]]));
		for (const key of BROKER_ENV_KEYS) delete Bun.env[key];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		await temp.remove();
	});

	test("uses an explicit credential file as one connection, independently of the profile", async () => {
		const credentialFile = path.join(agentDir, "broker.json");
		const credential = { url: "https://file.example/v1", token: "fixture-file-token" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await fs.writeFile(credentialFile, JSON.stringify(credential), { mode: 0o600 });
		await Bun.write(
			path.join(agentDir, "config.yml"),
			"auth.broker.url: https://profile.example/v1\nauth.broker.token: fixture-profile-token\n",
		);

		await withEnv(
			{
				OMP_AUTH_BROKER_URL: "https://other.example/v1",
				OMP_AUTH_BROKER_TOKEN_FILE: credentialFile,
			},
			async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual(credential);
				await expect(resolveAuthBrokerConfig({ agentDir: path.join(agentDir, "other") })).resolves.toEqual(
					credential,
				);
			},
		);
	});

	test("does not let a file reach an undeclared test broker", async () => {
		const credentialFile = path.join(agentDir, "broker.json");
		await fs.writeFile(
			credentialFile,
			JSON.stringify({ url: "https://undeclared.example", token: "fixture-token" }),
			{
				mode: 0o600,
			},
		);
		using _broker = allowAuthBrokerForTests("https://other.example");
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: credentialFile }, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toBeNull();
		});
	});

	test("rejects an invalid explicit file without falling back to a different broker", async () => {
		const credentialFile = path.join(agentDir, "broker.json");
		await fs.writeFile(credentialFile, '{"url":"file:///not-an-http-broker","token":"fixture-token"}', {
			mode: 0o600,
		});
		using _broker = allowAuthBrokerForTests("https://fallback.example");
		await withEnv(
			{
				OMP_AUTH_BROKER_URL: "https://fallback.example/v1",
				OMP_AUTH_BROKER_TOKEN: "fallback-token",
				OMP_AUTH_BROKER_TOKEN_FILE: credentialFile,
			},
			async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
				await Bun.write(credentialFile, JSON.stringify({ url: "https://file.example", token: "fixture\nbearer" }));
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
				if (process.platform !== "win32") {
					await Bun.write(credentialFile, JSON.stringify({ url: "https://file.example", token: "fixture-token" }));
					for (const mode of [0o640, 0o620, 0o604, 0o602]) {
						await fs.chmod(credentialFile, mode);
						await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
					}
				}
				await fs.unlink(credentialFile);
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
			},
		);
	});

	test("rejects an explicitly empty credential file path", async () => {
		using _broker = allowAuthBrokerForTests("https://fallback.example");
		await withEnv(
			{
				OMP_AUTH_BROKER_URL: "https://fallback.example",
				OMP_AUTH_BROKER_TOKEN: "fallback-token",
				OMP_AUTH_BROKER_TOKEN_FILE: "",
			},
			async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
			},
		);
	});

	test.skipIf(process.platform === "win32")("rejects a credential symlink without a no-follow open flag", async () => {
		const original = path.join(agentDir, "broker.json");
		const link = path.join(agentDir, "broker-link.json");
		const credential = { url: "https://broker.example", token: "fixture-token" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await fs.writeFile(original, JSON.stringify(credential), { mode: 0o600 });
		await fs.symlink(original, link);

		const noFollow = Object.getOwnPropertyDescriptor(constants, "O_NOFOLLOW")!;
		Object.defineProperty(constants, "O_NOFOLLOW", { value: undefined });
		try {
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: original }, async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual(credential);
			});
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: link }, async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
			});
		} finally {
			Object.defineProperty(constants, "O_NOFOLLOW", noFollow);
		}
	});

	test("rejects even empty credential URL queries and fragments with a safe explanation", async () => {
		const file = path.join(agentDir, "broker.json");
		for (const separator of ["?", "#"]) {
			const url = `https://origin.example/${separator}`;
			await fs.writeFile(file, JSON.stringify({ url, token: "fixture-token" }), { mode: 0o600 });
			using _broker = allowAuthBrokerForTests(url);
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("query or fragment");
			});
		}
	});

	test("describes malformed credential file input without its path or its contents", async () => {
		const file = path.join(agentDir, "fixture-private-path");
		const sentinel = "fixtureSecretCanarySeventeen";
		using _broker = allowAuthBrokerForTests("https://origin.example");
		for (const [data, explanation] of [
			[`{\"url\":\"https://origin.example\",\"token\":${sentinel}}`, "valid JSON"],
			[JSON.stringify({ url: sentinel, token: "fixture-token" }), "valid HTTP(S) URL"],
			[JSON.stringify({ url: "https://origin.example", token: `${sentinel}\n` }), "nonempty bearer token"],
		]) {
			await fs.writeFile(file, data, { mode: 0o600 });
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
				try {
					await resolveAuthBrokerConfig({ agentDir });
					throw new Error("accepted an invalid credential file");
				} catch (error) {
					expect(String(error)).toContain(explanation);
					expect(String(error)).not.toContain(sentinel);
					expect(String(error)).not.toContain(file);
					expect(Bun.inspect(error)).not.toContain(sentinel);
					expect(Bun.inspect(error)).not.toContain(file);
					expect((error as Error).cause).toBeUndefined();
				}
			});
		}
	});

	test("refuses a credential file over 1 MiB without its path or its bearer", async () => {
		const file = path.join(agentDir, "fixture-private-path");
		const credential = { url: "https://origin.example", token: "fixtureOversizedBearer31415" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			await fs.writeFile(file, JSON.stringify(credential), { mode: 0o600 });
			expect(await resolveAuthBrokerConfig({ agentDir })).toEqual(credential);

			// Discovery must not accept a file that outbound maskers would skip for size.
			await fs.writeFile(file, JSON.stringify({ ...credential, padding: "x".repeat(1024 * 1024) }));
			const error = await resolveAuthBrokerConfig({ agentDir }).then(
				() => undefined,
				(err: unknown) => err,
			);
			expect(error).toBeInstanceOf(AuthBrokerCredentialFileError);
			for (const shown of [String(error), Bun.inspect(error)]) {
				expect(shown).not.toContain(file);
				expect(shown).not.toContain(credential.token);
			}
			expect((error as Error).cause).toBeUndefined();
		});
	});

	test("refuses a bearer shorter than the outbound maskers' minimum with a fixed diagnostic", async () => {
		const file = path.join(agentDir, "broker.json");
		const url = "https://origin.example";
		using _broker = allowAuthBrokerForTests(url);
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			// Every masker skips values under eight characters, so discovery must not accept one.
			for (const token of ["x", "Short7!"]) {
				await fs.writeFile(file, JSON.stringify({ url, token }), { mode: 0o600 });
				const error = await resolveAuthBrokerConfig({ agentDir }).then(
					() => undefined,
					(err: unknown) => err,
				);
				expect(error).toBeInstanceOf(AuthBrokerCredentialFileError);
				expect((error as Error).message).toBe(
					"OMP_AUTH_BROKER_TOKEN_FILE must contain a bearer token of at least 8 characters.",
				);
				expect(Bun.inspect(error)).not.toContain(file);
				expect((error as Error).cause).toBeUndefined();
			}
			await fs.writeFile(file, JSON.stringify({ url, token: "Exactly8" }), { mode: 0o600 });
			expect(await resolveAuthBrokerConfig({ agentDir })).toEqual({ url, token: "Exactly8" });
		});
	});

	test.skipIf(process.getuid === undefined)("rejects a private credential file owned by another user", async () => {
		const file = path.join(agentDir, "owner.json");
		const credential = { url: "https://origin.example", token: "fixture-token" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await fs.writeFile(file, JSON.stringify(credential), { mode: 0o600 });
		const owner = (await fs.stat(file)).uid;
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			expect(await resolveAuthBrokerConfig({ agentDir })).toEqual(credential);
			const getuid = vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
			try {
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("owned by the client user");
			} finally {
				getuid.mockRestore();
			}
		});
	});

	test.skipIf(process.platform === "win32")("rejects a credential symlink with native no-follow mode", async () => {
		const target = path.join(agentDir, "broker.json");
		const link = path.join(agentDir, "link.json");
		const credential = { url: "https://origin.example", token: "fixture-token" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await fs.writeFile(target, JSON.stringify(credential), { mode: 0o600 });
		await fs.symlink(target, link);
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: link }, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
		});
	});

	test.skipIf(process.platform !== "linux" || !Bun.which("mkfifo"))(
		"rejects a credential FIFO without blocking",
		async () => {
			const file = path.join(agentDir, "broker.fifo");
			const create = Bun.spawnSync(["mkfifo", file], { stderr: "ignore" });
			expect(create.exitCode).toBe(0);
			using _broker = allowAuthBrokerForTests("https://origin.example");
			await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
				const read = resolveAuthBrokerConfig({ agentDir }).then(
					() => "accepted",
					() => "refused",
				);
				// A blocked open is a syscall fake timers cannot advance; the deadline fires only on a regression.
				const deadline = Promise.withResolvers<string>();
				const timer = setTimeout(() => deadline.resolve("blocked"), 2_000);
				try {
					const outcome = await Promise.race([read, deadline.promise]);
					if (outcome === "blocked") {
						const unblock = await fs.open(file, constants.O_RDWR | constants.O_NONBLOCK);
						try {
							await read;
						} finally {
							await unblock.close();
						}
					}
					expect(outcome).toBe("refused");
				} finally {
					clearTimeout(timer);
				}
			});
		},
	);

	test("reads config.yaml when config.yml is absent and prefers config.yml when both exist", async () => {
		using _yamlBroker = allowAuthBrokerForTests("https://a.example");
		using _ymlBroker = allowAuthBrokerForTests("https://b.example");
		await Bun.write(path.join(agentDir, "config.yaml"), "auth.broker.url: https://a.example\nauth.broker.token: a\n");
		expect(await resolveAuthBrokerConfig({ agentDir })).toEqual({ url: "https://a.example", token: "a" });
		await writeConfig("auth.broker.url: https://b.example\nauth.broker.token: b\n");
		expect(await resolveAuthBrokerConfig({ agentDir })).toEqual({ url: "https://b.example", token: "b" });
	});

	test("shares one main config read across broker resolution, policies and encryption", async () => {
		using _declared = allowAuthBrokerForTests("https://unused.example");
		await writeConfig(
			JSON.stringify({
				auth: {
					broker: { url: "!no-broker", token: "!must-not-run" },
					accountPolicies: [{ provider: "openai-codex", account: { accountId: "preferred" }, priority: 40 }],
					encrypt: false,
				},
			}),
		);
		const resolver = vi.fn(async (_config: string) => {
			// Further main-config reads would now fail instead of seeing the initial policy.
			await writeConfig("auth: [");
			return undefined;
		});
		const storage = await discoverAuthStorage({ agentDir, configValueResolver: resolver });
		try {
			expect(resolver.mock.calls).toEqual([["!no-broker"]]);
			expect(storage.oauth.policy("openai-codex", { accountId: "preferred" })?.priority).toBe(40);
		} finally {
			storage.close();
		}
	});

	test("never evaluates configured values masked by env", async () => {
		using _declared = allowAuthBrokerForTests("https://resolved.example");
		await withEnv({ OMP_AUTH_BROKER_TOKEN: "env-token" }, async () => {
			const resolver = vi.fn(async (_config: string) => "https://resolved.example");
			const persistedSettings = { url: "!url", token: "!must-not-run" };
			expect(await resolveAuthBrokerConfig({ agentDir, persistedSettings, configValueResolver: resolver })).toEqual({
				url: "https://resolved.example",
				token: "env-token",
			});
			expect(resolver.mock.calls).toEqual([["!url"]]);
		});
	});

	test("loads account policy config with the configured or default global reserve", async () => {
		const accountPolicies = [
			{ provider: "anthropic", account: { email: "policy@example.com" }, reservePct: 25, reclaimAbovePct: 60 },
		] satisfies AuthAccountPolicies;
		await writeConfig(policiesYaml(accountPolicies, { retry: { usageReservePct: 17 } }));
		expect(await loadAuthAccountPolicyConfig({ agentDir })).toEqual({ accountPolicies, defaultReservePct: 17 });

		await writeConfig("auth: {}\n");
		expect(await loadAuthAccountPolicyConfig({ agentDir })).toEqual(EMPTY_POLICY_CONFIG);
	});

	test.each(["", "# nothing configured yet\n"])("treats config.yml %j as no configuration", async content => {
		using _declared = allowAuthBrokerForTests("https://unused.example");
		await writeConfig(content);
		expect(await resolveAuthBrokerConfig({ agentDir })).toBeNull();
		expect(await loadAuthAccountPolicyConfig({ agentDir })).toEqual(EMPTY_POLICY_CONFIG);
	});

	test("keeps a broker declared while another declaration of it is withdrawn", async () => {
		const url = "https://nested-broker.example";
		using _outer = allowAuthBrokerForTests(url);
		const inner = allowAuthBrokerForTests(url);
		inner[Symbol.dispose]();
		// Withdrawing the same declaration twice withdraws it once.
		inner[Symbol.dispose]();
		const env = { OMP_AUTH_BROKER_URL: url, OMP_AUTH_BROKER_TOKEN: "nested-token" };
		await withEnv(env, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual({ url, token: "nested-token" });
		});
	});

	test("strictly validates effective policy overrides without parsing superseded main-config values", async () => {
		await writeConfig("auth:\n  accountPolicies: null\n");
		const discover = (accountPolicies: AuthAccountPolicies, defaultReservePct: number) =>
			discoverAuthStorage({ agentDir, accountPolicies, authStorageOptions: { defaultReservePct } });
		const unknownField = [{ provider: "openai-codex", account: { email: "p@example.com" }, reservePercent: 25 }];
		(await discover([], 17)).close();
		await expect(discover(unknownField, 17)).rejects.toThrow(`${P0} has unknown fields: reservePercent`);
		await expect(discover([], Number.NaN)).rejects.toThrow("retry.usageReservePct must be a finite number");
	});

	test("applies selector-list account priority from config.yml during credential selection", async () => {
		await writeConfig(
			policiesYaml([
				{ provider: "openai-codex", account: { email: "a@example.com", accountId: "a" }, priority: 100 },
				{ provider: "openai-codex", account: { accountId: "b" }, priority: 10 },
			]),
		);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials["openai-codex"];
			return credential ? { apiKey: credential.access, newCredentials: credential } : null;
		});
		const oauth = (name: string) => ({
			type: "oauth" as const,
			access: `${name}-access`,
			refresh: `${name}-refresh`,
			expires: Date.now() + 60 * 60_000,
			accountId: name,
			email: `${name}@example.com`,
		});
		const storage = await discoverAuthStorage({ agentDir });
		try {
			await storage.credentials.set("openai-codex", [oauth("a"), oauth("b")]);
			expect((await storage.oauth.access("openai-codex", "fresh-session"))?.email).toBe("a@example.com");
		} finally {
			storage.close();
		}
	});

	test.each([
		["auth: [", "contains invalid YAML"],
		["[]\n", "must contain a YAML object"],
		[policiesYaml(null), "auth.accountPolicies must be an array"],
		[policiesYaml({ "openai-codex": {} }), "auth.accountPolicies must be an array"],
		[
			policyYaml({ account: { orgId: "org-only" } }),
			`${P0}.account must include at least one of email, accountId, or projectId`,
		],
		[
			policyYaml({ account: { email: "a@example.com", tenantId: "x" } }),
			`${P0}.account has unknown fields: tenantId`,
		],
		[policyYaml({ reservePct: 101 }), `${P0}.reservePct must be between 0 and 100`],
		[policyYaml({ reclaimAbovePct: "high" }), `${P0}.reclaimAbovePct must be a finite number`],
		[policyYaml({ provider: " openai-codex" }), `${P0}.provider must not contain surrounding whitespace`],
		["retry:\n  usageReservePct: .inf\n", "retry.usageReservePct must be a finite number"],
	])("rejects malformed account policy config %#: %s", async (yaml, error) => {
		await writeConfig(yaml);
		await expect(loadAuthAccountPolicyConfig({ agentDir })).rejects.toThrow(error);
	});

	test("starts from a fresh snapshot cache while an unreachable broker revalidates in background", async () => {
		const token = "cached-token";
		const url = "http://127.0.0.1:1";
		const cachePath = temp.join("snapshot.enc");
		const now = Date.now();
		await writeAuthBrokerSnapshotCache({
			path: cachePath,
			token,
			url,
			snapshot: {
				generation: 3,
				generatedAt: now,
				serverNowMs: now,
				refresher: { enabled: true, intervalMs: 60_000, skewMs: 300_000, nextSweepInMs: 10_000 },
				credentials: [
					{
						id: 1,
						provider: "anthropic",
						credential: { type: "api_key", key: "cached-key" },
						identityKey: null,
						rotatesInMs: null,
					},
				],
			},
		});
		using _declared = allowAuthBrokerForTests(url);
		await withEnv({ OMP_AUTH_BROKER_URL: url, OMP_AUTH_BROKER_TOKEN: token }, async () => {
			const storage = await discoverAuthStorage({ agentDir, cachePath });
			try {
				expect(storage.keys.source("anthropic")).not.toBeUndefined();
			} finally {
				storage.close();
			}
		});
	});

	test("rejects unreadable or malformed account-pool files before connecting", async () => {
		const poolPath = temp.join("account-pool.json");
		const brokerEnv = {
			OMP_AUTH_BROKER_URL: "http://127.0.0.1:1",
			OMP_AUTH_BROKER_TOKEN: "test-token",
			OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: poolPath,
		};

		using _broker = allowAuthBrokerForTests(brokerEnv.OMP_AUTH_BROKER_URL);
		await withEnv(brokerEnv, async () => {
			await expect(discoverAuthStorage({ agentDir })).rejects.toThrow(
				"Unable to read OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
			);
			for (const [content, expectedError] of [
				["[]", "must contain a JSON object"],
				['{"anthropic":"email:a@example.com"}', "must be an array of identity keys"],
				['{"anthropic":[42]}', "contains an invalid identity key"],
				['{" anthropic":["email:a@example.com"]}', "provider id with surrounding whitespace"],
				['{"anthropic":[" email:a@example.com"]}', "identity key with surrounding whitespace"],
			]) {
				await Bun.write(poolPath, content);
				await expect(discoverAuthStorage({ agentDir })).rejects.toThrow(expectedError);
			}
		});
	});
});
