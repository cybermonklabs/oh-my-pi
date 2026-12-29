import { describe, expect, test } from "bun:test";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import schema from "../src/config/mcp-schema.json" with { type: "json" };

function validate(document: unknown): boolean {
	return isJsonSchemaValueValid(schema, document);
}

/** `${NAME}` placeholder as written in a config file. */
const placeholder = (body: string) => `\${${body}}`;

describe("mcp-schema.json", () => {
	test("validates a stdio server config with lazy, enabled, timeout, and auth", () => {
		expect(
			validate({
				mcpServers: {
					example: {
						command: "my-server",
						lazy: true,
						enabled: false,
						timeout: 5000,
						auth: { type: "apikey", credentialId: "cred-1" },
					},
				},
			}),
		).toBe(true);
	});

	test("validates an http server config with a url and lazy", () => {
		expect(
			validate({
				mcpServers: {
					example: { type: "http", url: "https://example.com/mcp", lazy: true },
				},
			}),
		).toBe(true);
	});

	test("rejects an unknown top-level property", () => {
		expect(
			validate({
				mcpServers: {
					example: { command: "my-server" },
				},
				notARealField: true,
			}),
		).toBe(false);
	});

	test("rejects a stdio server that also sets url", () => {
		expect(
			validate({
				mcpServers: {
					example: { command: "my-server", url: "https://example.com/mcp" },
				},
			}),
		).toBe(false);
	});

	test("rejects an http server without a url", () => {
		expect(
			validate({
				mcpServers: {
					example: { type: "http" },
				},
			}),
		).toBe(false);
	});

	// PR #9793 review: discovery coerces `lazy` string forms via
	// `parseMcpBooleanField` (and ${ENV_VAR} substitution happens before the
	// parse), so the schema must accept exactly those — and reject strings
	// the parser would drop, which would silently start the server eagerly.
	test("validates lazy string literals discovery can coerce", () => {
		for (const lazy of [
			"true",
			"false",
			"1",
			"0",
			placeholder("MCP_LAZY"),
			placeholder("MCP_LAZY:-1"),
			placeholder("MCP_LAZY:-false"),
		]) {
			expect(
				validate({
					mcpServers: {
						example: { command: "my-server", lazy },
					},
				}),
			).toBe(true);
		}
	});

	test("rejects a lazy string discovery cannot coerce", () => {
		for (const lazy of [
			"yes",
			`junk${placeholder("MCP_LAZY")}`,
			`${placeholder("MCP_LAZY")}junk`,
			placeholder("MCP_LAZY:yes"),
			placeholder("MCP_LAZY:-yes"),
			placeholder("MCP_LAZY:-"),
		]) {
			expect(
				validate({
					mcpServers: {
						example: { command: "my-server", lazy },
					},
				}),
			).toBe(false);
		}
	});

	// PR #9793 review (Codex, config/mcp-schema.json:115-117): the standalone
	// mcp.json provider expands env placeholders across the whole server
	// config (not just `lazy`) before parseMcpBooleanField runs, so
	// `"enabled": "${MCP_ENABLED}"` already resolves through discovery; the
	// schema restricted `enabled` to `boolean` and rejected every string form
	// `lazy` accepts, even though the same parser now handles both fields.
	test("validates enabled string literals discovery can coerce", () => {
		for (const enabled of ["true", "false", "1", "0", placeholder("MCP_ENABLED"), placeholder("MCP_ENABLED:-1")]) {
			expect(
				validate({
					mcpServers: {
						example: { command: "my-server", enabled },
					},
				}),
			).toBe(true);
		}
	});

	test("rejects an enabled string discovery cannot coerce", () => {
		expect(
			validate({
				mcpServers: {
					example: { command: "my-server", enabled: "yes" },
				},
			}),
		).toBe(false);
	});
});
