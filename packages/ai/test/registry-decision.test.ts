/**
 * Contract: one decision (`inOneDecision`) stats each AWS shared file once, however many availability checks it
 * makes; the next decision, and every check outside a decision, stats the files again. Counts are per file, so a
 * stat of the wrong file is caught.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inOneDecision, readOncePerDecision } from "@oh-my-pi/pi-ai";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";

/** Every environment input of `registry/aws.ts` and `utils/aws-profile.ts`; the two file paths are set per test. */
const EMPTY_AWS_ENV = {
	AWS_ACCESS_KEY_ID: undefined,
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_SKIP_AUTH: undefined,
	AWS_CONFIG_FILE: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_DEFAULT_REGION: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_PROFILE: undefined,
	AWS_REGION: undefined,
	AWS_ROLE_ARN: undefined,
	AWS_SDK_LOAD_CONFIG: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_SHARED_CREDENTIALS_FILE: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
};

let dir: string;
let credentials: string;
let config: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "registry-decision-"));
	credentials = path.join(dir, "aws", "credentials");
	config = path.join(dir, "aws", "config");
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

interface AwsStats {
	credentials: number;
	config: number;
}

/** Run `body` with the AWS files at this test's paths and count the stats of each of the two paths. */
async function countingAwsStats<T>(body: () => T | Promise<T>): Promise<{ value: T; stats: AwsStats }> {
	const spy = vi.spyOn(fs, "statSync");
	try {
		let value!: T;
		await withEnv(
			{ ...EMPTY_AWS_ENV, AWS_SHARED_CREDENTIALS_FILE: credentials, AWS_CONFIG_FILE: config },
			async () => {
				value = await body();
			},
		);
		const count = (file: string) => spy.mock.calls.filter(call => call[0] === file).length;
		return { value, stats: { credentials: count(credentials), config: count(config) } };
	} finally {
		spy.mockRestore();
	}
}

function writeCredentials(): void {
	fs.mkdirSync(path.dirname(credentials), { recursive: true });
	fs.writeFileSync(credentials, "[default]\naws_access_key_id = AKIATEST\naws_secret_access_key = test-secret\n");
}

describe("AWS shared files read once per decision", () => {
	test("every check outside a decision stats each file", async () => {
		const { stats } = await countingAwsStats(() => {
			for (let i = 0; i < 5; i++) expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
		});
		expect(stats).toEqual({ credentials: 5, config: 5 });
	});

	test("one decision stats each file once, however many checks it makes", async () => {
		const { stats } = await countingAwsStats(() =>
			inOneDecision(() => {
				for (let i = 0; i < 5; i++) expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			}),
		);
		expect(stats).toEqual({ credentials: 1, config: 1 });
	});

	test("the next decision sees a credentials file that appeared after the last one", async () => {
		const { value, stats } = await countingAwsStats(() => {
			const before = inOneDecision(() => getEnvApiKey("bedrock-mantle"));
			writeCredentials();
			const after = inOneDecision(() => getEnvApiKey("bedrock-mantle"));
			fs.rmSync(credentials);
			const removed = inOneDecision(() => getEnvApiKey("bedrock-mantle"));
			return { before, after, removed };
		});
		expect(value.before).toBeUndefined();
		expect(value.after).toBeDefined();
		expect(value.removed).toBeUndefined();
		expect(stats).toEqual({ credentials: 3, config: 3 });
	});

	test("a decision nested in another joins it", async () => {
		const { stats } = await countingAwsStats(() =>
			inOneDecision(() => {
				getEnvApiKey("bedrock-mantle");
				inOneDecision(() => getEnvApiKey("bedrock-mantle"));
				getEnvApiKey("bedrock-mantle");
			}),
		);
		expect(stats).toEqual({ credentials: 1, config: 1 });
	});

	test("an async body ends its decision at the first await", async () => {
		const { value } = await countingAwsStats(async () => {
			const { promise: paused, resolve: resume } = Promise.withResolvers<void>();
			const decided = inOneDecision(async () => {
				const before = getEnvApiKey("bedrock-mantle");
				await paused;
				return { before, after: getEnvApiKey("bedrock-mantle") };
			});
			writeCredentials();
			resume();
			return decided;
		});
		expect(value.before).toBeUndefined();
		expect(value.after).toBeDefined();
	});
});

describe("readOncePerDecision", () => {
	test("keeps answers by owner and key, and keeps no answer from a read that throws", () => {
		const owner = {};
		const other = {};
		let reads = 0;
		const read = () => ++reads;
		inOneDecision(() => {
			expect(readOncePerDecision(owner, "a", read)).toBe(1);
			expect(readOncePerDecision(owner, "a", read)).toBe(1);
			expect(readOncePerDecision(owner, "b", read)).toBe(2);
			expect(readOncePerDecision(other, "a", read)).toBe(3);
			expect(() =>
				readOncePerDecision(owner, "c", () => {
					throw new Error("unreadable");
				}),
			).toThrow("unreadable");
			expect(readOncePerDecision(owner, "c", read)).toBe(4);
		});
		expect(readOncePerDecision(owner, "a", read)).toBe(5);
		expect(readOncePerDecision(owner, "a", read)).toBe(6);
	});

	test("a decision that throws ends, and the next one reads again", () => {
		const owner = {};
		let reads = 0;
		expect(() =>
			inOneDecision(() => {
				readOncePerDecision(owner, "a", () => ++reads);
				throw new Error("refused");
			}),
		).toThrow("refused");
		expect(inOneDecision(() => readOncePerDecision(owner, "a", () => ++reads))).toBe(2);
	});

	test("a read that asks for its own owner and key before it returns is rejected, and keeps nothing", () => {
		const owner = {};
		let reads = 0;
		inOneDecision(() => {
			expect(() =>
				readOncePerDecision(owner, "stamp", () => {
					reads++;
					return inOneDecision(() => readOncePerDecision(owner, "stamp", () => ++reads));
				}),
			).toThrow('readOncePerDecision: the read of key "stamp" asked for its own answer before it returned');
			expect(reads).toBe(1);
			expect(readOncePerDecision(owner, "stamp", () => ++reads)).toBe(2);
			// Another key, or the same key of another owner, is a separate read.
			const outer = readOncePerDecision(owner, "outer", () => readOncePerDecision(owner, "inner", () => ++reads));
			expect(outer).toBe(3);
			expect(readOncePerDecision({}, "stamp", () => readOncePerDecision(owner, "stamp", () => ++reads))).toBe(2);
		});
		expect(reads).toBe(3);
	});
});
