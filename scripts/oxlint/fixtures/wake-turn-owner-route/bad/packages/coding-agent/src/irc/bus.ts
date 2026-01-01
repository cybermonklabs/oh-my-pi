// The bus's own file: the one sender is declared here.
export function wakeRelaySender(): (message: unknown) => Promise<void> {
	return async () => {};
}

export function ircBusReads(): { peers(): string[] } {
	return { peers: () => [] };
}
