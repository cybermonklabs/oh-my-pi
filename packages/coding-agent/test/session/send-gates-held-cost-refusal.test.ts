/**
 * A send under gates that report their own cost refusals (`SendGates.reportCostRefusal`), outside every model-call
 * scope, meets the cost cap again in the step that sends: the ticket's hold reads the send's cost gate after the
 * payload hook, so a cap that closes there stops the POST. The gates hear that refusal once, and the stream ends on a
 * held failed reply that carries the cap's message (`heldByModelCallGuard`), as a reply a model-call guard held ends:
 * no retry or fallback sends the request again.
 * Each row runs `sendStream` under `withSendGates` against a local Bun server, with a real `CostGate` and a $1 cap:
 * - crossing: the payload hook records $2 of spend, after the send point's first read of the cap and before the wire.
 *   No POST goes out, the reply is held, and the gates report one refusal of $2.
 * - control: nothing is recorded. The POST goes out, no refusal is reported, and the reply is not held.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CostCapRefusal, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	noConversation,
	type SendGates,
	sendStream,
	withSendGates,
} from "@oh-my-pi/pi-coding-agent/session/provider-send";

const servers: Bun.Server<undefined>[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map(server => server.stop(true)));
});

interface Outcome {
	/** The requests the server received, as `METHOD /path`. */
	requests: string[];
	/** How many times the payload hook ran. */
	payloads: number;
	/** The spend of each refusal the gates reported. */
	reportedSpend: number[];
	/** Whether the stream ended on a held failed reply. */
	held: boolean;
	/** The error the stream ended with: the failed reply's message, or the rejection. */
	error: string | undefined;
}

/** Sends one chat request under gates with a $1 cap; with `cross`, the payload hook records $2 of spend first. */
async function sendUnderGates(cross: boolean): Promise<Outcome> {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			return Response.json({ error: { message: "fixture answer", type: "invalid_request_error" } }, { status: 400 });
		},
	});
	servers.push(server);
	const gate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
	const reported: CostCapRefusal[] = [];
	const gates: SendGates = {
		costGate: () => gate,
		settings: () => undefined,
		reportCostRefusal: refusal => {
			reported.push(refusal);
		},
	};
	const model = buildModel({
		api: "openai-completions",
		provider: "openai",
		id: "send-gates-cap",
		name: "Send gates cap",
		baseUrl: new URL("/v1", server.url).href,
		reasoning: false,
		input: ["text"],
		contextWindow: 4096,
		maxTokens: 128,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	let payloads = 0;
	const ending = await withSendGates(gates, () =>
		sendStream(
			model,
			{ messages: [{ role: "user", content: "fixture prompt", timestamp: Date.now() }] },
			{
				apiKey: "loopback-only",
				onPayload() {
					payloads++;
					if (cross) gate.record(2);
				},
			},
			noConversation("host-title"),
		).result(),
	).then(
		(reply: AssistantMessage) => ({ held: reply.heldByModelCallGuard === true, error: reply.errorMessage }),
		(error: unknown) => ({ held: false, error: String(error) }),
	);
	// The gates hear a refusal in a microtask after the step that sends: let it run before reading them.
	await Promise.resolve();
	return { requests, payloads, reportedSpend: reported.map(refusal => refusal.spent), ...ending };
}

describe("a send under gates that report their own cost refusals, outside every model-call scope", () => {
	it("the cap closed in the payload hook: nothing is sent, the reply is held, one $2 refusal is reported", async () => {
		const outcome = await sendUnderGates(true);
		expect({
			requests: outcome.requests,
			payloads: outcome.payloads,
			reportedSpend: outcome.reportedSpend,
			held: outcome.held,
		}).toEqual({ requests: [], payloads: 1, reportedSpend: [2], held: true });
		expect(outcome.error).toContain("Cost cap reached");
	});

	it("control: below the cap, the POST goes out and nothing is refused", async () => {
		const outcome = await sendUnderGates(false);
		expect({
			requests: outcome.requests,
			payloads: outcome.payloads,
			reportedSpend: outcome.reportedSpend,
			held: outcome.held,
		}).toEqual({ requests: ["POST /v1/chat/completions"], payloads: 1, reportedSpend: [], held: false });
	});
});
