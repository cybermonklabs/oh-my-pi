import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	refreshProviderOAuthToken,
	registerOAuthProvider,
	unregisterOAuthProviders,
} from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";

const SOURCE = "oauth-refresh-login-routing-test";

afterEach(() => {
	unregisterOAuthProviders(SOURCE);
	vi.restoreAllMocks();
});

function refuseNetwork(): string[] {
	const calls: string[] = [];
	const handler = async (input: string | URL | Request): Promise<Response> => {
		calls.push(input instanceof Request ? input.url : String(input));
		throw new TypeError("network disabled in this test");
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	return calls;
}

describe("refresh through the login recorded on a stored grant", () => {
	it("refreshes a recorded login without a refresher through the provider it is stored under", async () => {
		refuseNetwork();
		// An earlier omp recorded `loginProvider` on every login stored under another provider, also on
		// `zai-coding-plan`, whose rule never refreshes: the `zai` provider's hook owns its key.
		const earlierRow: OAuthCredentials = {
			access: "id.secret",
			refresh: "",
			expires: 0,
			email: "user@example.com",
			accountId: "account-id",
			loginProvider: "zai-coding-plan",
		};
		await expect(refreshProviderOAuthToken("zai", earlierRow, undefined, "auth-recovery")).rejects.toThrow(
			/run \/login zai-coding-plan again/,
		);
	});

	it("refreshes a grant that an extension login minted through that login's refresher", async () => {
		const calls = refuseNetwork();
		const refreshed: Array<{ access: string; reason: string | undefined }> = [];
		registerOAuthProvider({
			id: "acme-alias",
			name: "Acme alias",
			sourceId: SOURCE,
			storeCredentialsAs: "anthropic",
			login: async () => ({ access: "access-acme", refresh: "refresh-acme", expires: Date.now() - 1 }),
			refreshToken: async (credentials, _signal, reason) => {
				refreshed.push({ access: credentials.access, reason });
				return { ...credentials, access: "access-acme-refreshed", expires: Date.now() + 3_600_000 };
			},
		});
		const stored: OAuthCredentials = {
			access: "access-acme",
			refresh: "refresh-acme",
			expires: Date.now() - 1,
			loginProvider: "acme-alias",
		};
		const result = await refreshProviderOAuthToken("anthropic", stored, undefined, "auth-recovery");
		expect(result.access).toBe("access-acme-refreshed");
		expect(refreshed).toEqual([{ access: "access-acme", reason: "auth-recovery" }]);
		expect(calls).toEqual([]);
	});
});
