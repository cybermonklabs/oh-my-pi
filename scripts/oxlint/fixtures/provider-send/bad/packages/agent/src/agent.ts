// A send module of pi-agent-core (SEND_MODULES): `Agent`'s default stream function.
import { streamSimple } from "@oh-my-pi/pi-ai";

export class Agent {
	streamFn: unknown = streamSimple;
	constructor(_options?: object) {}
	static executingRunOrdinal(_agent: Agent): number {
		return 0;
	}
}
