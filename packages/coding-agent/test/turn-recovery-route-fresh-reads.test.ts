/**
 * Contract: retry routing reads the AWS shared files afresh at every credentials check. A route walk
 * (`TurnRecovery.routeCandidates`) and a rate-limit check (`hasRateLimitFallback`) check one chain entry after
 * another, and a credentials file written between two entries' checks is seen by every later entry. Neither runs as
 * one decision (`inOneDecision`): an answer shared across a walk would keep a route out of, or in, a retry after the
 * file changed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelRouter } from "@oh-my-pi/pi-coding-agent/session/model-router";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

// Every input `packages/ai/src/registry/aws.ts` and `packages/ai/src/utils/aws-profile.ts` read.
const AWS_KEYS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AWS_BEDROCK_SKIP_AUTH",
	"AWS_PROFILE",
	"AWS_SDK_LOAD_CONFIG",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AWS_ROLE_ARN",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AWS_CONFIG_FILE",
	"AWS_EC2_METADATA_DISABLED",
	"AWS_REGION",
	"AWS_DEFAULT_REGION",
] as const;

// Each chain has a Bedrock entry before and after another entry, so the file can appear between their checks.
const CHAINS = {
	"anthropic/claude-opus-5-5": [
		"amazon-bedrock/anthropic.claude-opus-5-5",
		"anthropic/claude-opus-5",
		"amazon-bedrock/anthropic.claude-sonnet-5",
	],
	// `openai/gpt-5` has no key: a rate limit on `anthropic/claude-opus-5` walks only to a Bedrock route.
	"anthropic/claude-opus-5": [
		"amazon-bedrock/anthropic.claude-opus-5",
		"openai/gpt-5",
		"amazon-bedrock/anthropic.claude-sonnet-5",
	],
	default: [],
};

let saved: (string | undefined)[] = [];
let tempDir: TempDir;
let credentials: string;
let authStorage: AuthStorage | undefined;

beforeEach(() => {
	saved = AWS_KEYS.map(key => process.env[key]);
	for (const key of AWS_KEYS) delete process.env[key];
	tempDir = TempDir.createSync("@route-fresh-reads-");
	credentials = path.join(tempDir.path(), "aws", "credentials");
	process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
	process.env.AWS_CONFIG_FILE = path.join(tempDir.path(), "aws", "config");
	process.env.AWS_EC2_METADATA_DISABLED = "true";
});

afterEach(async () => {
	authStorage?.close();
	authStorage = undefined;
	for (const [index, key] of AWS_KEYS.entries()) {
		if (saved[index] === undefined) delete process.env[key];
		else process.env[key] = saved[index];
	}
	await tempDir.remove().catch(() => {});
});

function writeCredentials(): void {
	fs.mkdirSync(path.dirname(credentials), { recursive: true });
	fs.writeFileSync(credentials, "[default]\naws_access_key_id = AKIATEST\naws_secret_access_key = test-secret\n");
}

/**
 * A recovery over the real registry. With `writeAfterFirstBedrockCheck`, the registry writes the credentials file
 * synchronously right after its first Bedrock credentials check returns: between two chain entries' checks.
 */
async function setup(writeAfterFirstBedrockCheck = false) {
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"retry.fallbackChains": CHAINS,
		"retry.modelFallback": true,
		"retry.rateLimitWalksChain": true,
	});
	const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { settings });
	registry.getAll();
	const bedrockChecks: boolean[] = [];
	const hooked = new Proxy(registry, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if (typeof value !== "function") return value;
			if (key !== "hasConfiguredAuth") return value.bind(target);
			return (model: Model) => {
				const configured = value.call(target, model) as boolean;
				if (model.provider === "amazon-bedrock") {
					bedrockChecks.push(configured);
					if (writeAfterFirstBedrockCheck && bedrockChecks.length === 1) writeCredentials();
				}
				return configured;
			};
		},
	});
	const router = new ModelRouter({ registry: hooked, settings });
	const recovery = (requested: Model) =>
		new TurnRecovery(
			{
				model: () => requested,
				requestedModel: () => requested,
				thinkingLevelCeiling: () => undefined,
				thinkingLevel: () => undefined,
				sessionManager: { getSessionId: () => "route-fresh-reads", getLastModelChangeRole: () => undefined },
				settings,
				modelRegistry: hooked,
				modelRouter: () => router,
				contextFitsModel: () => true,
				getContextUsage: () => undefined,
				configWarnings: [],
			} as unknown as TurnRecoveryHost,
			{ deferFallbackChainValidation: true },
		);
	const routes = () => {
		const requested = registry.find("anthropic", "claude-opus-5-5") as Model;
		return recovery(requested)
			.routeCandidates(requested)
			.map(candidate => candidate.spelling);
	};
	const rateLimitFallback = () => {
		const requested = registry.find("anthropic", "claude-opus-5") as Model;
		return recovery(requested).hasRateLimitFallback(requested);
	};
	return { routes, rateLimitFallback, bedrockChecks };
}

describe("retry routing reads the AWS shared files afresh", () => {
	test("a route walk sees a credentials file written between two entries' checks", async () => {
		const absent = await setup();
		expect(absent.routes()).toEqual(["anthropic/claude-opus-5-5", "anthropic/claude-opus-5"]);
		writeCredentials();
		const present = await setup();
		expect(present.routes()).toEqual([
			"anthropic/claude-opus-5-5",
			"amazon-bedrock/anthropic.claude-opus-5-5",
			"anthropic/claude-opus-5",
			"amazon-bedrock/anthropic.claude-sonnet-5",
			// From `anthropic/claude-opus-5`'s own chain.
			"amazon-bedrock/anthropic.claude-opus-5",
		]);
		fs.rmSync(credentials);

		const between = await setup(true);
		expect(between.routes()).toEqual([
			"anthropic/claude-opus-5-5",
			"anthropic/claude-opus-5",
			"amazon-bedrock/anthropic.claude-sonnet-5",
			"amazon-bedrock/anthropic.claude-opus-5",
		]);
		expect(between.bedrockChecks.slice(0, 2)).toEqual([false, true]);
	});

	test("a rate-limit check sees a credentials file written between two entries' checks", async () => {
		const absent = await setup();
		expect(absent.rateLimitFallback()).toBe(false);
		writeCredentials();
		const present = await setup();
		expect(present.rateLimitFallback()).toBe(true);
		fs.rmSync(credentials);

		const between = await setup(true);
		expect(between.rateLimitFallback()).toBe(true);
		expect(between.bedrockChecks.slice(0, 2)).toEqual([false, true]);
	});
});
