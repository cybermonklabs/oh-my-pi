/**
 * The row of LINUX-2309's `c-member-tests` for finding 1 of GPT-6.1 Sol's review of the member (d1e04905): a worker
 * thread's mirror that got a walk-only cooldown of a route from its owner keeps it when an older owner batch arrives
 * with an ordinary cooldown of that route that has already ended. The row joins a worker's mirror registry to the
 * file's registry (`joinWorker`), holds the owner's batches on the link, delivers the older one alone, and asserts
 * the cooldown the worker reports beside the owner's.
 */
import { describe, expect, it } from "bun:test";
import { clockAt, SOL_ROUTE, useRouteRows } from "./helpers/model-route-rows";
import { joinWorker } from "./helpers/model-route-rows-thread";

const rows = useRouteRows({ name: "model-route-rows-round10-cooldowns" });

const SECOND_MS = 1_000;

describe("c-member-tests rows: review round 10 of the member (d1e04905), cooldowns", () => {
	it("round 10, Sol finding 1 (an ended cooldown in an older owner batch): a worker that got Sol's walk-only cooldown until T+302s from its owner at T+2s, then receives the owner's older batch holding an ordinary Sol cooldown that ended at T+1s, still reports T+302s walk-only, as the owner does", async () => {
		const t = Date.now();
		clockAt(t);
		const thread = joinWorker(rows, rows.registry);
		rows.registry.suppressSelector(SOL_ROUTE, t + SECOND_MS, "error: upstream reset");
		await Promise.resolve();
		// The owner's batches so far, the ordinary cooldown's the last of them, stay on the link.
		const older = thread.toWorker.length;

		clockAt(t + 2 * SECOND_MS);
		thread.worker.suppressSelector(SOL_ROUTE, t + 302 * SECOND_MS, "usage", true);
		await Promise.resolve();
		thread.deliverToWorker(older);

		const walkOnly = { untilMs: t + 302 * SECOND_MS, cause: "usage", walkOnly: true as const };
		expect({
			worker: thread.worker.selectorSuppression(SOL_ROUTE),
			owner: rows.registry.selectorSuppression(SOL_ROUTE),
		}).toEqual({ worker: walkOnly, owner: walkOnly });
	});
});
