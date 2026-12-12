/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A terminal disconnect hands the terminal back through the capped exit flush: its batch retires
 * even while a resize holds inline frames back, and nothing more reaches the gone terminal.
 */
import { expect, it } from "bun:test";
import { settle } from "@oh-my-pi/pi-tui";
import type { MemoryStdin } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { memoryHost } from "../helpers/ttui1";

it("retires a disconnect's exit batch during a resize without writing to the terminal", async () => {
	await using s = await memoryHost(() => ({
		main: Array.from({ length: 30 }, (_, i) => <rows lines={[`row-${i}`]} />),
	}));
	for (const node of s.surface.main()) settle(node);
	const written: string[] = [];
	s.host.onFrame(frame => {
		for (const row of frame.history) if (row.startsWith("row-")) written.push(row.trimEnd());
	});
	// The resize burst is still unsettled when the terminal goes away.
	s.term.resize(30, 6);
	expect(s.host.driver.columns).toBe(30);
	const bytes = s.term.bytes();
	(s.term.options.stdin as MemoryStdin).emit("end");

	expect(written).toEqual(Array.from({ length: 30 }, (_, i) => `row-${i}`));
	expect(s.surface.main().every(node => s.host.retired(node))).toBe(true);
	expect(s.term.bytes()).toBe(bytes);
	await s.host.stop();
	expect(s.term.bytes()).toBe(bytes);
});
