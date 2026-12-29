import { afterEach, beforeEach } from "bun:test";

/**
 * Delete `names` from the environment before each test of the calling file
 * and restore their previous values after it.
 */
function clearEnvForEachTest(names: readonly string[]): void {
	const previous = new Map<string, string | undefined>();
	beforeEach(() => {
		previous.clear();
		for (const name of names) {
			previous.set(name, Bun.env[name]);
			delete Bun.env[name];
		}
	});
	afterEach(() => {
		for (const [name, value] of previous) {
			if (value === undefined) {
				delete Bun.env[name];
			} else {
				Bun.env[name] = value;
			}
		}
	});
}

/**
 * Neutralize `ANTHROPIC_BASE_URL` for the calling test file.
 *
 * The variable reroutes the effective Anthropic endpoint, and every
 * "official endpoint" behavior — eager tool-input streaming, long cache
 * retention, the Cowork TLS profile, the Claude Code session header — switches
 * off once it points elsewhere. A contributor running a gateway, or running the
 * suite from inside another agent, otherwise sees these tests fail on a clean
 * checkout. Tests that exercise gateway routing set the variable explicitly
 * with `withEnv` inside the test body, which still wins over this reset.
 */
export function withOfficialAnthropicEndpoint(): void {
	clearEnvForEachTest(["ANTHROPIC_BASE_URL"]);
}

const VENDOR_ENDPOINT_VARIABLES = [
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
] as const;

/**
 * Neutralize the vendor address variables for the calling test file:
 * `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_FOUNDRY`,
 * `FOUNDRY_BASE_URL`, `CLAUDE_CODE_CLIENT_CERT` and `CLAUDE_CODE_CLIENT_KEY`.
 *
 * They move a built-in OpenAI or Anthropic model off its vendor's own address,
 * and every "official endpoint" flag that only that address gets — stateful
 * Responses chaining, long cache retention, the Claude Code session header —
 * switches off once they do. A contributor running a gateway, or running the
 * suite from inside another agent, otherwise sees tests that assert the
 * vendors' own addresses fail on a clean checkout. Tests that exercise the
 * variables set them explicitly with `withEnv` inside the test body, which
 * still wins over this reset.
 */
export function withOfficialVendorEndpoints(): void {
	clearEnvForEachTest(VENDOR_ENDPOINT_VARIABLES);
}
