// What a late answer does to the request count of "exhausts the provider retry budget on repeated empty SSE stalls".
// Copied to packages/ai/test by run.py. The product is unchanged; the clock is real; the limit is 100 ms, so that
// the machine's own delays do not decide a round.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import {
	captureFetch,
	createCodexTestContext,
	createSseTestModel,
	createStalledErrorResponse,
	installCodexTestHooks,
	runCodex,
} from "./helpers/tai5";

const LIMIT = 100;
const ROUNDS = Number(process.env.ROUNDS ?? "50");
const SITE = process.env.SITE ?? "headers";

interface Round {
	requests: number;
	late: number;
	stop: string;
	error: string | undefined;
	encodings: Array<string | null>;
	bodyBytes: number[];
}

/** One turn whose streams all stay empty; the requests in `lateAt` take `delay` ms longer before their headers. */
async function round(lateAt: (index: number) => boolean, delay: number, site: string): Promise<Round> {
	vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	let compressions = 0;
	if (site === "compression") {
		const compress = Bun.zstdCompress.bind(Bun);
		vi.spyOn(Bun, "zstdCompress").mockImplementation((async (data: string, options: { level: number }) => {
			if (lateAt(compressions++)) await Bun.sleep(delay);
			return compress(data, options);
		}) as never);
	}
	let late = 0;
	const fetchMock = captureFetch(async (request, index) => {
		if (site === "headers" && lateAt(index)) await Bun.sleep(delay);
		if (request.signal?.aborted) {
			late++;
			throw request.signal.reason;
		}
		return createStalledErrorResponse(200, request.signal);
	});
	const result = await runCodex(createSseTestModel(), createCodexTestContext(), {
		fetch: fetchMock,
		streamFirstEventTimeoutMs: LIMIT,
	});
	vi.restoreAllMocks();
	if (site === "compression") expect(compressions).toBe(fetchMock.requests.length);
	return {
		requests: fetchMock.requests.length,
		late,
		stop: result.stopReason,
		error: result.errorMessage,
		encodings: fetchMock.requests.map(request => request.headers.get("content-encoding")),
		bodyBytes: fetchMock.requests.map(request => JSON.stringify(request.body).length),
	};
}

function tally(rounds: Round[]): string {
	const counts: Record<string, number> = {};
	for (const { requests, late, stop } of rounds) {
		const key = `${requests} requests, ${late} late, ${stop}`;
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return JSON.stringify(counts);
}

describe(`cause (${SITE})`, () => {
	installCodexTestHooks();
	afterEach(() => vi.restoreAllMocks());

	it("measures the request of the stall test", async () => {
		const { encodings, bodyBytes, error } = await round(() => false, 0, "none");
		console.log(`MEASURE encoding=${JSON.stringify(encodings)} body=${JSON.stringify(bodyBytes)} error=${error}`);
		expect(encodings).toHaveLength(6);
	});

	it(`control: a delay below the limit changes nothing (${SITE})`, async () => {
		const rounds: Round[] = [];
		for (let i = 0; i < ROUNDS; i++) rounds.push(await round(() => true, LIMIT / 5, SITE));
		console.log(`TALLY ${SITE} every request ${LIMIT / 5} ms late: ${tally(rounds)}`);
		expect(rounds.every(r => r.requests === 6 && r.late === 0)).toBe(true);
	}, 600_000);

	it.each([0, 1, 2, 3, 4, 5])(`request %d over the limit gives a 7th request every time (${SITE})`, async index => {
		const rounds: Round[] = [];
		for (let i = 0; i < ROUNDS; i++) rounds.push(await round(at => at === index, LIMIT * 2, SITE));
		console.log(`TALLY ${SITE} request ${index} is ${LIMIT * 2} ms late: ${tally(rounds)}`);
		expect(rounds.every(r => r.requests === 7 && r.late === 1 && r.stop === "error")).toBe(true);
	}, 600_000);

	it("shows how the two budgets add up", async () => {
		const two = await round(at => at === 0 || at === 3, LIMIT * 2, SITE);
		const every = await round(() => true, LIMIT * 2, SITE);
		const most = await round(at => at % 6 !== 5, LIMIT * 2, SITE);
		for (const [name, r] of Object.entries({ "two late": two, "every one late": every, "5 of 6 late": most })) {
			console.log(`BUDGET ${SITE} ${name}: ${r.requests} requests, ${r.late} late, ${r.stop}: ${r.error}`);
		}
		expect(two.requests).toBe(8);
	}, 600_000);
});
