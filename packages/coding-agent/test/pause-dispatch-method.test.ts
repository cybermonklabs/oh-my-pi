/**
 * The fetch that holds a tool's request while `/pause` is engaged judges the method the request sends, read in the
 * step that sends it. A caller can still change the init while the request waits (a wire authorization that turns a
 * GET into a POST, a client that reuses one init object), so a method read before the wait is not the method that
 * goes out, and a guard that started refusing during the wait must hold a POST that was asked for as a GET.
 *
 * The hold has two shapes in this workspace, and the rows run whichever one the tree holds: `pauseHeldFetch` for the
 * tools' own fetch, and `ticketedFetch` where the session's send point carries every provider request.
 */
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { addModelCallGuard, ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const SEND_POINT = "../src/session/provider-send";
const TOOL_FETCH = "../src/tools/pause-held-fetch";

interface HoldModule {
	/** The tools' own held fetch. */
	pauseHeldFetch?: (fetchImpl: FetchImpl, model: Model<Api>) => FetchImpl;
	/** The session send point's held fetch, with the ticket that stands for a request outside a conversation. */
	ticketedFetch?: (ticket: unknown, fetchImpl: FetchImpl, model?: Model<Api>) => FetchImpl;
	noConversation?: (reason: string) => unknown;
}

const sendPoint = fs.existsSync(path.join(import.meta.dir, `${SEND_POINT}.ts`));
const source = sendPoint ? SEND_POINT : TOOL_FETCH;
const held = (await import(source)) as HoldModule;

/** `fetchImpl` behind `/pause` for `model`, whichever hold this tree has. */
function holdFetch(fetchImpl: FetchImpl, model: Model<Api>): FetchImpl {
	const { noConversation, pauseHeldFetch, ticketedFetch } = held;
	if (ticketedFetch && noConversation) return ticketedFetch(noConversation("tts-tool"), fetchImpl, model);
	if (pauseHeldFetch) return pauseHeldFetch(fetchImpl, model);
	throw new Error(`UNKNOWN: ${source} holds neither ticketedFetch nor pauseHeldFetch, so nothing was measured`);
}

const model = getBundledModel("deepinfra", "hexgrad/Kokoro-82M");
if (!model) throw new Error("Missing bundled test model: deepinfra/hexgrad/Kokoro-82M");

const URL_SPEECH = "https://speech.example.test/v1/audio/speech";

afterEach(() => {
	agentPauseGate.resume();
});

/** A fetch that records each request's method as the wire would read it. */
function wire(): { fetch: FetchImpl; methods: string[] } {
	const methods: string[] = [];
	return {
		methods,
		fetch: async (input, init) => {
			methods.push((input instanceof Request ? new Request(input, init) : new Request(String(input), init)).method);
			return new Response("ok");
		},
	};
}

// `fetch` sends a `post` as a POST: a request whose caller spelled its method in lower case is a model request, and
// reads the guards in its send step like an upper-case one.
for (const refused of [false, true]) {
	test(
		refused
			? "a lowercase post a guard holds is not sent"
			: "control: a lowercase post goes out when nothing holds it",
		async () => {
			const sent = wire();
			const removeGuard = addModelCallGuard({
				refuse: candidate => (refused && candidate.id === model.id ? "held by the test guard" : undefined),
			});
			try {
				const pending = holdFetch(sent.fetch, model)(URL_SPEECH, { method: "post" });
				if (refused) await expect(pending).rejects.toBeInstanceOf(ModelCallRefusedError);
				else expect(await (await pending).text()).toBe("ok");
				expect(sent.methods).toEqual(refused ? [] : ["POST"]);
			} finally {
				removeGuard();
			}
		},
	);
}

for (const refused of [false, true]) {
	test(
		refused
			? "a GET turned into a post while /pause held it is held by a guard that closed meanwhile"
			: "control: a GET turned into a post while /pause held it goes out as a POST",
		async () => {
			const sent = wire();
			let refuse = false;
			const removeGuard = addModelCallGuard({
				refuse: candidate => (refuse && candidate.id === model.id ? "held by the test guard" : undefined),
			});
			try {
				agentPauseGate.pause();
				const init: RequestInit = { method: "GET" };
				const pending = holdFetch(sent.fetch, model)(URL_SPEECH, init).then(
					() => "sent",
					error => (error instanceof ModelCallRefusedError ? "held" : String(error)),
				);
				// The request is parked: nothing is sent yet, and its init is still the caller's to change.
				await Promise.resolve();
				expect(sent.methods).toEqual([]);
				init.method = "post";
				refuse = refused;
				agentPauseGate.resume();
				expect({ result: await pending, methods: sent.methods }).toEqual(
					refused ? { result: "held", methods: [] } : { result: "sent", methods: ["POST"] },
				);
			} finally {
				removeGuard();
			}
		},
	);
}

test("a request that stays a GET is not a model call, and a closed guard does not hold it", async () => {
	const sent = wire();
	const removeGuard = addModelCallGuard({
		refuse: candidate => (candidate.id === model.id ? "held by the test guard" : undefined),
	});
	try {
		agentPauseGate.pause();
		const pending = holdFetch(sent.fetch, model)(URL_SPEECH, { method: "GET" });
		agentPauseGate.resume();
		expect((await pending).ok).toBe(true);
		expect(sent.methods).toEqual(["GET"]);
	} finally {
		removeGuard();
	}
});
