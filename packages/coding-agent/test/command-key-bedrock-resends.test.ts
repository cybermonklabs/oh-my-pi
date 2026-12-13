import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { bedrockHappyPathFrames } from "../../ai/test/helpers/bedrock-stream";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, sentHeaders, useFakeClocks } from "./helpers/command-key";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

const PREFIX_BINDING_ERROR =
	"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.";

const WIRE_HEADERS = ["authorization", "x-dynamic", "x-literal", "x-caller", "x-override"] as const;

type KeyMode = "limited" | "unlimited" | "static" | "runtime";

function converseStream(): Response {
	const frames = bedrockHappyPathFrames();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(frame);
				controller.close();
			},
		}),
		{ headers: { "content-type": "application/vnd.amazon.eventstream" } },
	);
}

describe("apiKeyMaxAgeSeconds across Bedrock resends outside fetchWithRetry", () => {
	let dir: string;
	let source: KeySource;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-bedrock-"));
		source = keySource(dir);
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function configured(mode: KeyMode): Promise<Model> {
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"bedrock-resend": {
						api: "bedrock-converse-stream",
						baseUrl: "https://bedrock.example",
						apiKey: mode === "static" ? source.token(1) : `!${source.command}`,
						...(mode === "limited" || mode === "runtime" ? { apiKeyMaxAgeSeconds: 2 } : {}),
						headers: {
							"X-Dynamic": `!${source.command}`,
							"X-Literal": source.token(1),
							"X-Override": `!${source.command}`,
						},
						models: [{ id: "resend-model", name: "Resend model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const model = registry.find("bedrock-resend", "resend-model");
		if (!model) throw new Error(`Expected configured Bedrock model: ${JSON.stringify(registry.getError())}`);
		return model;
	}

	for (const mode of ["limited", "unlimited", "static", "runtime"] as const) {
		test(`Converse prefix-binding resend (${mode} key) sends current source credentials without rewriting literals`, async () => {
			const model = await configured(mode);
			const runtime = "runtime-bearer";
			if (mode === "runtime") storage.keys.setRuntime(model.provider, runtime);
			const sent: Record<string, string | null>[] = [];
			const fetch: FetchImpl = async (input, init) => {
				const headers = sentHeaders(input, init);
				sent.push(Object.fromEntries(WIRE_HEADERS.map(name => [name, headers.get(name)])));
				if (sent.length > 1) return converseStream();
				source.emit(source.token(2));
				clocks.monotonicMs += 3_000;
				clocks.wallMs += 3_000;
				return new Response(PREFIX_BINDING_ERROR, { status: 400 });
			};
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				headers: { "X-Caller": source.token(1), "X-Override": source.token(1) },
				providerOptions: { region: "us-east-1" },
				fetch,
			}).result();
			const refreshed = mode === "limited";
			const firstKey = mode === "runtime" ? runtime : source.token(1);
			const literals = {
				"x-literal": source.token(1),
				"x-caller": source.token(1),
				"x-override": source.token(1),
			};
			expect(sent).toEqual([
				{ authorization: `Bearer ${firstKey}`, "x-dynamic": source.token(1), ...literals },
				{
					authorization: `Bearer ${refreshed ? source.token(2) : firstKey}`,
					"x-dynamic": source.token(refreshed ? 2 : 1),
					...literals,
				},
			]);
			expect(source.runs()).toBe(refreshed ? 2 : 1);
			expect(result.stopReason).toBe("stop");
		});
	}
});
