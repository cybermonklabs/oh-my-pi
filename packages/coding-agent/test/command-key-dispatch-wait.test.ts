import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { Api, Context, DispatchHold, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { clearConfigValueCache } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	okGoogleStream,
	recordingFetch,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };

describe("a request that waits before dispatch, whose provider key is a `!command`", () => {
	let tempDir = "";
	let modelsPath = "";
	let authStorage: AuthStorage;
	// Held for the whole test: a collected registry drops the limits its load registered.
	let registry: ModelRegistry | undefined;
	let clocks: FakeClocks;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-command-key-dispatch-wait-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.yml");
		authStorage = await AuthStorage.create(":memory:");
		clocks = useFakeClocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		// The outputs a test's key command printed are no later test's.
		clearConfigValueCache();
		registry = undefined;
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	async function acme(key: KeySource, settings: Record<string, unknown>): Promise<Model<Api>> {
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					acme: {
						baseUrl: "https://acme.example.com/v1",
						api: "openai-completions",
						apiKey: `!${key.command}`,
						models: [{ id: "acme-model", name: "acme-model" }],
						...settings,
					},
				},
			}),
		);
		registry = new ModelRegistry(authStorage, modelsPath);
		const model = registry.find("acme", "acme-model");
		if (!model) throw new Error("Expected acme/acme-model");
		return model;
	}

	/** A dispatch hold whose first wait lasts 3 s, during which the key command starts printing its second token. */
	function threeSecondHold(key: KeySource): DispatchHold {
		let waited = false;
		return () => {
			if (waited) return;
			waited = true;
			key.emit(key.token(2));
			clocks.monotonicMs += 3_000;
			clocks.wallMs += 3_000;
		};
	}

	async function send(model: Model<Api>, hold: DispatchHold): Promise<string[]> {
		const sent: string[] = [];
		const handle = streamSimple(model, context, {
			apiKey: registry!.resolver(model),
			fetch: recordingFetch(sent),
			beforeDispatch: hold,
			maxTokens: 16,
		});
		for await (const _event of handle) {
			// drain
		}
		expect((await handle.result()).stopReason).not.toBe("error");
		return sent;
	}

	test("with a limit of 2 s, a request held 3 s before dispatch sends the key command's new output", async () => {
		const key = keySource(tempDir);
		const model = await acme(key, { apiKeyMaxAgeSeconds: 2 });

		expect(await send(model, threeSecondHold(key))).toEqual([key.token(2)]);
		expect(key.runs()).toBe(2);
	});

	test("with authHeader: true, a request held past a 2 s key limit sends the new output in both the key field and bearer header", async () => {
		const key = keySource(tempDir);
		const model = await acme(key, { api: "google-generative-ai", apiKeyMaxAgeSeconds: 2, authHeader: true });
		const sent: Array<{ keyField: string | null; bearer: string | null }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const headers = sentHeaders(input, init);
			sent.push({ keyField: headers.get("x-goog-api-key"), bearer: headers.get("authorization") });
			return okGoogleStream();
		};
		const handle = streamSimple(model, context, {
			apiKey: registry!.resolver(model),
			fetch,
			beforeDispatch: threeSecondHold(key),
			maxTokens: 16,
		});
		for await (const _event of handle) {
			// drain
		}

		expect((await handle.result()).stopReason).not.toBe("error");
		expect(sent).toEqual([{ keyField: key.token(2), bearer: `Bearer ${key.token(2)}` }]);
		expect(key.runs()).toBe(2);
	});

	test("without the setting, a request held 3 s before dispatch sends the output it was resolved with, from one run", async () => {
		const key = keySource(tempDir);
		const model = await acme(key, {});

		expect(await send(model, threeSecondHold(key))).toEqual([key.token(1)]);
		expect(key.runs()).toBe(1);
	});
});
