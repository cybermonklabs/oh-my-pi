/**
 * Contract: the `@` list's Models source starts a due discovery retry only once typing has stopped for 1 s with the
 * list open, never inside a key's handler or the next key's (its first pass reads the model cache on this thread), and
 * never for a key that a later key replaced. A key for which no retry is due gets its answer at once. When the retry
 * brings a provider back, the source answers with that provider's models.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { parseMentionQuery } from "../../src/autocomplete/mentions/parse";
import { ModelsMentionSource } from "../../src/autocomplete/mentions/sources/models";
import { Settings } from "../../src/config/settings";
import { createModelBrowserSource } from "../../src/modes/model-browser-source";
import { getTestModel } from "../helpers/model-fixtures";

const model = getTestModel("anthropic");
const q = parseMentionQuery(`@m:${model.id}`)!;

afterEach(() => {
	vi.useRealTimers();
});

/** The registry's side of a Models source: whether a retry is due, the retry, and what discovery found so far. */
interface FakeDiscovery {
	due: () => boolean;
	retry: () => Promise<void> | undefined;
	available: () => Model[];
}

function modelsSource(discovery: FakeDiscovery): ModelsMentionSource {
	return new ModelsMentionSource({
		source: createModelBrowserSource(Settings.isolated()),
		registry: {
			getError: () => undefined,
			getAvailable: () => [...discovery.available()],
			getAll: () => [model],
			retryUnavailableDiscovery: discovery.retry,
			discoveryRetryDue: discovery.due,
		},
		scopedModels: () => [],
	});
}

/** Lets the promise callbacks that fired timers queued run. */
async function drainMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("ModelsMentionSource discovery retry", () => {
	it("starts a due retry 1 s after the last key, and lists the models of a provider that came back", async () => {
		vi.useFakeTimers();
		const discovery = Promise.withResolvers<void>();
		let retries = 0;
		let back = false;
		const models = modelsSource({
			due: () => true,
			retry: () => {
				retries++;
				return discovery.promise;
			},
			available: () => (back ? [model] : []),
		});

		expect(models.querySync(q).items).toHaveLength(0);
		const answer = models.queryAsync(q, new AbortController().signal, () => {});
		// Keys 200 or 300 ms apart, an ordinary rhythm, all come before the retry.
		vi.advanceTimersByTime(999);
		await drainMicrotasks();
		expect(retries).toBe(0);
		vi.advanceTimersByTime(1);
		await drainMicrotasks();
		expect(retries).toBe(1);
		back = true;
		discovery.resolve();
		expect((await answer)?.items.map(item => item.value)).toContain(`${model.provider}/${model.id}`);
	});

	it("starts no retry for a key that a later key replaced", async () => {
		vi.useFakeTimers();
		let retries = 0;
		const models = modelsSource({
			due: () => true,
			retry: () => {
				retries++;
				return undefined;
			},
			available: () => [],
		});

		const key = new AbortController();
		const answer = models.queryAsync(q, key.signal, () => {});
		vi.advanceTimersByTime(300);
		key.abort();
		expect(await answer.catch(() => null)).toBeNull();
		vi.advanceTimersByTime(1_000);
		await drainMicrotasks();
		expect(retries).toBe(0);
	});

	it("answers a key at once when no retry is due", async () => {
		vi.useFakeTimers();
		let retries = 0;
		const models = modelsSource({
			due: () => false,
			retry: () => {
				retries++;
				return undefined;
			},
			available: () => [],
		});

		let answered = false;
		const answer = models.queryAsync(q, new AbortController().signal, () => {});
		void answer.then(() => {
			answered = true;
		});
		await drainMicrotasks();
		expect(answered).toBe(true);
		expect(await answer).toBeNull();
		expect(retries).toBe(0);
	});
});
