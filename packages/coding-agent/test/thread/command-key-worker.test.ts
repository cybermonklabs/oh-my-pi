/**
 * An age-limited `!command` key (`apiKeyMaxAgeSeconds: 2`) on main, used by request paths a subagent
 * worker runs. Real clocks: a spy on this thread's clocks cannot reach the worker's. The key command
 * runs on main at 0 s (`key-1`); each row's slow step in the worker makes it print `key-2` and waits
 * 3 s, past the limit, before the request that must carry `key-2`. Each control row is the same path
 * without the setting: the key command's output is kept, and `key-1` goes out throughout.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import * as configValues from "../../src/config/resolve-config-value";
import { authService } from "../../src/thread/services/auth";
import type { CommandKeyProbe } from "../fixtures/command-key-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type KeySource, keySource, shellQuote } from "../helpers/command-key";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const CHAT_MODELS = [{ id: "acme-model", name: "acme-model" }];
const ROW_TIMEOUT_MS = 20_000;

describe("age-limited !command keys in a worker thread", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fixture: ServiceWorker<CommandKeyProbe>;
	let probe: CommandKeyProbe;
	let key: KeySource;
	let tokenFile = "";

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-command-key-worker-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(modelsPath, "providers: {}\n");
		registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(dir, "models.db") });
		key = keySource(dir);
		tokenFile = path.join(dir, "key-token.txt");
		fixture = await startServiceWorker<CommandKeyProbe>(
			new URL("../fixtures/command-key-worker.ts", import.meta.url),
			[authService],
		);
		probe = fixture.probe;
	});

	afterEach(async () => {
		await fixture.stop();
		vi.restoreAllMocks();
		// The outputs a row's key command printed on main (`key-1`, `key-2`) are no later row's.
		configValues.clearConfigValueCache();
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	/** A models.yml provider keyed by the key command, with the 2 s limit unless `limited` is false. */
	function keyed(fields: Record<string, unknown>, limited: boolean): Record<string, unknown> {
		return {
			baseUrl: "https://acme.example.com/v1",
			apiKey: `!${key.command}`,
			...(limited ? { apiKeyMaxAgeSeconds: 2 } : {}),
			...fields,
		};
	}

	/**
	 * Load `providers` on main, build the worker's mirror, then run the key command on main once (0 s),
	 * through `provider`'s key.
	 */
	async function configure(providers: Record<string, Record<string, unknown>>, provider: string): Promise<void> {
		fs.writeFileSync(path.join(dir, "models.yml"), JSON.stringify({ providers }));
		await registry.refresh("offline");
		// Main batches changes per microtask; let that flush post them ahead of the next probe call.
		await Promise.resolve();
		expect(await probe.mirror(registry)).toBe(true);
		expect(await registry.getApiKeyForProvider(provider)).toBe("key-1");
	}

	for (const limited of [true, false]) {
		const control = limited ? "" : "control, without apiKeyMaxAgeSeconds: ";

		it(
			`${control}searchTinyFish on the worker's AuthStorage (authStorage.keys.resolver through withAuth): the first page's answer takes 3 s, then the second page goes out`,
			async () => {
				await configure(
					{
						tinyfish: keyed({}, limited),
						acme: keyed({ api: "openai-completions", models: CHAT_MODELS }, limited),
					},
					"tinyfish",
				);
				expect(await probe.tinyFish(registry, tokenFile)).toEqual(
					limited ? ["key-1", "key-2"] : ["key-1", "key-1"],
				);
				expect(key.runs()).toBe(limited ? 2 : 1);
			},
			ROW_TIMEOUT_MS,
		);

		it(
			`${control}searchExa on the worker's AuthStorage, twice: the second search reads its key, then waits 3 s for its pacing slot (waitForExaSearchSlot) before the send`,
			async () => {
				await configure({ exa: keyed({}, limited) }, "exa");
				expect(await probe.exa(registry, tokenFile)).toEqual(limited ? ["key-1", "key-2"] : ["key-1", "key-1"]);
				expect(key.runs()).toBe(limited ? 2 : 1);
			},
			ROW_TIMEOUT_MS,
		);

		it(
			`${control}searchZai on the worker's AuthStorage: the MCP initialize answer takes 3 s, then the initialized notification and the tools/call request go out`,
			async () => {
				await configure({ zai: keyed({}, limited) }, "zai");
				expect(await probe.zai(registry, tokenFile)).toEqual(
					limited ? ["key-1", "key-2", "key-2"] : ["key-1", "key-1", "key-1"],
				);
				expect(key.runs()).toBe(limited ? 2 : 1);
			},
			ROW_TIMEOUT_MS,
		);

		it(
			`${control}a header copy the worker froze with key-1 (the authHeader bearer in model.headers) goes out with streamSimple and the mirror's resolver past the limit; every copy of the key recorded`,
			async () => {
				await configure(
					{ acme: keyed({ api: "openai-completions", authHeader: true, models: CHAT_MODELS }, limited) },
					"acme",
				);
				expect(await probe.frozenStream(registry, "acme", "acme-model", tokenFile)).toEqual([
					limited ? "authorization=key-2" : "authorization=key-1",
				]);
				// Without the setting the worker's header resolution runs the command itself, as before.
				expect(key.runs()).toBe(2);
			},
			ROW_TIMEOUT_MS,
		);

		for (const read of ["get", "peek"] as const) {
			it(
				`${control}a key the worker read as a string with authStorage.keys.${read} goes out with streamSimple past the limit`,
				async () => {
					await configure({ acme: keyed({ api: "openai-completions", models: CHAT_MODELS }, limited) }, "acme");
					expect(await probe.readKeyThenStream(registry, "acme", "acme-model", read, tokenFile)).toEqual([
						limited ? "authorization=key-2" : "authorization=key-1",
					]);
					expect(key.runs()).toBe(limited ? 2 : 1);
				},
				ROW_TIMEOUT_MS,
			);
		}
	}

	it(
		"while main's key for the provider comes from a runtime key, the worker runs the key command itself for its authHeader bearer (mirrorKeyRead returns undefined); that frozen copy goes out past the limit with the output of a run that started after the wait",
		async () => {
			fs.writeFileSync(
				path.join(dir, "models.yml"),
				JSON.stringify({
					providers: { acme: keyed({ api: "openai-completions", authHeader: true, models: CHAT_MODELS }, true) },
				}),
			);
			await registry.refresh("offline");
			await Promise.resolve();
			authStorage.keys.setRuntime("acme", ["runtime", "key"].join("-"));
			expect(await probe.mirror(registry)).toBe(true);
			expect(await probe.frozenStream(registry, "acme", "acme-model", tokenFile)).toEqual(["authorization=key-2"]);
			expect(key.runs()).toBe(2);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"a worker's V2 compaction with a header copy frozen while the worker held key-1 and its deadline, through authStorage.keys.resolver: the provider answers 401, the forced run on main prints key-2, and the retry carries it",
		async () => {
			await configure(
				{
					acme: keyed(
						{
							api: "openai-responses",
							authHeader: true,
							remoteCompaction: { enabled: true, v2StreamingEnabled: true },
							models: CHAT_MODELS,
						},
						true,
					),
				},
				"acme",
			);
			expect(await probe.frozenCompactionAfter401(registry, "acme", "acme-model", tokenFile)).toEqual([
				"key-1",
				"key-2",
			]);
			expect(key.runs()).toBe(2);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"main answers a worker's read of a command's output only while it holds a limit for that command: another command, and the key command once models.yml drops its limit, are not run",
		async () => {
			const completions = { api: "openai-completions", models: CHAT_MODELS };
			await configure({ acme: keyed(completions, true) }, "acme");
			const markFile = path.join(dir, "stranger-mark.txt");
			expect(await probe.ownerCurrent(`printf 1 >> ${shellQuote(markFile)}; printf stranger`)).toBeUndefined();
			expect(fs.existsSync(markFile)).toBe(false);
			expect((await probe.ownerCurrent(key.command))?.value).toBe("key-1");

			fs.writeFileSync(
				path.join(dir, "models.yml"),
				JSON.stringify({ providers: { acme: keyed(completions, false) } }),
			);
			// The refresh drops the cached output too: a read main answered would run the command.
			await registry.refresh("offline", { refreshCommandCredentials: true });
			await Promise.resolve();
			expect(await probe.ownerCurrent(key.command)).toBeUndefined();
			expect(key.runs()).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);

	it(
		"under the limit, three sends of a worker that each carry the key read with keys.get use the output main handed over with its remaining age: main answers no read for them",
		async () => {
			await configure({ acme: keyed({ api: "openai-completions", models: CHAT_MODELS }, true) }, "acme");
			const answers = spyOn(configValues, "answerCommandOutput");
			expect(await probe.sendWithKey(registry, "acme", "acme-model", 3)).toEqual([
				"authorization=key-1",
				"authorization=key-1",
				"authorization=key-1",
			]);
			expect(answers).not.toHaveBeenCalled();
			expect(key.runs()).toBe(1);
		},
		ROW_TIMEOUT_MS,
	);
});
