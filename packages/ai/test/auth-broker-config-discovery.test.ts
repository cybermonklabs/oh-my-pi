import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	allowAuthBrokerForTests,
	AuthBrokerCredentialFileError,
	discoverAuthStorage,
	loadAuthAccountPolicyConfig,
	resolveAuthBrokerConfig,
} from "@oh-my-pi/pi-ai/auth-broker";
import { type AuthAccountPolicies, DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import { writeAuthBrokerSnapshotCache } from "@oh-my-pi/pi-ai/auth-broker/snapshot-cache";
import type { SnapshotResponse } from "@oh-my-pi/pi-ai/auth-broker/types";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const SUPPRESS_AUTH_BROKER_ENV = {
	OMP_AUTH_BROKER_URL: undefined,
	OMP_AUTH_BROKER_TOKEN: undefined,
	OMP_AUTH_BROKER_TOKEN_FILE: undefined,
	OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: undefined,
} as const;

describe("resolveAuthBrokerConfig config discovery", () => {
	let agentDir = "";

	beforeEach(async () => {
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-broker-config-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (agentDir) {
			await removeWithRetries(agentDir);
			agentDir = "";
		}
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
				...SUPPRESS_AUTH_BROKER_ENV,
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
		await fs.writeFile(credentialFile, JSON.stringify({ url: "https://undeclared.example", token: "fixture" }), {
			mode: 0o600,
		});
		using _broker = allowAuthBrokerForTests("https://other.example");
		await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: credentialFile }, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toBeNull();
		});
	});

	test("rejects an invalid explicit file without falling back to a different broker", async () => {
		const credentialFile = path.join(agentDir, "broker.json");
		await fs.writeFile(credentialFile, '{"url":"file:///not-an-http-broker","token":"fixture"}', { mode: 0o600 });
		using _broker = allowAuthBrokerForTests("https://fallback.example");
		await withEnv(
			{
				...SUPPRESS_AUTH_BROKER_ENV,
				OMP_AUTH_BROKER_URL: "https://fallback.example/v1",
				OMP_AUTH_BROKER_TOKEN: "fallback-token",
				OMP_AUTH_BROKER_TOKEN_FILE: credentialFile,
			},
			async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
				await Bun.write(credentialFile, JSON.stringify({ url: "https://file.example", token: "fixture\nbearer" }));
				await expect(resolveAuthBrokerConfig({ agentDir })).rejects.toThrow("OMP_AUTH_BROKER_TOKEN_FILE");
				if (process.platform !== "win32") {
					await Bun.write(credentialFile, JSON.stringify({ url: "https://file.example", token: "fixture" }));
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
				...SUPPRESS_AUTH_BROKER_ENV,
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
			await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: original }, async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual(credential);
			});
			await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: link }, async () => {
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
			await fs.writeFile(file, JSON.stringify({ url, token: "fixture" }), { mode: 0o600 });
			using _broker = allowAuthBrokerForTests(url);
			await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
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
			[JSON.stringify({ url: sentinel, token: "fixture" }), "valid HTTP(S) URL"],
			[JSON.stringify({ url: "https://origin.example", token: `${sentinel}\n` }), "nonempty bearer token"],
		]) {
			await fs.writeFile(file, data, { mode: 0o600 });
			await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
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
		await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
			await fs.writeFile(file, JSON.stringify(credential), { mode: 0o600 });
			expect(await resolveAuthBrokerConfig({ agentDir })).toEqual(credential);

			// Valid but for an extra field: every masker skips a file this large, so none would hold the bearer.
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

	test.skipIf(process.getuid === undefined)("rejects a private credential file owned by another user", async () => {
		const file = path.join(agentDir, "owner.json");
		const credential = { url: "https://origin.example", token: "fixture" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await fs.writeFile(file, JSON.stringify(credential), { mode: 0o600 });
		const owner = (await fs.stat(file)).uid;
		await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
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
		const credential = { url: "https://origin.example", token: "fixture" };
		using _broker = allowAuthBrokerForTests(credential.url);
		await fs.writeFile(target, JSON.stringify(credential), { mode: 0o600 });
		await fs.symlink(target, link);
		await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: link }, async () => {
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
			await withEnv({ ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
				const read = resolveAuthBrokerConfig({ agentDir }).then(
					() => "accepted",
					() => "refused",
				);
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

	test("resolves broker URL and token from config.yaml when config.yml is absent", async () => {
		await Bun.write(
			path.join(agentDir, "config.yaml"),
			"auth.broker.url: https://yaml-broker.example/v1\nauth.broker.token: yaml-token\n",
		);

		using _broker = allowAuthBrokerForTests("https://yaml-broker.example");
		await withEnv(SUPPRESS_AUTH_BROKER_ENV, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual({
				url: "https://yaml-broker.example/v1",
				token: "yaml-token",
			});
		});
	});

	test("prefers config.yml over config.yaml when both exist", async () => {
		await Bun.write(
			path.join(agentDir, "config.yaml"),
			"auth.broker.url: https://yaml-broker.example/v1\nauth.broker.token: yaml-token\n",
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			"auth.broker.url: https://yml-broker.example/v1\nauth.broker.token: yml-token\n",
		);

		// Both declared, so only the precedence decides which one resolves.
		using _yaml = allowAuthBrokerForTests("https://yaml-broker.example");
		using _yml = allowAuthBrokerForTests("https://yml-broker.example");
		await withEnv(SUPPRESS_AUTH_BROKER_ENV, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual({
				url: "https://yml-broker.example/v1",
				token: "yml-token",
			});
		});
	});

	test("loads account policy config with the configured or default global reserve", async () => {
		const accountPolicies = [
			{
				provider: "anthropic",
				account: { email: "policy@example.com" },
				reservePct: 25,
				reclaimAbovePct: 60,
			},
		] satisfies AuthAccountPolicies;
		await Bun.write(
			path.join(agentDir, "config.yml"),
			["auth:", `  accountPolicies: ${JSON.stringify(accountPolicies)}`, "retry:", "  usageReservePct: 17", ""].join(
				"\n",
			),
		);

		await expect(loadAuthAccountPolicyConfig({ agentDir })).resolves.toEqual({
			accountPolicies,
			defaultReservePct: 17,
		});

		await Bun.write(path.join(agentDir, "config.yml"), "auth: {}\n");
		await expect(loadAuthAccountPolicyConfig({ agentDir })).resolves.toEqual({
			accountPolicies: [],
			defaultReservePct: DEFAULT_USAGE_RESERVE_PCT,
		});
	});

	test("treats an empty or comment-only config.yml as no configuration", async () => {
		// A declared broker makes the resolver read config.yml at all.
		using _broker = allowAuthBrokerForTests("https://yaml-broker.example");
		for (const content of ["", "# nothing configured yet\n"]) {
			await Bun.write(path.join(agentDir, "config.yml"), content);
			await withEnv(SUPPRESS_AUTH_BROKER_ENV, async () => {
				await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toBeNull();
				await expect(loadAuthAccountPolicyConfig({ agentDir })).resolves.toEqual({
					accountPolicies: [],
					defaultReservePct: DEFAULT_USAGE_RESERVE_PCT,
				});
			});
		}
	});

	test("keeps a broker declared while another declaration of it is withdrawn", async () => {
		const url = "https://nested-broker.example";
		using _outer = allowAuthBrokerForTests(url);
		const inner = allowAuthBrokerForTests(url);
		inner[Symbol.dispose]();
		// Withdrawing the same declaration twice withdraws it once.
		inner[Symbol.dispose]();
		const env = { ...SUPPRESS_AUTH_BROKER_ENV, OMP_AUTH_BROKER_URL: url, OMP_AUTH_BROKER_TOKEN: "nested-token" };
		await withEnv(env, async () => {
			await expect(resolveAuthBrokerConfig({ agentDir })).resolves.toEqual({ url, token: "nested-token" });
		});
	});

	test("strictly validates effective policy overrides without parsing superseded main-config values", async () => {
		await Bun.write(path.join(agentDir, "config.yml"), ["auth:", "  accountPolicies: null", ""].join("\n"));
		const invalidPolicies = [
			{
				provider: "openai-codex",
				account: { email: "policy@example.com" },
				reservePercent: 25,
			},
		];

		await withEnv(SUPPRESS_AUTH_BROKER_ENV, async () => {
			const storage = await discoverAuthStorage({
				agentDir,
				accountPolicies: [],
				authStorageOptions: { defaultReservePct: 17 },
			});
			storage.close();

			await expect(
				discoverAuthStorage({
					agentDir,
					accountPolicies: invalidPolicies,
					authStorageOptions: { defaultReservePct: 17 },
				}),
			).rejects.toThrow("auth.accountPolicies[0] has unknown fields: reservePercent");
			await expect(
				discoverAuthStorage({
					agentDir,
					accountPolicies: [],
					authStorageOptions: { defaultReservePct: Number.NaN },
				}),
			).rejects.toThrow("retry.usageReservePct must be a finite number");
		});
	});

	test("applies selector-list account priority from config.yml during credential selection", async () => {
		const accountPolicies = [
			{
				provider: "openai-codex",
				account: { email: "preferred@example.com", accountId: "preferred" },
				priority: 100,
			},
			{
				provider: "openai-codex",
				account: { accountId: "fallback" },
				priority: 10,
			},
		] satisfies AuthAccountPolicies;
		await Bun.write(
			path.join(agentDir, "config.yml"),
			["auth:", `  accountPolicies: ${JSON.stringify(accountPolicies)}`, ""].join("\n"),
		);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials["openai-codex"];
			return credential ? { apiKey: credential.access, newCredentials: credential } : null;
		});

		await withEnv(SUPPRESS_AUTH_BROKER_ENV, async () => {
			const storage = await discoverAuthStorage({ agentDir });
			try {
				await storage.credentials.set("openai-codex", [
					{
						type: "oauth",
						access: "preferred-access",
						refresh: "preferred-refresh",
						expires: Date.now() + 60 * 60_000,
						accountId: "preferred",
						email: "preferred@example.com",
					},
					{
						type: "oauth",
						access: "fallback-access",
						refresh: "fallback-refresh",
						expires: Date.now() + 60 * 60_000,
						accountId: "fallback",
						email: "fallback@example.com",
					},
				]);

				const selected = await storage.oauth.access("openai-codex", "fresh-session");

				expect(selected?.email).toBe("preferred@example.com");
			} finally {
				storage.close();
			}
		});
	});

	test("strictly rejects malformed account policy config", async () => {
		const invalidConfigs = [
			{
				yaml: "auth: [",
				error: "contains invalid YAML",
			},
			{
				yaml: "[]\n",
				error: "must contain a YAML object",
			},
			{
				yaml: ["auth:", "  accountPolicies: null", ""].join("\n"),
				error: "auth.accountPolicies must be an array",
			},
			{
				yaml: ["auth:", "  accountPolicies:", "    openai-codex: {}", ""].join("\n"),
				error: "auth.accountPolicies must be an array",
			},
			{
				yaml: [
					"auth:",
					"  accountPolicies:",
					"    - provider: openai-codex",
					"      account:",
					"        orgId: org-only",
					"",
				].join("\n"),
				error: "auth.accountPolicies[0].account must include at least one of email, accountId, or projectId",
			},
			{
				yaml: [
					"auth:",
					"  accountPolicies:",
					"    - provider: openai-codex",
					"      account:",
					"        email: preferred@example.com",
					"        tenantId: unknown",
					"",
				].join("\n"),
				error: "auth.accountPolicies[0].account has unknown fields: tenantId",
			},
			{
				yaml: [
					"auth:",
					"  accountPolicies:",
					"    - provider: openai-codex",
					"      account:",
					"        email: preferred@example.com",
					"      reservePct: 101",
					"",
				].join("\n"),
				error: "auth.accountPolicies[0].reservePct must be between 0 and 100",
			},
			{
				yaml: [
					"auth:",
					"  accountPolicies:",
					"    - provider: openai-codex",
					"      account:",
					"        email: preferred@example.com",
					"      reclaimAbovePct: high",
					"",
				].join("\n"),
				error: "auth.accountPolicies[0].reclaimAbovePct must be a finite number",
			},
			{
				yaml: [
					"auth:",
					"  accountPolicies:",
					'    - provider: " openai-codex"',
					"      account:",
					"        email: preferred@example.com",
					"",
				].join("\n"),
				error: "auth.accountPolicies[0].provider must not contain surrounding whitespace",
			},
			{
				yaml: ["retry:", "  usageReservePct: .inf", ""].join("\n"),
				error: "retry.usageReservePct must be a finite number",
			},
		] as const;

		await withEnv(SUPPRESS_AUTH_BROKER_ENV, async () => {
			for (const { yaml, error } of invalidConfigs) {
				await Bun.write(path.join(agentDir, "config.yml"), yaml);
				await expect(loadAuthAccountPolicyConfig({ agentDir })).rejects.toThrow(error);
			}
		});
	});

	test("starts from a fresh snapshot cache while an unreachable broker revalidates in background", async () => {
		const token = "cached-token";
		const url = "http://127.0.0.1:1";
		const cachePath = path.join(agentDir, "snapshot.enc");
		const now = Date.now();
		const snapshot: SnapshotResponse = {
			generation: 3,
			generatedAt: now,
			serverNowMs: now,
			refresher: {
				enabled: true,
				intervalMs: 60_000,
				skewMs: 300_000,
				nextSweepInMs: 10_000,
			},
			credentials: [
				{
					id: 1,
					provider: "anthropic",
					credential: { type: "api_key", key: "cached-key" },
					identityKey: null,
					rotatesInMs: null,
				},
			],
		};
		await writeAuthBrokerSnapshotCache({ path: cachePath, token, url, snapshot });

		using _broker = allowAuthBrokerForTests(url);
		await withEnv(
			{
				...SUPPRESS_AUTH_BROKER_ENV,
				OMP_AUTH_BROKER_URL: url,
				OMP_AUTH_BROKER_TOKEN: token,
			},
			async () => {
				const storage = await discoverAuthStorage({ agentDir, cachePath });
				try {
					expect(storage.keys.source("anthropic") !== undefined).toBeTrue();
				} finally {
					storage.close();
				}
			},
		);
	});

	test("rejects unreadable or malformed account-pool files before connecting", async () => {
		const poolPath = path.join(agentDir, "account-pool.json");
		const brokerEnv = {
			...SUPPRESS_AUTH_BROKER_ENV,
			OMP_AUTH_BROKER_URL: "http://127.0.0.1:1",
			OMP_AUTH_BROKER_TOKEN: "test-token",
			OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: poolPath,
		} as const;

		using _broker = allowAuthBrokerForTests(brokerEnv.OMP_AUTH_BROKER_URL);
		await withEnv(brokerEnv, async () => {
			await expect(discoverAuthStorage({ agentDir })).rejects.toThrow(
				"Unable to read OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
			);

			const invalidFiles = [
				["[]", "must contain a JSON object"],
				['{"anthropic":"email:a@example.com"}', "must be an array of identity keys"],
				['{"anthropic":[42]}', "contains an invalid identity key"],
				['{" anthropic":["email:a@example.com"]}', "provider id with surrounding whitespace"],
				['{"anthropic":[" email:a@example.com"]}', "identity key with surrounding whitespace"],
			] as const;
			for (const [content, expectedError] of invalidFiles) {
				await Bun.write(poolPath, content);
				await expect(discoverAuthStorage({ agentDir })).rejects.toThrow(expectedError);
			}
		});
	});
});
