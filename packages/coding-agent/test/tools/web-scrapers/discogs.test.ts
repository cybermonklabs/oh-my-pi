import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { handleDiscogs } from "@oh-my-pi/pi-coding-agent/web/scrapers/discogs";
import { logger } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../../helpers/settings-test-state";

const RELEASE = {
	id: 249504,
	title: "Discovery",
	artists: [{ name: "Daft Punk" }],
	year: 2001,
	tracklist: [{ position: "A1", title: "One More Time", duration: "5:20" }],
};
const MASTER = {
	id: 96559,
	title: "Never Gonna Give You Up",
	artists: [{ name: "Rick Astley" }],
	year: 1987,
	main_release: 249504,
	tracklist: [{ position: "A", title: "Never Gonna Give You Up", duration: "3:32" }],
};
const STUB_BODIES: Record<string, object> = { "/releases/249504": RELEASE, "/masters/96559": MASTER };
const TOKEN = "discogs-test-token";
const REFUSAL = "You must authenticate to access this resource.";

/**
 * A local stand-in for api.discogs.com: answers release 249504 and master 96559
 * with a token and Discogs' own 401 body without one, and records every request
 * it saw. The handler's requests reach it through a fetch that rewrites the API
 * origin, so the scraper, loadPage and the HTTP exchange are the real ones.
 */
describe("handleDiscogs against a stub Discogs API", () => {
	const seen: { path: string; authorization: string | null }[] = [];
	let server: Bun.Server<undefined>;
	let savedToken: string | undefined;
	let transportDown = false;

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				const authorization = request.headers.get("authorization");
				const path = new URL(request.url).pathname;
				seen.push({ path, authorization });
				if (authorization !== `Discogs token=${TOKEN}`) {
					return Response.json({ message: REFUSAL }, { status: 401 });
				}
				const body = STUB_BODIES[path];
				return body ? Response.json(body) : Response.json({ message: "Release not found." }, { status: 404 });
			},
		});
	});

	afterAll(() => {
		server.stop(true);
	});

	beforeEach(() => {
		seen.length = 0;
		transportDown = false;
		savedToken = Bun.env.DISCOGS_TOKEN;
		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (transportDown) return Promise.reject(new TypeError("stub transport down"));
			const stubbed = url.replace(/^https:\/\/api\.discogs\.com\//, `http://127.0.0.1:${server.port}/`);
			return realFetch(stubbed, init);
		}) as typeof fetch);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		restoreEnvValue("DISCOGS_TOKEN", savedToken);
	});

	it("returns null, makes no request and logs why without a token", async () => {
		restoreEnvValue("DISCOGS_TOKEN", undefined);
		const debug = vi.spyOn(logger, "debug");

		expect(await handleDiscogs("https://www.discogs.com/release/249504-Daft-Punk-Discovery", 20)).toBeNull();
		expect(seen).toEqual([]);
		expect(debug).toHaveBeenCalledWith("Discogs API needs DISCOGS_TOKEN; the generic fetch takes the link", {
			url: "https://www.discogs.com/release/249504-Daft-Punk-Discovery",
		});
	});

	it("renders a master", async () => {
		restoreEnvValue("DISCOGS_TOKEN", TOKEN);

		const result = await handleDiscogs("https://www.discogs.com/master/96559", 20);

		expect(seen.map(request => request.path)).toEqual(["/masters/96559"]);
		expect(result?.method).toBe("discogs");
		expect(result?.contentType).toBe("text/markdown");
		expect(result?.content).toContain("# Rick Astley - Never Gonna Give You Up");
		expect(result?.content).toContain("Master Release");
	});

	it("renders a release link that names only the id", async () => {
		restoreEnvValue("DISCOGS_TOKEN", TOKEN);

		const result = await handleDiscogs("https://www.discogs.com/release/249504", 20);

		expect(seen.map(request => request.path)).toEqual(["/releases/249504"]);
		expect(result?.method).toBe("discogs");
		expect(result?.content).toContain("# Daft Punk - Discovery");
	});

	it("returns null and logs the transport error when no response arrives", async () => {
		restoreEnvValue("DISCOGS_TOKEN", TOKEN);
		transportDown = true;
		const debug = vi.spyOn(logger, "debug");

		expect(await handleDiscogs("https://www.discogs.com/release/249504", 20)).toBeNull();

		expect(debug).toHaveBeenCalledWith("Discogs API refused the request", {
			url: "https://api.discogs.com/releases/249504",
			status: undefined,
			message: "",
			error: "stub transport down",
		});
	});

	it("sends DISCOGS_TOKEN as a Discogs personal access token", async () => {
		restoreEnvValue("DISCOGS_TOKEN", TOKEN);

		const result = await handleDiscogs("https://www.discogs.com/release/249504-Daft-Punk-Discovery", 20);

		// The header the Discogs developer page names: `-H "Authorization: Discogs token=abcxyz123456"`
		// (https://www.discogs.com/developers/#page:authentication, read 2026-12-18).
		expect(seen).toEqual([{ path: "/releases/249504", authorization: `Discogs token=${TOKEN}` }]);
		expect(result?.method).toBe("discogs");
		expect(result?.content).toContain("# Daft Punk - Discovery");
		expect(result?.contentType).toBe("text/markdown");
		expect(result?.content).toContain("## Tracklist");
		expect(result?.content).toContain("One More Time");
	});

	it("returns null on a 401 and logs the status and Discogs' message", async () => {
		restoreEnvValue("DISCOGS_TOKEN", "a-token-discogs-refuses");
		const debug = vi.spyOn(logger, "debug");

		expect(await handleDiscogs("https://www.discogs.com/master/96559", 20)).toBeNull();

		expect(seen.map(request => request.path)).toEqual(["/masters/96559"]);
		expect(debug).toHaveBeenCalledWith("Discogs API refused the request", {
			url: "https://api.discogs.com/masters/96559",
			status: 401,
			message: REFUSAL,
			error: undefined,
		});
	});

	it("leaves a look-alike host alone", async () => {
		restoreEnvValue("DISCOGS_TOKEN", TOKEN);

		expect(await handleDiscogs("https://discogs.com.example.test/release/249504", 20)).toBeNull();
		expect(await handleDiscogs("https://notdiscogs.com/release/249504", 20)).toBeNull();
		expect(seen).toEqual([]);
	});

	it("returns null for a non-Discogs URL and a Discogs page that is no release or master", async () => {
		restoreEnvValue("DISCOGS_TOKEN", TOKEN);

		expect(await handleDiscogs("https://example.com", 20)).toBeNull();
		expect(await handleDiscogs("https://www.discogs.com/search/", 20)).toBeNull();
		expect(seen).toEqual([]);
	});
});
