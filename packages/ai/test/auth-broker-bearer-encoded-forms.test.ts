import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import {
	configureCredentialRedaction,
	redactAuthBrokerFileBearersInContext,
	redactAuthBrokerFileBearersInObject,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Message, Model, Tool } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { testModel, toolResultMessage } from "./helpers/uai2";

const BROKER_URL = "https://fixture-broker.example";
/** A bearer with a quote and a backslash, which JSON text holds escaped. */
const QUOTED = 'fixture"Quoted\\Bearer01';
/** A bearer with a `/`, which a URI reference reads as two path segments. */
const SEGMENTED = "fixture-prefix/second-segment";
/** A bearer a `oneOf` branch names as its constant. */
const CONSTANT = "fixtureConstBearer02";
/** A string written as the plain mask reads. */
const MASK_TEXT = "«auth broker token masked»";
const CAPTURE_API = "encoded-bearer-capture";

const model = testModel("openai-responses", "openai", "gpt-test", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});

let temp: TempDir;
let file = "";

beforeAll(async () => {
	temp = await TempDir.create("@pi-ai-encoded-bearer-");
	file = path.join(temp.path(), "broker.json");
	configureCredentialRedaction(false);
	for (const token of [SEGMENTED, CONSTANT, QUOTED]) {
		await fs.writeFile(file, credentialFileText(token), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
			redactAuthBrokerFileBearersInObject("observe");
		});
	}
});

afterEach(() => {
	clearCustomApis();
});

afterAll(async () => {
	await temp.remove();
});

/** The credential file's text for `token`, as a tool that reads the file returns it. */
function credentialFileText(token: string): string {
	return JSON.stringify({ url: BROKER_URL, token });
}

/** `text` with the hexadecimal digits of its percent escapes in lower case. */
function lowerHex(text: string): string {
	return text.replace(/%[0-9A-F]{2}/g, escape => escape.toLowerCase());
}

/**
 * The encoded forms a text can carry `bearer` in: as written, JSON-escaped once and twice (JSON inside a JSON
 * string), and percent-encoded by `encodeURIComponent` and `encodeURI`, with upper and lower case digits.
 */
function formsOf(bearer: string): string[] {
	const escaped = JSON.stringify(bearer).slice(1, -1);
	return [
		bearer,
		escaped,
		JSON.stringify(escaped).slice(1, -1),
		encodeURIComponent(bearer),
		lowerHex(encodeURIComponent(bearer)),
		encodeURI(bearer),
		lowerHex(encodeURI(bearer)),
	];
}

/** Each string `value` holds, keys included, at any depth. */
function stringsIn(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) => [key, ...stringsIn(child)]);
}

/** The strings of `text` read as JSON, or none when it is no JSON text. */
function parsedStrings(text: string): string[] {
	try {
		return stringsIn(JSON.parse(text));
	} catch {
		return [];
	}
}

/** `text` percent-decoded, or nothing when it holds a malformed escape. */
function percentDecoded(text: string): string[] {
	try {
		return [decodeURIComponent(text)];
	} catch {
		return [];
	}
}

/** `text` and what a reader recovers from it: the strings of its JSON and its percent-decoded text, repeatedly. */
function readingsOf(text: string): string[] {
	const readings = [text];
	for (let at = 0; at < readings.length && at < 64; at++) {
		for (const next of [...parsedStrings(readings[at]), ...percentDecoded(readings[at])]) {
			if (!readings.includes(next)) readings.push(next);
		}
	}
	return readings;
}

/** Each form of `bearer` that a string of `value`, or a reading of one, still holds. */
function leaksOf(value: unknown, bearer: string): string[] {
	const forms = formsOf(bearer);
	return stringsIn(value).flatMap(text => [
		...forms.filter(form => text.includes(form)).map(form => `${form} in ${text}`),
		...readingsOf(text)
			.filter(reading => reading.includes(bearer))
			.map(reading => `decoded from ${text}`),
	]);
}

/** Text a tool result can carry the credential file in: its JSON, that JSON inside JSON, a URL and partial escapes. */
function encodedTexts(): string[] {
	const fileText = credentialFileText(QUOTED);
	const escaped = JSON.stringify(QUOTED).slice(1, -1);
	return [
		fileText,
		JSON.stringify({ output: fileText }),
		JSON.stringify({ output: JSON.stringify({ output: fileText }) }),
		`curl "${BROKER_URL}/v1/snapshot?token=${encodeURIComponent(QUOTED)}"`,
		`lower ${lowerHex(encodeURIComponent(QUOTED))} and ${encodeURI(QUOTED)}`,
		`partial ${escaped.replace("a", "\\u0061")} and ${encodeURIComponent(QUOTED).replace("a", "%61")}`,
		`control ${QUOTED}`,
	];
}

test("masks a bearer with a quote and a backslash in every encoded form a tool result carries to the provider", async () => {
	const dispatched = Promise.withResolvers<Context>();
	registerCustomApi(CAPTURE_API, (_model, context) => {
		dispatched.resolve(context);
		return new AssistantMessageEventStream();
	});
	const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
	const texts = encodedTexts();
	const messages: Message[] = [
		{ role: "user", content: "read the credential file", timestamp: 0 },
		toolResultMessage("call_read", texts.join("\n"), { toolName: "read", details: { texts } }),
	];
	expect(leaksOf(messages, QUOTED).length).toBeGreaterThan(texts.length);
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
		void streamSimple(capture, { messages });
		const sent = await dispatched.promise;
		expect(leaksOf(sent.messages, QUOTED)).toEqual([]);
		expect(stringsIn(sent.messages).some(text => text.includes('"url":"https://fixture-broker.example"'))).toBe(true);
	});
});

