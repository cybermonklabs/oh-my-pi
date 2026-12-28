import { expect, it } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DapClient } from "@oh-my-pi/pi-coding-agent/dap/client";
import { connectPuppeteer, loadPuppeteerInWorker } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { ConnectionTransport } from "puppeteer-core";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { fakeDapProc, TEST_DAP_ADAPTER } from "../helpers/tcodingagen38";

it("reads busy after a debug request was sent and clears it when the caller aborts", async () => {
	await using kit = new LeanSessionKit("@pi-dap-pending-", { keys: ["openai"] });
	const owner = await kit.startAfterModelDiscovery();
	const requested = Promise.withResolvers<string>();
	const client = new DapClient(TEST_DAP_ADAPTER, kit.dir.path(), fakeDapProc(), {
		readable: new ReadableStream<Uint8Array>(),
		writeSink: {
			write(bytes) {
				const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
				requested.resolve(text);
				return Buffer.byteLength(text);
			},
			flush: () => 0,
		},
	});
	const abort = new AbortController();
	try {
		const pending = client.sendRequest("evaluate", { expression: "1 + 2" }, abort.signal);
		expect(await requested.promise).toContain('"command":"evaluate"');
		await nextTurn();
		const during = owner.pendingWork();
		abort.abort(new Error("Cancelled by the fixture"));
		await expect(pending).rejects.toThrow("Cancelled by the fixture");
		expect(during.turnRunning).toBe(true);
		expect(owner.pendingWork()).toEqual({ turnRunning: false, backgroundJobs: 0, earliestWakeup: null });
	} finally {
		abort.abort();
		await client.dispose();
	}
});

it("counts a Puppeteer connection from invocation through transport failure", async () => {
	await using kit = new LeanSessionKit("@pi-browser-connect-work-", { keys: ["openai"] });
	const owner = await kit.start({ hasUI: true });
	const puppeteer = await loadPuppeteerInWorker(kit.dir.path());
	await kit.disposeSessions();
	const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };
	expect(owner.pendingWork()).toEqual(idle);
	const sent = Promise.withResolvers<string>();
	const transport: ConnectionTransport = {
		send(message) {
			sent.resolve(message);
			queueMicrotask(() => transport.onclose?.());
		},
		close() {},
	};
	const pending = connectPuppeteer(puppeteer, { transport, protocolTimeout: 1_000 });
	const started = owner.pendingWork();
	await expect(pending).rejects.toThrow("Target closed");
	expect(await sent.promise).toContain("Target.getBrowserContexts");
	expect(started).toMatchObject({ turnRunning: true });
	expect(owner.pendingWork()).toEqual(idle);
}, 15_000);
