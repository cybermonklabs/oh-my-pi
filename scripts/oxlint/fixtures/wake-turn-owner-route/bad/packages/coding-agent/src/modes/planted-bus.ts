import { ircBusReads, wakeRelaySender } from "../irc/bus";

export * from "../irc/bus";

// The relay's sender outside task/executor.ts: imported, read as a property, and read by a literal key.
export function sendersElsewhere(bus: typeof import("../irc/bus")): unknown[] {
	return [ircBusReads(), wakeRelaySender, bus.wakeRelaySender, bus["wakeRelaySender"]];
}
