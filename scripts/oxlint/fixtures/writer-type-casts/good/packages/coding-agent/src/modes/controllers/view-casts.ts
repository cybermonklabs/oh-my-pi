import type { IrcBusReads } from "../../irc/bus";
import type { WarmReviveState } from "../../task/subagent-revive";
import type { ToolSession } from "../../tools/index";
import type { SessionJournalView } from "../../session/session-manager";

interface RuntimeIdentity {
	version: string;
	branch?: string;
}

type IpcSend = (message: unknown) => boolean;

// Casts that give no writer: to a view, to the names of a carrier's keys, to a carrier's property that is no full
// one, to a type whose `branch` is a property and no method, and to a `send` held as a property of a named type.
export function viewCasts(value: unknown, live: object): unknown[] {
	return [
		value as SessionJournalView,
		value as IrcBusReads,
		Object.keys(live) as (keyof ToolSession)[],
		live as WarmReviveState["live"],
		value as RuntimeIdentity,
		value as unknown as { branch?: string },
		(process as NodeJS.Process & { send?: IpcSend }).send,
	];
}
