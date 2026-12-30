/**
 * The local stand-ins the auth-gateway caching files run against (helpers/caching-upstream.ts),
 * checked on the wire: the fake Anthropic upstream refuses what the Messages API refuses, so a
 * malformed provider cannot read as a cache hit, and the gateway keeps the Codex
 * `prompt_cache_key` a client sends, so two keys do not share one cache.
 */
import { describe, expect, it } from "bun:test";
import { LOCAL_CODEX_MODEL, startCachingUpstream, startLocalCachingGateway } from "./helpers/caching-upstream";

/** About 2,000 tokens: a prefix the API caches (1,024 at least). */
const LONG_TEXT = "This is a model caching test on a long stable prefix. ".repeat(150);

describe("fake Anthropic upstream", () => {
	const ask = (url: string, body: Record<string, unknown>) =>
		fetch(`${url}/v1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const request = (cacheControl: unknown, extra: Record<string, unknown> = {}) => ({
		model: "claude-sonnet-4-5",
		max_tokens: 4,
		system: [{ type: "text", text: LONG_TEXT, cache_control: cacheControl }],
		messages: [{ role: "user", content: "Respond with the single word: alpha" }],
		...extra,
	});

	it("writes the cache for a valid breakpoint and refuses an invalid one with a 400, counting nothing", async () => {
		const upstream = startCachingUpstream();
		try {
			const ok = await ask(upstream.url, request({ type: "ephemeral" }));
			await ok.text();
			expect(ok.status).toBe(200);
			expect(upstream.requests[0]?.usage.cacheWrite).toBeGreaterThan(1024);

			const invalid = await ask(upstream.url, request({ type: "invalid-breakpoint-type" }));
			expect(invalid.status).toBe(400);
			expect(await invalid.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message:
						"system.0.cache_control: Input tag 'invalid-breakpoint-type' found using 'type' does not match any of the expected tags: 'ephemeral'",
				},
			});
			// The refused request reads and writes no cache.
			expect(upstream.requests.length).toBe(1);
		} finally {
			upstream.stop();
		}
	});

	it("refuses each request the Messages schema refuses, with the live API's text, and takes each it allows", async () => {
		const upstream = startCachingUpstream();
		try {
			const ephemeral = { type: "ephemeral" };
			const marked = (count: number) =>
				Array.from({ length: count }, (_, i) => ({ type: "text", text: `block ${i}`, cache_control: ephemeral }));
			const user = (content: unknown) => ({ messages: [{ role: "user", content }] });
			const tool = (fields: Record<string, unknown>) => ({ tools: [fields] });
			const unknownBlockText =
				"messages.0.content.0: Input tag 'unrecognizable' found using 'type' does not match any of the expected tags: " +
				"'bash_code_execution_tool_result', 'code_execution_tool_result', 'connector_text', 'container_upload', " +
				"'document', 'image', 'mid_conv_system', 'redacted_thinking', 'search_result', 'server_tool_use', 'text', " +
				"'text_editor_code_execution_tool_result', 'thinking', 'tool_result', 'tool_search_tool_result', 'tool_use', " +
				"'web_fetch_tool_result', 'web_search_tool_result'";
			// Each with the text the live API answered through the model gateway (2026-12-29), or undefined where
			// the gateway's answer is not the API's: it rewrites ttls, and answers a missing model and a system role
			// itself.
			const refused: Array<[string, Record<string, unknown>, string | undefined]> = [
				[
					"an unknown ttl",
					request({ type: "ephemeral", ttl: "10m" }),
					"system.0.cache_control.ephemeral.ttl: Input should be '5m' or '1h'",
				],
				[
					"a cache_control key the schema lacks",
					request({ type: "ephemeral", scope: "global" }),
					"system.0.cache_control.ephemeral.scope: Extra inputs are not permitted",
				],
				[
					"a cache_control that is not an object",
					request("ephemeral"),
					"system.0.cache_control: Input should be an object",
				],
				[
					"a 1h breakpoint after a 5m one",
					request(
						ephemeral,
						user([{ type: "text", text: "alpha", cache_control: { type: "ephemeral", ttl: "1h" } }]),
					),
					undefined,
				],
				["no model", request(ephemeral, { model: undefined }), undefined],
				[
					"a negative max_tokens",
					request(ephemeral, { max_tokens: -1 }),
					"max_tokens: must be greater than or equal to 0",
				],
				["no messages", request(ephemeral, { messages: [] }), "messages: at least one message is required"],
				[
					"a message role the API lacks",
					request(ephemeral, { messages: [{ role: "system", content: "x" }] }),
					undefined,
				],
				[
					"a turn that holds only an empty text block (the API drops it, which leaves no message)",
					request(ephemeral, user([{ type: "text", text: "" }])),
					"messages: at least one message is required",
				],
				[
					"a system block that is not text",
					request(ephemeral, { system: [{ type: "image" }] }),
					"system.0.type: Input should be 'text'",
				],
				[
					"a tool with no name",
					request(ephemeral, tool({ input_schema: { type: "object" } })),
					"tools.0.custom.name: Field required",
				],
				[
					"an empty user string",
					request(ephemeral, user("")),
					"messages.0: user messages must have non-empty content",
				],
				[
					"a user turn with no blocks",
					request(ephemeral, user([])),
					"messages.0: user messages must have non-empty content",
				],
				[
					"a content block of a type the API lacks",
					request(ephemeral, user([{ type: "unrecognizable", text: "alpha" }])),
					unknownBlockText,
				],
				[
					"a tool name the pattern refuses",
					request(ephemeral, tool({ name: "bad name!", input_schema: { type: "object" } })),
					"tools.0.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'",
				],
				[
					"a tool name of 129 characters",
					request(ephemeral, tool({ name: "a".repeat(129), input_schema: { type: "object" } })),
					"tools.0.custom.name: String should have at most 128 characters",
				],
				[
					"a custom tool with no input_schema",
					request(ephemeral, tool({ name: "probe_tool" })),
					"tools.0.custom.input_schema: Field required",
				],
				[
					"a top-level cache_control of a type the schema lacks",
					request(undefined, { cache_control: { type: "broken" } }),
					"cache_control: Input tag 'broken' found using 'type' does not match any of the expected tags: 'ephemeral'",
				],
				[
					"a top-level cache_control beside 4 breakpoints (it takes a fifth slot)",
					request(undefined, { system: marked(4), cache_control: ephemeral }),
					"A maximum of 4 blocks with cache_control may be provided. Found 5.",
				],
				[
					"a top-level cache_control whose ttl differs from the last block's breakpoint",
					request(undefined, {
						...user([{ type: "text", text: "alpha", cache_control: { type: "ephemeral", ttl: "1h" } }]),
						cache_control: ephemeral,
					}),
					"Top-level cache_control has ttl='5m' but the target block already has cache_control with ttl='1h'. When both are specified on the same block, they must have matching TTLs.",
				],
			];
			for (const [what, body, message] of refused) {
				const response = await ask(upstream.url, body);
				const answer = (await response.json()) as { error?: { message?: string } };
				expect({ what, status: response.status }).toEqual({ what, status: 400 });
				if (message !== undefined) expect({ what, message: answer.error?.message }).toEqual({ what, message });
			}
			expect(upstream.requests.length).toBe(0);

			// Controls: the forms the schema allows are answered.
			const allowed: Array<[string, Record<string, unknown>]> = [
				["a 1h ttl", request({ type: "ephemeral", ttl: "1h" })],
				["a null cache_control", request(null)],
				["no cache_control", request(undefined)],
				["a string system", request(undefined, { system: LONG_TEXT })],
				[
					"an empty assistant string between user turns",
					request(ephemeral, {
						messages: [
							{ role: "user", content: "alpha" },
							{ role: "assistant", content: "" },
							{ role: "user", content: "beta" },
						],
					}),
				],
				[
					"an empty assistant turn between user turns",
					request(ephemeral, {
						messages: [
							{ role: "user", content: "alpha" },
							{ role: "assistant", content: [] },
							{ role: "user", content: "beta" },
						],
					}),
				],
				[
					"an empty text block beside a text block",
					request(
						ephemeral,
						user([
							{ type: "text", text: "alpha" },
							{ type: "text", text: "" },
						]),
					),
				],
				[
					"a tool name of 128 characters",
					request(ephemeral, tool({ name: "a".repeat(128), input_schema: { type: "object" } })),
				],
				[
					"a top-level cache_control beside 3 breakpoints",
					request(undefined, { system: marked(3), cache_control: ephemeral }),
				],
				[
					"a top-level cache_control with the last block's own ttl",
					request(undefined, {
						...user([{ type: "text", text: "alpha", cache_control: ephemeral }]),
						cache_control: ephemeral,
					}),
				],
			];
			for (const [what, body] of allowed) {
				const response = await ask(upstream.url, body);
				await response.text();
				expect({ what, status: response.status }).toEqual({ what, status: 200 });
			}
		} finally {
			upstream.stop();
		}
	});

	it("writes the prefix up to the last block for a top-level cache_control alone, and a repeat reads it", async () => {
		const upstream = startCachingUpstream();
		try {
			const automatic = request(undefined, { cache_control: { type: "ephemeral" } });
			for (const body of [automatic, automatic]) {
				const response = await ask(upstream.url, body);
				await response.text();
				expect(response.status).toBe(200);
			}
			const [first, second] = upstream.requests.map(request => request.usage);
			// As the live API answered (1,973 written, then 1,973 read): the whole prefix, system and turn.
			expect(first?.cacheWrite).toBeGreaterThan(1024);
			expect(second).toEqual({ input: first?.input ?? -1, cacheRead: first?.cacheWrite ?? -1, cacheWrite: 0 });
		} finally {
			upstream.stop();
		}
	});

	it("reads with a top-level cache_control the prefix an explicit breakpoint on the last block wrote", async () => {
		const upstream = startCachingUpstream();
		try {
			const turn = { role: "user", content: [{ type: "text", text: "Respond with the single word: alpha" }] };
			const explicit = request(undefined, {
				system: LONG_TEXT,
				messages: [{ ...turn, content: [{ ...turn.content[0], cache_control: { type: "ephemeral" } }] }],
			});
			const automatic = request(undefined, {
				system: LONG_TEXT,
				messages: [turn],
				cache_control: { type: "ephemeral" },
			});
			for (const body of [explicit, automatic]) {
				const response = await ask(upstream.url, body);
				await response.text();
				expect(response.status).toBe(200);
			}
			expect(upstream.requests.map(request => request.usage.cacheWrite > 1024)).toEqual([true, false]);
			expect(upstream.requests[1]?.usage.cacheRead).toBe(upstream.requests[0]?.usage.cacheWrite);
		} finally {
			upstream.stop();
		}
	});
});

describe("local caching gateway, Codex", () => {
	it("keeps two client prompt cache keys apart: the second key gets no hit from the first", async () => {
		await using local = await startLocalCachingGateway();
		const instructions = "Follow the test instructions exactly and reply with the requested single word. ".repeat(
			150,
		);
		const call = async (key: string) => {
			const response = await fetch(`${local.url}/v1/responses`, {
				method: "POST",
				headers: { authorization: `Bearer ${local.token}`, "content-type": "application/json" },
				body: JSON.stringify({
					model: LOCAL_CODEX_MODEL,
					instructions,
					max_output_tokens: 64,
					prompt_cache_key: key,
					input: [{ role: "user", content: "Respond with the single word: alpha" }],
				}),
			});
			await response.text();
			expect(response.status).toBe(200);
		};
		await call("first-client-key");
		await call("second-client-key");
		await call("second-client-key");
		const requests = local.upstream.requests;
		expect(requests.map(request => request.wire)).toEqual(["codex", "codex", "codex"]);
		expect(requests.map(request => request.body.prompt_cache_key)).toEqual([
			"first-client-key",
			"second-client-key",
			"second-client-key",
		]);
		expect(requests.map(request => request.usage.cacheRead > 0)).toEqual([false, false, true]);
		// Control: the repeated key reads the cached prefix.
		expect(requests[2]?.usage.cacheRead).toBeGreaterThan(1024);
	});
});
