import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { printableEvent } from "../../src/modes/print-mode";
import type { AgentSessionEvent } from "../../src/session/agent-session";

/** A bearer with a quote and a backslash, which the credential file's JSON holds escaped. */
const QUOTED = 'printed"Quoted\\Bearer04';
const FILE_TEXT = JSON.stringify({ url: "https://fixture-broker.example", token: QUOTED });
/** The bearer JSON-escaped once, twice and three times, as a printed line holds the file's JSON inside JSON. */
const ESCAPED = [1, 2, 3].map(levels => {
	let text = QUOTED;
	for (let level = 0; level < levels; level++) text = JSON.stringify(text).slice(1, -1);
	return text;
});

let dir = "";
let previousTokenFile: string | undefined;

beforeAll(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-print-encoded-bearer-"));
	const file = path.join(dir, "broker.json");
	await fs.writeFile(file, FILE_TEXT, { mode: 0o600 });
	previousTokenFile = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
	process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
	await resolveAuthBrokerConfig({ agentDir: dir });
});

afterAll(async () => {
	if (previousTokenFile === undefined) delete process.env.OMP_AUTH_BROKER_TOKEN_FILE;
	else process.env.OMP_AUTH_BROKER_TOKEN_FILE = previousTokenFile;
	await fs.rm(dir, { recursive: true, force: true });
});

/** Each string `value` holds, keys included, at any depth, and the strings of each one that is JSON text. */
function readingsOf(value: unknown): string[] {
	if (typeof value === "string") {
		try {
			return [value, ...readingsOf(JSON.parse(value))];
		} catch {
			return [value];
		}
	}
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) => [key, ...readingsOf(child)]);
}

describe("a JSON print-mode line of a tool that read the credential file, whose bearer holds a quote and a backslash", () => {
	it("holds the bearer in no form, and no JSON it holds parses back to the bearer", () => {
		const content = [
			{ type: "text", text: FILE_TEXT },
			{ type: "text", text: JSON.stringify({ output: FILE_TEXT }) },
		];
		const events: AgentSessionEvent[] = [
			{ type: "tool_execution_end", toolCallId: "call_read", toolName: "read", result: { content } },
			{
				type: "message_end",
				message: {
					role: "toolResult",
					toolCallId: "call_read",
					toolName: "read",
					content: [{ type: "text", text: FILE_TEXT }],
					isError: false,
					timestamp: 1,
				},
			},
		];
		for (const event of events) {
			const line = JSON.stringify(printableEvent(event));
			expect(line).toContain("fixture-broker.example");
			expect([QUOTED, ...ESCAPED].filter(form => line.includes(form))).toEqual([]);
			expect(readingsOf(line).filter(reading => reading.includes(QUOTED))).toEqual([]);
		}
	});
});
