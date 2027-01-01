import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { OAuthLoginController } from "@oh-my-pi/pi-ai/auth/types";
import { refreshOAuthToken } from "@oh-my-pi/pi-ai/registry/oauth";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const CONSOLE_CLIENT_ID = "41077d10-94b8-4194-be48-d251e9eb21b4";
const SUBSCRIPTION_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CONSOLE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const TOKEN_URLS = new Set([CONSOLE_TOKEN_URL, "https://api.anthropic.com/v1/oauth/token"]);

afterEach(() => {
	vi.restoreAllMocks();
});

interface TokenCall {
	url: string;
	body: Record<string, string>;
	status: number;
}

/**
 * A fake Anthropic token endpoint on global `fetch`. Each refresh token belongs to the client that
 * minted it; another client presenting it gets `invalid_grant`, as the real endpoint answers.
 * Every other request is refused.
 */
function fakeTokenEndpoint(grants: Record<string, string> = {}) {
	const owners = new Map(Object.entries(grants));
	const calls: TokenCall[] = [];
	let minted = 0;
	const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);
		if (!TOKEN_URLS.has(url)) throw new TypeError(`network disabled in this test: ${url}`);
		const raw = String(init?.body ?? "");
		const body: Record<string, string> = raw.trimStart().startsWith("{")
			? JSON.parse(raw)
			: Object.fromEntries(new URLSearchParams(raw));
		if (body.grant_type === "refresh_token" && owners.get(body.refresh_token) !== body.client_id) {
			calls.push({ url, body, status: 400 });
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}
		minted += 1;
		const refresh = `refresh-minted-${minted}`;
		owners.set(refresh, body.client_id);
		calls.push({ url, body, status: 200 });
		return Response.json({
			access_token: `access-minted-${minted}`,
			refresh_token: refresh,
			expires_in: 28800,
			account: { uuid: "account-id", email_address: "user@example.com" },
			organization: { uuid: "org-id", name: "Example Org" },
			workspace: { id: "wrkspc_example", name: "Claude Code" },
		});
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	return calls;
}

function loginController(): OAuthLoginController & { authUrl(): URL } {
	let authUrl = "";
	return {
		onAuth: info => {
			authUrl = info.url;
		},
		onPrompt: async () => "",
		onManualCodeInput: async () => `code-123#${new URL(authUrl).searchParams.get("state")}`,
		authUrl: () => new URL(authUrl),
	};
}

