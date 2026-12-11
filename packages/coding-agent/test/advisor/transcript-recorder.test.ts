/**
 * Contracts: AdvisorTranscriptRecorder persists the advisor agent's turns to a
 * subagent-style JSONL (`<session>/__advisor.jsonl`) so the advisor model's usage
 * is attributed in stats and its transcript shows in the Agent Hub.
 * The transcript is masked by the store masking binding of the session's own
 * manager, including values listed only in that binding's agent directory, in
 * whichever storage the owning session supplies.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	ADVISOR_TRANSCRIPT_FILENAME,
	AdvisorTranscriptRecorder,
	advisorTranscriptFilename,
	loadAdvisorTranscriptCosts,
} from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

/** Listed only in the secrets.yml of the agent dir the session's manager is bound to. */
const AGENT_DIR_VALUE = "vb4-synthetic-advisor-dir-6172";

interface AdvisorEntry {
	type?: string;
	id?: unknown;
	message?: { role?: string; model?: string; usage?: { input?: number }; synthetic?: boolean; attribution?: string };
}

let dir: string;
let sessionFile: string;
let transcript: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "advisor-recorder-"));
	sessionFile = path.join(dir, "sess.jsonl");
	transcript = path.join(dir, "sess", ADVISOR_TRANSCRIPT_FILENAME);
});

afterEach(() => removeWithRetries(dir));

const recorder = (filename?: string) =>
	new AdvisorTranscriptRecorder(
		() => sessionFile,
		() => dir,
		filename,
	);

/** Message entries (skipping the session header) of an advisor JSONL. */
async function readMessages(file = transcript): Promise<AdvisorEntry[]> {
	const entries: AdvisorEntry[] = (await Bun.file(file).text())
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	return entries.filter(entry => entry.type === "message");
}

const countRole = async (role: string) => (await readMessages()).filter(m => m.message?.role === role).length;

function assistantMessage(text: string, inputTokens: number, cost = 0, provider = "anthropic"): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider,
		model: "test-advisor-model",
		usage: {
			input: inputTokens,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputTokens + 3,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp: 1,
	} as AgentMessage;
}

const textMessage = (role: string, text: string, timestamp = 1) =>
	({ role, content: [{ type: "text", text }], timestamp }) as unknown as AgentMessage;
const DELTA = "### Session update";

