/**
 * Instruments for where a database client's text travels: the error a SQL store keeps the client's own error
 * under (`SqlDriverError.driverError`, which no printer reads), and every log line and console warning or
 * error a row makes, as one text a planted string can be looked for in.
 */

import { vi } from "bun:test";
import { SqlDriverError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, toError } from "@oh-my-pi/pi-utils";

/**
 * The first error in `error`'s cause chain that holds a client's error as its `driverError`; the instrument's
 * control, so it throws when there is none rather than answering nothing.
 */
export function heldDriver(error: unknown): Error & { driverError: unknown } {
	for (let at = error, depth = 0; at instanceof Error && depth < 6; at = at.cause, depth++) {
		if (Reflect.get(at, "driverError") !== undefined) return at as Error & { driverError: unknown };
	}
	throw new Error("no error in the chain holds the client's error");
}

/** The message of the client's own error that `error` keeps under it (see {@link heldDriver}). */
export function heldDriverText(error: unknown): string {
	return toError(heldDriver(error).driverError).message;
}

/**
 * The client's own error that `held` keeps, where `held` must itself be a held client error (`SqlDriverError`):
 * what a row that once compared the store's error with the client's rejection compares now.
 */
export function heldClientError(held: unknown): unknown {
	if (!(held instanceof SqlDriverError)) throw new Error(`not a held client error: ${toError(held).name}`);
	return held.driverError;
}

/** Every logger call and console warning or error from here on, as one text a planted string can be looked for in. */
export function loggedText(): () => string {
	const spies = [
		vi.spyOn(logger, "error"),
		vi.spyOn(logger, "warn"),
		vi.spyOn(logger, "info"),
		vi.spyOn(logger, "debug"),
		vi.spyOn(console, "warn"),
		vi.spyOn(console, "error"),
	];
	return () => spies.map(spy => Bun.inspect(spy.mock.calls, { depth: 8 })).join("\n");
}
