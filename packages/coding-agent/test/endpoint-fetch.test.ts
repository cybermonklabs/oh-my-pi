import { describe, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { endpointFetch } from "@oh-my-pi/pi-coding-agent/config/endpoint-fetch";

describe("endpointFetch", () => {
	test("takes a URL with its RequestInit, keeps them across a same-origin redirect, and refuses a Request", async () => {
		const seen: Array<{
			url: string;
			method?: string;
			body?: unknown;
			signal?: AbortSignal | null;
			tag: string | null;
		}> = [];
		const base: FetchImpl = async (input, init) => {
			seen.push({
				url: String(input),
				method: init?.method,
				body: init?.body,
				signal: init?.signal,
				tag: new Headers(init?.headers).get("x-litellm-tags"),
			});
			return seen.length === 1
				? new Response(null, { status: 307, headers: { location: "https://gateway.example/moved" } })
				: new Response("ok");
		};
		const fetch = endpointFetch(base, "https://gateway.example/v1", async () => ({ "x-litellm-tags": "account:a" }));
		const controller = new AbortController();
		const response = await fetch("https://gateway.example/v1/models", {
			method: "POST",
			body: "{}",
			signal: controller.signal,
		});
		const refused = await fetch(new Request("https://gateway.example/v1/models")).then(
			() => "sent",
			(error: unknown) => (error instanceof TypeError ? "refused" : String(error)),
		);
		expect({
			status: response.status,
			hops: seen.map(({ url, method, body, signal, tag }) => [url, method, body, signal === controller.signal, tag]),
			refused,
		}).toEqual({
			status: 200,
			hops: [
				["https://gateway.example/v1/models", "POST", "{}", true, "account:a"],
				["https://gateway.example/moved", "POST", "{}", true, "account:a"],
			],
			refused: "refused",
		});
	});
});
