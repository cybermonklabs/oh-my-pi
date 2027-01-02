import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AUTH_BROKER_BEARER_REDACTION,
	findSecretRuns,
	redactAuthBrokerBearers,
} from "@oh-my-pi/pi-ai/auth-broker/credential-file-bearers";
import {
	configureCredentialRedaction,
	redactAuthBrokerFileBearersInContext,
	redactAuthBrokerFileBearersInObject,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Context, Tool } from "@oh-my-pi/pi-ai/types";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const BROKER_URL = "https://fixture-broker.example";
/** The bearer the credential file holds first. */
const OLD = "XXXXXXXXabcdefgh";
/** The bearer the file holds after a rotation: it begins with the last 8 characters of {@link OLD}. */
const NEW = "abcdefghYYYYYYYY";
/** The text where {@link OLD} and {@link NEW} overlap: {@link OLD}, then the rest of {@link NEW}. */
const RUN = `${OLD}YYYYYYYY`;
/** Every 8 characters in a row of either bearer: masked text holds none of them, so no part of either stays. */
const WINDOWS = [OLD, NEW].flatMap(bearer =>
	Array.from({ length: bearer.length - 7 }, (_, at) => bearer.slice(at, at + 8)),
);

let temp: TempDir;
let file = "";

beforeAll(async () => {
	temp = await TempDir.create("@pi-ai-bearer-overlap-");
	file = path.join(temp.path(), "broker.json");
	configureCredentialRedaction(false);
	for (const token of [OLD, NEW]) {
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token }), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
			redactAuthBrokerFileBearersInObject("observe");
		});
	}
});

afterAll(async () => {
	await temp.remove();
});

/** The runs of {@link WINDOWS} that `text` holds. */
function windowsIn(text: string): string[] {
	return WINDOWS.filter(window => text.includes(window));
}

test("keeps no part of two bearers that overlap out of message text and tool schemas, whose names stay apart and in step", async () => {
	const schema = {
		type: "object",
		$defs: { [RUN]: { type: "string", minLength: 2 } },
		properties: {
			[RUN]: { type: "string" },
			[OLD]: { type: "number" },
			[NEW]: { type: "boolean" },
			linked: { $ref: `#/$defs/${RUN}` },
		},
		required: [RUN, OLD, NEW],
		additionalProperties: false,
	};
	const tool = { name: "deploy", description: `Deploys with ${RUN}`, parameters: schema } as unknown as Tool;
	const context: Context = {
		messages: [{ role: "user", content: `use ${RUN} and ${NEW} now`, timestamp: 0 }],
		tools: [tool],
	};
	let sent: Context | undefined;
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
		sent = redactAuthBrokerFileBearersInContext(context);
	});
	if (sent === undefined) throw new Error("Expected a masked context");
	expect(windowsIn(JSON.stringify(sent))).toEqual([]);
	expect(sent.messages[0]).toMatchObject({
		content: `use ${AUTH_BROKER_BEARER_REDACTION} and ${AUTH_BROKER_BEARER_REDACTION} now`,
	});

	const masked = sent.tools?.[0]?.parameters as unknown as {
		properties: Record<string, unknown>;
		required: string[];
	};
	const names = Object.keys(masked.properties);
	expect(new Set(names).size).toBe(4);
	expect(masked.required).toEqual(names.slice(0, 3));
	const values = ["ab", 1, true, "ab"];
	const instance = (keys: readonly string[], linked: string) =>
		Object.fromEntries(keys.map((key, index) => [key, index === 3 ? linked : values[index]]));
	for (const linked of ["ab", "a"]) {
		expect(isJsonSchemaValueValid(masked, instance(names, linked))).toBe(
			isJsonSchemaValueValid(schema, instance([RUN, OLD, NEW, "linked"], linked)),
		);
	}
	expect(isJsonSchemaValueValid(masked, instance(names, "a"))).toBe(false);
	expect(isJsonSchemaValueValid(masked, instance(names, "ab"))).toBe(true);
});

test("keeps no part of two sent bearers that overlap out of a broker client error", () => {
	const scrubbed = redactAuthBrokerBearers(`rejected ${RUN}, then ${NEW}`, [OLD, NEW]);
	expect(scrubbed).toBe(`rejected ${AUTH_BROKER_BEARER_REDACTION}, then ${AUTH_BROKER_BEARER_REDACTION}`);
	expect(windowsIn(scrubbed)).toEqual([]);
});

test("finds a literal, a regex and two overlapping bearers, one of them percent-encoded, in one run of the original text", () => {
	const old = "finderOldBearer01S";
	const rotated = "SyFinderRotatedBearer2345";
	const joined = `key=${old}%79${rotated.slice(2)} end`;
	const text = `${joined}; ${old}`;
	const runs = findSecretRuns(
		text,
		[old, rotated],
		[
			{ pattern: "key=finderOld", oneWay: false },
			{ pattern: /2345 end/g, oneWay: true, replacement: "[end]" },
		],
	);
	expect(runs.map(run => text.slice(run.start, run.end))).toEqual([joined, old]);
	expect(runs[0]?.matches.map(match => [match.kind, match.index, text.slice(match.start, match.end)])).toEqual([
		["literal", 0, "key=finderOld"],
		["bearer", 0, old],
		["bearer", 1, `S%79${rotated.slice(2)}`],
		["regex", 1, "2345 end"],
	]);
});
