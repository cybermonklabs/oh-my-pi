import { expect, it } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { noConversation, sendTranscription, ticketedFetch } from "@oh-my-pi/pi-coding-agent/session/provider-send";

const model = getBundledModel("openai", "whisper-1");
const ticket = noConversation("stt-dictation");
const reason = "transcription model is cooling down";
const url = "https://api.openai.com/v1/audio/transcriptions";

// Dictation meets the provider cooldown at the send point, as every model call does: a cooling transcription model
// holds it at the wire. The control is a model call through the same ticketed fetch.
it.each([false, true])("cloud transcription meets the model's cooldown at the wire (cooling %p)", async cooling => {
	const seen: string[] = [];
	const fetcher = async (input: string | URL | Request) => {
		seen.push(input instanceof Request ? input.url : String(input));
		return Response.json({ text: "spoken words" });
	};
	const drop = addModelCallGuard({
		refuse: requested => (cooling && requested.id === model.id ? reason : undefined),
	});
	try {
		const control = ticketedFetch(ticket, fetcher, model)(url, { method: "POST" });
		if (cooling) await expect(control).rejects.toThrow(reason);
		else expect((await control).ok).toBe(true);
		expect(seen.splice(0)).toEqual(cooling ? [] : [url]);

		const outcome = await sendTranscription(
			model,
			{
				audio: new Uint8Array([0, 1, 2, 3]),
				mimeType: "audio/wav",
				fileName: "dictation.wav",
				responseFormat: "json",
			},
			{ apiKey: "fake", fetch: fetcher },
			ticket,
		).then(
			result => ({ text: result.text }),
			error => ({ error: String(error) }),
		);
		expect({ seen, outcome }).toEqual(
			cooling
				? { seen: [], outcome: { error: expect.stringContaining(reason) } }
				: { seen: [url], outcome: { text: "spoken words" } },
		);
	} finally {
		drop();
	}
});

// `fetch` sends a lowercase `post` as a POST, so the send point reads the model's guards for it as for `POST`: a
// cooling model holds both with nothing sent. The upper-case case is the control.
it.each(["POST", "post"])("a %s to a cooling model is held at the wire", async method => {
	const seen: string[] = [];
	const fetcher = async (input: string | URL | Request) => {
		seen.push(input instanceof Request ? input.url : String(input));
		return Response.json({ text: "spoken words" });
	};
	const drop = addModelCallGuard({ refuse: requested => (requested.id === model.id ? reason : undefined) });
	try {
		const send = ticketedFetch(ticket, fetcher, model);
		const outcome = await send(url, { method }).then(
			() => "sent",
			error => String(error),
		);
		expect({ seen, held: outcome.includes(reason) }).toEqual({ seen: [], held: true });
	} finally {
		drop();
	}
});

// The method is read in the step that sends, from the request as it goes out: a request that waits out `/pause` as a
// GET and leaves as a POST is judged as a POST, so a cooling model holds it with nothing sent. The control stays a
// GET, reads no guard, and is sent.
it.each([false, true])(
	"a request that becomes a POST while it waits out /pause is judged as a POST (%p)",
	async becomesPost => {
		const seen: string[] = [];
		const fetcher = async (input: string | URL | Request) => {
			seen.push(input instanceof Request ? input.url : String(input));
			return Response.json({ text: "spoken words" });
		};
		const drop = addModelCallGuard({ refuse: requested => (requested.id === model.id ? reason : undefined) });
		const init: RequestInit = { method: "GET" };
		agentPauseGate.pause();
		try {
			const pending = ticketedFetch(
				ticket,
				fetcher,
				model,
			)(url, init).then(
				() => "sent",
				error => String(error),
			);
			if (becomesPost) init.method = "POST";
			agentPauseGate.resume();
			const outcome = await pending;
			expect({ seen, held: outcome.includes(reason) }).toEqual(
				becomesPost ? { seen: [], held: true } : { seen: [url], held: false },
			);
		} finally {
			agentPauseGate.resume();
			drop();
		}
	},
);
