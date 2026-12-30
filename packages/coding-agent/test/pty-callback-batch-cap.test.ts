import { expect, test } from "bun:test";
import { PtySession } from "@oh-my-pi/pi-natives";

/**
 * Runs a child on the native PTY that writes `count` bytes that are not UTF-8 (each decodes to the 3 bytes of
 * U+FFFD), and returns the UTF-8 size of each `onChunk` callback. The first callback waits 250 ms so output queues
 * behind it and the next callbacks are coalesced batches.
 */
async function callbackSizes(count: number): Promise<number[]> {
	const sizes: number[] = [];
	const script = `
		const f = require("node:fs");
		const bytes = Buffer.alloc(${count}, 255);
		for (let sent = 0; sent < bytes.length; ) sent += f.writeSync(1, bytes, sent, bytes.length - sent);
	`;
	const result = await new PtySession().startArgv(
		{ application: process.execPath, args: ["-e", script], cwd: process.cwd(), timeoutMs: 8000, cols: 80, rows: 24 },
		(error, text) => {
			if (error) throw error;
			sizes.push(Buffer.byteLength(text, "utf8"));
			if (sizes.length === 1) Bun.sleepSync(250);
		},
	);
	expect(result).toMatchObject({ exitCode: 0, cancelled: false, timedOut: false });
	expect(result.outputDropped).toBeUndefined();
	// Every byte arrived (the PTY may add a few bytes of its own, as one run's 2 extra bytes showed).
	expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThanOrEqual(count * 3);
	return sizes;
}

// The control: a small output arrives in one callback.
test("a small PTY output arrives in one callback", async () => {
	expect(await callbackSizes(256)).toEqual([768]);
});

// Failure mode: a batch took whole chunks while it was under the cap, so one callback carried more than 64 KiB.
test("no PTY callback carries more than 64 KiB of text", async () => {
	const sizes = await callbackSizes(512 * 1024);
	expect(sizes.length).toBeGreaterThan(1);
	const largest = Math.max(...sizes);
	expect(largest, `the largest callback carried ${largest} bytes`).toBeLessThanOrEqual(64 * 1024);
});
