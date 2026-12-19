import { afterEach, describe, expect, it, vi } from "bun:test";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { handleReddit } from "@oh-my-pi/pi-coding-agent/web/scrapers/reddit";
import * as scrapers from "@oh-my-pi/pi-coding-agent/web/scrapers/types";
import { logger } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "../../helpers/fetch-mock.js";

const THREAD_URL = "https://www.reddit.com/r/rust/comments/abc123/borrow_checker_tips/";

const POST = {
	title: "Borrow checker tips",
	author: "ferris",
	subreddit: "rust",
	score: 42,
	num_comments: 3,
	created_utc: 1_773_915_404,
	permalink: "/r/rust/comments/abc123/borrow_checker_tips/",
	selftext: "Share your tricks.",
	is_self: true,
	link_flair_text: "Discussion",
};

const COMMENTS = [
	{
		kind: "t1",
		data: {
			author: "alice",
			body: "Clone less.",
			score: 7,
			created_utc: 1_773_977_226,
			replies: {
				kind: "Listing",
				data: {
					children: [
						{
							kind: "t1",
							data: { author: "ferris", body: "Agreed.", score: 1, is_submitter: true, replies: "" },
						},
						{ kind: "more", data: { count: 4, children: ["x1", "x2"] } },
					],
				},
			},
		},
	},
	{ kind: "more", data: { count: 13, children: ["y1"] } },
];

const REDLIB_THREAD = `<html><body>
<div class="post highlighted">
	<p class="post_header">
		<a class="post_subreddit" href="/r/rust">r/rust</a>
		<a class="post_author" href="/user/ferris">u/ferris</a>
		<span class="created" title="Mar 19 2026, 10:16:44 UTC">Mar 19 '26</span>
	</p>
	<h1 class="post_title"><a class="post_flair"><span>Discussion</span></a> Borrow checker tips</h1>
	<a id="post_url" href="https://blog.example/borrowck">https://blog.example/borrowck</a>
	<div class="post_body"><div class="md"><p>Share your <strong>tricks</strong>.</p></div></div>
	<div class="post_score" title="42">42<span class="label"> Upvotes</span></div>
</div>
<div class="thread">
	<div class="comment">
		<div class="comment_left"><p class="comment_score" title="7">7</p></div>
		<details class="comment_right" open>
			<summary class="comment_data"><a class="comment_author" href="/user/alice">u/alice</a>
				<a class="created" title="Mar 20 2026, 03:27:06 UTC">Mar 20 '26</a></summary>
			<div class="comment_body"><div class="md"><p>Clone less.</p></div></div>
			<blockquote class="replies">
				<div class="comment">
					<div class="comment_left"><p class="comment_score" title="1">1</p></div>
					<details class="comment_right" open>
						<summary class="comment_data"><a class="comment_author op" href="/user/ferris">u/ferris</a></summary>
						<div class="comment_body"><div class="md"><p>Agreed.</p></div></div>
						<blockquote class="replies"></blockquote>
					</details>
				</div>
			</blockquote>
		</details>
	</div>
</div>
</body></html>`;

function networkBlock(): Response {
	return new Response("<html><body>You've been blocked by network security.</body></html>", {
		status: 403,
		headers: { "content-type": "text/html" },
	});
}

