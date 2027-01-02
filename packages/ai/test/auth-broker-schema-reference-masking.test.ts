import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { formatLocalRefPointer, parseLocalRefPointer } from "@oh-my-pi/omptype";
import { AUTH_BROKER_BEARER_REDACTION } from "@oh-my-pi/pi-ai/auth-broker/credential-file-bearers";
import {
	configureCredentialRedaction,
	redactAuthBrokerFileBearersInContext,
	redactAuthBrokerFileBearersInObject,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const BROKER_URL = "https://fixture-broker.example";
const SLASHED = "fixture/SlashedBearer01";
const TILDED = "fixture~TildedBearer02";
const PERCENT = "fixture%PercentBearer03";
const PLAIN = "fixturePlainRefBearer04";
const ANCHORED = "fixtureAnchorBearer05";
/**
 * A bearer that a mask ending in `redacted]` and the `zz` after it form: field names that repeat `zz` after a
 * bearer would be masked again and again.
 */
const COMPLETED = "redacted]zz";
const COLLAPSING = "fixtureCollapseBearer06";
const HELD = [SLASHED, TILDED, PERCENT, PLAIN, ANCHORED, COMPLETED, COLLAPSING];
/** A field name written as the plain mask reads, which masking must not take for another field. */
const MASK_TEXT = "«auth broker token masked»";

let temp: TempDir;
let file = "";

beforeAll(async () => {
	temp = await TempDir.create("@pi-ai-schema-reference-");
	file = path.join(temp.path(), "broker.json");
	configureCredentialRedaction(false);
	for (const token of HELD) {
		await fs.writeFile(file, JSON.stringify({ url: BROKER_URL, token }), { mode: 0o600 });
		await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
			redactAuthBrokerFileBearersInObject("observe");
		});
	}
});

afterAll(async () => {
	await temp.remove();
});

/** `schema` as a tool's parameters reach a provider: masked with the credential file set. */
async function sentSchema(schema: Record<string, unknown>): Promise<Record<string, unknown>> {
	const tool = { name: "deploy", description: "Deploys", parameters: schema } as unknown as Tool;
	let sent: Tool | undefined;
	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, () => {
		sent = redactAuthBrokerFileBearersInContext({ messages: [], tools: [tool] }).tools?.[0];
	});
	return sent?.parameters as unknown as Record<string, unknown>;
}

/** Each `$ref` string `value` holds, at any depth. */
function refsIn(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(refsIn);
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) =>
		key === "$ref" && typeof child === "string" ? [child] : refsIn(child),
	);
}

/** `text` with one character percent-encoded: the first `P`. */
function withOneCharacterEncoded(text: string): string {
	return text.replace("P", "%50");
}

test("keeps each $ref that spells a masked name escaped or percent-encoded pointing at its definition or property", async () => {
	const schema = {
		type: "object",
		$defs: { [SLASHED]: { type: "string" }, [TILDED]: { type: "number" } },
		definitions: { [PERCENT]: { type: "boolean" }, [PLAIN]: { type: "integer" } },
		properties: {
			[SLASHED]: { type: "string", minLength: 2 },
			slashed: { $ref: formatLocalRefPointer(["$defs", SLASHED]) },
			tilded: { $ref: formatLocalRefPointer(["$defs", TILDED]) },
			percent: { $ref: formatLocalRefPointer(["definitions", PERCENT]) },
			plain: { $ref: `#/definitions/${withOneCharacterEncoded(PLAIN)}` },
			property: { $ref: formatLocalRefPointer(["properties", SLASHED]) },
		},
		required: ["slashed", "tilded", "percent", "plain", "property"],
	};
	const valid = { slashed: "a", tilded: 1, percent: true, plain: 2, property: "ab" };
	const instances = [
		valid,
		{ ...valid, slashed: 1 },
		{ ...valid, tilded: "a" },
		{ ...valid, percent: 1 },
		{ ...valid, plain: 1.5 },
		{ ...valid, property: "a" },
	];
	const expected = [true, false, false, false, false, false];
	expect(instances.map(instance => isJsonSchemaValueValid(schema, instance))).toEqual(expected);

	const sent = await sentSchema(schema);
	expect(instances.map(instance => isJsonSchemaValueValid(sent, instance))).toEqual(expected);
	const wire = JSON.stringify(sent);
	const encoded = [
		formatLocalRefPointer([SLASHED]).slice(2),
		formatLocalRefPointer([TILDED]).slice(2),
		formatLocalRefPointer([PERCENT]).slice(2),
		withOneCharacterEncoded(PLAIN),
	];
	for (const held of [...HELD, ...encoded]) expect({ held, sent: wire.includes(held) }).toEqual({ held, sent: false });
	for (const ref of refsIn(sent)) {
		const tokens = parseLocalRefPointer(ref) ?? [];
		expect(tokens.some(token => HELD.some(bearer => token.includes(bearer)))).toBe(false);
	}
});

