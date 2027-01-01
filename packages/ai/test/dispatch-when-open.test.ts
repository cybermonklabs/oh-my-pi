import { describe, expect, it } from "bun:test";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";

/** Deep enough to reach past every microtask between a hold's answer and the send. */
const MAX_DEPTH = 24;

function afterMicrotasks(depth: number, fn: () => void): void {
	queueMicrotask(() => (depth <= 1 ? fn() : afterMicrotasks(depth - 1, fn)));
}

describe("dispatchWhenOpen", () => {
	it("sends in the same step when there is no hold, or an open one", () => {
		let sent = 0;
		void dispatchWhenOpen(undefined, undefined, () => sent++);
		void dispatchWhenOpen(
			() => {},
			undefined,
			() => sent++,
		);
		expect(sent).toBe(2);
	});

	// Each depth closes the gate one microtask further past its opening.
	it("never sends while a gate that closed again after its answer is closed", async () => {
		const sentWhileClosed: number[] = [];
		for (let depth = 1; depth <= MAX_DEPTH; depth++) {
			let closed: PromiseWithResolvers<void> | undefined = Promise.withResolvers<void>();
			const open = () => {
				closed?.resolve();
				closed = undefined;
			};
			const pending = dispatchWhenOpen(
				() => closed?.promise,
				undefined,
				() => {
					if (closed) sentWhileClosed.push(depth);
				},
			);
			open();
			afterMicrotasks(depth, () => {
				closed = Promise.withResolvers<void>();
			});
			await new Promise<void>(resolve => setImmediate(resolve));
			open();
			await pending;
		}
		expect(sentWhileClosed).toEqual([]);
	});

	it("sends although a hook answers with a new promise each time it is asked", async () => {
		expect(
			await dispatchWhenOpen(
				async () => {
					await Promise.resolve();
				},
				undefined,
				() => "sent",
			),
		).toBe("sent");
	});

	it("ends the wait with the request's own abort, or with the hold's refusal, and sends nothing", async () => {
		let sent = 0;
		const request = new AbortController();
		const aborted = new Error("cancelled");
		const waiting = dispatchWhenOpen(
			() => Promise.withResolvers<void>().promise,
			request.signal,
			() => sent++,
		);
		request.abort(aborted);
		await expect(waiting).rejects.toBe(aborted);
		const refusal = new Error("owner closed");
		await expect(
			dispatchWhenOpen(
				() => Promise.reject(refusal),
				undefined,
				() => sent++,
			),
		).rejects.toBe(refusal);
		expect(sent).toBe(0);
	});
});
