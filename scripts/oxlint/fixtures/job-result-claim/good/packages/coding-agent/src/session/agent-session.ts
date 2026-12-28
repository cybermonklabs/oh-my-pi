// The yield queue's injection takes the result's claim as it builds the message, and reads only its payload.
export function injected(manager: Manager, entry: AsyncResultEntry, instanceId: string): AsyncResultEntry[] {
	const claim = manager.claimResult(
		{ id: entry.jobId, registration: entry.registration },
		{ route: "delivery", instanceId },
	);
	if (!claim.won) return [];
	return [claim.payload.structured ? { ...entry, structured: claim.payload.structured } : entry];
}
