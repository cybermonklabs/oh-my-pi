export function sendOwnerReport(bus: Bus, to: string, body: string): void {
	bus.send({ to, body, wakeRelay: true });
}
