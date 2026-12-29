// A send module of pi-agent-core (SEND_MODULES): the oneshot's default completion.
import { completeSimple } from "@oh-my-pi/pi-ai";

export function instrumentedCompleteSimple(..._args: unknown[]): unknown {
	return completeSimple;
}
