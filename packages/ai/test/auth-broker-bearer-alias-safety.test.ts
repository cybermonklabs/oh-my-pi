import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import {
	configureCredentialRedaction,
	redactAuthBrokerFileBearersInObject,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, Tool } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";
import { testModel } from "./helpers/uai2";

const BROKER_URL = "https://fixture-broker.example";
const CAPTURE_API = "bearer-alias-safety-capture";
const RETIRED_ONE = "fixtureRetiredAliasBearer01";
const RETIRED_TWO = "fixtureRetiredAliasBearer02";
/**
 * Bearers a broker may accept that match parts of the masks: the tail of an alias with its number outside or inside
 * the brackets, the plain mask's own text, and a tail that forms across an alias and the text after it.
 */
const MASK_SHAPED = ["token_redacted]#2", "token_redacted#2]", "auth_broker_token_redacted]", "#3]tail-probe"];
const HELD = [RETIRED_ONE, RETIRED_TWO, ...MASK_SHAPED];

let temp: TempDir;
let file = "";

beforeAll(async () => {
	temp = await TempDir.create("@pi-ai-bearer-alias-");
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
	clearCustomApis();
	await temp.remove();
});

test("no provider request holds a held bearer when bearers match parts of the masks", async () => {
	const dispatched = Promise.withResolvers<Context>();
	registerCustomApi(CAPTURE_API, (_model, context) => {
		dispatched.resolve(context);
		return new AssistantMessageEventStream();
	});
	const capture = {
		...testModel("openai-responses", "openai", "gpt-test", {
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
		}),
		api: CAPTURE_API,
		compat: undefined,
	} as Model<Api>;
	const tool = {
		name: "deploy",
		description: `Deploys with ${RETIRED_ONE}`,
		parameters: {
			type: "object",
			properties: {
				[RETIRED_ONE]: { type: "string", enum: [RETIRED_ONE, RETIRED_TWO, `${RETIRED_ONE}tail-probe`] },
				[RETIRED_TWO]: { type: "string" },
			},
			required: [RETIRED_ONE, RETIRED_TWO],
		},
	} as unknown as Tool;
	const original = JSON.stringify(tool);
	for (const bearer of MASK_SHAPED) expect(original).not.toContain(bearer);

	await withEnv({ OMP_AUTH_BROKER_TOKEN_FILE: file }, async () => {
		void streamSimple(capture, {
			systemPrompt: [`prompt ${RETIRED_TWO}tail-probe`],
			messages: [{ role: "user", content: `use ${RETIRED_ONE} and ${RETIRED_TWO}tail-probe`, timestamp: 0 }],
			tools: [tool],
		});
		await dispatched.promise;
	});
	const sent = await dispatched.promise;
	const wire = JSON.stringify([sent.systemPrompt, sent.messages, sent.tools]);
	for (const bearer of HELD) expect({ bearer, held: wire.includes(bearer) }).toEqual({ bearer, held: false });

	const parameters = sent.tools?.[0]?.parameters as {
		properties: Record<string, { enum?: string[] }>;
		required: string[];
	};
	const names = Object.keys(parameters.properties);
	expect(new Set(names).size).toBe(2);
	expect(parameters.required).toEqual(names);
	expect(new Set(parameters.properties[names[0]].enum).size).toBe(3);
	expect(parameters.properties[names[0]].enum?.slice(0, 2)).toEqual(names);
});
