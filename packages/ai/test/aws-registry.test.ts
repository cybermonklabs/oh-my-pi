import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { TempDir } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const awsEnv = {
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_SKIP_AUTH: undefined,
	AWS_PROFILE: undefined,
	AWS_SDK_LOAD_CONFIG: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
	AWS_ROLE_ARN: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_EXECUTION_ENV: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
	AWS_SHARED_CREDENTIALS_FILE: "/missing/aws-credentials",
	AWS_CONFIG_FILE: "/missing/aws-config",
};

type Env = Record<string, string | undefined>;
const credentials = "[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n";
const region = "[default]\nregion = us-east-1\n";
const role = "[default]\nrole_arn = arn:aws:iam::111122223333:role/user\n";
const configEnv = (dir: TempDir) => ({
	AWS_SHARED_CREDENTIALS_FILE: dir.join("credentials"),
	AWS_CONFIG_FILE: dir.join("config"),
});

function checkMantle(expected: boolean, env: Env) {
	return withEnv({ ...awsEnv, ...env }, async () => {
		expect(getEnvApiKey("bedrock-mantle") !== undefined).toBe(expected);
	});
}

/** Run with a controllable monotonic clock so the interval boundary needs no real wait. */
async function withMonotonicClock(run: (advance: (ms: number) => void) => Promise<void>): Promise<void> {
	// Use whole milliseconds so rounding cannot move the 2,000 ms boundary.
	let now = Math.ceil(performance.now());
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		await run(ms => {
			now += ms;
		});
	} finally {
		clock.mockRestore();
	}
}

test("recognizes the auth bypass for Bedrock Converse only", async () => {
	await withEnv({ ...awsEnv, AWS_BEDROCK_SKIP_AUTH: "1" }, async () => {
		expect(getEnvApiKey("amazon-bedrock")).toBeDefined();
		expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
	});
});

test.each([
	["shared credentials", credentials, "", undefined, true],
	[
		"incomplete credentials and a region-only config",
		"[default]\naws_access_key_id = incomplete\n",
		region,
		undefined,
		false,
	],
	["an orphaned role", "", role, "default", false],
	[
		"a source_profile role chain",
		"",
		`[profile irsa]\nrole_arn = arn:aws:iam::111122223333:role/workspace\nweb_identity_token_file = /var/run/secrets/token\n\n${role}source_profile = irsa\n`,
		"default",
		true,
	],
] as const)("checks credential availability with %s", async (_name, shared, config, profile, expected) => {
	await using dir = await TempDir.create("@aws-registry-");
	const env = configEnv(dir);
	if (shared) await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, shared);
	if (config) await Bun.write(env.AWS_CONFIG_FILE, config);
	await checkMantle(expected, { ...env, AWS_PROFILE: profile });
});

test("loads an implicit default config profile only when AWS_SDK_LOAD_CONFIG is enabled", async () => {
	await using dir = await TempDir.create("@aws-registry-");
	const env = configEnv(dir);
	await Bun.write(env.AWS_CONFIG_FILE, "[default]\ncredential_process = /bin/credential-helper\n");
	await checkMantle(false, env);
	await checkMantle(true, { ...env, AWS_SDK_LOAD_CONFIG: "1" });
});