test("keeps an $anchor that holds a bearer a valid anchor name that its references still name, and an $id without a fragment", async () => {
	const schema = {
		$id: `https://schemas.example/${ANCHORED}/tool.json`,
		type: "object",
		$defs: { named: { $anchor: ANCHORED, type: "string" } },
		properties: { value: { $ref: `#${ANCHORED}` }, other: { $ref: `#${withOneCharacterEncoded(`P${ANCHORED}`)}` } },
	};
	const sent = (await sentSchema(schema)) as {
		$id: string;
		$defs: { named: { $anchor: string } };
		properties: { value: { $ref: string } };
	};
	const anchor = sent.$defs.named.$anchor;
	expect(anchor).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
	expect(sent.properties.value.$ref).toBe(`#${anchor}`);
	const id = new URL(sent.$id);
	expect(id.hash).toBe("");
	expect(sent.$id.startsWith("https://schemas.example/")).toBe(true);
	expect(sent.$id.endsWith("/tool.json")).toBe(true);
	expect(decodeURIComponent(sent.$id)).toContain(AUTH_BROKER_BEARER_REDACTION);
	const wire = JSON.stringify(sent);
	for (const held of HELD) expect({ held, sent: wire.includes(held) }).toEqual({ held, sent: false });
	expect(decodeURIComponent(wire)).not.toContain(ANCHORED);
});

test("keeps field names apart that masking could make equal, beside an empty name and a name that reads like the mask", async () => {
	const schema = {
		type: "object",
		properties: {
			[`${COLLAPSING}${"zz".repeat(6)}`]: { type: "string" },
			[`${COLLAPSING}${"zz".repeat(7)}`]: { type: "number" },
			"": { type: "boolean" },
			[MASK_TEXT]: { type: "integer" },
		},
		required: [`${COLLAPSING}${"zz".repeat(6)}`, `${COLLAPSING}${"zz".repeat(7)}`, "", MASK_TEXT],
		additionalProperties: false,
	};
	const valid = {
		[`${COLLAPSING}${"zz".repeat(6)}`]: "a",
		[`${COLLAPSING}${"zz".repeat(7)}`]: 1,
		"": true,
		[MASK_TEXT]: 2,
	};
	const sent = (await sentSchema(schema)) as { properties: Record<string, unknown>; required: string[] };
	const names = Object.keys(sent.properties);
	expect(names).toHaveLength(4);
	expect(new Set(names).size).toBe(4);
	expect(names.slice(2)).toEqual(["", MASK_TEXT]);
	expect(sent.properties[""]).toEqual({ type: "boolean" });
	expect(sent.required).toEqual(names);
	const [first, second] = names;
	const masked = (original: Record<string, unknown>): Record<string, unknown> => {
		const { [`${COLLAPSING}${"zz".repeat(6)}`]: a, [`${COLLAPSING}${"zz".repeat(7)}`]: b, ...rest } = original;
		return { [first]: a, [second]: b, ...rest };
	};
	const instances = [valid, { ...valid, "": "no" }, { ...valid, [MASK_TEXT]: "no" }];
	expect(instances.map(instance => isJsonSchemaValueValid(schema, instance))).toEqual([true, false, false]);
	expect(instances.map(instance => isJsonSchemaValueValid(sent, masked(instance)))).toEqual([true, false, false]);
	const wire = JSON.stringify(sent);
	for (const held of HELD) expect({ held, sent: wire.includes(held) }).toEqual({ held, sent: false });
});
