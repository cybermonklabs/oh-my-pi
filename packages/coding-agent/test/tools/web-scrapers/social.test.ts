import { afterEach, describe, expect, it, vi } from "bun:test";
import { handleReddit } from "@oh-my-pi/pi-coding-agent/web/scrapers/reddit";
import { logger } from "@oh-my-pi/pi-utils";

const SKIP = !Bun.env.WEB_FETCH_INTEGRATION;

afterEach(() => {
	vi.restoreAllMocks();
});

describe.skipIf(SKIP)("handleReddit", () => {
	it("fetches subreddit", async () => {
		// The scraper names a failed or timed-out source only in its debug log, which a CI run does
		// not print; a null result carries those lines into the failure instead.
		const debug = vi.spyOn(logger, "debug");
		const result = await handleReddit("https://www.reddit.com/r/programming/", 20);
		const sourceLog = debug.mock.calls.filter(([message]) => message.startsWith("Reddit "));
		expect(result, `handleReddit returned null; its Reddit log: ${JSON.stringify(sourceLog)}`).not.toBeNull();
		expect(result?.method).toBe("reddit");
		expect(result?.contentType).toBe("text/markdown");
		expect(result?.content).toContain("# r/programming");
		expect(result?.content).toMatch(/\*\*.*\*\*/); // Contains bold formatting
	}, 60_000);
});