test("masks a bearer with a quote and a backslash in every encoded form of an object printed or exported", async () => {
	const event = { type: "tool_execution_end", result: { content: encodedTexts() }, error: encodedTexts().join(" ") };
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
		const printed = redactAuthBrokerFileBearersInObject(event);
		expect(leaksOf(printed, QUOTED)).toEqual([]);
		expect(leaksOf(JSON.stringify(printed), QUOTED)).toEqual([]);
	});
	expect(leaksOf(event, QUOTED).length).toBeGreaterThan(0);
});

test("masks a percent-encoded bearer that spans a `/` of a $ref or a discriminator mapping; neither it nor its decoded form holds the bearer", async () => {
	const encodedPath = SEGMENTED.replace("p", "%70");
	const pointer = `#/$defs/${encodedPath}`;
	const schema = {
		type: "object",
		properties: {
			remote: { $ref: `https://schemas.example/${encodedPath}/tool.json` },
			local: { $ref: pointer },
			kind: { type: "string" },
		},
		discriminator: { propertyName: "kind", mapping: { local: pointer } },
	};
	expect(readingsOf(pointer).some(reading => reading.includes(SEGMENTED))).toBe(true);
	const tool = { name: "deploy", description: "Deploys", parameters: schema } as unknown as Tool;
	let sent: unknown;
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
		sent = redactAuthBrokerFileBearersInContext({ messages: [], tools: [tool] }).tools?.[0]?.parameters;
	});
	expect(leaksOf(sent, SEGMENTED)).toEqual([]);
	const pointerTokens = stringsIn(sent).map(text => text.replaceAll("~1", "/").replaceAll("~0", "~"));
	expect(pointerTokens.flatMap(text => readingsOf(text)).filter(text => text.includes(SEGMENTED))).toEqual([]);
	expect(stringsIn(sent)).toContain("kind");
});

test("keeps the constants of a oneOf apart when one reads as the mask and others are a bearer or its escaped form; verdicts match", async () => {
	const escaped = JSON.stringify(QUOTED).slice(1, -1);
	const constants = [MASK_TEXT, CONSTANT, QUOTED, escaped];
	const schema = {
		type: "object",
		properties: { mode: { type: "string", oneOf: constants.map(constant => ({ const: constant })) } },
		required: ["mode"],
	};
	const instances = [{ mode: MASK_TEXT }, { mode: "other" }, {}];
	const expected = [true, false, false];
	expect(instances.map(instance => isJsonSchemaValueValid(schema, instance))).toEqual(expected);

	const tool = { name: "deploy", description: "Deploys", parameters: schema } as unknown as Tool;
	let sent: { properties: { mode: { oneOf: Array<{ const: string }> } } } | undefined;
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
		sent = redactAuthBrokerFileBearersInContext({ messages: [], tools: [tool] }).tools?.[0]
			?.parameters as unknown as typeof sent;
	});
	const sentConstants = sent?.properties.mode.oneOf.map(branch => branch.const) ?? [];
	expect(sentConstants).toHaveLength(constants.length);
	expect(new Set(sentConstants).size).toBe(constants.length);
	expect(sentConstants[0]).toBe(MASK_TEXT);
	expect(instances.map(instance => isJsonSchemaValueValid(sent, instance))).toEqual(expected);
	expect([...leaksOf(sent, QUOTED), ...leaksOf(sent, CONSTANT)]).toEqual([]);
});

test("keeps no part of an old and a rotated bearer that overlap across a `/` of a $ref out of a registered provider's request", async () => {
	const old = "refOverlapOldBearer01S";
	const rotated = "S/refOverlapRotatedBearer0123456";
	const rest = rotated.slice(2);
	const encodedRest = `%${rest.charCodeAt(0).toString(16).toUpperCase()}${rest.slice(1)}`;
	const windows = [old, rotated].flatMap(bearer =>
		Array.from({ length: bearer.length - 7 }, (_, at) => bearer.slice(at, at + 8)),
	);
	const rotation = path.join(temp.path(), "rotation.json");
	for (const token of [old, rotated]) {
		await fs.writeFile(rotation, credentialFileText(token), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: rotation }, () => {
			redactAuthBrokerFileBearersInObject("observe");
		});
	}
	const schema = {
		type: "object",
		properties: {
			plain: { $ref: `#/$defs/${old}/${rest}` },
			encoded: { $ref: `#/$defs/${old}/${encodedRest}` },
			remote: { $ref: `https://schemas.example/${old}/${encodedRest}/tool.json` },
			kind: { type: "string" },
		},
	};
	const readings = (value: unknown): string[] =>
		stringsIn(value).flatMap(text => [
			...readingsOf(text),
			...readingsOf(text.replaceAll("~1", "/").replaceAll("~0", "~")),
		]);
	expect(windows.filter(window => readings(schema).some(reading => reading.includes(window)))).toEqual(windows);
	const dispatched = Promise.withResolvers<Context>();
	registerCustomApi(CAPTURE_API, (_model, context) => {
		dispatched.resolve(context);
		return new AssistantMessageEventStream();
	});
	const capture: Model<Api> = { ...model, api: CAPTURE_API, compat: undefined };
	const tool = { name: "deploy", description: "Deploys", parameters: schema } as unknown as Tool;
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: rotation }, async () => {
		void streamSimple(capture, { messages: [{ role: "user", content: "deploy", timestamp: 0 }], tools: [tool] });
		const sent = (await dispatched.promise).tools?.[0]?.parameters;
		expect(windows.filter(window => readings(sent).some(reading => reading.includes(window)))).toEqual([]);
		expect(stringsIn(sent)).toContain("kind");
	});
});
