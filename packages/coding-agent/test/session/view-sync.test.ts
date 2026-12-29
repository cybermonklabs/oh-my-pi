/**
 * The derived view belongs to a generation (INFRA-3570 design section 4, plan section 6 row 19). A rebuild writes
 * only while its generation is current, a rebuild that failed leaves the view stale until a main request repairs it
 * or is refused with the failure, and a request made inside a tool-registry mutation waits for neither.
 */
import { describe, expect, it } from "bun:test";
import { ViewSync } from "@oh-my-pi/pi-coding-agent/session/selection/view-sync";

/** Lets every queued microtask and callback run. The view's own work uses no timer, so this settles all of it. */
function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** What `work` settled to by the time the queue drains, or `"pending"` while it waits for something. */
async function outcomeNow(work: Promise<string>): Promise<string> {
	let outcome = "pending";
	void work.then(value => {
		outcome = value;
	});
	await settle();
	return outcome;
}

describe("ViewSync", () => {
	it("a failed view rebuild blocks the next main request until it is repaired, or refuses it with the error", async () => {
		const rebuilt: number[] = [];
		let fails = true;
		const held = Promise.withResolvers<void>();
		let gate: Promise<void> | undefined = held.promise;
		const view = new ViewSync(async generation => {
			rebuilt.push(generation);
			if (gate) {
				const waiting = gate;
				gate = undefined;
				await waiting;
			}
			if (fails) throw new Error(`rebuild ${generation} failed`);
		});

		view.begin(7);
		const request = view.repairBeforeSend().then(
			() => "sent",
			(error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
		);
		// The rebuild for generation 7 has not settled: the request waits for it.
		expect(await outcomeNow(request)).toBe("pending");
		expect(rebuilt).toEqual([7]);

		// It failed. The request repairs the view once, and is refused with the second failure.
		held.resolve();
		expect(await request).toBe("refused: rebuild 7 failed");
		expect(rebuilt).toEqual([7, 7]);
		expect(view.stale?.generation).toBe(7);

		// A repair that succeeds leaves the view fresh, and the request after it rebuilds nothing.
		fails = false;
		await view.repairBeforeSend();
		expect(rebuilt).toEqual([7, 7, 7]);
		expect(view.stale).toBeUndefined();
		await view.repairBeforeSend();
		expect(rebuilt).toEqual([7, 7, 7]);
	});

	it("a rebuild for an older generation writes nothing", async () => {
		const written: string[] = [];
		const held = Promise.withResolvers<void>();
		const view = new ViewSync(async (generation, isCurrent) => {
			if (generation === 1) await held.promise;
			if (!isCurrent()) return;
			written.push(`generation ${generation}`);
		});

		view.begin(1);
		await settle();
		// A newer commit begins while generation 1 still runs, and its rebuild settles first.
		view.begin(2);
		await view.settled();
		expect(written).toEqual(["generation 2"]);

		// Generation 1 resumes against a view that moved on: it writes nothing.
		held.resolve();
		await settle();
		expect(written).toEqual(["generation 2"]);
	});

	it("a registry mutation's request does not wait for the view", async () => {
		const rebuilt: number[] = [];
		let inMutation = true;
		const held = Promise.withResolvers<void>();
		const view = new ViewSync(
			async generation => {
				rebuilt.push(generation);
				await held.promise;
			},
			() => inMutation,
		);

		view.begin(3);
		await settle();
		expect(rebuilt).toEqual([3]);
		expect(await outcomeNow(view.settled().then(() => "returned"))).toBe("returned");
		expect(await outcomeNow(view.repairBeforeSend().then(() => "returned"))).toBe("returned");

		// The control: the same request outside the mutation waits for the rebuild in flight.
		inMutation = false;
		expect(await outcomeNow(view.settled().then(() => "returned"))).toBe("pending");
		held.resolve();
		await view.settled();
	});

	it("a tracked switch outside the commit point is the view's running work, and its failure leaves the view fresh", async () => {
		const view = new ViewSync(async () => {});
		const held = Promise.withResolvers<void>();
		const switching = view
			.track(async () => {
				await held.promise;
				throw new Error("switch failed");
			})
			.then(
				() => "switched",
				(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
			);

		const request = view.settled().then(() => "returned");
		expect(await outcomeNow(request)).toBe("pending");

		held.resolve();
		expect(await switching).toBe("failed: switch failed");
		expect(await request).toBe("returned");
		// A switch's own caller reports its failure; only a generation's rebuild marks the view stale.
		expect(view.stale).toBeUndefined();
	});
});
