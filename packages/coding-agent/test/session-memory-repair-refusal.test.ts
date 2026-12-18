/**
 * A memory repair that refuses its request (a per-turn override the repair cannot rebase onto the new base) records
 * that refusal with the request's record before it throws it. Whatever comes after, the request ends on the recorded
 * value: a cancellation that lands once the refusal is recorded does not replace it. A cancellation that comes first
 * is a cancellation, and nothing is recorded.
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MemoryPublicationError, refuseMemoryRequest } from "@oh-my-pi/pi-coding-agent/memory-backend/publication";
import { SessionMemory, type SessionMemoryHost } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { refusalDisplayRows } from "../../agent/test/helpers";

/** A session memory whose published memory is stale, so each request asks `repair` to republish it. */
function staleMemory(repair: (onRefusal: (error: unknown) => void) => Promise<void>): SessionMemory {
	const owner = { sessionManager: {} };
	const host = {
		settings: Settings.isolated({}),
		isDisposed: () => false,
		memoryBackendSession: () => owner,
		requestMemoryPublication: () => undefined,
		repairMemoryPublication: repair,
	} as unknown as SessionMemoryHost;
	return new SessionMemory(host, { memoryEnabled: false });
}

describe("memory repair refusing its request", () => {
	// Failure mode: the repair records its refusal and the request is cancelled right after, before the admission reads
	// the repair's failure: the admission reads the cancellation first and ends with the abort reason, so the
	// request's owner gets the cancellation instead of the refusal that came first.
	it("ends the request on a refusal recorded before the request was cancelled", async () => {
		const controller = new AbortController();
		const told: unknown[] = [];
		const recorded = Promise.withResolvers<void>();
		const settle = Promise.withResolvers<void>();
		let refusal: unknown;
		const memory = staleMemory(async onRefusal => {
			refusal = refuseMemoryRequest(onRefusal);
			recorded.resolve();
			await settle.promise;
			throw refusal;
		});

		const pending = memory
			.ensurePublishedMemory(controller.signal, error => told.push(error))
			.then(
				() => "admitted",
				(error: unknown) => error,
			);
		await recorded.promise;
		controller.abort(new Error("request cancelled"));
		settle.resolve();
		const outcome = await pending;

		expect(told).toEqual([refusal]);
		expect(outcome).toBe(refusal);
	});

	// Cancellation twin (control): the request is cancelled first and the repair refuses afterwards. That is a
	// cancellation: nothing is recorded, and the admission ends with the abort reason.
	it("keeps a request cancelled before its repair refused a cancellation", async () => {
		const controller = new AbortController();
		const cancelled = new Error("request cancelled");
		const told: unknown[] = [];
		const entered = Promise.withResolvers<void>();
		const rejectRepair = Promise.withResolvers<void>();
		const memory = staleMemory(async onRefusal => {
			entered.resolve();
			await rejectRepair.promise;
			throw refuseMemoryRequest(onRefusal);
		});

		const pending = memory
			.ensurePublishedMemory(controller.signal, error => told.push(error))
			.then(
				() => "admitted",
				(error: unknown) => error,
			);
		await entered.promise;
		controller.abort(cancelled);
		rejectRepair.resolve();
		const outcome = await pending;

		expect(told).toEqual([]);
		expect(outcome).toBe(cancelled);
	});

	it.each(refusalDisplayRows())(
		"records and ends on a refusal when the repair fails with %s",
		async (_label, failure) => {
			const told: unknown[] = [];
			const memory = staleMemory(async () => {
				throw failure;
			});

			const outcome = await memory
				.ensurePublishedMemory(undefined, error => told.push(error))
				.then(
					() => "admitted",
					(error: unknown) => error,
				);

			expect(told).toEqual([expect.any(MemoryPublicationError)]);
			expect(outcome).toBe(told[0]);
		},
	);
});
