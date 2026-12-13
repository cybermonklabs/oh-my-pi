import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { Api, Context, Model } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { clearConfigValueCache } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import {
	type FakeClocks,
	type KeySource,
	keySource,
	rejectingFetch,
	routeThroughGateway,
	useFakeClocks,
} from "./helpers/command-key";

const context: Context = { systemPrompt: ["s"], messages: [{ role: "user", content: "hi", timestamp: 0 }] };

/** What one request to a stub provider sent on each attempt, and whether its caller got a success. */
interface Outcome {
	sent: string[];
	ok: boolean;
}

/**
 * One request through an auth-retry driver to a stub provider that answers 401 to the first
 * `rejections` attempts, calling `onReject` with the attempt count before each 401.
 */
type Driver = (
	registry: ModelRegistry,
	model: Model<Api>,
	storage: AuthStorage,
	rejections: number,
	onReject: (count: number) => void,
) => Promise<Outcome>;

const viaRegistryResolver: Driver = async (registry, model, _storage, rejections, onReject) => {
	const sent: string[] = [];
	const handle = streamSimple(model, context, {
		apiKey: registry.resolver(model),
		fetch: rejectingFetch(sent, rejections, onReject),
		maxTokens: 16,
	});
	for await (const _event of handle) {
		// drain
	}
	return { sent, ok: (await handle.result()).stopReason !== "error" };
};

const viaKeyResolution: Driver = async (_registry, model, storage, rejections, onReject) => {
	const sent: string[] = [];
	try {
		await withAuth(storage.keys.resolver(model.provider), async key => {
			sent.push(key);
			if (sent.length > rejections) return "ok";
			onReject(sent.length);
			throw Object.assign(new Error("401 authentication_error"), { status: 401 });
		});
		return { sent, ok: true };
	} catch (error) {
		if (AIError.status(error) !== 401) throw error;
		return { sent, ok: false };
	}
};

const viaAuthGateway: Driver = async (_registry, model, storage, rejections, onReject) => {
	const sent: string[] = [];
	const ok = await routeThroughGateway(storage, model, rejectingFetch(sent, rejections, onReject));
	return { sent, ok };
};

const DRIVERS: ReadonlyArray<[name: string, driver: Driver]> = [
	["the model registry resolver", viaRegistryResolver],
	["AuthStorage key resolution (keys.resolver with withAuth)", viaKeyResolution],
	["the auth gateway", viaAuthGateway],
];

describe("a 401 on a request whose provider sets apiKeyMaxAgeSeconds", () => {
	let tempDir = "";
	let modelsPath = "";
	let authStorage: AuthStorage;
	// Held for the whole test: a collected registry drops the limits its load registered.
	let registry: ModelRegistry | undefined;
	let clocks: FakeClocks;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-command-key-auth-retry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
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

	/** A registry whose provider `acme` has `key` as its `!command` key, with `settings` over it, and its model. */
	async function acme(key: KeySource, settings: Record<string, unknown>): Promise<[ModelRegistry, Model<Api>]> {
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
		return [registry, model];
	}

	/** Each 401 comes `ms` after its attempt, and the key command prints the next token from then on. */
	function nextTokenAfter(key: KeySource, ms: number): (count: number) => void {
		return count => {
			clocks.monotonicMs += ms;
			clocks.wallMs += ms;
			key.emit(key.token(count + 1));
		};
	}

	for (const [name, driver] of DRIVERS) {
		test(`through ${name}, a 401 under the limit gets one new run and one retry, which succeeds with its output`, async () => {
			const key = keySource(tempDir);
			const [registry, model] = await acme(key, { apiKeyMaxAgeSeconds: 60 });

			const outcome = await driver(registry, model, authStorage, 1, nextTokenAfter(key, 1_000));

			expect(outcome).toEqual({ sent: [key.token(1), key.token(2)], ok: true });
			expect(key.runs()).toBe(2);
		});

		test(`through ${name}, a second 401 goes back to the caller with no third request, though the clock passed the limit between attempts`, async () => {
			const key = keySource(tempDir);
			const [registry, model] = await acme(key, { apiKeyMaxAgeSeconds: 2 });

			const outcome = await driver(registry, model, authStorage, 2, nextTokenAfter(key, 3_000));

			expect(outcome).toEqual({ sent: [key.token(1), key.token(2)], ok: false });
			expect(key.runs()).toBe(2);
		});
	}

	for (const [name, driver] of DRIVERS.slice(1)) {
		test(`through ${name}, without the setting a 401 runs no command and goes back to the caller, as before`, async () => {
			const key = keySource(tempDir);
			const [registry, model] = await acme(key, {});

			const outcome = await driver(registry, model, authStorage, 1, nextTokenAfter(key, 1_000));

			expect(outcome).toEqual({ sent: [key.token(1)], ok: false });
			expect(key.runs()).toBe(1);
		});
	}
});
