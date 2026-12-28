export function plantedRelay(bus: Bus, to: string, quiet: boolean): void {
	bus.send({ to, wakeRelay: true });
	const options = { to, wakeRelay: true as const };
	bus.send(options);
	bus.send({ to, ...(quiet ? { wakeRelay: true } : {}) });
}
