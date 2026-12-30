// A send module of pi-agent-core (SEND_MODULES): the loop's default stream function.
import { streamSimple } from "@oh-my-pi/pi-ai";

export function agentLoop(): unknown {
	return streamSimple;
}
