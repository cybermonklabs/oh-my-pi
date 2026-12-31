import { describe, expect, it, mock } from "bun:test";
import type { Api, Model } from "../src/types";
import { transportFetch } from "../src/utils/transport-fetch";
import { withEnv } from "./helpers";

// The send path imports the Anthropic transport and the delta tunnel on first use. A clock that
// moves while such an import loads must still meet `beforeDispatch` before anything is sent.
let now = 0;
const sentAt: number[] = [];
async function send(): Promise<Response> {
	sentAt.push(now);
	return new Response(null, { status: 204 });
}
mock.module("../src/providers/cowork-fetch", () => ({ coworkFetch: send }));
mock.module("../src/utils/tunnel-fetch", () => ({ tunnelFetch: () => send }));

const DEADLINE = 10_001;
function check(): void {
	if (now > DEADLINE) throw new Error("cache expiry safety margin reached");
}

const anthropic = { api: "anthropic-messages", provider: "anthropic", baseUrl: "https://anthropic.invalid" };
const tunneled = {
	api: "openai-completions",
	provider: "lazy-load-gate",
	transport: "pi-native",
	baseUrl: "https://gateway.invalid",
};

describe("transportFetch runs beforeDispatch after the send path's first-use imports", () => {
	it.each([
		{ route: "the Anthropic transport", model: anthropic, deltaTunnel: undefined },
		{ route: "the delta tunnel", model: tunneled, deltaTunnel: { sessionId: "lazy-load-gate" } },
	])("refuses a send through $route whose clock passes the check while it loads", async ({ model, deltaTunnel }) => {
		await withEnv({ PI_REQ_DEBUG: undefined }, async () => {
			sentAt.length = 0;
			const fetch = transportFetch(model as unknown as Model<Api>, undefined, check, deltaTunnel);
			const target = `${model.baseUrl}/v1/messages`;
			now = 1;
			const late = fetch(target, { method: "POST", body: "{}" });
			// The request has started; an import it awaits settles only after this turn.
			now = DEADLINE + 1;
			await expect(late).rejects.toThrow("cache expiry safety margin reached");
			expect(sentAt).toEqual([]);

			now = 1;
			const response = await fetch(target, { method: "POST", body: "{}" });
			expect(response.status).toBe(204);
			expect(sentAt).toEqual([1]);
		});
	});
});