function json(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function html(body: string): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

function challenge(): Response {
	return html("<html><title>Making sure you're not a bot!</title></html>");
}

/** A request that never answers: it rejects only when its signal aborts, as a stalled fetch does. */
function stall(init: RequestInit | undefined, onAbort?: () => void): Promise<Response> {
	const { promise, reject } = Promise.withResolvers<Response>();
	const signal = init?.signal;
	const abort = () => {
		onAbort?.();
		reject(signal?.reason);
	};
	if (signal?.aborted) abort();
	else signal?.addEventListener("abort", abort, { once: true });
	return promise;
}

/**
 * Route mocked requests by host; unrouted hosts fail like an unreachable mirror. Returns the host of
 * every request, in order.
 */
function routeFetch(routes: Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>): string[] {
	const hosts: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			hosts.push(url.hostname);
			const route = routes[url.hostname];
			return route ? route(url, init) : new Response("unreachable", { status: 502 });
		}),
	);
	return hosts;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("handleReddit", () => {
	it("renders a thread from the JSON API with nested replies and collapsed counts", async () => {
		routeFetch({
			"www.reddit.com": () =>
				json([
					{ kind: "Listing", data: { children: [{ kind: "t3", data: POST }] } },
					{ kind: "Listing", data: { children: COMMENTS } },
				]),
		});

		const result = await handleReddit(THREAD_URL, 20);

		expect(result?.notes).toEqual(["Fetched via Reddit JSON API"]);
		expect(result?.content).toContain("**r/rust** · u/ferris · 42 points · 3 comments · 2026-03-19 · [Discussion]");
		expect(result?.content).toContain("- **u/alice** · 7 points · 2026-03-20\n  Clone less.");
		expect(result?.content).toContain("  - **u/ferris** (OP) · 1 point\n    Agreed.");
		expect(result?.content).toContain("  - *… 4 more replies*");
		expect(result?.content).toContain("- *… 13 more comments*");
	});

	it("falls back to the Redlib mirror when Reddit blocks the API", async () => {
		routeFetch({
			"www.reddit.com": networkBlock,
			"safereddit.com": url => (url.pathname === "/r/rust/comments/abc123" ? html(REDLIB_THREAD) : html("")),
		});

		const result = await handleReddit(THREAD_URL, 20);

		expect(result?.notes[0]).toContain("Redlib");
		expect(result?.content).toContain("# Borrow checker tips\n");
		expect(result?.content).toContain("**r/rust** · u/ferris · 42 points · 2026-03-19 · [Discussion]");
		expect(result?.content).toContain("**Link:** https://blog.example/borrowck");
		expect(result?.content).toContain("Share your **tricks**.");
		expect(result?.content).toContain("- **u/alice** · 7 points · 2026-03-20\n  Clone less.");
		expect(result?.content).toContain("  - **u/ferris** (OP) · 1 point\n    Agreed.");
	});

	it("falls back to the Arctic Shift archive when the mirror serves a challenge", async () => {
		const archived: string[] = [];
		routeFetch({
			"www.reddit.com": networkBlock,
			"safereddit.com": challenge,
			"arctic-shift.photon-reddit.com": url => {
				archived.push(`${url.pathname}${url.search}`);
				if (url.pathname === "/api/posts/ids") return json({ data: [POST] });
				if (url.pathname === "/api/comments/tree") return json({ data: COMMENTS });
				return json({ data: null, error: "not found" });
			},
		});

		const result = await handleReddit(
			"https://old.reddit.com/r/rust/comments/abc123/borrow_checker_tips/def456/",
			20,
		);

		expect(result?.notes[0]).toContain("Arctic Shift");
		expect(archived).toContain("/api/comments/tree?link_id=abc123&limit=500&parent_id=t1_def456");
		expect(result?.content).toContain("## Comment thread");
		expect(result?.content).toContain("- **u/alice** · 7 points · 2026-03-20\n  Clone less.");
	});

	it("returns null when every source fails so the generic fetch path reports the block", async () => {
		routeFetch({ "www.reddit.com": networkBlock });

		expect(await handleReddit(THREAD_URL, 20)).toBeNull();
	});

	it("ends the whole read at its timeout when every source stalls, asking the stalled source once", async () => {
		// A loopback stand-in for a stalled source: it accepts each request and never answers. Every
		// source host is routed to it, so Reddit's API, the Redlib mirror and the archive all stall.
		const server = Bun.serve({ port: 0, fetch: () => Promise.withResolvers<Response>().promise });
		const realFetch = globalThis.fetch;
		const hosts: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			hosts.push(url.hostname);
			return realFetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, init);
		}) as typeof fetch);
		const debug = vi.spyOn(logger, "debug");

		try {
			// A 1 s timeout: each source used to get it per user agent (up to 3 s each, about 9 s in
			// all, past bun's 5 s test limit); the read now ends at the 1 s.
			expect(await handleReddit("https://www.reddit.com/r/programming/", 1)).toBeNull();

			// The deadline's abort also ends loadPage's user-agent retries: the stalled API gets one
			// request. Without that abort, loadPage's own per-request timer ends the stall as a
			// transport error and the next two user agents each ask again.
			expect(hosts).toEqual(["www.reddit.com"]);
			const timedOut = debug.mock.calls.find(([message]) => message === "Reddit read timed out");
			expect(timedOut?.[1]).toEqual({
				url: "https://www.reddit.com/r/programming/",
				timeout: 1,
				source: "Fetched via Reddit JSON API",
				elapsedMs: expect.any(Number),
			});
			expect(timedOut?.[1]?.elapsedMs).toBeGreaterThanOrEqual(900);
		} finally {
			server.stop(true);
		}
	});

	it("gives a later source only the time the earlier ones left", async () => {
		// The handler reads its deadline from the monotonic clock, driven here by hand.
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const load = vi.spyOn(scrapers, "loadPage");
		const debug = vi.spyOn(logger, "debug");
		const hosts = routeFetch({
			// Reddit's API answers a server error after 400 ms of the 1 s budget...
			"www.reddit.com": () => {
				now = 400;
				return new Response("bad gateway", { status: 502 });
			},
			// ...and the Redlib mirror stalls until its signal ends it, at the deadline.
			"safereddit.com": (_url, init) =>
				stall(init, () => {
					now = 1000;
				}),
		});

		expect(await handleReddit("https://www.reddit.com/r/programming/", 1)).toBeNull();

		expect(load.mock.calls.map(([url, options]) => [new URL(url).hostname, options?.timeout])).toEqual([
			["www.reddit.com", 1],
			["safereddit.com", 0.6],
		]);
		// One request to the mirror, and none to the archive once the time is spent.
		expect(hosts).toEqual(["www.reddit.com", "safereddit.com"]);
		expect(debug).toHaveBeenCalledWith("Reddit read timed out", {
			url: "https://www.reddit.com/r/programming/",
			timeout: 1,
			source: "Fetched via Redlib mirror safereddit.com (Reddit API unavailable)",
			elapsedMs: 600,
		});
	});

	it("keeps an archived post whose comments the deadline cut off, and says so", async () => {
		routeFetch({
			"www.reddit.com": networkBlock,
			"safereddit.com": challenge,
			"arctic-shift.photon-reddit.com": (url, init) =>
				url.pathname === "/api/posts/ids" ? json({ data: [POST] }) : stall(init),
		});

		const result = await handleReddit(THREAD_URL, 1);

		expect(result?.notes[0]).toContain("Arctic Shift");
		expect(result?.notes[1]).toBe("Comments not read: the read's timeout ended before the archive sent them");
		expect(result?.content).toContain("# Borrow checker tips\n");
		expect(result?.content).toContain("Share your tricks.");
		expect(result?.content).not.toContain("## Comments");
	});

	it("keeps an archived user's posts when the deadline cut off their comments, and says so", async () => {
		routeFetch({
			"www.reddit.com": networkBlock,
			"safereddit.com": challenge,
			"arctic-shift.photon-reddit.com": (url, init) =>
				url.pathname === "/api/posts/search" ? json({ data: [POST] }) : stall(init),
		});

		const result = await handleReddit("https://www.reddit.com/user/ferris/", 1);

		expect(result?.notes[0]).toContain("Arctic Shift");
		expect(result?.notes[1]).toBe("Comments not read: the read's timeout ended before the archive sent them");
		expect(result?.content).toContain("# u/ferris\n");
		expect(result?.content).toContain("**Borrow checker tips**");
	});

	it("throws ToolAbortError when the caller aborts while the archive's comments are pending", async () => {
		const controller = new AbortController();
		routeFetch({
			"www.reddit.com": networkBlock,
			"safereddit.com": challenge,
			"arctic-shift.photon-reddit.com": async (url, init) => {
				if (url.pathname === "/api/posts/ids") return json({ data: [POST] });
				// The post has arrived by the time the caller gives up on the comments.
				await Bun.sleep(50);
				controller.abort();
				return stall(init);
			},
		});

		await expect(handleReddit(THREAD_URL, 20, controller.signal)).rejects.toBeInstanceOf(ToolAbortError);
	});

	it("throws ToolAbortError, not the source's own error, when the caller aborts while a source fails", async () => {
		const controller = new AbortController();
		routeFetch({
			// The caller aborts; the API's reply then fails to parse into a thread (a TypeError).
			"www.reddit.com": () => {
				controller.abort();
				return json([{}]);
			},
		});

		await expect(handleReddit(THREAD_URL, 20, controller.signal)).rejects.toBeInstanceOf(ToolAbortError);
	});
});
