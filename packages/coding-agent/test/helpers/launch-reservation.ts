/**
 * Reads of the launch reservations an agent registry grants (`AgentRegistryApi.reserveLaunch`): a launch keeps its
 * token to itself, so a test reads the token the registry handed out and asks the registry whether it still holds.
 */
import { vi } from "bun:test";
import type { AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

/**
 * Records every new reservation `registry` grants from now on, also to a launch on a worker (main's registry serves
 * its reserve), and returns a reader of the token of the first one granted for an id.
 */
export function recordReservations(registry: AgentRegistryApi): (id: string) => string | undefined {
	const reserveLaunch = registry.reserveLaunch.bind(registry);
	const granted: Array<{ id: string; token: string }> = [];
	vi.spyOn(registry, "reserveLaunch").mockImplementation((id, token) => {
		const reserved = reserveLaunch(id, token);
		if (token === undefined && reserved !== undefined) granted.push({ id, token: reserved });
		return reserved;
	});
	return id => granted.find(grant => grant.id === id)?.token;
}

/** Whether `token` still holds the launch reservation of `id` in `registry`. */
export function holdsReservation(registry: AgentRegistryApi, id: string, token: string | undefined): boolean {
	return token !== undefined && registry.reserveLaunch(id, token) === token;
}
