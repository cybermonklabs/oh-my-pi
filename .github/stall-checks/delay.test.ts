// How long a request of the stall test takes from the start of its compression to the fetch, on this machine.
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	captureFetch,
	createCodexTestContext,
	createSseTestModel,
	installCodexTestHooks,
	runCodex,
} from "./helpers/tai5";

describe("delay", () => {
	installCodexTestHooks();
	afterEach(() => vi.restoreAllMocks());
	it("measures the time before the fetch", async () => {
		const compress = Bun.zstdCompress.bind(Bun);
		let started = 0;
		vi.spyOn(Bun, "zstdCompress").mockImplementation(((data: string, options: { level: number }) => {
			started = performance.now();
			return compress(data, options);
		}) as never);
		const times: number[] = [];
		const fetchMock = captureFetch();
		const timed = (async (input: string, init?: RequestInit) => {
			times.push(performance.now() - started);
			return fetchMock(input, init);
		}) as typeof fetchMock;
		for (let i = 0; i < 2000; i++) {
			await runCodex(createSseTestModel(), createCodexTestContext(), { fetch: timed });
		}
		times.sort((a, b) => a - b);
		const at = (q: number) => times[Math.floor((times.length - 1) * q)]!.toFixed(2);
		const over = times.filter(ms => ms > 10).length;
		console.log(`DELAY n=${times.length} median=${at(0.5)} p99=${at(0.99)} max=${at(1)} ms; over 10 ms: ${over}`);
		expect(times).toHaveLength(2000);
		expect(started).toBeGreaterThan(0);
	}, 600_000);
});
