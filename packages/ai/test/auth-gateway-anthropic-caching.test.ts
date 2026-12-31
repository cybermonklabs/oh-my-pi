/**
 * Anthropic Messages through the auth-gateway must keep `cache_control`
 * markers and surface cache write/read token counts. The local leg always
 * runs against a fake Anthropic upstream; the live leg runs with `E2E=1` and a
 * reachable gateway (`OMP_E2E_GATEWAY_URL`, default `127.0.0.1:4000`).
 */
import { describeCachingE2E } from "./helpers/tai7";

await describeCachingE2E({
	title: "anthropic prompt caching",
	wire: "messages",
	model: Bun.env.OMP_E2E_ANTHROPIC_MODEL ?? "claude-sonnet-4-5",
	backend: "anthropic",
	expectsWrite: true,
	timeoutMs: 60_000,
});
