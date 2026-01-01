import { ircBusReads } from "../irc/bus";

export { ircBusReads } from "../irc/bus";

// The bus read through its view elsewhere: no sender.
export function peerCount(): number {
	return ircBusReads().peers().length;
}