describe("AdvisorTranscriptRecorder", () => {
	it("persists assistant usage and synthetic agent-attributed user deltas, skipping other kinds", async () => {
		const r = recorder();
		r.record(textMessage("user", DELTA));
		r.record(textMessage("developer", "noise"));
		r.record(assistantMessage("reviewing", 42));
		await r.close();

		const [user, assistant] = await readMessages();
		expect(user.message).toMatchObject({ role: "user", synthetic: true, attribution: "agent" });
		expect(assistant.message).toMatchObject({ role: "assistant", model: "test-advisor-model", usage: { input: 42 } });
		// Stats keys on a non-empty entry id.
		expect(assistant.id).toEqual(expect.stringMatching(/.+/));
		expect(await readMessages()).toHaveLength(2);
	});

	it("routes later turns to the new session file after a switch", async () => {
		sessionFile = path.join(dir, "first.jsonl");
		const r = recorder();
		r.record(assistantMessage("before switch", 1));
		sessionFile = path.join(dir, "second.jsonl");
		r.record(assistantMessage("after switch", 2));
		await r.close();

		for (const [name, input] of [
			["first", 1],
			["second", 2],
		] as const) {
			const entries = await readMessages(path.join(dir, name, ADVISOR_TRANSCRIPT_FILENAME));
			expect(entries.map(m => m.message?.usage?.input)).toEqual([input]);
		}
	});

	it("skips a retried batch but keeps every billed assistant turn (#9553)", async () => {
		const r = recorder();
		for (let attempt = 0; attempt < 5; attempt++) {
			r.beginTurn();
			r.record(textMessage("user", DELTA, attempt + 1));
			r.record(assistantMessage(`attempt ${attempt}`, 1, 0.1));
		}
		r.commitTurn();
		await r.close();

		expect(await countRole("user")).toBe(1);
		expect(await countRole("assistant")).toBe(5);
		expect((await loadAdvisorTranscriptCosts(sessionFile)).get("")).toBeCloseTo(0.5, 8);
	});

	it.each([
		[
			"across distinct committed turns",
			[
				["delta", "commit"],
				["delta", "commit"],
				["delta", "commit"],
			],
			3,
		],
		[
			"after the prior batch is abandoned",
			[
				["delta", "abandon"],
				["delta", "commit"],
			],
			2,
		],
		// Byte-identical tool output renders identical chunks at distinct positions, not a replay.
		["delivered twice within one turn", [["delta", "delta", "commit"]], 2],
	])("keeps identical deltas %s", async (_label, turns, users) => {
		const r = recorder();
		for (const turn of turns) {
			r.beginTurn();
			for (const step of turn) {
				if (step === "delta") r.record(textMessage("user", DELTA));
				else if (step === "commit") r.commitTurn();
				else r.abandonTurn();
			}
		}
		await r.close();
		expect(await countRole("user")).toBe(users);
	});

	it("holds post-snapshot records behind a byte boundary", async () => {
		const r = recorder();
		r.record(assistantMessage("before", 1, 0.25));
		const gate = Promise.withResolvers<void>();
		const ready = r.blockWritesUntil(gate.promise);
		r.record(assistantMessage("after", 1, 0.5));
		await ready;
		expect(await countRole("assistant")).toBe(1);

		gate.resolve();
		await r.close();
		expect(await countRole("assistant")).toBe(2);
	});

	it("loads cumulative costs by advisor slug and attributes only providers that billed", async () => {
		const primary = recorder();
		const security = recorder(advisorTranscriptFilename("security"));
		primary.record(assistantMessage("primary", 1, 0.25, "openai"));
		primary.record(assistantMessage("failed subscription fallback", 1, 0, "anthropic"));
		security.record(assistantMessage("first", 1, 0.25));
		security.record(assistantMessage("second", 1, 0.5));
		await Promise.all([primary.close(), security.close()]);

		const providersBySlug = new Map<string, Set<string>>();
		expect(Object.fromEntries(await loadAdvisorTranscriptCosts(sessionFile, { providersBySlug }))).toEqual({
			"": 0.25,
			security: 0.75,
		});
		expect([...(providersBySlug.get("") ?? [])]).toEqual(["openai"]);
	});

	it("yields before snapshotting and excludes entries appended after the snapshot", async () => {
		const r = recorder();
		r.record(assistantMessage("persisted before snapshot", 1, 0.25));
		await r.close();

		let snapshotTaken = false;
		const appended = Promise.withResolvers<void>();
		const costs = loadAdvisorTranscriptCosts(sessionFile, {
			onSnapshot: () => {
				snapshotTaken = true;
				const entry = JSON.stringify({ type: "message", message: assistantMessage("billed after", 1, 0.5) });
				void fs.appendFile(transcript, `${entry}\n`).then(appended.resolve, appended.reject);
			},
		});
		expect(snapshotTaken).toBe(false);
		await appended.promise;
		expect((await costs).get("")).toBeCloseTo(0.25, 8);
		expect((await loadAdvisorTranscriptCosts(sessionFile)).get("")).toBeCloseTo(0.75, 8);
	});

	it("keeps valid costs when persisted entries are malformed", async () => {
		const r = recorder();
		r.record(assistantMessage("valid", 1, 0.25));
		await r.close();
		const lines = (await fs.readFile(transcript, "utf8")).trimEnd().split("\n");
		lines.splice(
			-1,
			0,
			JSON.stringify({ type: "message", message: { role: "assistant" } }),
			"{ this is not valid json",
			JSON.stringify({ type: "message" }),
			"null",
		);
		await fs.writeFile(transcript, `${lines.join("\n")}\n`);
		expect((await loadAdvisorTranscriptCosts(sessionFile)).get("")).toBe(0.25);
	});

	it.each(["file", "sql"] as const)(
		"masks the transcript in the owning session's %s storage by its manager's store masking binding",
		async kind => {
			const agentDir = path.join(dir, "agent");
			await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: "${AGENT_DIR_VALUE}"\n`);
			// The process masker reads the agent dir it is asked for, never this machine's environment.
			const build = spyOn(storeMask, "processSessionStoreMasker").mockImplementation(
				requested => new storeMask.SessionStoreMasker({ env: () => ({}), agentDir: requested }),
			);
			const client = kind === "sql" ? new SQL("sqlite::memory:") : undefined;
			try {
				// SQL is passed explicitly, not installed as the process default storage.
				const storage = client ? await SqlSessionStorage.create({ client }) : undefined;
				const sessionFile = path.join(dir, "sess.jsonl");
				const transcript = path.join(dir, "sess", ADVISOR_TRANSCRIPT_FILENAME);
				const host = SessionManager.inMemory(dir);
				host.setStoreMasking({ enabled: () => true, agentDir });
				const recorder = new AdvisorTranscriptRecorder(
					() => sessionFile,
					() => dir,
					undefined,
					undefined,
					storage,
				);
				recorder.setStoreMasking(host.storeMasking);
				recorder.record(assistantMessage(`deploy with ${AGENT_DIR_VALUE}`, 1));
				await recorder.close();
				await storage?.drain();

				const stored = storage ? await storage.readText(transcript) : await Bun.file(transcript).text();
				expect({
					value: stored.includes(AGENT_DIR_VALUE),
					marker: stored.includes("[REDACTED:secrets.yml:"),
					onDisk: await Bun.file(transcript).exists(),
				}).toEqual({ value: false, marker: true, onDisk: kind === "file" });
			} finally {
				build.mockRestore();
				await client?.end();
			}
		},
	);
});
