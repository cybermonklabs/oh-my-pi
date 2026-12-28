// The wake monitor: two task jobs, neither bound by the owner rule, settled outside the owner's report; a send to the
// bus reached another way; and relay calls that do not name the owner exactly where its report takes its own route.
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
		await relayToWakers({ id, sources: session.sources, ownerReportedId: undefined });
		await relayToWakers({ id, sources: session.sources, ownerReportedId: wakeJob ? ownerId : undefined });
		await relayToWakers({ id, sources: session.sources, ownerReportedId: ownerDue || error ? ownerId : undefined });
		await relayToWakers(session.relayArgs);
	});
}

export async function relayWakeTurnOutput(args: RelayArgs, bus: Bus): Promise<void> {
	for (const source of args.sources) {
		await bus.send({ from: args.id, to: source.from, wakeRelay: true });
		if (source.from === args.ownerReportedId) continue;
	}
	await bus.send({ from: args.id, to: args.ownerReportedId, wakeRelay: true });
}

// A relay that skips the owner its caller names, exported, called outside the monitor, and held as a value.
export async function relayToWakers(args: RelayArgs): Promise<void> {
	for (const source of args.sources) {
		if (source.from === args.ownerReportedId) continue;
		await IrcBus.global().send({ from: args.id, to: source.from, wakeRelay: true });
	}
}

export async function relayLater(args: RelayArgs): Promise<void> {
	await relayToWakers({ ...args, ownerReportedId: args.ownerReportedId });
}

export const relays = [relayToWakers];
