import { afterEach, describe, expect, it, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";

/** One request the client made, as `fetch` received it. */
interface CapturedRequest {
	method: string;
	url: string;
	body: string;
}

function captureRequestBodies(): CapturedRequest[] {
	const requests: CapturedRequest[] = [];
	const fetchMock: typeof globalThis.fetch = Object.assign(
		async (input: string | URL | Request, init?: RequestInit | BunFetchRequestInit): Promise<Response> => {
			requests.push({
				method: init?.method ?? "GET",
				url: input instanceof Request ? input.url : String(input),
				body: String(init?.body ?? ""),
			});
			return new Response("{}", { status: 200 });
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
	return requests;
}

function firstTimestamp(bodyText: string): string | undefined {
	const body: unknown = JSON.parse(bodyText);
	if (typeof body !== "object" || body === null) return undefined;

	const items = Object.getOwnPropertyDescriptor(body, "items")?.value;
	if (!Array.isArray(items)) return undefined;

	const first = items[0];
	if (typeof first !== "object" || first === null) return undefined;

	const timestamp = Object.getOwnPropertyDescriptor(first, "timestamp")?.value;
	return typeof timestamp === "string" ? timestamp : undefined;
}

describe("HindsightApi timestamp serialization", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("serializes Date timestamps with the local timezone offset", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.retain("omp", "evening memory", {
			timestamp: new Date(2026, 5, 12, 19, 17, 0),
		});

		const timestamp = firstTimestamp(requests[0]?.body ?? "{}");
		if (timestamp === undefined) throw new Error("Missing serialized timestamp");
		expect(timestamp).toMatch(/^2026-06-12T19:17:00[+-]\d{2}:\d{2}$/);
		expect(timestamp.endsWith("Z")).toBe(false);
	});

	it("preserves caller-provided timestamp strings", async () => {
		const requests = captureRequestBodies();
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		await client.retain("omp", "evening memory", {
			timestamp: "2026-06-12T19:17:00+08:00",
		});

		expect(firstTimestamp(requests[0]?.body ?? "{}")).toBe("2026-06-12T19:17:00+08:00");
	});
});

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

/** Fake mental-model list endpoint paging like Hindsight's server (limit default 100, max 1000). */
function serveMentalModels(count: number, { reportTotal }: { reportTotal: boolean }): string[] {
	const urls: string[] = [];
	const models = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, bank_id: "shared", name: `Model ${i}` }));
	const fetchMock: typeof globalThis.fetch = Object.assign(
		async (input: string | URL | Request): Promise<Response> => {
			const url = new URL(String(input));
			urls.push(url.search);
			const limit = Number(url.searchParams.get("limit") ?? 100);
			const offset = Number(url.searchParams.get("offset") ?? 0);
			const items = models.slice(offset, offset + limit);
			return Response.json(reportTotal ? { items, total: count, limit, offset } : { items });
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);
	return urls;
}

describe("HindsightApi.listMentalModels pagination", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns models beyond the server's first page", async () => {
		serveMentalModels(2500, { reportTotal: true });
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		const { items, total } = await client.listMentalModels("shared", { detail: "metadata" });

		expect(items).toHaveLength(2500);
		expect(total).toBe(2500);
		expect(new Set(items.map(m => m.id)).size).toBe(2500);
		expect(items.at(-1)?.id).toBe("m2499");
	});

	it("terminates on an empty page when the server reports no total (pre-0.9 Hindsight)", async () => {
		const urls = serveMentalModels(2000, { reportTotal: false });
		const client = new HindsightApi({ baseUrl: "http://hindsight.local" });

		const { items, total } = await client.listMentalModels("shared");

		expect(items).toHaveLength(2000);
		expect(total).toBe(2000);
		expect(urls).toHaveLength(3);
	});
});
