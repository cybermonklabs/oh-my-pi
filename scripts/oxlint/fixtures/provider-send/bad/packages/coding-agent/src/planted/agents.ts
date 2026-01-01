import type { Context, Model } from "@oh-my-pi/pi-ai";
import { Agent, instrumentedCompleteSimple } from "@oh-my-pi/pi-agent-core";
import { compact } from "@oh-my-pi/pi-agent-core/compaction";

export function plant(model: Model, context: Context, options: object, completeImpl: unknown, signal: AbortSignal) {
	const agents = [
		new Agent({ initialState: { model } }),
		new Agent(),
		new Agent(options),
		new Agent({ ...options }),
		new Agent({ streamFn: undefined }),
	];
	const Ctor = Agent;
	const reply = instrumentedCompleteSimple(model, context, {}, { oneshotKind: "planted" });
	const compacted = compact(context, model, "key", undefined, signal, { completeImpl });
	return [agents, Ctor, reply, compacted];
}

export class PlantedAgent extends Agent {}