describe("anthropic console oauth", () => {
	const fixture = diskAuthFixture();

	function rows() {
		using db = new Database(fixture.dbPath, { readonly: true });
		return db
			.query(
				"SELECT id, identity_key, disabled_cause FROM auth_credentials WHERE provider = 'anthropic' ORDER BY id",
			)
			.all();
	}

	it("signs in under anthropic, records the Console login, and refreshes it through the Console client", async () => {
		const calls = fakeTokenEndpoint();
		const ctrl = loginController();
		await fixture.auth.oauth.login("anthropic-console", ctrl);

		const authorize = ctrl.authUrl();
		expect(authorize.origin + authorize.pathname).toBe("https://platform.claude.com/oauth/authorize");
		expect(authorize.searchParams.get("client_id")).toBe(CONSOLE_CLIENT_ID);
		expect(authorize.searchParams.get("scope")).toBe("user:profile user:inference");
		expect(calls).toEqual([
			{
				url: CONSOLE_TOKEN_URL,
				body: expect.objectContaining({ grant_type: "authorization_code", client_id: CONSOLE_CLIENT_ID }),
				status: 200,
			},
		]);

		const stored = fixture.auth.credentials.get("anthropic");
		if (stored?.type !== "oauth") throw new Error("expected an anthropic oauth credential");
		expect(stored).toMatchObject({
			loginProvider: "anthropic-console",
			workspaceId: "wrkspc_example",
			orgId: "org-id",
		});
		expect(rows()).toEqual([
			{ id: 1, identity_key: "email:user@example.com|org:org-id|workspace:wrkspc_example", disabled_cause: null },
		]);

		// Refresh is asked for the provider the grant is stored under; the recorded login routes it.
		const refreshed = await refreshOAuthToken("anthropic", stored);
		expect(calls[1]).toEqual({
			url: CONSOLE_TOKEN_URL,
			body: expect.objectContaining({
				grant_type: "refresh_token",
				client_id: CONSOLE_CLIENT_ID,
				refresh_token: "refresh-minted-1",
			}),
			status: 200,
		});
		expect(refreshed.access).toBe("access-minted-2");
	});

	it("signs in beside the same organization's subscription login and keeps both", async () => {
		fakeTokenEndpoint();
		const identity = { email: "user@example.com", accountId: "account-id", orgId: "org-id" };
		await fixture.store.upsertAuthCredential("anthropic", oauthCredential("subscription", identity));
		await fixture.auth.reload();

		await fixture.auth.oauth.login("anthropic-console", loginController());

		expect(rows()).toEqual([
			{ id: 1, identity_key: "email:user@example.com|org:org-id", disabled_cause: null },
			{ id: 2, identity_key: "email:user@example.com|org:org-id|workspace:wrkspc_example", disabled_cause: null },
		]);
		expect(fixture.auth.credentials.list("anthropic").map(({ credential }) => credential)).toEqual([
			expect.objectContaining({ access: "access-subscription" }),
			expect.objectContaining({ access: "access-minted-1", loginProvider: "anthropic-console" }),
		]);
	});

	it("refreshes an expired Console login beside the same organization's subscription login, and keeps both", async () => {
		const calls = fakeTokenEndpoint({
			"refresh-subscription": SUBSCRIPTION_CLIENT_ID,
			"refresh-console": CONSOLE_CLIENT_ID,
		});
		const expired = Date.now() - 3_600_000;
		const identity = { email: "user@example.com", accountId: "account-id", orgId: "org-id", expires: expired };
		await fixture.store.upsertAuthCredential("anthropic", oauthCredential("subscription", identity));
		const consoleLogin: OAuthCredential = {
			...oauthCredential("console", identity),
			workspaceId: "wrkspc_example",
			loginProvider: "anthropic-console",
		};
		await fixture.store.upsertAuthCredential("anthropic", consoleLogin);
		await fixture.auth.reload();

		expect(await fixture.auth.keys.get("anthropic")).toMatch(/^access-minted-\d$/);

		const consoleRefreshes = calls.filter(call => call.body.refresh_token === "refresh-console");
		expect(consoleRefreshes).toEqual([
			{
				url: CONSOLE_TOKEN_URL,
				body: expect.objectContaining({ grant_type: "refresh_token", client_id: CONSOLE_CLIENT_ID }),
				status: 200,
			},
		]);
		expect(calls.every(call => call.status === 200)).toBe(true);
		expect(rows()).toEqual([
			{ id: 1, identity_key: "email:user@example.com|org:org-id", disabled_cause: null },
			{ id: 2, identity_key: "email:user@example.com|org:org-id|workspace:wrkspc_example", disabled_cause: null },
		]);
		const [subscription, console_] = fixture.store.listAuthCredentials("anthropic").map(row => row.credential);
		expect(subscription).toMatchObject({ refresh: expect.stringMatching(/^refresh-minted-/) });
		expect(subscription).not.toHaveProperty("loginProvider");
		expect(console_).toMatchObject({
			loginProvider: "anthropic-console",
			workspaceId: "wrkspc_example",
			refresh: expect.stringMatching(/^refresh-minted-/),
		});
	});

	it("records no login of its own for a 1-year sign-in kept under anthropic, which never refreshes", async () => {
		fakeTokenEndpoint();
		await fixture.auth.oauth.login("anthropic-long-lived", loginController());
		const stored = fixture.auth.credentials.get("anthropic");
		if (stored?.type !== "oauth") throw new Error("expected an anthropic oauth credential");
		expect(stored.access).toBe("access-minted-1");
		expect(stored).not.toHaveProperty("loginProvider");
	});
});
