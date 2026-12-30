/**
 * Per-provider LLM concurrency cap. The send point (`session/provider-send.ts`) takes a slot around each model request
 * of a session tree, whoever sends it.
 *
 * The semaphore brackets only the streaming request itself, not the whole
 * agent lifetime: a parent subagent releases its slot the moment its LLM
 * stream finishes producing, so children spawned during tool execution can
 * acquire slots for their own turns. Holding the slot across the parent's
 * full conversation deadlocks any spawn tree whose width exceeds
 * `maxConcurrency` because the parents wait for children that wait for
 * slots the parents are holding (issue
 * [#3749](https://github.com/can1357/oh-my-pi/issues/3749)).
 */

import type { Setting } from "../config/registry";
import type { Settings } from "../config/settings";

import { Semaphore } from "./parallel";
import { cfgProvidersOllamaCloudMaxConcurrency } from "../session/settings";

const PROVIDER_MAX_CONCURRENCY_SETTINGS: Record<string, Setting<number>> = {
	"ollama-cloud": cfgProvidersOllamaCloudMaxConcurrency,
};

interface ProviderSemaphoreEntry {
	limit: number;
	semaphore: Semaphore;
}

const providerSemaphores = new Map<string, ProviderSemaphoreEntry>();

/**
 * Resolve the configured concurrency ceiling for a provider, or `undefined`
 * when the provider has no cap concept at all. A configured value `<= 0` means
 * "unlimited" and maps to `Infinity` — still a tracked ceiling, so every run
 * holds a slot and a later finite resize counts work started while unlimited.
 */
export function getProviderConcurrencyLimit(settings: Settings, provider: string): number | undefined {
	const setting = PROVIDER_MAX_CONCURRENCY_SETTINGS[provider];
	if (!setting) return undefined;
	const raw = setting.get(settings);
	const limit = Number.isFinite(raw) ? Math.trunc(raw) : 0;
	return limit > 0 ? limit : Number.POSITIVE_INFINITY;
}

/**
 * Hand out the single shared limiter for `provider` (creating one lazily) and
 * resize it in place when the configured limit changes. Replacing the
 * semaphore would orphan in-flight slots on the old instance and let a
 * runtime or mixed limit value exceed the cap (issue #3464 review feedback).
 */
export function getProviderSemaphore(settings: Settings, provider: string): Semaphore | undefined {
	const limit = getProviderConcurrencyLimit(settings, provider);
	if (limit === undefined) return undefined;
	const existing = providerSemaphores.get(provider);
	if (existing) {
		if (existing.limit !== limit) {
			existing.limit = limit;
			existing.semaphore.resize(limit);
		}
		return existing.semaphore;
	}
	const semaphore = new Semaphore(limit);
	providerSemaphores.set(provider, { limit, semaphore });
	return semaphore;
}
