import { describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const EMPTY_AWS_ENV = {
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
};

/** Runs `run` with `performance.now` (the shared-file check interval's clock) under its control. */
async function withMonotonicClock(run: (advance: (ms: number) => void) => Promise<void>): Promise<void> {
	// Whole milliseconds: with a fractional start, start + 2000 - start can land just below 2000.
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

/**
 * Runs `run` in a fresh work directory that holds `link`, a symlink to `<elsewhere>/target`. For the
 * filesystem, `link/../credentials` is then `<elsewhere>/credentials`, not a file in the work directory.
 */
async function inSymlinkedWorkDir(run: (elsewhere: string) => Promise<void>): Promise<void> {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-symlink-"));
	const cwd = process.cwd();
	try {
		const work = path.join(tmp, "work");
		const elsewhere = path.join(tmp, "elsewhere");
		await fs.mkdir(work);
		await fs.mkdir(path.join(elsewhere, "target"), { recursive: true });
		await fs.symlink(path.join(elsewhere, "target"), path.join(work, "link"));
		process.chdir(work);
		await run(elsewhere);
	} finally {
		process.chdir(cwd);
		await removeWithRetries(tmp);
	}
}

describe("AWS provider availability", () => {
	test("recognizes the Bedrock auth bypass without AWS credentials", async () => {
		await withEnv(
			{
				...EMPTY_AWS_ENV,
				AWS_BEDROCK_SKIP_AUTH: "1",
				AWS_SHARED_CREDENTIALS_FILE: "/missing/aws-credentials",
				AWS_CONFIG_FILE: "/missing/aws-config",
				AWS_EC2_METADATA_DISABLED: "true",
			},
			async () => {
				expect(getEnvApiKey("amazon-bedrock")).toBeDefined();
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			},
		);
	});

	test("recognizes the default shared credentials file", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			await Bun.write(credentialsPath, "[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n");
			await withEnv(
				{
					...EMPTY_AWS_ENV,
					AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
					AWS_CONFIG_FILE: path.join(tmp, "missing-config"),
					AWS_EC2_METADATA_DISABLED: "true",
				},
				async () => expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("ignores profile files without a usable credential mechanism", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-empty-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			const configPath = path.join(tmp, "config");
			await Promise.all([
				Bun.write(credentialsPath, "[default]\naws_access_key_id = incomplete\n"),
				Bun.write(configPath, "[default]\nregion = us-east-1\n"),
			]);
			await withEnv(
				{
					...EMPTY_AWS_ENV,
					AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
					AWS_CONFIG_FILE: configPath,
					AWS_EC2_METADATA_DISABLED: "true",
				},
				async () => expect(getEnvApiKey("bedrock-mantle")).toBeUndefined(),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("loads implicit default config profiles only when AWS_SDK_LOAD_CONFIG is enabled", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-load-config-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			const configPath = path.join(tmp, "config");
			await Promise.all([
				Bun.write(credentialsPath, ""),
				Bun.write(configPath, "[default]\ncredential_process = /bin/credential-helper\n"),
			]);
			const env = {
				...EMPTY_AWS_ENV,
				AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
				AWS_CONFIG_FILE: configPath,
				AWS_EC2_METADATA_DISABLED: "true",
			};
			await withEnv(env, async () => expect(getEnvApiKey("bedrock-mantle")).toBeUndefined());
			await withEnv({ ...env, AWS_SDK_LOAD_CONFIG: "1" }, async () =>
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});
	test("recognizes a role_arn/source_profile role chain", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-chain-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			const configPath = path.join(tmp, "config");
			await Promise.all([
				Bun.write(credentialsPath, ""),
				Bun.write(
					configPath,
					`[profile irsa]\nrole_arn = arn:aws:iam::111122223333:role/workspace\n` +
						`web_identity_token_file = /var/run/secrets/token\n\n` +
						`[default]\nrole_arn = arn:aws:iam::111122223333:role/user\nsource_profile = irsa\n`,
				),
			]);
			await withEnv(
				{
					...EMPTY_AWS_ENV,
					AWS_PROFILE: "default",
					AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
					AWS_CONFIG_FILE: configPath,
					AWS_EC2_METADATA_DISABLED: "true",
				},
				async () => expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("ignores a role_arn profile with no resolvable base", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-orphan-role-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			const configPath = path.join(tmp, "config");
			await Promise.all([
				Bun.write(credentialsPath, ""),
				Bun.write(configPath, "[default]\nrole_arn = arn:aws:iam::111122223333:role/user\n"),
			]);
			await withEnv(
				{
					...EMPTY_AWS_ENV,
					AWS_PROFILE: "default",
					AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
					AWS_CONFIG_FILE: configPath,
					AWS_EC2_METADATA_DISABLED: "true",
				},
				async () => expect(getEnvApiKey("bedrock-mantle")).toBeUndefined(),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("gates role profile credential_source by source readiness", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-credential-source-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			const configPath = path.join(tmp, "config");
			await Bun.write(credentialsPath, "");
			const baseEnv = {
				...EMPTY_AWS_ENV,
				AWS_PROFILE: "default",
				AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
				AWS_CONFIG_FILE: configPath,
				AWS_EC2_METADATA_DISABLED: "true",
			};

			for (const credentialSource of ["Environment", "EcsContainer", "Ec2InstanceMetadata", "Unknown"]) {
				await Bun.write(
					configPath,
					`[default]\nrole_arn = arn:aws:iam::111122223333:role/user\ncredential_source = ${credentialSource}\n`,
				);
				await withEnv(baseEnv, async () => expect(getEnvApiKey("bedrock-mantle")).toBeUndefined());
			}

			await Bun.write(
				configPath,
				"[default]\nrole_arn = arn:aws:iam::111122223333:role/user\ncredential_source = Environment\n",
			);
			await withEnv(
				{ ...baseEnv, AWS_ACCESS_KEY_ID: "AKIAREADY", AWS_SECRET_ACCESS_KEY: "ready-secret" },
				async () => expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
			);

			await Bun.write(
				configPath,
				"[default]\nrole_arn = arn:aws:iam::111122223333:role/user\ncredential_source = EcsContainer\n",
			);
			await withEnv({ ...baseEnv, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/test" }, async () =>
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
			);

			await Bun.write(
				configPath,
				"[default]\nrole_arn = arn:aws:iam::111122223333:role/user\ncredential_source = Ec2InstanceMetadata\n",
			);
			await withEnv({ ...baseEnv, AWS_EC2_METADATA_DISABLED: "false" }, async () =>
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("sees shared config edits on checks two seconds after them", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-edit-"));
		try {
			const configPath = path.join(tmp, "config");
			await Bun.write(configPath, "[default]\nregion = us-east-1\n");
			const env = {
				...EMPTY_AWS_ENV,
				AWS_PROFILE: "default",
				AWS_SHARED_CREDENTIALS_FILE: path.join(tmp, "missing-credentials"),
				AWS_CONFIG_FILE: configPath,
				AWS_EC2_METADATA_DISABLED: "true",
			};
			await withMonotonicClock(advance =>
				withEnv(env, async () => {
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
					// What `aws configure` / `aws sso login` in another terminal does.
					await Bun.write(configPath, "[default]\nregion = us-east-1\ncredential_process = /bin/true\n");
					advance(2_000);
					expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
					await Bun.write(configPath, "[default]\nregion = us-east-1\n");
					advance(2_000);
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				}),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("stats each shared file once per two seconds, not on every availability check", async () => {
		// Each model availability pass checks both Bedrock providers several times; on a slow
		// filesystem every stat of a missing file blocked the event loop for milliseconds (pod freezes).
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-stat-"));
		const credentialsPath = path.join(tmp, "credentials");
		const configPath = path.join(tmp, "config");
		const statSync = spyOn(nodeFs, "statSync");
		const sharedFileStats = () =>
			statSync.mock.calls.filter(([file]) => file === credentialsPath || file === configPath).length;
		try {
			await withMonotonicClock(advance =>
				withEnv(
					{
						...EMPTY_AWS_ENV,
						AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
						AWS_CONFIG_FILE: configPath,
						AWS_EC2_METADATA_DISABLED: "true",
					},
					async () => {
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
					},
				),
			);
		} finally {
			statSync.mockRestore();
			await removeWithRetries(tmp);
		}
	});

	test("recognizes a shared credentials file created after the first check", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-created-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			await withMonotonicClock(advance =>
				withEnv(
					{
						...EMPTY_AWS_ENV,
						AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
						AWS_CONFIG_FILE: path.join(tmp, "missing-config"),
						AWS_EC2_METADATA_DISABLED: "true",
					},
					async () => {
						expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
						await Bun.write(
							credentialsPath,
							"[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n",
						);
						advance(2_000);
						expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
						expect(getEnvApiKey("amazon-bedrock")).toBeDefined();
					},
				),
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("follows the shared files after a profile switch even when a file edit is undone", async () => {
		// A switch rereads the files; an answer stored under stamps from before an edit would match
		// again once the edit is undone (same mtime and size) and outlive every later stat.
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-undo-"));
		try {
			const credentialsPath = path.join(tmp, "credentials");
			const asidePath = path.join(tmp, "credentials.aside");
			await Bun.write(credentialsPath, "[work]\naws_access_key_id = test\naws_secret_access_key = test-secret\n");
			const env = {
				...EMPTY_AWS_ENV,
				AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
				AWS_CONFIG_FILE: path.join(tmp, "missing-config"),
				AWS_EC2_METADATA_DISABLED: "true",
			};
			await withMonotonicClock(async advance => {
				await withEnv({ ...env, AWS_PROFILE: "default" }, async () =>
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined(),
				);
				await fs.rename(credentialsPath, asidePath);
				await withEnv({ ...env, AWS_PROFILE: "work" }, async () => {
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
					// The same file comes back: a rename keeps its mtime and size.
					await fs.rename(asidePath, credentialsPath);
					advance(2_000);
					expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
				});
			});
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test("resolves relative shared-file overrides against the current directory", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-relative-"));
		const cwd = process.cwd();
		try {
			const withProfile = path.join(tmp, "with-profile");
			const withoutProfile = path.join(tmp, "without-profile");
			await fs.mkdir(withoutProfile);
			await Bun.write(
				path.join(withProfile, "credentials"),
				"[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n",
			);
			await withMonotonicClock(() =>
				withEnv(
					{
						...EMPTY_AWS_ENV,
						AWS_SHARED_CREDENTIALS_FILE: "credentials",
						AWS_CONFIG_FILE: "config",
						AWS_EC2_METADATA_DISABLED: "true",
					},
					async () => {
						try {
							process.chdir(withoutProfile);
							expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
							process.chdir(withProfile);
							expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
						} finally {
							process.chdir(cwd);
						}
					},
				),
			);
		} finally {
			process.chdir(cwd);
			await removeWithRetries(tmp);
		}
	});

	test.skipIf(process.platform === "win32")(
		"keeps checking relative shared-file overrides after the current directory is removed",
		async () => {
			// `process.cwd()` throws then, and `../credentials` still names the removed directory's parent.
			const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-removed-cwd-"));
			const cwd = process.cwd();
			try {
				const withoutProfile = path.join(tmp, "without-profile", "removed");
				const withProfile = path.join(tmp, "with-profile", "removed");
				await fs.mkdir(withoutProfile, { recursive: true });
				await fs.mkdir(withProfile, { recursive: true });
				await Bun.write(
					path.join(tmp, "with-profile", "credentials"),
					"[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n",
				);
				await withMonotonicClock(() =>
					withEnv(
						{
							...EMPTY_AWS_ENV,
							AWS_SHARED_CREDENTIALS_FILE: "../credentials",
							AWS_CONFIG_FILE: "../config",
							AWS_EC2_METADATA_DISABLED: "true",
						},
						async () => {
							try {
								process.chdir(withoutProfile);
								await fs.rmdir(withoutProfile);
								expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
								process.chdir(withProfile);
								await fs.rmdir(withProfile);
								expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
							} finally {
								process.chdir(cwd);
							}
						},
					),
				);
			} finally {
				process.chdir(cwd);
				await removeWithRetries(tmp);
			}
		},
	);

	test("follows a relative override through a symlink as the file reader does", async () => {
		await inSymlinkedWorkDir(async elsewhere => {
			await Bun.write(
				path.join(elsewhere, "credentials"),
				"[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n",
			);
			const env = { ...EMPTY_AWS_ENV, AWS_CONFIG_FILE: "config", AWS_EC2_METADATA_DISABLED: "true" };
			await withMonotonicClock(async () => {
				await withEnv({ ...env, AWS_SHARED_CREDENTIALS_FILE: "credentials" }, async () =>
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined(),
				);
				await withEnv({ ...env, AWS_SHARED_CREDENTIALS_FILE: "link/../credentials" }, async () =>
					expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
				);
			});
		});
	});

	test("recognizes a file behind a symlinked relative override created after the first check", async () => {
		await inSymlinkedWorkDir(elsewhere =>
			withMonotonicClock(advance =>
				withEnv(
					{
						...EMPTY_AWS_ENV,
						AWS_SHARED_CREDENTIALS_FILE: "link/../credentials",
						AWS_CONFIG_FILE: "config",
						AWS_EC2_METADATA_DISABLED: "true",
					},
					async () => {
						expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
						await Bun.write(
							path.join(elsewhere, "credentials"),
							"[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n",
						);
						advance(2_000);
						expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
					},
				),
			),
		);
	});

	test("sees a file written during a slow stat on checks two seconds after the write", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-registry-slow-stat-"));
		const credentialsPath = path.join(tmp, "credentials");
		const configPath = path.join(tmp, "config");
		const realStatSync = nodeFs.statSync;
		let afterStat: ((file: unknown) => void) | undefined;
		const statSync = spyOn(nodeFs, "statSync").mockImplementation(((...args: Parameters<typeof nodeFs.statSync>) => {
			const result = realStatSync(...args);
			afterStat?.(args[0]);
			return result;
		}) as typeof nodeFs.statSync);
		try {
			await withMonotonicClock(advance =>
				withEnv(
					{
						...EMPTY_AWS_ENV,
						AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
						AWS_CONFIG_FILE: configPath,
						AWS_EC2_METADATA_DISABLED: "true",
					},
					async () => {
						expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
						advance(2_000);
						// This check stats both files again and keeps its stored answer. The credentials file
						// is written 1 ms after its stat found none, while the config stat blocks for 25 ms.
						afterStat = file => {
							if (file === credentialsPath) {
								advance(1);
								nodeFs.writeFileSync(
									credentialsPath,
									"[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n",
								);
							} else if (file === configPath) {
								advance(25);
							}
						};
						expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
						afterStat = undefined;
						// Now two seconds after the write.
						advance(2_000 - 25);
						expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
					},
				),
			);
		} finally {
			statSync.mockRestore();
			await removeWithRetries(tmp);
		}
	});

	test("recognizes an explicitly configured EC2 metadata endpoint", async () => {
		await withEnv(
			{
				...EMPTY_AWS_ENV,
				AWS_SHARED_CREDENTIALS_FILE: "/missing/aws-credentials",
				AWS_CONFIG_FILE: "/missing/aws-config",
				AWS_EC2_METADATA_DISABLED: undefined,
				AWS_EC2_METADATA_SERVICE_ENDPOINT: "http://169.254.169.254",
			},
			async () => expect(getEnvApiKey("bedrock-mantle")).toBeDefined(),
		);
	});
});
