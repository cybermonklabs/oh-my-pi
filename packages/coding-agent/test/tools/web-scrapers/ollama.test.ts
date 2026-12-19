import { afterEach, describe, expect, it, vi } from "bun:test";
import { handleOllama } from "@oh-my-pi/pi-coding-agent/web/scrapers/ollama";
import * as scrapers from "@oh-my-pi/pi-coding-agent/web/scrapers/types";

describe("handleOllama URL parsing & route rejection", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns null for non-Ollama hostnames", async () => {
		expect(await handleOllama("https://example.com/llama3", 5000)).toBeNull();
		expect(await handleOllama("https://github.com/ollama/ollama", 5000)).toBeNull();
		expect(await handleOllama("https://notollama.com/library/llama3", 5000)).toBeNull();
	});

	it("returns null for empty root or reserved routes", async () => {
		expect(await handleOllama("https://ollama.com", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/library", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/library:latest", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/models", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/blog", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/blog:post", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/blog/some-post", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/docs", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/download", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/search", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/signin", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/pricing", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/account", 5000)).toBeNull();
	});

	it("returns null for malformed URLs", async () => {
		expect(await handleOllama("not-a-valid-url", 5000)).toBeNull();
	});
});

describe("handleOllama scraper with mocked responses", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns null when both page fetch and tags API fail", async () => {
		vi.spyOn(scrapers, "loadPage").mockResolvedValue({
			ok: false,
			status: 404,
			finalUrl: "https://ollama.com/library/nonexistent",
			contentType: "text/html",
			content: "Not found",
		});

		const result = await handleOllama("https://ollama.com/nonexistent", 5000);
		expect(result).toBeNull();
	});

	it("returns null for single-segment routes that have no library page", async () => {
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "llama3:latest" }] }),
				};
			}
			return {
				ok: false,
				status: 404,
				finalUrl: url,
				contentType: "text/html",
				content: "404 Not Found",
			};
		});

		const result = await handleOllama("https://ollama.com/turbo", 5000);
		expect(result).toBeNull();
		expect(loadPage.mock.calls.map(([url]) => url)).toContain("https://ollama.com/library/turbo");
	});

	// ollama.com/api/tags lists only the models Ollama Cloud serves (gemma4:31b,
	// kimi-k3, ...), not the library: llama3 is missing from it while
	// ollama.com/library/llama3 answers 200.
	it("renders a shorthand whose model the cloud tags index does not list", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "gemma4:31b" }, { name: "kimi-k3" }] }),
				};
			}
			if (url === "https://ollama.com/library/llama3") {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "text/html",
					content: `<html><head><meta name="description" content="Meta Llama 3" /></head>
						<body><a href="/library/llama3:latest">latest</a><a href="/library/llama3:8b">8b</a></body></html>`,
				};
			}
			return { ok: false, status: 404, finalUrl: url, contentType: "text/html", content: "404 Not Found" };
		});

		const result = await handleOllama("https://ollama.com/llama3", 5000);
		expect(result?.method).toBe("ollama");
		expect(result?.finalUrl).toBe("https://ollama.com/library/llama3");
		expect(result?.content).toContain("# llama3");
		expect(result?.content).toContain("Meta Llama 3");
		expect(result?.content).toContain("`llama3:latest`, `llama3:8b`");
	});

	// A model's main page links only a few of its tags (llama3: 3 of 68 on
	// 2026-12-18), while each tag has its own page: /library/llama3:8b-instruct-q4_0
	// answers 200 and /library/llama3:not-a-tag answers 404. ollama.com redirects
	// a capitalized name (/library/Llama3:8b) to the lowercase page.
	const TAG_PAGES: Record<string, true> = {
		"/library/llama3:8b-instruct-q4_0": true,
		"/library/llama3:8b": true,
		"/library/Llama3:8b": true,
	};
	function mockTaggedSite() {
		return vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "gemma4:31b" }] }),
				};
			}
			const { pathname } = new URL(url);
			if (pathname === "/library/llama3" || pathname === "/library/Llama3") {
				return {
					ok: true,
					status: 200,
					finalUrl: "https://ollama.com/library/llama3",
					contentType: "text/html",
					content: `<html><body><a href="/library/llama3:latest">latest</a><a href="/library/llama3:70b">70b</a></body></html>`,
				};
			}
			if (TAG_PAGES[decodeURIComponent(pathname)]) {
				return {
					ok: true,
					status: 200,
					finalUrl: url.replace("Llama3", "llama3"),
					contentType: "text/html",
					content: "<html></html>",
				};
			}
			return { ok: false, status: 404, finalUrl: url, contentType: "text/html", content: "404 Not Found" };
		});
	}

	it("renders a tagged shorthand whose tag page exists though the model page does not link it", async () => {
		mockTaggedSite();
		const result = await handleOllama("https://ollama.com/llama3:8b-instruct-q4_0", 5000);
		expect(result?.method).toBe("ollama");
		expect(result?.content).toContain("**Tag:** llama3:8b-instruct-q4_0");
	});

	it("returns null for a tagged shorthand whose tag page does not exist", async () => {
		mockTaggedSite();
		expect(await handleOllama("https://ollama.com/llama3:not-a-tag", 5000)).toBeNull();
	});

	it("renders a capitalized tagged shorthand", async () => {
		mockTaggedSite();
		const result = await handleOllama("https://ollama.com/Llama3:8b", 5000);
		expect(result?.method).toBe("ollama");
		expect(result?.content).toContain("**Tag:** Llama3:8b");
		expect(result?.content).toContain("`llama3:latest`, `llama3:70b`");
	});

	// Any one source confirms a tag: the model page's links, the tags index, or
	// the tag's own page. The tag page (79 KB for gpt-oss:20b) is fetched only
	// when the first two do not confirm the tag.
	const TAG_PAGE_URL = "https://ollama.com/library/llama3:8b";
	function mockSources(sources: { modelPage: "links" | "silent" | 502; index: boolean; tagPage: 200 | 404 | 502 }) {
		const refused = (url: string, status: number) => ({
			ok: false,
			status,
			finalUrl: url,
			contentType: "text/html",
			content: `${status}`,
		});
		return vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				const models = sources.index ? [{ name: "llama3:8b", size: 4_700_000_000 }] : [{ name: "gemma4:31b" }];
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models }),
				};
			}
			// ollama.com redirects any capitalization to the lowercase page, and an
			// empty tag (/library/llama3:) to the untagged model page.
			const path = decodeURIComponent(new URL(url).pathname).toLowerCase();
			if (path === "/library/llama3" || path === "/library/llama3:") {
				if (sources.modelPage === 502) return refused(url, 502);
				const link = sources.modelPage === "links" ? `<a href="/library/llama3:8b">8b</a>` : "";
				return {
					ok: true,
					status: 200,
					finalUrl: "https://ollama.com/library/llama3",
					contentType: "text/html",
					content: `<html><head><meta name="description" content="Model page" /></head><body><a href="/library/llama3:latest">latest</a>${link}</body></html>`,
				};
			}
			if (path === "/library/llama3:8b") {
				if (sources.tagPage !== 200) return refused(url, sources.tagPage);
				return {
					ok: true,
					status: 200,
					finalUrl: TAG_PAGE_URL,
					contentType: "text/html",
					content: `<html><head><meta name="description" content="Tag page" /></head></html>`,
				};
			}
			return refused(url, 404);
		});
	}

	it("accepts a tag the model page links without fetching the tag page", async () => {
		const loadPage = mockSources({ modelPage: "links", index: false, tagPage: 502 });
		const result = await handleOllama("https://ollama.com/llama3:8b", 5000);
		expect(result?.content).toContain("**Tag:** llama3:8b");
		expect(loadPage.mock.calls.map(([url]) => url)).not.toContain(TAG_PAGE_URL);
	});

	it("accepts a tag the tags index lists without fetching the tag page", async () => {
		const loadPage = mockSources({ modelPage: "silent", index: true, tagPage: 502 });
		const result = await handleOllama("https://ollama.com/llama3:8b", 5000);
		expect(result?.content).toContain("**Tag:** llama3:8b");
		expect(loadPage.mock.calls.map(([url]) => url)).not.toContain(TAG_PAGE_URL);
	});

	it("accepts a tag whose own page answers and renders from it when the model page fails", async () => {
		mockSources({ modelPage: 502, index: false, tagPage: 200 });
		const result = await handleOllama("https://ollama.com/llama3:8b", 5000);
		expect(result?.content).toContain("**Tag:** llama3:8b");
		expect(result?.content).toContain("Tag page");
		expect(result?.finalUrl).toBe(TAG_PAGE_URL);
	});

	it("refuses a tag that no source confirms", async () => {
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		expect(await handleOllama("https://ollama.com/llama3:8b", 5000)).toBeNull();
		expect(loadPage.mock.calls.map(([url]) => url)).toContain(TAG_PAGE_URL);
	});

	it("treats an empty tag as an untagged link", async () => {
		mockTaggedSite();
		const result = await handleOllama("https://ollama.com/llama3:", 5000);
		expect(result?.method).toBe("ollama");
		expect(result?.content).toContain("# llama3");
		expect(result?.content).not.toContain("**Tag:**");
	});

	it("refuses a doubled colon, which names no tag the site has", async () => {
		// /library/llama3:: answers 404 on ollama.com; /library/llama3: redirects to the model page.
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		expect(await handleOllama("https://ollama.com/llama3::", 5000)).toBeNull();
		// The parser keeps the tag ":", so the tag page asked for is /library/llama3:%3A, not the
		// empty tag's /library/llama3:.
		expect(loadPage.mock.calls.map(([url]) => url)).toContain("https://ollama.com/library/llama3:%3A");
	});

	it("refuses a model name that decodes to a path separator", async () => {
		// /library/%2F redirects to https://ollama.com/library, the library index, with 200.
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => ({
			ok: true,
			status: 200,
			finalUrl: url.includes("/api/tags") ? url : "https://ollama.com/library",
			contentType: url.includes("/api/tags") ? "application/json" : "text/html",
			content: url.includes("/api/tags")
				? JSON.stringify({ models: [{ name: "gemma4:31b" }] })
				: `<html><head><meta name="description" content="Browse Ollama" /></head></html>`,
		}));
		expect(await handleOllama("https://ollama.com/%2F", 5000)).toBeNull();
		expect(await handleOllama("https://ollama.com/a%2Fb", 5000)).toBeNull();
		expect(loadPage).not.toHaveBeenCalled();
	});

	it("refuses a dot-segment model name before any request", async () => {
		// fetch and the URL parser turn /library/. into /library/ and /library/.. into /, both 200.
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			const landed = new Request(url).url;
			return {
				ok: true,
				status: 200,
				finalUrl: landed.replace(/\/$/, ""),
				contentType: "text/html",
				content: `<html><head><meta name="description" content="Browse Ollama" /></head></html>`,
			};
		});
		for (const link of [
			"https://ollama.com/.:",
			"https://ollama.com/..:",
			"https://ollama.com/%2E%2E:",
			"https://ollama.com/library/..:latest",
			"https://ollama.com/library/.",
		]) {
			expect(await handleOllama(link, 5000)).toBeNull();
		}
		expect(loadPage).not.toHaveBeenCalled();
	});

	it("refuses a model page that answers from another host", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => ({
			ok: true,
			status: 200,
			finalUrl: url.includes("/api/tags") ? url : url.replace("https://ollama.com", "https://elsewhere.example"),
			contentType: url.includes("/api/tags") ? "application/json" : "text/html",
			content: url.includes("/api/tags")
				? JSON.stringify({ models: [{ name: "gemma4:31b" }] })
				: `<html><head><meta name="description" content="Not Ollama" /></head></html>`,
		}));
		expect(await handleOllama("https://ollama.com/llama3", 5000)).toBeNull();
	});

	it("refuses a model whose page request lands on another page", async () => {
		// A 200 that is not the model's own page (here the library index) confirms no model.
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => ({
			ok: true,
			status: 200,
			finalUrl: url.includes("/api/tags") ? url : "https://ollama.com/library",
			contentType: url.includes("/api/tags") ? "application/json" : "text/html",
			content: url.includes("/api/tags")
				? JSON.stringify({ models: [{ name: "gemma4:31b" }] })
				: `<html><head><meta name="description" content="Browse Ollama" /></head></html>`,
		}));
		expect(await handleOllama("https://ollama.com/not-a-model", 5000)).toBeNull();
	});

	it("accepts a tag page that lands on its own path with a trailing slash", async () => {
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		const fallback = loadPage.getMockImplementation()!;
		loadPage.mockImplementation(async (url, options) => {
			if (url === TAG_PAGE_URL) {
				return {
					ok: true,
					status: 200,
					finalUrl: `${TAG_PAGE_URL}/`,
					contentType: "text/html",
					content: "<html></html>",
				};
			}
			return fallback(url, options);
		});
		const result = await handleOllama("https://ollama.com/llama3:8b", 5000);
		expect(result?.content).toContain("**Tag:** llama3:8b");
	});

	it("takes no other tag's size or parameters for a tag the index does not list", async () => {
		// Live: gemma4:e4b is linked from the model page, and the index lists only gemma4:31b.
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({
						models: [{ name: "gemma4:31b", size: 58_300_000_000, details: { parameter_size: "31B" } }],
					}),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><body><span x-test-size>31b</span><a href="/library/gemma4:e4b">e4b</a></body></html>`,
			};
		});
		const result = await handleOllama("https://ollama.com/gemma4:e4b", 5000);
		expect(result?.content).toContain("**Tag:** gemma4:e4b");
		expect(result?.content).not.toContain("**Size");
		expect(result?.content).not.toContain("**Parameters:**");
	});

	// The live /library/gemma4:e4b page, trimmed: its file rows link /library/gemma4:e4b/blobs/<digest>,
	// and its sizes are plain text: a total per runtime (mlx 9.5GB, llamacpp 6.6GB) and each file's
	// (the Q4_K_M weights 5.5GB), not x-test-size badges.
	const E4B_TAG_PAGE = `<!doctype html><html><head><title>gemma4:e4b</title>
		<meta name="description" content="Gemma 4 models are designed to deliver frontier-level performance at each size."/>
		</head><body><a href="/library/gemma4">gemma4</a>
		<p>mlx</p><p>eb2177adf764 · 9.5GB</p><p>llamacpp</p><p>dc35e8d9c606 · 6.6GB</p>
		<p>model · parameters 7.52B · quantization Q4_K_M 5.5GB</p>
		<a href="/library/gemma4:e4b/blobs/03323dd1c0e2">json</a>
		<a href="/library/gemma4:e4b/blobs/05612e54110f">model</a></body></html>`;

	function mockE4bSite(index: object[]) {
		return vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: index }),
				};
			}
			if (url === "https://ollama.com/library/gemma4:e4b") {
				return { ok: true, status: 200, finalUrl: url, contentType: "text/html", content: E4B_TAG_PAGE };
			}
			return { ok: false, status: 502, finalUrl: url, contentType: "text/html", content: "502" };
		});
	}

	it("lists no blob link as a tag when the tag page stands in", async () => {
		mockE4bSite([]);
		const result = await handleOllama("https://ollama.com/gemma4:e4b", 5000);
		expect(result?.content).toContain("**Tag:** gemma4:e4b");
		expect(result?.content).not.toContain("blobs");
		expect(result?.content).toContain("**Available Tags:** `gemma4:e4b`");
	});

	it("takes no size from a tag page, whose sizes are per runtime", async () => {
		mockE4bSite([]);
		const result = await handleOllama("https://ollama.com/gemma4:e4b", 5000);
		expect(result?.finalUrl).toBe("https://ollama.com/library/gemma4:e4b");
		expect(result?.content).not.toContain("**Size");
		expect(result?.content).not.toMatch(/9\.5GB|6\.6GB|5\.5GB/);
	});

	it("reads parameter badges from the tag page when it stands in for the model page", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [] }),
				};
			}
			if (url === "https://ollama.com/library/llama3:8b") {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "text/html",
					content: `<html><body><span x-test-size>8b</span></body></html>`,
				};
			}
			return { ok: false, status: 502, finalUrl: url, contentType: "text/html", content: "502" };
		});
		const result = await handleOllama("https://ollama.com/llama3:8b", 5000);
		expect(result?.content).toContain("**Parameters:** 8B");
	});

	it("lists the confirmed tag and the model page's tags beside the cloud index's", async () => {
		// Live: gemma4:e4b is linked from the model page, and the index lists only gemma4:31b.
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "gemma4:31b" }] }),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><body><a href="/library/gemma4:e2b">e2b</a><a href="/library/gemma4:e4b">e4b</a></body></html>`,
			};
		});
		const result = await handleOllama("https://ollama.com/GEMMA4:E4B", 5000);
		expect(result?.content).toContain("**Available Tags:** `gemma4:31b`, `gemma4:e2b`, `gemma4:e4b`");
	});

	// A canonical or namespaced link renders whatever its tag, as before; its tag joins the listed
	// tags only when a source confirms it (live: /library/llama3:bogus answers 404).
	function mockUnconfirmedTag(modelPage: string, tagPage: string) {
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "gemma4:31b" }] }),
				};
			}
			if (url === modelPage) {
				// A library page links /library/<model>:<tag>; a namespaced one /<ns>/<model>:<tag>.
				const path = new URL(modelPage).pathname;
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "text/html",
					content: `<html><body><a href="${path}:latest">latest</a></body></html>`,
				};
			}
			return { ok: false, status: 404, finalUrl: url, contentType: "text/html", content: "404" };
		});
		return { loadPage, tagPage };
	}

	it("lists no unconfirmed tag of a canonical link", async () => {
		const { loadPage, tagPage } = mockUnconfirmedTag(
			"https://ollama.com/library/llama3",
			"https://ollama.com/library/llama3:bogus",
		);
		const result = await handleOllama("https://ollama.com/library/llama3:bogus", 5000);
		expect(result?.content).toContain("**Tag (not found on ollama.com):** llama3:bogus");
		expect(result?.content).not.toContain("**Tag:**");
		expect(result?.content).toContain("**Available Tags:** `llama3:latest`");
		expect(result?.content).not.toContain("`llama3:bogus`");
		expect(loadPage.mock.calls.map(([url]) => url)).toContain(tagPage);
	});

	it("lists no unconfirmed tag of a namespaced link", async () => {
		mockUnconfirmedTag("https://ollama.com/mattw/mistral", "https://ollama.com/mattw/mistral:bogus");
		const result = await handleOllama("https://ollama.com/mattw/mistral:bogus", 5000);
		expect(result?.content).toContain("**Tag (not found on ollama.com):** mattw/mistral:bogus");
		expect(result?.content).toContain("**Available Tags:** `mattw/mistral:latest`");
		expect(result?.content).not.toContain("`mattw/mistral:bogus`");
		expect(result?.content).not.toContain("`mistral:bogus`");
	});

	it("confirms a namespaced tag through its page's own tag links", async () => {
		// Live: huihui_ai/deepseek-r1-abliterated links its tags as /huihui_ai/deepseek-r1-abliterated:<tag>.
		const page = "https://ollama.com/huihui_ai/deepseek-r1-abliterated";
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "gemma4:31b" }] }),
				};
			}
			if (url === page) {
				const links = ["latest", "1.5b", "7b", "8b"].map(
					tag => `<a href="/huihui_ai/deepseek-r1-abliterated:${tag}">${tag}</a>`,
				);
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "text/html",
					content: `<html><body>${links.join("")}</body></html>`,
				};
			}
			return { ok: false, status: 502, finalUrl: url, contentType: "text/html", content: "502" };
		});

		const result = await handleOllama("https://ollama.com/huihui_ai/deepseek-r1-abliterated:8b", 5000);

		expect(result?.content).toContain("**Tag:** huihui_ai/deepseek-r1-abliterated:8b");
		expect(result?.content).toContain(
			"**Available Tags:** `huihui_ai/deepseek-r1-abliterated:latest`, `huihui_ai/deepseek-r1-abliterated:1.5b`, `huihui_ai/deepseek-r1-abliterated:7b`, `huihui_ai/deepseek-r1-abliterated:8b`",
		);
		expect(loadPage.mock.calls.map(([url]) => url)).not.toContain(`${page}:8b`);
	});

	it("renders a canonical link whose tag page lands on a path that does not decode", async () => {
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		const fallback = loadPage.getMockImplementation()!;
		loadPage.mockImplementation(async (url, options) => {
			if (url === TAG_PAGE_URL) {
				return {
					ok: true,
					status: 200,
					finalUrl: "https://ollama.com/library/llama3:%zz",
					contentType: "text/html",
					content: "<html></html>",
				};
			}
			return fallback(url, options);
		});

		const result = await handleOllama("https://ollama.com/library/llama3:8b", 5000);

		expect(result?.content).toContain("**Tag (unconfirmed):** llama3:8b");
	});

	it("gives the tag page only the handler's remaining time", async () => {
		// The model page and the index answer at once and confirm nothing; the tag page never answers
		// on its own. The handler's 0.3 s budget must end it, where a fresh timeout per request (and
		// loadPage's retries) would leave it waiting; a real deadline is the behaviour under test.
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		const fallback = loadPage.getMockImplementation()!;
		loadPage.mockImplementation(async (url, options) => {
			if (url === TAG_PAGE_URL) {
				const { promise, reject } = Promise.withResolvers<never>();
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				return promise;
			}
			return fallback(url, options);
		});

		const result = await handleOllama("https://ollama.com/library/llama3:8b", 0.3);

		expect(result?.content).toContain("**Tag (unconfirmed):** llama3:8b");
		const tagCall = loadPage.mock.calls.find(([url]) => url === TAG_PAGE_URL);
		expect(tagCall?.[1]?.timeout).toBeLessThanOrEqual(0.3);
	});

	/** A handler run where the model page answers after `elapsedMs` on the monotonic clock. */
	async function tagTimeoutAfter(elapsedMs: number, wallStepMs = 0): Promise<number | undefined> {
		let mono = 1_000_000;
		let wall = 1_700_000_000_000;
		vi.spyOn(performance, "now").mockImplementation(() => mono);
		vi.spyOn(Date, "now").mockImplementation(() => wall);
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		const fallback = loadPage.getMockImplementation()!;
		loadPage.mockImplementation(async (url, options) => {
			if (url === "https://ollama.com/library/llama3") {
				mono += elapsedMs;
				wall += elapsedMs + wallStepMs;
			}
			return fallback(url, options);
		});

		await handleOllama("https://ollama.com/library/llama3:8b", 1);

		return loadPage.mock.calls.find(([url]) => url === TAG_PAGE_URL)?.[1]?.timeout;
	}

	it("gives the tag page only the time the first two requests left", async () => {
		// The handler keeps its deadline on the monotonic clock (performance.now); the model page
		// answers after 0.6 s of the 1 s budget there, so the tag page gets 0.4 s, not a fresh 1 s.
		expect(await tagTimeoutAfter(600)).toBeCloseTo(0.4, 6);
	});

	it("keeps the tag page's time when the wall clock steps either way", async () => {
		// A wall-clock step (NTP, a suspend) during the read changes neither the time left nor
		// whether the tag page is asked.
		expect(await tagTimeoutAfter(600, -3_600_000)).toBeCloseTo(0.4, 6);
		vi.restoreAllMocks();
		expect(await tagTimeoutAfter(600, 3_600_000)).toBeCloseTo(0.4, 6);
	});

	it("reports a missing tag only for a 404 on the tag's own page", async () => {
		for (const finalUrl of ["https://example.org/not-the-tag", "https://ollama.com/library/llama3:%zz"]) {
			const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
			const fallback = loadPage.getMockImplementation()!;
			loadPage.mockImplementation(async (url, options) =>
				url === TAG_PAGE_URL
					? { ok: false, status: 404, finalUrl, contentType: "text/html", content: "404" }
					: fallback(url, options),
			);

			const result = await handleOllama("https://ollama.com/library/llama3:8b", 5000);

			expect(result?.content).toContain("**Tag (unconfirmed):** llama3:8b");
			vi.restoreAllMocks();
		}
	});

	/** A namespaced model page with `html` as its body; the tag page answers 404. */
	function mockNamespacedPage(html: string) {
		const page = "https://ollama.com/testns/model.v1-instruct";
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [] }),
				};
			}
			if (url === page) {
				return { ok: true, status: 200, finalUrl: url, contentType: "text/html", content: html };
			}
			return { ok: false, status: 404, finalUrl: url, contentType: "text/html", content: "404" };
		});
		return { loadPage, tagPageUrl: `${page}:8b` };
	}

	it("confirms a tag only through a real anchor's href, as a browser parses the page", async () => {
		const notLinks = [
			`<div data-href="/testns/model.v1-instruct:8b">8b</div>`,
			`<!-- <a href="/testns/model.v1-instruct:8b">8b</a> -->`,
			`<a title='see href="/testns/model.v1-instruct:8b"' href="/testns/model.v1-instruct:latest">latest</a>`,
			// An attribute is decoded once: this href is the relative path `&#x2F;testns/…`, not /testns/….
			`<a href="&amp;#x2F;testns/model.v1-instruct:8b">8b</a>`,
			// A template's content is inert: it is not on the rendered page.
			`<template><a href="/testns/model.v1-instruct:8b">8b</a></template>`,
		];
		for (const html of notLinks) {
			const { loadPage, tagPageUrl } = mockNamespacedPage(`<html><body>${html}</body></html>`);

			const result = await handleOllama("https://ollama.com/testns/model.v1-instruct:8b", 5000);

			expect(result?.content, html).toContain("**Tag (not found on ollama.com):** testns/model.v1-instruct:8b");
			expect(loadPage.mock.calls.map(([url]) => url)).toContain(tagPageUrl);
			vi.restoreAllMocks();
		}

		const links = [
			// A quoted `>` in an attribute before href ends no tag.
			`<a title="a > b" href="/testns/model.v1-instruct:8b">8b</a>`,
			// One character reference decodes to the path a browser resolves.
			`<a href="&#x2F;testns/model.v1-instruct:8b">8b</a>`,
			// An anchor after a closed template is on the page.
			`<template><p>x</p></template><a href="/testns/model.v1-instruct:8b">8b</a>`,
		];
		for (const html of links) {
			const { loadPage, tagPageUrl } = mockNamespacedPage(`<html><body>${html}</body></html>`);

			const result = await handleOllama("https://ollama.com/testns/model.v1-instruct:8b", 5000);

			expect(result?.content, html).toContain("**Tag:** testns/model.v1-instruct:8b");
			expect(loadPage.mock.calls.map(([url]) => url)).not.toContain(tagPageUrl);
			vi.restoreAllMocks();
		}
	});

	it("lists no tag link that carries a query or a fragment", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => ({
			ok: true,
			status: 200,
			finalUrl: url,
			contentType: url.includes("/api/tags") ? "application/json" : "text/html",
			content: url.includes("/api/tags")
				? JSON.stringify({ models: [] })
				: `<html><body><a href="/library/llama3:8b">8b</a><a href="/library/llama3:8b?x=1">q</a><a href="/library/llama3:70b#f">f</a></body></html>`,
		}));
		const result = await handleOllama("https://ollama.com/llama3", 5000);
		expect(result?.content).toMatch(/^\*\*Available Tags:\*\* `llama3:8b`$/m);
	});

	it("refuses an empty model name", async () => {
		// /library/ answers 200 with the library index ("Browse Ollama"), no model.
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => ({
			ok: true,
			status: 200,
			finalUrl: url,
			contentType: "text/html",
			content: `<html><head><meta name="description" content="Browse Ollama" /></head></html>`,
		}));
		expect(await handleOllama("https://ollama.com/:", 5000)).toBeNull();
		expect(loadPage).not.toHaveBeenCalled();
	});

	it("refuses a tag whose page request lands on another page", async () => {
		const loadPage = mockSources({ modelPage: "silent", index: false, tagPage: 404 });
		const fallback = loadPage.getMockImplementation()!;
		loadPage.mockImplementation(async (url, options) => {
			if (url === TAG_PAGE_URL) {
				// A redirect to the untagged model page answers 200 but confirms no tag.
				return {
					ok: true,
					status: 200,
					finalUrl: "https://ollama.com/library/llama3",
					contentType: "text/html",
					content: "<html></html>",
				};
			}
			return fallback(url, options);
		});
		expect(await handleOllama("https://ollama.com/llama3:8b", 5000)).toBeNull();
	});

	it("accepts a model-page link when the tags index holds malformed entries", async () => {
		const loadPage = mockSources({ modelPage: "links", index: false, tagPage: 502 });
		const fallback = loadPage.getMockImplementation()!;
		loadPage.mockImplementation(async (url, options) => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [null, "llama3:8b", { name: 7 }] }),
				};
			}
			return fallback(url, options);
		});
		const result = await handleOllama("https://ollama.com/llama3:8b", 5000);
		expect(result?.content).toContain("**Tag:** llama3:8b");
	});

	it("confirms a tag in another case through the model page's links", async () => {
		const loadPage = mockSources({ modelPage: "links", index: false, tagPage: 502 });
		const result = await handleOllama("https://ollama.com/Llama3:8B", 5000);
		expect(result?.content).toContain("**Tag:** Llama3:8B");
		expect(loadPage.mock.calls.map(([url]) => url)).not.toContain("https://ollama.com/library/Llama3:8B");
	});

	it("reports the confirmed tag's metadata whatever the link's case", async () => {
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({
						models: [
							{ name: "gpt-oss:20b", size: 12_800_000_000, details: { parameter_size: "20B" } },
							{ name: "gpt-oss:120b", size: 60_800_000_000, details: { parameter_size: "120B" } },
						],
					}),
				};
			}
			return { ok: true, status: 200, finalUrl: url, contentType: "text/html", content: "<html></html>" };
		});
		const result = await handleOllama("https://ollama.com/GPT-OSS:20b", 5000);
		expect(result?.content).toContain("**Tag:** GPT-OSS:20b");
		expect(result?.content).toContain("**Parameters:** 20B");
		// The index's sizes are Ollama Cloud's, not the library download's, and say so.
		expect(result?.content).toMatch(/\*\*Size \(cloud index\):\*\* /);
		expect(result?.content).not.toContain("range");
		expect(loadPage.mock.calls.map(([url]) => url)).not.toContain("https://ollama.com/library/GPT-OSS:20b");
	});

	it("falls through to the page fetch when the tags API is down", async () => {
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: false,
					status: 500,
					finalUrl: url,
					contentType: "application/json",
					content: "Internal Error",
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><head><meta name="description" content="Offline model page" /></head></html>`,
			};
		});

		const result = await handleOllama("https://ollama.com/offline-model", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("# offline-model");
		expect(loadPage).toHaveBeenCalledTimes(2);
	});

	it("returns null when page fetch fails and tags API returns no matching models", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "mistral:latest" }] }),
				};
			}
			return {
				ok: false,
				status: 404,
				finalUrl: url,
				contentType: "text/html",
				content: "404 Not Found",
			};
		});

		const result = await handleOllama("https://ollama.com/llama3", 5000);
		expect(result).toBeNull();
	});

	it("scrapes root single-segment official model URL (e.g. /llama3)", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({
						models: [
							{
								name: "llama3:8b",
								size: 4700000000,
								details: { parameter_size: "8.0B" },
							},
							{
								name: "llama3:latest",
								size: 4700000000,
								details: { parameter_size: "8.0B" },
							},
							{
								name: "llama3:70b",
								size: 40000000000,
								details: { parameter_size: "70.6B" },
							},
						],
					}),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `
					<html>
						<head>
							<meta name="description" content="Meta Llama 3 &amp; next-gen AI" />
						</head>
						<body>
							<span x-test-size>8B</span>
							<span x-test-size>70B</span>
						</body>
					</html>
				`,
			};
		});

		const result = await handleOllama("https://ollama.com/llama3", 5000);
		expect(result).not.toBeNull();
		expect(result?.method).toBe("ollama");
		expect(result?.contentType).toBe("text/markdown");
		expect(result?.content).toContain("# llama3");
		expect(result?.content).toContain("Meta Llama 3 & next-gen AI");
		expect(result?.content).toContain("**Model:** llama3");
		expect(result?.content).toContain("**Parameters:** 8.0B, 70.6B, 8B, 70B");
		expect(result?.content).toContain("**Size range (cloud index):**");
		// :latest must sort first in available tags
		expect(result?.content).toContain("`llama3:latest`, `llama3:70b`, `llama3:8b`");
		expect(result?.notes).toContain("Fetched via Ollama API");
	});

	it("handles specific tagged model URL and filters details for tag", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({
						models: [
							{
								name: "deepseek-r1:8b",
								size: 4900000000,
								details: { parameter_size: "8B" },
							},
							{
								name: "deepseek-r1:70b",
								size: 43000000000,
								details: { parameter_size: "70B" },
							},
						],
					}),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><head><meta name="description" content="DeepSeek R1 reasoning model" /></head></html>`,
			};
		});

		const result = await handleOllama("https://ollama.com/deepseek-r1:8b", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("# deepseek-r1");
		expect(result?.content).toContain("**Tag:** deepseek-r1:8b");
		expect(result?.content).toContain("**Parameters:** 8B");
		expect(result?.content).toMatch(/\*\*Size \(cloud index\):\*\*\s*\d+(\.\d+)?\s*GB/i);
	});

	it("handles namespaced model URLs (e.g. /mattw/mistral:7b)", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({
						models: [
							{
								name: "mattw/mistral:7b",
								size: 4100000000,
								details: { parameter_size: "7B" },
							},
						],
					}),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><head><meta property="og:description" content="Custom tuned Mistral" /></head></html>`,
			};
		});

		const result = await handleOllama("https://ollama.com/mattw/mistral:7b", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("# mattw/mistral");
		expect(result?.content).toContain("**Model:** mattw/mistral");
		expect(result?.content).toContain("**Tag:** mattw/mistral:7b");
		expect(result?.content).toContain("Custom tuned Mistral");
	});

	it("falls back to HTML extracted tags and metadata when tags API is unavailable", async () => {
		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: false,
					status: 500,
					finalUrl: url,
					contentType: "application/json",
					content: "Internal Error",
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `
					<html>
						<head>
							<meta name="description" content="Community model &quot;Special&quot;" />
						</head>
						<body>
							<span x-test-size>13B</span>
							<a href="/library/special-model:latest">latest</a>
							<a href="/library/special-model:13b">13b</a>
						</body>
					</html>
				`,
			};
		});

		const result = await handleOllama("https://ollama.com/library/special-model", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("# special-model");
		expect(result?.content).toContain('Community model "Special"');
		expect(result?.content).toContain("**Parameters:** 13B");
		expect(result?.content).toContain("`special-model:latest`, `special-model:13b`");
	});

	it("still renders canonical URLs missing from the tags index", async () => {
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models: [{ name: "unrelated:latest" }] }),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><head><meta name="description" content="Canonical model page" /></head></html>`,
			};
		});

		const result = await handleOllama("https://ollama.com/library/canonical-model", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("# canonical-model");
		expect(loadPage).toHaveBeenCalledTimes(2);
	});

	it("still renders shorthand URLs when the tags payload is malformed", async () => {
		const loadPage = vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: "not json at all",
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><head><meta name="description" content="Malformed index page" /></head></html>`,
			};
		});

		const result = await handleOllama("https://ollama.com/malformed-model", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("# malformed-model");
		expect(loadPage).toHaveBeenCalledTimes(2);
	});

	it("elides tags when there are more than 40 available tags", async () => {
		const models = Array.from({ length: 45 }, (_, i) => ({
			name: `big-model:v${i + 1}`,
		}));

		vi.spyOn(scrapers, "loadPage").mockImplementation(async url => {
			if (url.includes("/api/tags")) {
				return {
					ok: true,
					status: 200,
					finalUrl: url,
					contentType: "application/json",
					content: JSON.stringify({ models }),
				};
			}
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				content: `<html><head><meta name="description" content="Model with many tags" /></head></html>`,
			};
		});

		const result = await handleOllama("https://ollama.com/library/big-model", 5000);
		expect(result).not.toBeNull();
		expect(result?.content).toContain("[…5 tags elided…]");
	});
});
