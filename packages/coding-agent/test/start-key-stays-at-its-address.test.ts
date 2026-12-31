import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { callExaTool, fetchExaTools } from "@oh-my-pi/pi-coding-agent/exa/mcp-client";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { asGlobalFetch } from "./helpers/fetch-mock";

const GATEWAY_HOST = "gateway.example";

interface Sent {
	method: string;
	url: string;
	host: string;
	/** Headers and body, for a search for the key. */
	carried: string;
}

/** Records every request and answers each with an empty 400. */
function recorder(): { fetch: FetchImpl; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		const body = await request.text().catch(() => "");
		const headers = [...request.headers.entries()].map(([name, value]) => `${name}=${value}`).join(" ");
		sent.push({
			method: request.method,
			url: request.url,
			host: new URL(request.url).hostname,
			carried: `${headers} ${body}`,
		});
		return new Response("{}", { status: 400 });
	};
	return { fetch, sent };
}

/** Requests that carry one of the fake keys in their URL, or to a host other than the gateway. */
function leaks(sent: readonly Sent[]): string[] {
	return sent.flatMap(request => {
		if (request.url.includes("FAKE-KEY-")) return [`in the URL: ${request.method} ${request.url}`];
		if (request.carried.includes("FAKE-KEY-") && request.host !== GATEWAY_HOST) {
			return [`to ${request.host}: ${request.method} ${request.url}`];
		}
		return [];
	});
}

describe("a key configured for a gateway at start", () => {
	let tempDir: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-test-start-key-address-"));
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	async function startWith(modelsYml: string): Promise<Sent[]> {
		const { fetch, sent } = recorder();
		// Requests that bypass the registry's fetch are recorded too, and none leaves.
		vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetch));
		const modelsPath = path.join(tempDir, "models.yml");
		fs.writeFileSync(modelsPath, modelsYml);
		const registry = new ModelRegistry(authStorage, modelsPath, {
			cacheDbPath: path.join(tempDir, "models.db"),
			fetch,
		});
		await registry.refresh("online");
		return sent;
	}

	it("stays at the gateway for every built-in provider, and in no URL", async () => {
		const lines = ["providers:"];
		for (const id of Object.keys(providerEntries())) {
			const slug = id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
			// A Muse Code key is a JSON pair; a plain string fails its discovery before any request.
			const key =
				id === "muse-code"
					? `{"oauthAccessToken":"FAKE-KEY-${slug}-oauth","apiKey":"FAKE-KEY-${slug}"}`
					: `FAKE-KEY-${slug}`;
			lines.push(
				`  ${JSON.stringify(id)}:`,
				`    baseUrl: https://${GATEWAY_HOST}/${slug}/v1`,
				`    apiKey: '${key}'`,
			);
		}
		const sent = await startWith(`${lines.join("\n")}\n`);
		// The check is only as wide as the discovery it saw.
		expect(sent.filter(request => request.carried.includes("FAKE-KEY-")).length).toBeGreaterThan(50);
		expect(leaks(sent)).toEqual([]);
	}, 60_000);

	it("lists google's models at its gateway with the key in x-goog-api-key", async () => {
		const sent = await startWith(
			[
				"providers:",
				"  google:",
				`    baseUrl: https://${GATEWAY_HOST}/v1`,
				'    apiKey: "!printf %s FAKE-KEY-google"',
				"    models:",
				"      - id: gemini-4-neon",
				"        name: Gemini 4 Neon",
				"        api: openai-completions",
				`        baseUrl: https://${GATEWAY_HOST}/v1`,
				"",
			].join("\n"),
		);
		const google = sent.filter(request => request.carried.includes("FAKE-KEY-google"));
		expect(google.map(request => request.url)).toEqual([`https://${GATEWAY_HOST}/v1/models?pageSize=100`]);
		expect(google[0]?.carried).toContain("x-goog-api-key=FAKE-KEY-google");
		expect(leaks(sent)).toEqual([]);
	}, 60_000);
});

describe("Exa MCP", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["lists its tools", () => fetchExaTools("FAKE-KEY-exa", ["web_search_exa"])],
		["calls a tool", () => callExaTool("web_search_exa", { query: "q" }, "FAKE-KEY-exa")],
	] as const)("%s with its key in x-api-key, and in no URL", async (_name, call) => {
		const sent: { url: string; key: string | null }[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
				const body: unknown = await request.json();
				const id = body && typeof body === "object" && "id" in body ? body.id : undefined;
				sent.push({ url: request.url, key: request.headers.get("x-api-key") });
				return Response.json({ jsonrpc: "2.0", id, result: { tools: [], content: [] } });
			}),
		);
		await call();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url.startsWith("https://mcp.exa.ai/mcp?")).toBe(true);
		expect(sent[0]?.url).not.toContain("FAKE-KEY-exa");
		expect(sent[0]?.key).toBe("FAKE-KEY-exa");
	});
});