test("gates role credential sources by readiness", async () => {
	const sources: [string, Env | undefined][] = [
		["Environment", { AWS_ACCESS_KEY_ID: "AKIAREADY", AWS_SECRET_ACCESS_KEY: "ready-secret" }],
		["EcsContainer", { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/test" }],
		["Ec2InstanceMetadata", { AWS_EC2_METADATA_DISABLED: "false" }],
		["Unknown", undefined],
	];
	for (const [source, ready] of sources) {
		await using dir = await TempDir.create("@aws-registry-");
		const env = { ...configEnv(dir), AWS_PROFILE: "default" };
		await Bun.write(env.AWS_CONFIG_FILE, `${role}credential_source = ${source}\n`);
		await checkMantle(false, env);
		if (ready) await checkMantle(true, { ...env, ...ready });
	}
});

test("sees shared config edits on checks two seconds after them", async () => {
	await using dir = await TempDir.create("@aws-registry-");
	const env = configEnv(dir);
	await Bun.write(env.AWS_CONFIG_FILE, region);
	await withMonotonicClock(advance =>
		withEnv({ ...awsEnv, ...env, AWS_PROFILE: "default" }, async () => {
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			await Bun.write(env.AWS_CONFIG_FILE, `${region}credential_process = /bin/true\n`);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			await Bun.write(env.AWS_CONFIG_FILE, region);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
		}),
	);
});

test("stats each shared file once per two seconds, not on every availability check", async () => {
	await using dir = await TempDir.create("@aws-registry-stat-");
	const env = configEnv(dir);
	const statSync = spyOn(fs, "statSync");
	const sharedFileStats = () =>
		statSync.mock.calls.filter(([file]) => file === env.AWS_SHARED_CREDENTIALS_FILE || file === env.AWS_CONFIG_FILE)
			.length;
	try {
		await withMonotonicClock(advance =>
			withEnv({ ...awsEnv, ...env }, async () => {
				for (let i = 0; i < 50; i++) {
					expect(getEnvApiKey("amazon-bedrock")).toBeUndefined();
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				}
				expect(sharedFileStats()).toBe(2);
				advance(1_999);
				for (let i = 0; i < 50; i++) expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				expect(sharedFileStats()).toBe(2);
				advance(1);
				for (let i = 0; i < 50; i++) expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				expect(sharedFileStats()).toBe(4);
			}),
		);
	} finally {
		statSync.mockRestore();
	}
});

test("recognizes a shared credentials file created after the first check", async () => {
	await using dir = await TempDir.create("@aws-registry-created-");
	const env = configEnv(dir);
	await withMonotonicClock(advance =>
		withEnv({ ...awsEnv, ...env }, async () => {
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, credentials);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			expect(getEnvApiKey("amazon-bedrock")).toBeDefined();
		}),
	);
});

test("follows the shared files after a profile switch even when a file edit is undone", async () => {
	await using dir = await TempDir.create("@aws-registry-undo-");
	const env = configEnv(dir);
	const asidePath = dir.join("credentials.aside");
	await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, credentials.replace("[default]", "[work]"));
	await withMonotonicClock(async advance => {
		await checkMantle(false, { ...env, AWS_PROFILE: "default" });
		await fs.promises.rename(env.AWS_SHARED_CREDENTIALS_FILE, asidePath);
		await withEnv({ ...awsEnv, ...env, AWS_PROFILE: "work" }, async () => {
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			// A rename keeps the returning file's mtime and size.
			await fs.promises.rename(asidePath, env.AWS_SHARED_CREDENTIALS_FILE);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
		});
	});
});

test("resolves relative shared-file overrides against the current directory", async () => {
	await using dir = await TempDir.create("@aws-registry-relative-");
	const cwd = process.cwd();
	const withProfile = dir.join("with-profile");
	const withoutProfile = dir.join("without-profile");
	await fs.promises.mkdir(withoutProfile);
	await Bun.write(dir.join("with-profile", "credentials"), credentials);
	try {
		await withMonotonicClock(() =>
			withEnv({ ...awsEnv, AWS_SHARED_CREDENTIALS_FILE: "credentials", AWS_CONFIG_FILE: "config" }, async () => {
				process.chdir(withoutProfile);
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				process.chdir(withProfile);
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			}),
		);
	} finally {
		process.chdir(cwd);
	}
});

