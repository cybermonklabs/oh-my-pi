/**
 * Keeps the attached tabs whose `probe` succeeds: a command reaches only this extension's own attachment.
 * The browser process answers the probe, so a blocked or crashed page doesn't delay it.
 */
export async function ownedDebuggerTabs(
	targets: ReadonlyArray<{ attached: boolean; tabId?: number }>,
	probe: (tabId: number) => Promise<unknown>,
): Promise<number[]> {
	const owned = await Promise.all(
		targets.map(async target => {
			if (!target.attached || target.tabId === undefined) return undefined;
			return (await ownsDebugger(target.tabId, probe)) ? target.tabId : undefined;
		}),
	);
	return owned.filter((tabId): tabId is number => tabId !== undefined);
}

/** Whether `probe` reaches this extension's own attachment to `tabId`. */
export async function ownsDebugger(tabId: number, probe: (tabId: number) => Promise<unknown>): Promise<boolean> {
	try {
		await probe(tabId);
		return true;
	} catch {
		return false;
	}
}
