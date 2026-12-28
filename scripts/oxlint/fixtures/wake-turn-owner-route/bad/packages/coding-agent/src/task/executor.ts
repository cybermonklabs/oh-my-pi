import { IrcBus, type IrcBusApi, ircBusReads, wakeRelaySender } from "../irc/bus";
import { wakeRelaySender as relaySender } from "../irc/bus";
import { createAgentHubRuntime } from "../irc/hub";

export * from "../irc/bus";

// The wake monitor: two task jobs, neither bound by the owner rule, settled outside the owner's report; sends to the
// bus reached other ways; and relay calls that do not name the owner exactly where its report takes its own route.
export function attachIrcWakeTurnMonitor(session: Session, id: string, ownerId: string): void {
	let wakeJob: { outcome: PromiseWithResolvers<string> } | undefined;
	const registerWakeJob = (): void => {
		const binding = session.lastBinding();
		const outcome = Promise.withResolvers<string>();
		session.jobs.register("task", id, () => outcome.promise, { ownerInstanceId: binding.ownerInstanceId });
		session.jobs.register("task", id, () => outcome.promise, { ownerId });
		wakeJob = { outcome };
	};
	session.onTurnEnd(async (ownerDue: boolean, error?: Error) => {
		registerWakeJob();
		wakeJob?.outcome.resolve("report");
		if (error) wakeJob!.outcome.reject(error);
		finish(wakeJob!.outcome);
		if (ownerDue) await sendUnconfirmedOwnerReport(id, ownerId, "report");
		void IrcBus.global().send({ from: id, to: ownerId, body: "report" });
		void createAgentHubRuntime().irc.send({ from: id, to: ownerId, body: "report" });
		await relayToWakers({ id, sources: session.sources, ownerReportedId: undefined });
		await relayToWakers({ id, sources: session.sources, ownerReportedId: wakeJob ? ownerId : undefined });
		await relayToWakers({ id, sources: session.sources, ownerReportedId: ownerDue || error ? ownerId : undefined });
		await relayToWakers(session.relayArgs);
	});
}

// Sends through the one sender before the loop's owner skip, and outside any loop.
export async function relayWakeTurnOutput(args: RelayArgs): Promise<void> {
	const sendToWaker = wakeRelaySender();
	for (const source of args.sources) {
		await sendToWaker({ from: args.id, to: source.from, wakeRelay: true });
		if (source.from === args.ownerReportedId) continue;
	}
	await sendToWaker({ from: args.id, to: args.ownerReportedId, wakeRelay: true });
}

// A relay that skips the owner its caller names, exported, called outside the monitor, and held as a value; it takes
// a second sender.
export async function relayToWakers(args: RelayArgs): Promise<void> {
	const sendToWaker = wakeRelaySender();
	for (const source of args.sources) {
		if (source.from === args.ownerReportedId) continue;
		await sendToWaker({ from: args.id, to: source.from, wakeRelay: true });
	}
}

export async function relayLater(args: RelayArgs): Promise<void> {
	await relayToWakers({ ...args, ownerReportedId: args.ownerReportedId });
}

export const relays = [relayToWakers];

// The bus's `send` taken off the view, the full bus's type, a sender under another name, and a sender handed on.
export function holdSenders(api: IrcBusApi | undefined): unknown[] {
	const { send } = ircBusReads() as never;
	const other = relaySender();
	const sendToWaker = wakeRelaySender();
	return [send, api, other, sendToWaker];
}
