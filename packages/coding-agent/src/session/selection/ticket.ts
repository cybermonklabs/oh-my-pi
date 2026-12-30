/**
 * A decided choice's basis (INFRA-3570 design section 1): the selection generation a choice was decided at, minted
 * only by its commit point ({@link mintTicket}, called by `SessionCommitPoint.ticket()`). The commit compares it with
 * the generation it commits at ({@link ticketMatches}); an object shaped like a ticket that was not minted here never
 * matches.
 */
import type { Ticket } from "./types";

/** Every ticket this module minted: the brand a cast cannot forge. */
const minted = new WeakSet<object>();

/** A ticket for `point` at `generation`. Only `SessionCommitPoint.ticket()` calls it. */
export function mintTicket(point: object, generation: number): Ticket {
	const ticket = Object.freeze({ point, generation });
	minted.add(ticket);
	return ticket as unknown as Ticket;
}

/** Whether `ticket` was minted here for `point` at `generation`: a decided choice is still current. */
export function ticketMatches(ticket: Ticket, point: object, generation: number): boolean {
	return minted.has(ticket) && ticket.point === point && ticket.generation === generation;
}
