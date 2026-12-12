import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { type ApiKeySource, fetchWithApiKeyReread, setApiKeySource } from "@oh-my-pi/pi-ai/utils/api-key-reread";

describe("the rewrite at each send of an aging key", () => {
	afterEach(() => {
		setApiKeySource(undefined);
		vi.restoreAllMocks();
	});

	// The fetch every inference send goes through (`transportFetch`): without the setting, a send is not slowed.
	for (const installed of [false, true]) {
		it(`${installed ? "with a source whose values the send does not carry" : "with no source installed"}, hands the send to the base fetch in the same tick, with the caller's own init, and reads no source`, () => {
			const current = vi.fn<ApiKeySource["current"]>(async () => ["fresh", "value"].join("-"));
			if (installed) setApiKeySource({ values: new Map([[["aged", "value"].join("-"), "aged-source"]]), current });
			const seen: Array<RequestInit | undefined> = [];
			const base: FetchImpl = async (_input, init) => {
				seen.push(init);
				return new Response("ok");
			};
			const init: RequestInit = {
				method: "POST",
				headers: { Authorization: `Bearer ${["other", "value"].join("-")}`, "Content-Type": "application/json" },
			};
			void fetchWithApiKeyReread(base)("https://acme.example.com/v1/models?key=unrelated", init);
			expect(seen).toHaveLength(1);
			expect(seen[0]).toBe(init);
			expect(current).not.toHaveBeenCalled();
		});
	}
});
