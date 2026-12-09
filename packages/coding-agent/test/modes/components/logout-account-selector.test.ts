import { afterAll, afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as registry from "@oh-my-pi/pi-ai/registry";
import * as authRules from "@oh-my-pi/pi-catalog/compat/auth";
import type { LogoutAccount } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/logout-account-selector";
import { AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	listLogoutAccounts,
	listLogoutProviders,
	logoutCredential,
	toLogoutAccounts,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/logout";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { LogoutAccountSelector } from "../../../src/ui/overlays/pickers/logout-account-selector";
import { findKind, mountOverlay } from "../../helpers/overlay-terminal";
import { isAutoDisabledCredential } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const PROVIDER = "anthropic";
const CONNECTIONS = "https://accounts.example.com/connections";
const DISCONNECT_LABEL = "Disconnect account at host";
const MANAGE_LABEL = "Manage connections";
const storedAccount = (id: number, email: string): StoredAuthCredential => ({
	id,
	provider: PROVIDER,
	disabledCause: null,
	credential: {
		type: "oauth",
		access: "synthetic-access",
		refresh: `synthetic-refresh-${id}`,
		expires: Date.now() + 60_000,
		email,
		accountId: `internal-account-${id}`,
	},
});

afterEach(() => vi.restoreAllMocks());

describe("logout account selector", () => {
	it("starts on the active stored account and selects that credential", () => {
		const rows = [storedAccount(11, "a@example.com"), storedAccount(12, "b@example.com")];
		const accounts = toLogoutAccounts(PROVIDER, rows, { activeIdentity: { accountId: "internal-account-12" } });
		const selected: number[] = [];
		const term = mountOverlay(
			() =>
				LogoutAccountSelector({
					provider: "Anthropic",
					accounts,
					onSelect: account => selected.push(account.credentialId),
					onOpenConnection: () => {},
					onCancel: () => {},
				}),
			{ columns: 100 },
		);
		try {
			const rendered = term.screen().join("\n");
			expect(rendered).toContain("b@example.com (active)");
			expect(rendered.indexOf("b@example.com")).toBeLessThan(rendered.indexOf("a@example.com"));
			term.press("enter");
		} finally {
			term.dispose();
		}

		expect(selected).toEqual([12]);
	});

	it("shows the connected email and routes both native actions and terminal shortcuts separately", () => {
		const policy = spyOn(authRules, "authPolicyFor").mockReturnValue({
			id: PROVIDER,
			name: "Example subscription",
			apiKeyFormat: "bearer",
			signOut: { hook: "example", label: DISCONNECT_LABEL },
			manageUrl: CONNECTIONS,
			manageLabel: MANAGE_LABEL,
		});
		let accounts: LogoutAccount[];
		try {
			accounts = toLogoutAccounts(PROVIDER, [storedAccount(77, "me@example.com")]);
		} finally {
			policy.mockRestore();
		}
		const actions: string[] = [];
		const links: string[] = [];
		const term = mountOverlay(() =>
			LogoutAccountSelector({
				provider: "Example subscription",
				accounts,
				onSelect: (account, action) => actions.push(`${account.credentialId}:${action}`),
				onOpenConnection: url => links.push(url),
				onCancel: () => {},
			}),
		);
		try {
			const rendered = term.screen().join("\n");
			for (const shown of [
				"me@example.com  Connected",
				"Sign out on this device",
				DISCONNECT_LABEL,
				MANAGE_LABEL,
				CONNECTIONS,
			]) {
				expect(rendered).toContain(shown);
			}
			expect(rendered).not.toMatch(/internal-account|77|oauth/i);
			term.press("enter");
			term.press("f5");
			term.press("f6");

			const layers = term.surface.layer();
			const picker = findKind(layers[0]!, "picker")!;
			const native = picker.props() as TspPickerProps;
			expect(native.items).toEqual([{ id: "77", label: "me@example.com", detail: "Connected" }]);
			expect(native.actions?.map(action => action.label)).toEqual([
				"Sign out on this device",
				DISCONNECT_LABEL,
				MANAGE_LABEL,
				"Close",
			]);
			const path = pathTo(layers, picker);
			for (const act of ["confirm", "disconnect", "manage"]) {
				bubbleEvent(path, { type: "action", key: "picker", act, mods: [] });
			}
		} finally {
			term.dispose();
		}

		expect(actions).toEqual(["77:sign-out-local", "77:disconnect", "77:sign-out-local", "77:disconnect"]);
		expect(links).toEqual([CONNECTIONS, CONNECTIONS]);
	});

	it("signs out locally without revoking, but disconnect attempts revocation before removing the account", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const revoked: string[] = [];
		const original = registry.getProviderDefinition;
		const provider = spyOn(registry, "getProviderDefinition").mockImplementation(id => {
			const definition = original(id);
			if (id !== PROVIDER || !definition) return definition;
			return {
				...definition,
				signOut: async credential => {
					revoked.push(credential.refresh);
					throw new Error("The host did not confirm revocation");
				},
			};
		});
		try {
			await authStorage.credentials.upsert(PROVIDER, storedAccount(1, "first@example.com").credential);
			await authStorage.credentials.upsert(PROVIDER, storedAccount(2, "second@example.com").credential);
			const rows = authStorage.credentials.list(PROVIDER);
			const first = rows.find(
				row => row.credential.type === "oauth" && row.credential.email === "first@example.com",
			)!;
			const second = rows.find(row => row.id !== first.id)!;
			const session = {
				modelRegistry: { authStorage, refreshProvider: async () => {} },
				sessionId: "logout-test",
				refreshScopedModels: async () => {},
			};

			expect(await logoutCredential(session, PROVIDER, first.id, "sign-out-local")).toMatchObject({ removed: true });
			expect(await logoutCredential(session, PROVIDER, first.id, "disconnect")).toEqual({ removed: false });
			expect(revoked).toEqual([]);
			expect(authStorage.credentials.list(PROVIDER).map(row => row.id)).toEqual([second.id]);

			expect(await logoutCredential(session, PROVIDER, second.id, "disconnect")).toEqual({
				removed: true,
				signOutError: "The host did not confirm revocation",
			});
			expect(revoked).toEqual(["synthetic-refresh-2"]);
			expect(authStorage.credentials.list(PROVIDER)).toEqual([]);
		} finally {
			provider.mockRestore();
			authStorage.close();
		}
	});
	it("lists a failure-disabled login as removable and retires it on logout", async () => {
		await using temp = await TempDir.create("@logout-disabled-");
		const authStorage = await AuthStorage.create(temp.join("auth.db"));
		try {
			await authStorage.credentials.set("anthropic", [
				{
					type: "oauth",
					access: "access",
					refresh: "refresh",
					expires: Date.now() + 60_000,
					email: "disabled@example.test",
					orgId: "org-disabled",
				},
			]);
			const id = authStorage.credentials.list("anthropic")[0]!.id;
			await authStorage.credentials.disable(id, "oauth refresh failed: invalid_grant");
			const accounts = await listLogoutAccounts(authStorage, "anthropic", "logout-session");
			expect(accounts).toHaveLength(1);
			expect(accounts[0]?.label).toContain("(disabled)");
			expect(accounts).toEqual([
				expect.objectContaining({
					credentialId: id,
					active: false,
					label: expect.stringContaining("disabled@example.test"),
					detail: expect.stringContaining("disabled"),
				}),
			]);
			const registry = new ModelRegistry(authStorage, temp.join("models.yml"));
			vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
			const session = { modelRegistry: registry, sessionId: "logout-session", refreshScopedModels: async () => {} };
			expect((await logoutCredential(session, "anthropic", id)).removed).toBe(true);
			expect((await authStorage.credentials.listDisabled("anthropic")).some(isAutoDisabledCredential)).toBe(false);
			expect(await listLogoutAccounts(authStorage, "anthropic", "logout-session")).toEqual([]);
		} finally {
			authStorage.close();
		}
	});

	it("lists the stored accounts and providers when the tombstone lookup fails", async () => {
		// If this regresses, an auth broker that cannot answer the tombstone lookup leaves the user
		// unable to remove even an active account: the selector only reports that it could not load them.
		await using temp = await TempDir.create("@logout-lookup-failed-");
		const authStorage = await AuthStorage.create(temp.join("auth.db"));
		try {
			await authStorage.credentials.set("anthropic", [
				{
					type: "oauth",
					access: "access",
					refresh: "refresh",
					expires: Date.now() + 60_000,
					email: "active@example.test",
				},
			]);
			const id = authStorage.credentials.list("anthropic")[0]!.id;
			vi.spyOn(authStorage.credentials, "listDisabled").mockRejectedValue(new Error("auth broker unreachable"));

			expect(await listLogoutAccounts(authStorage, "anthropic", "logout-session")).toEqual([
				expect.objectContaining({ credentialId: id, label: expect.stringContaining("active@example.test") }),
			]);
			expect([...(await listLogoutProviders(authStorage))]).toEqual(["anthropic"]);
		} finally {
			authStorage.close();
		}
	});

	it("lists one account when a recoverable tombstone names the same login as an active row", async () => {
		// If this regresses, /logout offers the account twice — once plain and once "(disabled)" —
		// after the user logged in again, and removing the disabled row removes nothing of theirs.
		await using temp = await TempDir.create("@logout-relogin-");
		const authStorage = await AuthStorage.create(temp.join("auth.db"));
		try {
			await authStorage.credentials.set("anthropic", [
				{
					type: "oauth",
					access: "access",
					refresh: "refresh",
					expires: Date.now() + 60_000,
					email: "relogin@example.test",
					orgId: "org-relogin",
				},
			]);
			const id = authStorage.credentials.list("anthropic")[0]!.id;
			// The login a failure tore down before the user logged in again, as a broker that predates
			// `identityKey` reports it: the account's identity, no store key to compare.
			vi.spyOn(authStorage.credentials, "listDisabled").mockResolvedValue([
				{
					id: id + 100,
					provider: "anthropic",
					type: "oauth",
					email: "relogin@example.test",
					orgId: "org-relogin",
					cause: "oauth refresh failed: invalid_grant",
				},
			]);

			const accounts = await listLogoutAccounts(authStorage, "anthropic", "logout-session");

			expect(accounts.map(account => account.credentialId)).toEqual([id]);
			expect(accounts[0]?.label).not.toContain("(disabled)");
		} finally {
			authStorage.close();
		}
	});

	it("lists a recoverable tombstone of another member of the active login's organization beside it", async () => {
		// If this regresses, another member's login in the same organization hides this member's failure-disabled
		// one: /logout cannot remove it, and its sessions keep waiting for its key.
		await using temp = await TempDir.create("@logout-org-member-");
		const authStorage = await AuthStorage.create(temp.join("auth.db"));
		try {
			await authStorage.credentials.set("anthropic", [
				{
					type: "oauth",
					access: "access",
					refresh: "refresh",
					expires: Date.now() + 60_000,
					email: "member-b@example.test",
					orgId: "org-shared",
				},
			]);
			const id = authStorage.credentials.list("anthropic")[0]!.id;
			// Member A's login a failure tore down, as a broker that predates `identityKey` reports it.
			vi.spyOn(authStorage.credentials, "listDisabled").mockResolvedValue([
				{
					id: id + 100,
					provider: "anthropic",
					type: "oauth",
					email: "member-a@example.test",
					orgId: "org-shared",
					cause: "oauth refresh failed: invalid_grant",
				},
			]);

			const accounts = await listLogoutAccounts(authStorage, "anthropic", "logout-session");

			expect(accounts).toEqual([
				expect.objectContaining({ credentialId: id, label: expect.stringContaining("member-b@example.test") }),
				expect.objectContaining({
					credentialId: id + 100,
					active: false,
					label: expect.stringContaining("member-a@example.test"),
				}),
			]);
		} finally {
			authStorage.close();
		}
	});

	/** Another account's login beside the active one, sharing one identifier with it and differing in another. */
	const sharedIdentifierAccounts = [
		{
			account: "Codex Team seat that shares the active login's account id",
			provider: "openai-codex",
			active: { email: "seat-b@example.test", accountId: "acct-team" },
			failed: { email: "seat-a@example.test", accountId: "acct-team" },
		},
		{
			account: "Anthropic organization of the active login's email",
			provider: "anthropic",
			active: { email: "shared@example.test", orgId: "org-live" },
			failed: { email: "shared@example.test", orgId: "org-dead" },
		},
	];

	for (const { account, provider, active, failed } of sharedIdentifierAccounts) {
		it(`lists a recoverable tombstone of another ${account} beside it`, async () => {
			// If this regresses, the active login hides the other account's failure-disabled one when the broker
			// predates `identityKey`: /logout cannot remove it, and its sessions keep waiting for its key.
			await using temp = await TempDir.create("@logout-shared-identifier-");
			const authStorage = await AuthStorage.create(temp.join("auth.db"));
			try {
				await authStorage.credentials.set(provider, [
					{ type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 60_000, ...active },
				]);
				const id = authStorage.credentials.list(provider)[0]!.id;
				// The other account's login a failure tore down, as a broker that predates `identityKey` reports it.
				vi.spyOn(authStorage.credentials, "listDisabled").mockResolvedValue([
					{ id: id + 100, provider, type: "oauth", ...failed, cause: "oauth refresh failed: invalid_grant" },
				]);

				const accounts = await listLogoutAccounts(authStorage, provider, "logout-session");

				expect(accounts.map(row => [row.credentialId, row.label.endsWith("(disabled)")])).toEqual([
					[id, false],
					[id + 100, true],
				]);
			} finally {
				authStorage.close();
			}
		});
	}

	for (const explicitProvider of [true, false]) {
		it(`offers and removes a failure-disabled login through the ${explicitProvider ? "account" : "provider"} selector`, async () => {
			await using temp = await TempDir.create("@logout-selector-disabled-");
			const authStorage = await AuthStorage.create(temp.join("auth.db"));
			try {
				await Settings.init({ inMemory: true });
				await authStorage.credentials.set("anthropic", [
					{
						type: "oauth",
						access: "access",
						refresh: "refresh",
						expires: Date.now() + 60_000,
						email: "disabled@example.test",
					},
				]);
				const id = authStorage.credentials.list("anthropic")[0]!.id;
				await authStorage.credentials.disable(id, "oauth refresh failed: invalid_grant");
				const registry = new ModelRegistry(authStorage, temp.join("models.yml"));
				vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
				vi.spyOn(registry, "getApiKeyForProvider").mockResolvedValue(undefined);
				const completed = Promise.withResolvers<void>();
				const ctx = createInteractiveModeContext({
					// The logout path refreshes the session's scoped models after the removal.
					session: { modelRegistry: registry, sessionId: "logout-session", refreshScopedModels: async () => {} },
					showError: error => completed.reject(new Error(error)),
				});
				const present = ctx.present.bind(ctx);
				vi.spyOn(ctx, "present").mockImplementation((factory, options) => {
					const block = present(factory, options);
					completed.resolve();
					return block;
				});
				const controller = new SelectorController(ctx);
				const term = attachTerminal(ctx);
				try {
					let opened = 0;
					const accountOpened = Promise.withResolvers<void>();
					const show = ctx.showEditorAreaDialog.bind(ctx);
					ctx.showEditorAreaDialog = (view, options) => {
						const handle = show(view, options);
						if (++opened === (explicitProvider ? 1 : 2)) accountOpened.resolve();
						return handle;
					};
					void completed.promise.catch(() => {});
					await controller.showOAuthSelector("logout", explicitProvider ? "anthropic" : undefined);
					if (!explicitProvider) {
						expect(opened).toBe(1);
						term.type("anthropic");
						term.press("enter");
						await accountOpened.promise;
						expect(opened).toBe(2);
					}
					term.render();
					expect(term.screen().join("\n")).toContain("(disabled)");
					term.press("enter");
					await completed.promise;
					expect((await authStorage.credentials.listDisabled("anthropic")).some(isAutoDisabledCredential)).toBe(
						false,
					);
				} finally {
					term.dispose();
				}
			} finally {
				authStorage.close();
			}
		});
	}
});