test.skipIf(process.platform === "win32")(
	"keeps checking relative shared-file overrides after the current directory is removed",
	async () => {
		await using dir = await TempDir.create("@aws-registry-removed-cwd-");
		const cwd = process.cwd();
		const withoutProfile = dir.join("without-profile", "removed");
		const withProfile = dir.join("with-profile", "removed");
		await fs.promises.mkdir(withoutProfile, { recursive: true });
		await fs.promises.mkdir(withProfile, { recursive: true });
		await Bun.write(dir.join("with-profile", "credentials"), credentials);
		try {
			await withMonotonicClock(() =>
				withEnv(
					{ ...awsEnv, AWS_SHARED_CREDENTIALS_FILE: "../credentials", AWS_CONFIG_FILE: "../config" },
					async () => {
						// `process.cwd()` throws after removal, while `../credentials` can still resolve.
						process.chdir(withoutProfile);
						await fs.promises.rmdir(withoutProfile);
						expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
						process.chdir(withProfile);
						await fs.promises.rmdir(withProfile);
						expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
					},
				),
			);
		} finally {
			process.chdir(cwd);
		}
	},
);

test.skipIf(process.platform === "win32")(
	"follows a symlinked relative override and sees a file created behind it",
	async () => {
		await using dir = await TempDir.create("@aws-registry-symlink-");
		const cwd = process.cwd();
		const work = dir.join("work");
		const target = dir.join("elsewhere", "target");
		await fs.promises.mkdir(work);
		await fs.promises.mkdir(target, { recursive: true });
		await fs.promises.symlink(target, dir.join("work", "link"));
		try {
			process.chdir(work);
			const env = { AWS_CONFIG_FILE: "config" };
			const symlinkedEnv = { ...awsEnv, ...env, AWS_SHARED_CREDENTIALS_FILE: "link/../credentials" };
			await withMonotonicClock(async advance => {
				await withEnv(symlinkedEnv, async () => {
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
					// The filesystem resolves `..` after following the symlink.
					await Bun.write(dir.join("elsewhere", "credentials"), credentials);
					advance(2_000);
					expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
				});
				await checkMantle(false, { ...env, AWS_SHARED_CREDENTIALS_FILE: "credentials" });
				await checkMantle(true, symlinkedEnv);
			});
		} finally {
			process.chdir(cwd);
		}
	},
);

test("sees a file written during a slow stat on checks two seconds after the write", async () => {
	await using dir = await TempDir.create("@aws-registry-slow-stat-");
	const env = configEnv(dir);
	const realStatSync = fs.statSync;
	let afterStat: ((file: fs.PathLike) => void) | undefined;
	const statSync = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
		const result = realStatSync(file, options);
		afterStat?.(file);
		return result;
	}) as typeof fs.statSync);
	try {
		await withMonotonicClock(advance =>
			withEnv({ ...awsEnv, ...env }, async () => {
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				advance(2_000);
				// The credentials file appears 1 ms after its stat, then the config stat takes 25 ms.
				afterStat = file => {
					if (file === env.AWS_SHARED_CREDENTIALS_FILE) {
						advance(1);
						fs.writeFileSync(env.AWS_SHARED_CREDENTIALS_FILE, credentials);
					} else if (file === env.AWS_CONFIG_FILE) {
						advance(25);
					}
				};
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				afterStat = undefined;
				advance(2_000 - 25);
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			}),
		);
	} finally {
		statSync.mockRestore();
	}
});

test("treats shared files under a regular-file ~/.aws as absent", async () => {
	await using dir = await TempDir.create("@aws-registry-");
	const awsFile = dir.join(".aws");
	const localCredentials = dir.join("credentials");
	await Promise.all([Bun.write(awsFile, "not a directory\n"), Bun.write(localCredentials, credentials)]);
	const env = { AWS_SHARED_CREDENTIALS_FILE: `${awsFile}/credentials`, AWS_CONFIG_FILE: `${awsFile}/config` };
	await checkMantle(false, env);
	await checkMantle(true, { ...env, AWS_SHARED_CREDENTIALS_FILE: localCredentials });
});

test("recognizes an explicitly configured EC2 metadata endpoint", async () => {
	await checkMantle(true, {
		AWS_EC2_METADATA_DISABLED: undefined,
		AWS_EC2_METADATA_SERVICE_ENDPOINT: "http://169.254.169.254",
	});
});
