import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";

const T = "2026-08-13T17:14:48.125Z";
const header = (id: string) => ({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: T, cwd: "/tmp" });
const INIT = {
	type: "session_init",
	id: "si",
	parentId: null,
	timestamp: T,
	systemPrompt: "review",
	task: "t",
	tools: ["read"],
};
const MESSAGE = {
	type: "message",
	id: "m1",
	parentId: null,
	timestamp: T,
	message: { role: "user", content: "hi", timestamp: 1 },
};
const TITLE = { type: "title", v: 1, title: "", updatedAt: T, pad: " " };

/** Writes a root session with one `Worker` child transcript of `records`. */
async function writeChild(dir: string, records: readonly object[]): Promise<string> {
	const childFile = path.join(dir, "main", "Worker.jsonl");
	await Bun.write(path.join(dir, "main.jsonl"), `${JSON.stringify(header("main"))}\n`);
	await Bun.write(childFile, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	return childFile;
}

describe("registerPersistedSubagents mid-spawn stubs", () => {
	it.each([
		{ name: "a child that only has the SessionManager header", records: [TITLE, header("worker")], parked: false },
		{ name: "a finished child that recorded session_init", records: [header("worker"), INIT], parked: true },
		{ name: "a legacy child with messages but no session_init", records: [header("worker"), MESSAGE], parked: true },
	])("parks only complete transcripts: $name", async ({ records, parked }) => {
		using tempDir = TempDir.createSync("@omp-mid-spawn-");
		const childFile = await writeChild(tempDir.path(), records);

		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, path.join(tempDir.path(), "main.jsonl"));

		if (parked) expect(registry.get("Worker")).toMatchObject({ status: "parked", sessionFile: childFile });
		else expect(registry.get("Worker")).toBeUndefined();
	});

	it("does not replace a live generation claimed while metadata is being read", async () => {
		using tempDir = TempDir.createSync("@omp-mid-spawn-claim-");
		const childFile = await writeChild(tempDir.path(), [header("worker"), INIT]);
		const registry = new AgentRegistry();
		const liveSession = {} as AgentSession;
		const originalGet = registry.get.bind(registry);
		let injectClaim = true;
		registry.get = id => {
			const current = originalGet(id);
			if (id === "Worker" && injectClaim && !current) {
				injectClaim = false;
				queueMicrotask(() => {
					registry.register({
						id,
						displayName: id,
						kind: "sub",
						parentId: "main",
						session: liveSession,
						sessionFile: childFile,
						status: "running",
					});
				});
			}
			return current;
		};

		await registerPersistedSubagents(registry, path.join(tempDir.path(), "main.jsonl"));

		expect(originalGet("Worker")).toMatchObject({ status: "running", session: liveSession });
	});

	it("retries under the disambiguated key instead of grafting descendants onto a foreign winner of the bare id", async () => {
		using tempDir = TempDir.createSync("@omp-mid-spawn-foreign-bare-win-");
		const dir = tempDir.path();
		const sessionBFile = path.join(dir, "sessionB.jsonl");
		const workerFileB = path.join(dir, "sessionB", "Worker.jsonl");
		const grandchildFileB = path.join(dir, "sessionB", "Worker", "Grandchild.jsonl");
		const workerFileA = path.join(dir, "sessionA", "Worker.jsonl");
		await Bun.write(sessionBFile, `${JSON.stringify(header("sessionB"))}\n`);
		await Bun.write(
			workerFileB,
			`${[
				JSON.stringify(header("workerB")),
				JSON.stringify({
					type: "session_init",
					id: "siB",
					parentId: null,
					timestamp: "2026-08-13T17:14:49.000Z",
					systemPrompt: "review",
					task: "session B's own Worker",
					tools: ["read"],
				}),
			].join("\n")}\n`,
		);
		await Bun.write(
			grandchildFileB,
			`${[
				JSON.stringify(header("grandchildB")),
				JSON.stringify({
					type: "session_init",
					id: "siGB",
					parentId: null,
					timestamp: "2026-08-13T17:14:50.000Z",
					systemPrompt: "review",
					task: "session B's own Worker's child",
					tools: ["read"],
				}),
			].join("\n")}\n`,
		);

		const registry = new AgentRegistry();
		const originalGet = registry.get.bind(registry);
		let injected = false;
		registry.get = id => {
			const current = originalGet(id);
			// Simulate an unrelated session (A) winning the race for the bare
			// "Worker" id between this scan's own upfront read and its metadata
			// read — the same mid-scan-claim technique as above, but the
			// winner is a FOREIGN owner rather than a live spawn of this scan.
			if (id === "Worker" && !injected && !current) {
				injected = true;
				queueMicrotask(() => {
					registry.register({
						id: "Worker",
						displayName: "Worker",
						kind: "sub",
						parentId: "AcpSessionA",
						session: null,
						sessionFile: workerFileA,
						status: "parked",
					});
				});
			}
			return current;
		};

		await registerPersistedSubagents(registry, sessionBFile, { rootParentId: "AcpSessionB" });

		// Session A's win is untouched — the fix never clobbers a foreign winner.
		expect(originalGet("Worker")?.sessionFile).toBe(workerFileA);

		// Session B's OWN "Worker" retried under its disambiguated key instead
		// of being silently dropped after losing the race for the bare id.
		expect(originalGet("AcpSessionB/Worker")?.sessionFile).toBe(workerFileB);

		// Before the fix: the recursive descendant scan always used the bare
		// "Worker" id regardless of whether this scan's own claim to it
		// succeeded, so this nested child would have been parented onto
		// session A's unrelated family instead of session B's own.
		expect(originalGet("Grandchild")?.parentId).toBe("AcpSessionB/Worker");
	});
});

