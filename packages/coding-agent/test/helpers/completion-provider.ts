import { vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { holdBeforeDispatch } from "@oh-my-pi/pi-ai/utils/dispatch-hold";

/**
 * `completeSimple` as a provider runs it: the request's hold at its send, told to the request's record of its
 * refusals, then `answer`'s reply for the model. `sent` names each model a request reached.
 */
export function provider(answer: (model: Model<Api>) => AssistantMessage | Error): string[] {
	const sent: string[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
		await holdBeforeDispatch(options?.beforeDispatch, options?.signal, options?.onDispatchRefusal);
		sent.push(model.id);
		const answered = answer(model);
		if (answered instanceof Error) throw answered;
		return answered;
	});
	return sent;
}
