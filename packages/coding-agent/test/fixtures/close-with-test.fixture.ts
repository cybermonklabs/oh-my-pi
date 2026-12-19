// Run by chromium-probe.test.ts in a bun test of its own: fixture cleanup whose failures must stay with the test that
// owns the fixture. The first test times out while its body still runs; its cleanup then fails. The fifth times out
// while it awaits a launch its cleanup cancels, which rejects into the abandoned body; its cleanup still releases
// what the row handed it. The seventh times out in setup, whose handshake then fails once the cleanup stopped it.
import { expect, test } from "bun:test";
import { closeWithTest, failSetup, releaseOnce, settleUnlessClosed } from "../tools/chromium-probe";

test("times out, then its cleanup fails", async () => {
	const close = closeWithTest(async () => {
		await Bun.sleep(300);
		throw new Error("CLEANUP-A");
	}, 5_000);
	try {
		// The body outlives the test's timeout, as a stuck browser wait would.
		await Bun.sleep(1_500);
	} finally {
		await close();
	}
}, 200);

test("passes after a test whose cleanup failed late", async () => {
	// Outlasts the abandoned body above (1.5 s from its start) and its cleanup (0.3 s), so a late failure lands here.
	await Bun.sleep(2_500);
	expect(1).toBe(1);
});

test("passes, and its cleanup fails", async () => {
	const close = closeWithTest(async () => {
		throw new Error("CLEANUP-C");
	}, 5_000);
	await close();
});

test("fails, and its cleanup fails", async () => {
	const close = closeWithTest(async () => {
		throw new Error("CLEANUP-D");
	}, 5_000);
	try {
		expect(1).toBe(2);
	} finally {
		await close();
	}
});

/** What the fifth and seventh rows' cleanups did, read by the row after each (Bun runs a cleanup before the next row). */
const cancelledRow = { released: 0, cleanedUp: false };
const setupRow = { cleanedUp: false };

test("times out while it awaits a launch its cleanup cancels", async () => {
	const closing = new AbortController();
	// A row-owned release (a named tab, a relay handle) the row's finally would run, handed to the cleanup too.
	const release = releaseOnce(async () => {
		cancelledRow.released++;
	});
	// The launch rejects once the fixture closes, as a relay launch does when the cleanup aborts it.
	const launching = new Promise<never>((_, reject) => {
		closing.signal.addEventListener("abort", () => reject(new Error("CANCELLED-LAUNCH: the fixture closed")), {
			once: true,
		});
	});
	closeWithTest(async () => {
		await release();
		closing.abort();
		await launching.catch(() => undefined);
		cancelledRow.cleanedUp = true;
	}, 5_000);
	try {
		await settleUnlessClosed(launching, closing.signal);
	} finally {
		await release();
	}
}, 200);

test("passes after a test whose cancelled launch rejected", () => {
	// The row above ended at its timeout; its cleanup ran before this row and released what the row handed it. The
	// row's finally never ran, so this shows the cleanup's release, not that a release both callers run happens once.
	expect(cancelledRow).toEqual({ released: 1, cleanedUp: true });
});

test("times out in setup, whose handshake then fails", async () => {
	const closing = new AbortController();
	// The handshake fails once the cleanup has stopped the server it waits on.
	const handshake = new Promise<never>((_, reject) => {
		closing.signal.addEventListener("abort", () => reject(new Error("SETUP-FAILED: the relay server stopped")), {
			once: true,
		});
	});
	const close = closeWithTest(async () => {
		closing.abort();
		setupRow.cleanedUp = true;
	}, 5_000);
	try {
		await handshake;
	} catch (error) {
		return await failSetup(error, closing.signal, close);
	}
}, 200);

test("passes after a test whose setup failed after its timeout", () => {
	expect(setupRow).toEqual({ cleanedUp: true });
});
