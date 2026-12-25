import type { LoadEvent, ReplayEvent, ReplayFailure, ReplayReadClassification, ThrowEvent } from "./contracts";

export interface ReplayThrowLink {
	stop: number;
	operation: number;
	eventOrder: number;
	errorId: number;
	outcome: "load" | "join" | "fallback" | "full-open" | "unanswered";
	loadId?: number;
	readId?: number;
	answerOrder?: number;
}

export function operationParents(events: readonly ReplayEvent[]): ReadonlyMap<number, number> {
	const parents = new Map<number, number>();
	for (const event of events) {
		if (event.parentOperation === undefined) continue;
		const prior = parents.get(event.operation);
		if (prior !== undefined && prior !== event.parentOperation) throw new Error("operation-parent-conflict");
		parents.set(event.operation, event.parentOperation);
	}
	return parents;
}

export function isWithinOperation(operation: number, parent: number, parents: ReadonlyMap<number, number>): boolean {
	const visited = new Set<number>();
	for (let current: number | undefined = operation; current !== undefined; current = parents.get(current)) {
		if (current === parent) return true;
		if (visited.has(current)) return false;
		visited.add(current);
	}
	return false;
}

/** A distinct named reason is evidence of an independent read, even beside the same error. */
function answersThrow(thrown: ThrowEvent, event: ReplayEvent, parents: ReadonlyMap<number, number>): boolean {
	let reason: string | null | undefined;
	let causeErrorId: number | undefined;
	if (event.kind === "load" || event.kind === "storage" || event.kind === "operation") {
		reason = event.reason;
		causeErrorId = event.causeErrorId;
	} else if (event.kind === "open" && event.cause === "fence") {
		causeErrorId = event.errorId;
	} else return false;
	if (reason && reason !== thrown.reason) return false;
	if (causeErrorId !== undefined) return causeErrorId === thrown.errorId;
	return (
		reason === thrown.reason &&
		(isWithinOperation(event.operation, thrown.operation, parents) ||
			isWithinOperation(thrown.operation, event.operation, parents))
	);
}

export function attributeThrows(
	events: readonly ReplayEvent[],
	reads: readonly ReplayReadClassification[],
): { links: ReplayThrowLink[]; failures: ReplayFailure[] } {
	const ordered = [...events].sort((a, b) => a.order - b.order);
	const links: ReplayThrowLink[] = [];
	const failures: ReplayFailure[] = [];
	let parents: ReadonlyMap<number, number>;
	try {
		parents = operationParents(ordered);
	} catch {
		return { links, failures: [{ code: "operation-parent-conflict", stop: events[0]?.stop ?? -1 }] };
	}
	const errorOwners = new Map<number, ThrowEvent>();
	const completedLoad = (load: LoadEvent): LoadEvent | undefined =>
		ordered.find(
			(event): event is LoadEvent =>
				event.kind === "load" &&
				event.loadId === load.loadId &&
				event.order > load.order &&
				(event.point === "end" || event.point === "error"),
		);
	for (const thrown of ordered) {
		if (thrown.kind !== "throw") continue;
		const prior = errorOwners.get(thrown.errorId);
		if (prior && (prior.reason !== thrown.reason || prior.reducer !== thrown.reducer))
			failures.push({
				code: "throw-identity-conflict",
				stop: thrown.stop,
				way: thrown.way,
				operation: thrown.operation,
				eventOrder: thrown.order,
			});
		errorOwners.set(thrown.errorId, thrown);
		const link: ReplayThrowLink = {
			stop: thrown.stop,
			operation: thrown.operation,
			eventOrder: thrown.order,
			errorId: thrown.errorId,
			outcome: "unanswered",
		};
		for (const event of ordered) {
			if (event.order <= thrown.order || !answersThrow(thrown, event, parents)) continue;
			if (event.kind === "load" && (event.point === "begin" || event.point === "join")) {
				const begin =
					event.point === "begin"
						? event
						: ordered.find(
								(candidate): candidate is LoadEvent =>
									candidate.kind === "load" &&
									candidate.loadId === event.loadId &&
									candidate.point === "begin" &&
									candidate.order < event.order,
							);
				const end = completedLoad(event);
				if (
					!begin ||
					end?.point !== "end" ||
					ordered.some(
						candidate =>
							candidate.kind === "load" &&
							candidate.loadId === event.loadId &&
							candidate.order > begin.order &&
							candidate.order < event.order &&
							(candidate.point === "end" || candidate.point === "error"),
					)
				)
					continue;
				link.outcome = event.point === "join" ? "join" : "load";
				link.loadId = event.loadId;
				link.answerOrder = end.order;
				break;
			}
			if (event.kind === "open" && event.path === "full") {
				link.outcome = "full-open";
				link.answerOrder = event.order;
				break;
			}
			if (event.kind !== "storage" && event.kind !== "operation") continue;
			if (event.point !== "begin") continue;
			const fallback = reads.find(
				read =>
					read.whole &&
					read.allowed &&
					(event.kind === "storage"
						? read.readId === event.readId
						: isWithinOperation(read.operation, event.operation, parents)) &&
					ordered.some(
						candidate =>
							candidate.kind === "storage" &&
							candidate.point === "begin" &&
							candidate.readId === read.readId &&
							candidate.order >= event.order &&
							(candidate.reason === undefined || candidate.reason === thrown.reason) &&
							(candidate.causeErrorId === undefined || candidate.causeErrorId === thrown.errorId),
					),
			);
			if (!fallback) continue;
			const end = ordered.find(
				candidate =>
					candidate.kind === "storage" &&
					candidate.readId === fallback.readId &&
					candidate.order > event.order &&
					(candidate.point === "end" || candidate.point === "error"),
			);
			if (end?.kind !== "storage" || end.point !== "end") continue;
			link.outcome = "fallback";
			link.readId = fallback.readId;
			link.answerOrder = end.order;
			break;
		}
		links.push(link);
		// The digest names the reducer whose read threw, which a scratch-copy control's prediction checks.
		if (link.outcome === "unanswered")
			failures.push({
				code: "throw-unanswered",
				stop: thrown.stop,
				way: thrown.way,
				operation: thrown.operation,
				eventOrder: thrown.order,
				...(thrown.reducer !== undefined && {
					digest: new Bun.CryptoHasher("sha256").update(thrown.reducer).digest("hex"),
				}),
			});
		if (thrown.entryId !== undefined && thrown.entryLocation === undefined)
			failures.push({
				code: "fence-location-missing",
				stop: thrown.stop,
				way: thrown.way,
				operation: thrown.operation,
				eventOrder: thrown.order,
			});
	}
	return { links, failures };
}
