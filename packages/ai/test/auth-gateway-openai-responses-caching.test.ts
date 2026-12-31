/**
 * An OpenAI Responses conversation through the gateway must keep the prefix
 * byte-identical across turns and surface cached tokens. The Codex backend
 * caches only under an explicit `prompt_cache_key`. The local leg always runs
 * against a fake Codex upstream; the live leg runs with `E2E=1` and a
 * reachable gateway.
 */
import { describeCachingE2E } from "./helpers/tai7";

await describeCachingE2E({
	title: "openai-responses prompt caching",
	wire: "responses",
	// The ChatGPT-subscription Codex backend 4xxs older or higher-tier ids.
	model: Bun.env.OMP_E2E_OPENAI_RESPONSES_MODEL ?? "gpt-5.3-codex",
	backend: "codex",
	promptCacheKey: true,
});
