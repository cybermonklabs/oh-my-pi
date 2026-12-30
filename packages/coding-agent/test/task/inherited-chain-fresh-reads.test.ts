/**
 * Contract: the fallback chain a single-model subagent inherits drops each entry that resolves to a disabled
 * provider and keeps each entry that resolves to nothing, as on v19.9.0. Each entry resolves against fresh AWS
 * credential reads: a credentials file that appears after one entry resolves is seen by every later entry.
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as modelResolver from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	executorOptions,
	fakeModelRegistry,
	fakeSession,
	mockCreateAgentSession,
	yieldEnd,
} from "../helpers/ucodingagen9";

/** Every environment input of `registry/aws.ts` and `utils/aws-profile.ts`: saved, cleared, and restored. */
const KEYS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_BEDROCK_SKIP_AUTH",
	"AWS_CONFIG_FILE",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_DEFAULT_REGION",
	"AWS_EC2_METADATA_DISABLED",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT",
	"AWS_PROFILE",
	"AWS_REGION",
	"AWS_ROLE_ARN",
	"AWS_SDK_LOAD_CONFIG",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
] as const;
let saved: (string | undefined)[] = [];
let dir: TempDir;
let credentials: string;

beforeEach(() => {
	saved = KEYS.map(key => process.env[key]);
	for (const key of KEYS) restoreEnvValue(key, undefined);
	dir = TempDir.createSync("omp-inherited-chain-");
	credentials = dir.join("aws", "credentials");
	restoreEnvValue("AWS_SHARED_CREDENTIALS_FILE", credentials);
	restoreEnvValue("AWS_CONFIG_FILE", dir.join("aws", "config"));
	restoreEnvValue("AWS_EC2_METADATA_DISABLED", "true");
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [index, key] of KEYS.entries()) restoreEnvValue(key, saved[index]);
	dir.removeSync();
});

function writeCredentials(): void {
	fs.mkdirSync(path.dirname(credentials), { recursive: true });
	fs.writeFileSync(credentials, "[default]\naws_access_key_id = AKIATEST\naws_secret_access_key = test-secret\n");
}

function model(provider: string, id: string): Model {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	});
}

const BEDROCK = "amazon-bedrock/disabled";
/** A resolvable entry, an entry of the disabled provider (resolvable only with AWS credentials), an unresolvable one. */
const CHAIN = ["backup/one", BEDROCK, "unresolved/model", "backup/one"];

/**
 * Spawn a single-model subagent that inherits {@link CHAIN}, with `amazon-bedrock` disabled. The registry offers the
 * Bedrock model only while AWS credentials resolve. `afterFirstEntry` runs synchronously when the first chain entry has
 * resolved. Returns the chain installed for the child and, per chain entry, whether Bedrock was available to it.
 */
async function spawnInheritingChain(afterFirstEntry?: () => void) {
	const solo = model("solo", "worker");
	const backup = model("backup", "one");
	const bedrock = model("amazon-bedrock", "disabled");
	const registry = fakeModelRegistry([]);
	const resolutions: Array<{ entry: string; bedrock: boolean }> = [];
	let resolving: string | undefined;
	registry.getAvailable = () => {
		const available = getEnvApiKey("amazon-bedrock") !== undefined;
		if (resolving !== undefined) resolutions.push({ entry: resolving, bedrock: available });
		return available ? [solo, backup, bedrock] : [solo, backup];
	};
	const resolve = modelResolver.resolveModelOverride;
	vi.spyOn(modelResolver, "resolveModelOverride").mockImplementation((patterns, ...rest) => {
		resolving = patterns.join(",");
		try {
			return resolve(patterns, ...rest);
		} finally {
			resolving = undefined;
			if (afterFirstEntry && patterns.length === 1 && patterns[0] === CHAIN[0]) {
				afterFirstEntry();
				afterFirstEntry = undefined;
			}
		}
	});
	const id = "inherited-chain";
	let installed: unknown;
	mockCreateAgentSession(created => {
		installed = created.settings && cfgRetryFallbackChains.get(created.settings)?.[`subagent:${id}`];
		return fakeSession({ tools: ["yield"], extra: { model: solo }, onPrompt: fake => fake.emit(yieldEnd()) }).session;
	});
	const result = await runSubprocess(
		executorOptions({
			id,
			cwd: dir.path(),
			task: "work",
			modelRegistry: registry,
			modelOverride: "solo/worker",
			settings: Settings.isolated({
				disabledProviders: ["amazon-bedrock"],
				"retry.fallbackChains": { default: CHAIN },
			}),
		}),
	);
	expect(result.exitCode).toBe(0);
	// The chain's resolutions: the first resolution of its first entry and the entries after it, in order.
	const first = resolutions.findIndex(({ entry }) => entry === CHAIN[0]);
	const chain = resolutions.slice(first, first + CHAIN.length);
	expect(chain.map(({ entry }) => entry)).toEqual(CHAIN);
	return { installed, bedrock: chain.map(({ bedrock }) => bedrock) };
}

test("without AWS credentials the Bedrock entry resolves to nothing and is kept", async () => {
	expect(await spawnInheritingChain()).toEqual({ installed: CHAIN, bedrock: [false, false, false, false] });
});

test("with AWS credentials the Bedrock entry resolves to the disabled provider and is dropped", async () => {
	writeCredentials();
	expect(await spawnInheritingChain()).toEqual({
		installed: ["backup/one", "unresolved/model", "backup/one"],
		bedrock: [true, true, true, true],
	});
});

test("a credentials file written after the first entry resolves is seen by the later entries", async () => {
	expect(await spawnInheritingChain(writeCredentials)).toEqual({
		installed: ["backup/one", "unresolved/model", "backup/one"],
		bedrock: [false, true, true, true],
	});
});
