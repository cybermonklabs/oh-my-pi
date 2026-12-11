import { afterEach, describe, expect, it, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { asGlobalFetch } from "./helpers/fetch-mock";

const client = () => new HindsightApi({ baseUrl: "http://hindsight.local" });
afterEach(() => vi.restoreAllMocks());

it.each([
	["Date", new Date(2026, 5, 12, 19, 17, 0), expect.stringMatching(/^2026-06-12T19:17:00[+-]\d{2}:\d{2}$/)],
	["string", "2026-06-12T19:17:00+08:00", "2026-06-12T19:17:00+08:00"],
] as const)("writes the expected timestamp on the retain wire for a %s", async (_case, timestamp, expected) => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({})));
	await client().retain("omp", "evening memory", { timestamp });
	expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({ items: [{ timestamp: expected }] });
});

/** One request the client made, as `fetch` received it. */
interface CapturedRequest {
	method: string;
	url: string;
	body: string;
}

function captureRequestBodies(): CapturedRequest[] {
	const requests: CapturedRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			requests.push({
				method: init?.method ?? "GET",
				url: input instanceof Request ? input.url : String(input),
				body: String(init?.body ?? ""),
			});
			return new Response("{}", { status: 200 });
		}),
	);
	return requests;
}

describe("HindsightApi request bodies for the append mode and recall references", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("retain with async, an operation id, update mode append and entities sends async and operation_id on the body, and update_mode and entities on its item", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.retain("alpha", "acme widget notes", {
			documentId: "acme-doc-1",
			async: true,
			operationId: "11111111-1111-4111-8111-111111111111",
			updateMode: "append",
			entities: [{ text: "ACME-1", type: "issue" }],
		});

		expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
			{ method: "POST", url: "http://hindsight.local/v1/default/banks/alpha/memories" },
		]);
		const body: unknown = JSON.parse(requests[0]?.body ?? "{}");
		expect(body).toMatchObject({
			async: true,
			operation_id: "11111111-1111-4111-8111-111111111111",
			items: [
				{
					content: "acme widget notes",
					document_id: "acme-doc-1",
					update_mode: "append",
					entities: [{ text: "ACME-1", type: "issue" }],
				},
			],
		});
	});

	it("retain without async, an operation id, an update mode or entities sends no async or operation_id, and no update_mode or entities on its item", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.retain("alpha", "acme widget notes", { documentId: "acme-doc-1" });

		const body: unknown = JSON.parse(requests[0]?.body ?? "{}");
		expect(body).toMatchObject({ items: [{ content: "acme widget notes", document_id: "acme-doc-1" }] });
		expect(body).not.toHaveProperty("async");
		expect(body).not.toHaveProperty("operation_id");
		expect(body).not.toHaveProperty("items.0.update_mode");
		expect(body).not.toHaveProperty("items.0.entities");
	});

	it("recall with include sends include.source_facts.max_tokens -1", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.recall("alpha", "acme widget", { include: { source_facts: { max_tokens: -1 } } });

		expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
			{ method: "POST", url: "http://hindsight.local/v1/default/banks/alpha/memories/recall" },
		]);
		const body: unknown = JSON.parse(requests[0]?.body ?? "{}");
		expect(body).toHaveProperty("include", { source_facts: { max_tokens: -1 } });
	});

	it("recall without include sends no include key", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.recall("alpha", "acme widget");

		const body: unknown = JSON.parse(requests[0]?.body ?? "{}");
		expect(body).toHaveProperty("query", "acme widget");
		expect(body).not.toHaveProperty("include");
	});

	it("getOperation GETs the bank's operation, with the bank id and the operation id each URL-encoded", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.getOperation("acme/alpha", "op/1");

		expect(requests).toEqual([
			{ method: "GET", url: "http://hindsight.local/v1/default/banks/acme%2Falpha/operations/op%2F1", body: "" },
		]);
	});

	it("getBankConfig GETs the bank's config, with the bank id URL-encoded", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.getBankConfig("acme/alpha");

		expect(requests).toEqual([
			{ method: "GET", url: "http://hindsight.local/v1/default/banks/acme%2Falpha/config", body: "" },
		]);
	});
});

it.each([
	[true, 2500, [0, 1000, 2000]],
	[false, 2000, [0, 1000, 2000]],
] as const)(
	"reads every mental model and stops with or without a reported total (%s)",
	async (reportTotal, count, expectedOffsets) => {
		const offsets: number[] = [];
		const models = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, bank_id: "shared", name: `Model ${i}` }));
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				const query = new URL(String(input)).searchParams;
				const limit = Number(query.get("limit") ?? 100);
				const offset = Number(query.get("offset") ?? 0);
				offsets.push(offset);
				const items = models.slice(offset, offset + limit);
				return Response.json(reportTotal ? { items, total: count, limit, offset } : { items });
			}),
		);

		const result = await client().listMentalModels("shared", { detail: "metadata" });
		expect(result.total).toBe(count);
		expect(result.items.map(model => model.id)).toEqual(models.map(model => model.id));
		expect(offsets).toEqual([...expectedOffsets]);
	},
);
