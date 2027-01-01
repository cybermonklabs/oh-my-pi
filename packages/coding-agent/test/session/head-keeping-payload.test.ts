import { describe, expect, test } from "bun:test";
import { carriesToolCredentials, payloadKeepsHead } from "../../src/session/head-keeping-payload";

const SYSTEM = ["System block one.", "System block two."];
const developer = (text: string) => ({ role: "developer", content: text });
const user = { role: "user", content: [{ type: "input_text", text: "Hello." }] };
const tool = { type: "function", name: "read", parameters: {} };
const mcp = { type: "mcp", server_label: "docs", server_url: "https://mcp.example/sse" };

describe("carriesToolCredentials", () => {
	test("an MCP declaration with an authorization or headers carries credentials", () => {
		expect(carriesToolCredentials([tool, { ...mcp, authorization: "token" }])).toBe(true);
		expect(carriesToolCredentials([{ ...mcp, headers: { Authorization: "Bearer token" } }])).toBe(true);
	});

	test("plain tools, an MCP declaration without credentials, and no tools carry none", () => {
		expect(carriesToolCredentials([tool, mcp, { ...mcp, headers: {} }])).toBe(false);
		expect(carriesToolCredentials(undefined)).toBe(false);
	});
});

describe("payloadKeepsHead", () => {
	test("a full request that leads with the system prompt keeps the head", () => {
		expect(
			payloadKeepsHead({ tools: [tool], input: [developer(SYSTEM[0]!), developer(SYSTEM[1]!), user] }, SYSTEM),
		).toBe(true);
	});

	test("the explicit message form of a leading developer item keeps the head", () => {
		const lead = { type: "message", role: "developer", content: [{ type: "input_text", text: SYSTEM[0] }] };
		expect(payloadKeepsHead({ input: [lead, user] }, SYSTEM)).toBe(true);
	});

	test("a hook's item in front of the system prompt keeps the head", () => {
		expect(payloadKeepsHead({ input: [user, developer(SYSTEM[0]!), developer(SYSTEM[1]!)] }, SYSTEM)).toBe(true);
	});

	test("a full request that no longer sends the system prompt keeps no head", () => {
		expect(payloadKeepsHead({ input: [user] }, SYSTEM)).toBe(false);
		expect(payloadKeepsHead({ input: [user, developer("Some other text.")] }, SYSTEM)).toBe(false);
	});

	test("tools that carry MCP credentials keep no head, on a full or a delta request", () => {
		const tools = [tool, { ...mcp, authorization: "token" }];
		expect(payloadKeepsHead({ tools, input: [developer(SYSTEM[0]!), user] }, SYSTEM)).toBe(false);
		expect(payloadKeepsHead({ tools, previous_response_id: "resp_1", input: [user] }, SYSTEM)).toBe(false);
	});

	test("a delta request, a head with no system prompt and a body that is not an object keep the head", () => {
		expect(payloadKeepsHead({ previous_response_id: "resp_1", input: [user] }, SYSTEM)).toBe(true);
		expect(payloadKeepsHead({ input: [user] }, [])).toBe(true);
		expect(payloadKeepsHead(undefined, SYSTEM)).toBe(true);
	});
});
