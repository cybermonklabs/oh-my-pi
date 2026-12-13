import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import type { OpenAICompletionsOptions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import * as providers from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { rekeyCall } from "@oh-my-pi/pi-ai/utils/call-key";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import {
	type FakeClocks,
	type GatedKeySource,
	gatedKeySource,
	okChatCompletionStream,
	sentHeaders,
	useFakeClocks,
} from "./helpers/command-key";

const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };
const streamCompletions = providers.streamOpenAICompletions;
type Route = "direct" | "prepared" | "Droid" | "shim";

interface DispatchedCall {
	model: Model<"openai-completions">;
	options: OpenAICompletionsOptions | undefined;
}

describe("explicit cancellation ownership when resolving cleanup credentials", () => {
	let dir: string;
	let source: GatedKeySource;
	let clocks: FakeClocks;
	let storage: AuthStorage;
	let registry: ModelRegistry;
	let controller: AbortController;
	let sent: Headers[];
	let dispatched: DispatchedCall | undefined;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-cleanup-"));
		source = gatedKeySource(dir);
		clocks = useFakeClocks();
		storage = await AuthStorage.create(":memory:");
		controller = new AbortController();
		sent = [];
		dispatched = undefined;
		vi.spyOn(providers, "streamOpenAICompletions").mockImplementation((model, context, options) => {
			dispatched = { model, options };
			return streamCompletions(model, context, options);
		});
	});

	afterEach(() => {
		source.openGate();
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function output(route: Route, n: number): string {
		return route === "prepared"
			? JSON.stringify({ oauthAccessToken: `account-${n}`, apiKey: source.token(n) })
			: source.token(n);
	}

	function expire(route: Route): void {
		source.emit(output(route, 2));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function start(route: Route, limited = true): Promise<DispatchedCall> {
		source.emit(output(route, 1));
		const provider =
			route === "prepared"
				? "muse-code"
				: route === "Droid"
					? "factory-droid"
					: route === "shim"
						? "synthetic"
						: "cleanup-provider";
		const id = route === "Droid" ? "kimi-k3" : "cleanup-model";
		const modelsPath = path.join(dir, "models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						api: "openai-completions",
						baseUrl: "https://cleanup.example/v1",
						apiKey: `!${source.command}`,
						...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
						headers: {
							"X-Dynamic": `!${source.command}`,
							"X-Literal": output(route, 1),
							"X-Override": `!${source.command}`,
						},
						models: [{ id, name: "Cleanup model" }],
					},
				},
			}),
		);
		registry = new ModelRegistry(storage, modelsPath);
		const configured = registry.find(provider, id);
		if (!configured) throw new Error(`Missing cleanup model: ${JSON.stringify(registry.getError())}`);
		const api: Api = route === "Droid" ? "factory-droid-agent" : "openai-completions";
		const model = buildModel({ ...configured, api, compat: configured.compatConfig });
		const result = await streamSimple(model, context, {
			apiKey: registry.resolver(model),
			signal: controller.signal,
			headers: { "X-Caller": output(route, 1), "X-Override": output(route, 1) },
			forceReasoningOff: true,
			fetch: async (input, init) => {
				sent.push(sentHeaders(input, init));
				return okChatCompletionStream();
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		if (!dispatched?.options) throw new Error("Expected a real chat provider dispatch with request options");
		expect(sent[0].get("authorization")).toBe(`Bearer ${source.token(1)}`);
		return dispatched;
	}

	for (const route of ["direct", "prepared", "Droid", "shim"] as const) {
		test(`${route}: explicit-null cleanup sends fresh credentials after request abort`, async () => {
			const call = await start(route);
			expire(route);
			controller.abort();

			const result = await rekeyCall(call.model, call.options, null).then(
				([model, options]) => streamCompletions(model, context, options!).result(),
				error => ({ stopReason: "error", errorMessage: String(error) }),
			);

			expect(result.stopReason).toBe("stop");
			expect(sent.map(headers => headers.get("authorization"))).toEqual([
				`Bearer ${source.token(1)}`,
				`Bearer ${source.token(2)}`,
			]);
			expect(sent.map(headers => headers.get("x-dynamic"))).toEqual(
				route === "shim" ? [null, null] : [output(route, 1), output(route, 2)],
			);
			for (const headers of sent) {
				expect(headers.get("x-literal")).toBe(route === "shim" ? null : output(route, 1));
				expect(headers.get("x-caller")).toBe(output(route, 1));
				expect(headers.get("x-override")).toBe(output(route, 1));
			}
		});
	}

	test("an ordinary canceled read rejects before starting fresh credential work", async () => {
		const call = await start("direct");
		expire("direct");
		controller.abort();
		await expect(rekeyCall(call.model, call.options)).rejects.toThrow(/abort/i);
		expect(source.runs()).toBe(1);
		expect(sent).toHaveLength(1);
	});

	test("an independent signal cancels an in-flight reread while the request signal stays live", async () => {
		const call = await start("direct");
		expire("direct");
		const override = new AbortController();
		override.abort();
		await expect(rekeyCall(call.model, call.options, override.signal)).rejects.toThrow(/abort/i);
		expect(source.runs()).toBe(1);

		const activeOverride = new AbortController();
		source.closeGate();
		const rereading = rekeyCall(call.model, call.options, activeOverride.signal);
		try {
			expect(await source.untilRuns(2, rereading)).toBe(true);
			activeOverride.abort();
			await expect(rereading).rejects.toThrow(/abort/i);
			expect(controller.signal.aborted).toBe(false);
			expect(sent).toHaveLength(1);
		} finally {
			source.openGate();
			await registry.getApiKeyForProvider(call.model.provider);
		}
	});

	test("a live independent signal can send after the captured request signal aborts", async () => {
		const call = await start("direct");
		expire("direct");
		controller.abort();
		const override = new AbortController();
		const [model, options] = await rekeyCall(call.model, call.options, override.signal);
		const result = await streamCompletions(model, context, options!).result();
		expect(result.stopReason).toBe("stop");
		expect(sent[1].get("authorization")).toBe(`Bearer ${source.token(2)}`);
		expect(sent[1].get("x-dynamic")).toBe(source.token(2));
	});

	test("without an age setting a later request keeps the original command output and headers", async () => {
		const call = await start("direct", false);
		expire("direct");
		const result = await streamCompletions(call.model, context, call.options!).result();
		expect(result.stopReason).toBe("stop");
		expect(sent.map(headers => headers.get("authorization"))).toEqual([
			`Bearer ${source.token(1)}`,
			`Bearer ${source.token(1)}`,
		]);
		expect(sent.map(headers => headers.get("x-dynamic"))).toEqual([source.token(1), source.token(1)]);
		expect(source.runs()).toBe(1);
	});
});
