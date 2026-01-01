import type { Context, Model } from "@oh-my-pi/pi-ai";
import { Agent, instrumentedCompleteSimple } from "@oh-my-pi/pi-agent-core";
import { compact } from "@oh-my-pi/pi-agent-core/compaction";
import { type SendTicket, sendHold, ticketedCompleteImpl, ticketedStreamFn } from "./session/provider-send";

export function build(model: Model, context: Context, ticket: SendTicket, signal: AbortSignal) {
	const options = { initialState: { model }, streamFn: ticketedStreamFn(ticket) };
	const agent = new Agent(options);
	const other = new Agent({ ...options, streamFn: ticketedStreamFn(ticket) });
	const run = Agent.executingRunOrdinal(agent);
	const typed: Agent | undefined = other instanceof Agent ? other : undefined;
	const reply = instrumentedCompleteSimple(model, context, {}, { completeImpl: ticketedCompleteImpl(ticket) });
	const compacted = compact(context, model, "key", undefined, signal, {
		completeImpl: ticketedCompleteImpl(ticket),
		beforeDispatch: sendHold(ticket),
	});
	return [run, typed, reply, compacted];
}
