/**
 * Contract: one media-availability decision (which media tools a session offers) stats each AWS shared file once,
 * although it resolves five model pools and each pool checks every provider's credentials; the next decision stats
 * them again and sees a credentials file that appeared in between.
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { restoreEnvValue } from "../helpers/settings-test-state";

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
let config: string;

beforeEach(() => {
	saved = KEYS.map(key => process.env[key]);
	for (const key of KEYS) restoreEnvValue(key, undefined);
	dir = TempDir.createSync("omp-media-decision-");
	credentials = dir.join("aws", "credentials");
	config = dir.join("aws", "config");
	restoreEnvValue("AWS_SHARED_CREDENTIALS_FILE", credentials);
	restoreEnvValue("AWS_CONFIG_FILE", config);
	restoreEnvValue("AWS_EC2_METADATA_DISABLED", "true");
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [index, key] of KEYS.entries()) restoreEnvValue(key, saved[index]);
	dir.removeSync();
});

/** Stats of each AWS shared file while `run` runs. */
function awsStats(run: () => unknown): { credentials: number; config: number } {
	const spy = vi.spyOn(fs, "statSync");
	try {
		run();
		const count = (file: string) => spy.mock.calls.filter(call => call[0] === file).length;
		return { credentials: count(credentials), config: count(config) };
	} finally {
		spy.mockRestore();
	}
}

function withRegistry(body: (registry: ModelRegistry, settings: Settings) => void): void {
	const auth = createInMemoryAuthStorage();
	try {
		const settings = Settings.isolated();
		const registry = new ModelRegistry(auth, dir.join("models.yml"), { settings });
		registry.getAvailable("all"); // settle lazy catalog work outside the counted calls
		body(registry, settings);
	} finally {
		auth.close();
	}
}

test("one media-availability decision stats each AWS shared file once", () => {
	withRegistry((registry, settings) => {
		// Control: one availability read outside a decision stats each file more than once.
		const outside = awsStats(() => registry.getAvailable("all"));
		expect(outside.credentials).toBeGreaterThan(1);
		expect(outside.config).toBeGreaterThan(1);
		const once = { credentials: 1, config: 1 };
		expect(awsStats(() => mediaAvailability(settings, registry, undefined, []))).toEqual(once);
		expect(awsStats(() => mediaAvailability(settings, registry, undefined, []))).toEqual(once);
	});
});

test("the decision after a credentials file appears sees it", () => {
	withRegistry(registry => {
		const bedrock = () =>
			ai.inOneDecision(
				() => registry.getAvailable("all").filter(model => model.provider === "amazon-bedrock").length,
			);
		expect(bedrock()).toBe(0);
		fs.mkdirSync(path.dirname(credentials), { recursive: true });
		fs.writeFileSync(credentials, "[default]\naws_access_key_id = AKIATEST\naws_secret_access_key = test-secret\n");
		expect(bedrock()).toBeGreaterThan(0);
		fs.rmSync(credentials);
		expect(bedrock()).toBe(0);
	});
});