describe("registerPersistedSubagents advisor transcripts", () => {
	const ADVISOR_ID = "Main/advisor";
	/** The advisor ref another session holds under the id, from its own transcript. */
	const advisor = (sessionFile: string): RegisterInput => ({
		id: ADVISOR_ID,
		displayName: "advisor",
		kind: "advisor",
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
	});

	/** A root session with one advisor transcript; returns the root's file. */
	async function writeAdvisor(dir: string): Promise<string> {
		const root = path.join(dir, "main.jsonl");
		await Bun.write(root, `${JSON.stringify(header("main"))}\n`);
		await Bun.write(path.join(dir, "main", "__advisor.jsonl"), `${JSON.stringify(header("advisor"))}\n`);
		return root;
	}

	it("keeps an advisor registered while the transcript's metadata was being read", async () => {
		using tempDir = TempDir.createSync("@omp-advisor-claim-");
		const root = await writeAdvisor(tempDir.path());
		const registry = new AgentRegistry();
		registry.register(advisor("/elsewhere/old/__advisor.jsonl"));
		const originalGet = registry.get.bind(registry);
		let injectClaim = true;
		registry.get = id => {
			const current = originalGet(id);
			if (id === ADVISOR_ID && injectClaim) {
				injectClaim = false;
				queueMicrotask(() => registry.register(advisor("/elsewhere/live/__advisor.jsonl")));
			}
			return current;
		};

		await registerPersistedSubagents(registry, root);

		expect(originalGet(ADVISOR_ID)?.sessionFile).toBe("/elsewhere/live/__advisor.jsonl");
	});

	it("keeps an advisor a removal listener registered when the scan replaced the stale one", async () => {
		using tempDir = TempDir.createSync("@omp-advisor-reentry-");
		const root = await writeAdvisor(tempDir.path());
		const registry = new AgentRegistry();
		const stale = registry.register(advisor("/elsewhere/old/__advisor.jsonl"));
		registry.onChange(event => {
			if (event.type === "removed" && event.ref === stale)
				registry.register(advisor("/elsewhere/live/__advisor.jsonl"));
		});

		await registerPersistedSubagents(registry, root);

		expect(registry.get(ADVISOR_ID)?.sessionFile).toBe("/elsewhere/live/__advisor.jsonl");
	});
});
