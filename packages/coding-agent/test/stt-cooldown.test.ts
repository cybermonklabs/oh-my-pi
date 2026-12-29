import { expect, it } from "bun:test";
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
