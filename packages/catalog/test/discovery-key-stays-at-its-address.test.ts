import { describe, expect, it } from "bun:test";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";

const GATEWAY = "https://gateway.example/v1";
const KEYS = ["key-at-the-gateway", "tp-key-at-the-gateway"];

describe("model discovery of a built-in provider at another address", () => {
	it.each(PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId))(
		"%s sends its key to that address alone, and in no URL",
		async providerId => {
			const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === providerId)!;
			const sent: string[] = [];
			for (const apiKey of KEYS) {
				const fetch = async (input: string | URL | Request, init?: RequestInit) => {
					const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
					const carried = [request.url, ...request.headers.values(), await request.text()].join(" ");
					const { host } = new URL(request.url);
					if (request.url.includes(apiKey) || (carried.includes(apiKey) && host !== "gateway.example")) {
						sent.push(`${request.method} ${host}`);
					}
					return Response.json({ data: [], models: [] });
				};
				const options = descriptor.createModelManagerOptions({ apiKey, baseUrl: GATEWAY, fetch });
				// An empty list is an error to some providers; the requests before it are what counts here.
				await options.fetchDynamicModels?.()?.catch(() => null);
			}
			expect(sent).toEqual([]);
		},
	);
});
