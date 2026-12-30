/**
 * The Discogs scraper's token and host handling, with `fetch` replaced so no request leaves the
 * process: these rows run everywhere, unlike the live rows in `finance-media.test.ts`, which need
 * `WEB_FETCH_INTEGRATION` and a personal access token. Each row asserts what the user sees and which
 * request went out.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { fetchReadUrl } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { handleDiscogs } from "@oh-my-pi/pi-coding-agent/web/scrapers/discogs";

interface SeenRequest {
	url: string;
	headers: Headers;
}

const realFetch = globalThis.fetch;
const savedToken = Bun.env.DISCOGS_TOKEN;
let seen: SeenRequest[] = [];
let answer: (url: string) => Response = () => new Response("no answer set", { status: 500 });

const RELEASE = {
	id: 249504,
	title: "Discovery",
	artists: [{ name: "Daft Punk" }],
	year: 2001,
	genres: ["Electronic"],
	tracklist: [{ position: "1", title: "One More Time", duration: "5:20" }],
};
const MASTER = { id: 18284, title: "Discovery", artists: [{ name: "Daft Punk" }], year: 2001 };

beforeEach(() => {
	seen = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		seen.push({ url, headers: new Headers(init?.headers) });
		const response = answer(url);
		// A real response names the URL it came from; the URL reader reads it.
		Object.defineProperty(response, "url", { value: url });
		return response;
	}) as typeof fetch;
	delete Bun.env.DISCOGS_TOKEN;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	if (savedToken === undefined) delete Bun.env.DISCOGS_TOKEN;
	else Bun.env.DISCOGS_TOKEN = savedToken;
});

describe("handleDiscogs with fetch replaced", () => {
	it("sends a release read's token as `Authorization: Discogs token=<token>` to api.discogs.com", async () => {
		Bun.env.DISCOGS_TOKEN = "offline-token-123";
		answer = () => Response.json(RELEASE);
		const result = await handleDiscogs("https://www.discogs.com/release/249504-Daft-Punk-Discovery", 5);
		expect(seen.map(r => r.url)).toEqual(["https://api.discogs.com/releases/249504"]);
		expect(seen[0]?.headers.get("authorization")).toBe("Discogs token=offline-token-123");
		expect(result?.method).toBe("discogs");
		expect(result?.content).toContain("Discovery");
		expect(result?.content).toContain("Daft Punk");
	});

	it("sends the token with a master read too", async () => {
		Bun.env.DISCOGS_TOKEN = "offline-token-456";
		answer = () => Response.json(MASTER);
		const result = await handleDiscogs("https://www.discogs.com/master/18284-Daft-Punk-Discovery", 5);
		expect(seen.map(r => r.url)).toEqual(["https://api.discogs.com/masters/18284"]);
		expect(seen[0]?.headers.get("authorization")).toBe("Discogs token=offline-token-456");
		expect(result?.content).toContain("Discovery");
	});

	it("names a token Discogs refuses (401) as refused, says where to get one, and does not echo it", async () => {
		Bun.env.DISCOGS_TOKEN = "offline-token-refused";
		answer = () =>
			Response.json(
				{ message: "Invalid consumer token. Please register an app before making requests." },
				{ status: 401 },
			);
		const result = await handleDiscogs("https://www.discogs.com/release/249504", 5);
		expect(seen.length).toBe(1);
		expect(result?.method).toBe("discogs");
		expect(result?.content).toContain("Discogs refused `DISCOGS_TOKEN` (401).");
		expect(result?.content).toContain("https://www.discogs.com/settings/developers");
		expect(result?.content).not.toContain("offline-token-refused");
	});

	it("sends no request without a token and says the token is not set", async () => {
		answer = () => Response.json(RELEASE);
		const result = await handleDiscogs("https://www.discogs.com/release/249504", 5);
		expect(seen.length).toBe(0);
		expect(result?.content).toContain("`DISCOGS_TOKEN` is not set.");
		expect(result?.content).toContain("https://www.discogs.com/settings/developers");
	});

	it("declines a Discogs URL that is not a release or master, with or without a token", async () => {
		Bun.env.DISCOGS_TOKEN = "offline-token-789";
		answer = () => Response.json(RELEASE);
		expect(await handleDiscogs("https://www.discogs.com/search/", 5)).toBeNull();
		expect(seen.length).toBe(0);
	});

	it("declines a release URL on a host that only contains discogs.com, and takes discogs.com itself", async () => {
		for (const url of [
			"https://example.org/release/249504",
			"https://discogs.com.example.org/release/249504",
			"https://notdiscogs.com/master/26624",
		]) {
			expect({ url, result: await handleDiscogs(url, 5) }).toEqual({ url, result: null });
		}
		expect(seen.length).toBe(0);
		// Control: the domain itself and its subdomains are still Discogs.
		Bun.env.DISCOGS_TOKEN = "offline-token-host";
		answer = () => Response.json(RELEASE);
		for (const url of ["https://discogs.com/release/249504", "https://www.discogs.com/release/249504"]) {
			expect((await handleDiscogs(url, 5))?.method).toBe("discogs");
		}
		expect(seen.map(r => r.url)).toEqual([
			"https://api.discogs.com/releases/249504",
			"https://api.discogs.com/releases/249504",
		]);
	});

	it("takes the fully qualified domain (one trailing dot), and declines a lookalike whose dot is elsewhere", async () => {
		Bun.env.DISCOGS_TOKEN = "offline-token-dot";
		answer = () => Response.json(RELEASE);
		for (const url of [
			"https://www.discogs.com.example.org./release/249504",
			"https://notdiscogs.com./release/249504",
			"https://discogs.com../release/249504",
		]) {
			expect({ url, result: await handleDiscogs(url, 5) }).toEqual({ url, result: null });
		}
		expect(seen.length).toBe(0);
		for (const url of ["https://discogs.com./release/249504", "https://www.discogs.com./release/249504"]) {
			expect({ url, method: (await handleDiscogs(url, 5))?.method }).toEqual({ url, method: "discogs" });
		}
		expect(seen.map(r => r.url)).toEqual([
			"https://api.discogs.com/releases/249504",
			"https://api.discogs.com/releases/249504",
		]);
	});
});

describe("the URL reader on a host that contains discogs.com", () => {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({}),
	};

	it("fetches the site itself, as for any other host", async () => {
		answer = () => new Response("Offline fixture page content", { headers: { "content-type": "text/plain" } });
		const ordinary = await fetchReadUrl(session, { path: "https://example.org/release/249504" });
		expect(ordinary.content).toContain("Offline fixture page content");
		const site = "https://discogs.com.example.org/release/249504";
		const read = await fetchReadUrl(session, { path: site });
		expect({ method: read.details.method, content: read.content }).toEqual({
			method: ordinary.details.method,
			content: ordinary.content,
		});
		expect(seen.map(r => r.url)).toContain(site);
	});
});
