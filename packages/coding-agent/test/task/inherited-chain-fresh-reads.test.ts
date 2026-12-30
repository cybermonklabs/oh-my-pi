/**
 * Contract: the fallback chain a single-model subagent inherits is filtered entry by entry, and each entry's
 * resolution reads the AWS shared files afresh, so a credentials file written between two entries' resolutions is
 * seen by every later entry. An entry that resolves to a disabled provider is dropped; an entry that does not resolve
 * is kept. The filter is not one decision (`inOneDecision`): an answer shared across it would keep an entry that a
 * retry later resolves to the provider the user disabled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createSessionDefaults } from "../helpers/session-defaults";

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

// A disabled provider's entry between a resolved entry and an unresolved one, and a duplicate.
const CHAIN = ["backup/one", "amazon-bedrock/disabled", "unresolved/model", "backup/one"];
// The chain is filtered with `Array.prototype.filter`; its frame marks the registry reads of the chain's entries
// (Bun drops the frame of the function that calls it).
const FILTER_FRAME = "at filter (";

let saved: (string | undefined)[] = [];
let dir: string;
let credentials: string;

beforeEach(() => {
	saved = AWS_KEYS.map(key => process.env[key]);
	for (const key of AWS_KEYS) delete process.env[key];
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "inherited-chain-fresh-reads-"));
	credentials = path.join(dir, "aws", "credentials");
	process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
	process.env.AWS_CONFIG_FILE = path.join(dir, "aws", "config");
	process.env.AWS_EC2_METADATA_DISABLED = "true";
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [index, key] of AWS_KEYS.entries()) {
		if (saved[index] === undefined) delete process.env[key];
		else process.env[key] = saved[index];
	}
	fs.rmSync(dir, { recursive: true, force: true });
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

/**
 * Spawn a single-model subagent that inherits {@link CHAIN} with `amazon-bedrock` disabled. The registry lists the
 * Bedrock model while the AWS credentials file exists. With `writeAfterFirstEntry`, it writes that file right after
 * the filter's first entry read the registry. Returns the chain the child was given and the filter's Bedrock answers.
 */
async function inheritedChain(writeAfterFirstEntry: boolean): Promise<{ installed: unknown; reads: boolean[] }> {
	const solo = model("solo", "worker");
	const backup = model("backup", "one");
	const bedrock = model("amazon-bedrock", "disabled");
	const reads: boolean[] = [];
	const registry = {
		refresh: async () => {},
		getAvailable: () => {
			const awsAvailable = getEnvApiKey("bedrock-mantle") !== undefined;
			if (new Error().stack?.includes(FILTER_FRAME)) {
				reads.push(awsAvailable);
				if (writeAfterFirstEntry && reads.length === 1) writeCredentials();
			}
			return awsAvailable ? [solo, backup, bedrock] : [solo, backup];
		},
		getApiKey: async () => "test-key",
		hasConfiguredAuth: () => true,
	};
	const id = `inherited-chain-${writeAfterFirstEntry ? "between" : fs.existsSync(credentials) ? "present" : "absent"}`;
	let installed: unknown;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		installed = options?.settings && cfgRetryFallbackChains.get(options.settings)[`subagent:${id}`];
		const listeners: Array<(event: { type: string; [key: string]: unknown }) => void> = [];
		const session = {
			...createSessionDefaults(),
			agent: { state: { systemPrompt: ["test"] } },
			state: { messages: [] },
			model: solo,
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["yield"],
			getEnabledToolNames: () => ["yield"],
			subscribe: (listener: (event: { type: string; [key: string]: unknown }) => void) => {
				listeners.push(listener);
				return () => {};
			},
			prompt: async () => {
				for (const listener of listeners)
					listener({
						type: "tool_execution_end",
						toolCallId: "tool-yield",
						toolName: "yield",
						result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success" } },
						isError: false,
					});
			},
		};
		return { session: session as unknown as AgentSession, extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	await runSubprocess({
		cwd: dir,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		task: "work",
		index: 0,
		id,
		modelOverride: "solo/worker",
		settings: Settings.isolated({
			disabledProviders: ["amazon-bedrock"],
			"retry.fallbackChains": { default: CHAIN },
		}),
		modelRegistry: registry as never,
		enableLsp: false,
	});
	vi.restoreAllMocks();
	return { installed, reads };
}

describe("the inherited fallback chain reads the AWS shared files afresh", () => {
	it("keeps the disabled provider's entry while it does not resolve", async () => {
		const { installed, reads } = await inheritedChain(false);
		expect(installed).toEqual(CHAIN);
		expect(reads).toEqual([false, false, false, false]);
	});

	it("drops the disabled provider's entry once it resolves", async () => {
		writeCredentials();
		const { installed, reads } = await inheritedChain(false);
		expect(installed).toEqual(["backup/one", "unresolved/model", "backup/one"]);
		expect(reads).toEqual([true, true, true, true]);
	});

	it("sees a credentials file written between two entries' resolutions", async () => {
		const { installed, reads } = await inheritedChain(true);
		expect(installed).toEqual(["backup/one", "unresolved/model", "backup/one"]);
		expect(reads).toEqual([false, true, true, true]);
	});
});
