/**
 * Regression coverage for the `<id>.json` structured-output sidecar
 * lifecycle: a replacement write failure must not leave a stale sidecar from
 * an earlier turn answering `agent://<id>/<field>` with superseded data, and
 * a schema-invalid yield with parsed data must still get a sidecar so its
 * full payload stays recoverable via `agent://<id>` (PR #10625 review).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	sessionJournalLiveness,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	yieldEnd,
} from "../helpers/Ucodingagen10";

const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

function yieldPayload(id: string, artifactsDir: string, data: unknown) {
	const { emit, subscribe } = sessionEvents();
	mockCreateAgentSession({
		...childSessionDefaults(),
		subscribe,
		prompt: async () => {
			emit(yieldEnd(data));
			return true;
		},
	} as unknown as AgentSession);
	return executorOptions(id, { artifactsDir, outputSchema: schema, settings: Settings.isolated() });
}

describe("structured output sidecar lifecycle", () => {
	let artifactsDir: string | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		if (artifactsDir) await fs.rm(artifactsDir, { recursive: true, force: true });
		artifactsDir = undefined;
	});

	it("drops a stale sidecar instead of leaving it behind when the replacement write fails", async () => {
		artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sidecar-test-"));
		const id = "SidecarProbe";
		const sidecarPath = path.join(artifactsDir, `${id}.json`);
		await fs.writeFile(sidecarPath, JSON.stringify({ summary: "stale from an earlier turn" }));

		const options = yieldPayload(id, artifactsDir, { ok: true });

		const originalWrite = Bun.write.bind(Bun);
		vi.spyOn(Bun, "write").mockImplementation(((dest: unknown, ...rest: unknown[]) => {
			if (typeof dest === "string" && dest.includes(`${id}.json.tmp-`)) {
				return Promise.reject(new Error("simulated disk failure"));
			}
			return (originalWrite as (...args: unknown[]) => unknown)(dest, ...rest);
		}) as typeof Bun.write);

		const result = await runSubprocess(options);

		expect(result.exitCode).toBe(0);
		expect(result.structuredOutput).toMatchObject({ status: "valid", data: { ok: true } });
		// The <id>.md artifact republished successfully...
		expect(result.outputPath).toBe(path.join(artifactsDir, `${id}.md`));
		// ...but the sidecar write failed, so the stale sidecar must not survive
		// to keep answering agent://<id>/<field> with the superseded payload.
		await expect(fs.stat(sidecarPath)).rejects.toThrow();

		// The executor opened this real persistent manager before the SDK fake
		// ran. Final disposal must give its lease back, even on this failure path.
		const journalPath = path.join(artifactsDir, `${id}.jsonl`);
		const sessionId = await readSessionHeaderId(journalPath);
		if (!sessionId) throw new Error("the executor journal has no session id");
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
		expect(sessionJournalLiveness(journalPath)).toBe("free");
		const resumed = await SessionManager.open(journalPath, artifactsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			resumed.claimForWriting();
			resumed.appendMessage({ role: "user", content: "next turn", timestamp: Date.now() });
			await resumed.flush();
			expect(resumed.getSessionId()).toBe(sessionId);
			expect(resumed.getSessionFile()).toBe(journalPath);
			expect(sessionJournalLiveness(journalPath)).toBe("here");
		} finally {
			await resumed.close();
		}
	});

	it("removes a stale sidecar instead of leaving it when the serialized data is undefined", async () => {
		// Regression: `Object.hasOwn(structured, "data")` can be true while
		// `JSON.stringify(structured.data, null, 2)` itself returns
		// `undefined` (e.g. `structured.data === undefined`) — previously
		// neither a write nor a removal happened, leaving a stale sidecar
		// from an earlier turn behind (PR #10625 review).
		artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sidecar-test-"));
		const id = "UndefinedDataProbe";
		const sidecarPath = path.join(artifactsDir, `${id}.json`);
		await fs.writeFile(sidecarPath, JSON.stringify({ summary: "stale from an earlier turn" }));

		const options = yieldPayload(id, artifactsDir, { ok: true });

		const originalStringify = JSON.stringify.bind(JSON);
		vi.spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: unknown[]) => {
			// Narrowly target only the yielded `{ ok: true }` payload so other
			// concurrent JSON.stringify calls in the pipeline are unaffected.
			if (
				value !== null &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				Object.keys(value).length === 1 &&
				"ok" in value &&
				value.ok === true
			) {
				return undefined as unknown as string;
			}
			return (originalStringify as (...args: unknown[]) => unknown)(value, ...rest) as string;
		}) as typeof JSON.stringify);

		const result = await runSubprocess(options);

		expect(result.structuredOutput?.data).toEqual({ ok: true });
		await expect(fs.stat(sidecarPath)).rejects.toThrow();
	});

	it("persists the sidecar for a schema-invalid yield that still carries parsed data", async () => {
		// Regression: previously the sidecar was written only for
		// `status === "valid"`, so an oversized invalid payload had no
		// recovery path beyond the truncated inline preview.
		artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sidecar-test-"));
		const id = "InvalidSidecarProbe";

		// `ok` is a string, not a boolean — violates the schema below, but the
		// data still parses and must be preserved.
		const options = yieldPayload(id, artifactsDir, { ok: "not-a-boolean" });

		const result = await runSubprocess(options);

		expect(result.structuredOutput?.status).toBe("invalid");
		const sidecarPath = path.join(artifactsDir, `${id}.json`);
		const sidecar = JSON.parse(await fs.readFile(sidecarPath, "utf-8"));
		expect(sidecar).toEqual({ ok: "not-a-boolean" });
	});

	for (const rejects of [false, true]) {
		it(`releases the real manager after the original delayed disposal ${rejects ? "rejects" : "resolves"}`, async () => {
			artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sidecar-dispose-"));
			const manager = SessionManager.create(artifactsDir, artifactsDir, new FileSessionStorage());
			manager.claimForWriting();
			await manager.ensureOnDisk();
			const journalPath = manager.getSessionFile();
			if (!journalPath) throw new Error("the fixture manager did not persist its journal");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const failure = new Error("original disposal rejected");
			const originalDispose = vi.fn(async function (this: AgentSession) {
				expect(this).toBe(fake);
				entered.resolve();
				await release.promise;
				if (rejects) throw failure;
			});
			const fake = { ...childSessionDefaults(), dispose: originalDispose } as unknown as AgentSession;
			mockCreateAgentSession(fake);
			const created = await sdk.createAgentSession({ sessionManager: manager });
			let settled = false;
			const outcome = created.session.dispose().then(
				() => {
					settled = true;
				},
				(error: unknown) => {
					settled = true;
					return error;
				},
			);
			try {
				await entered.promise;
				expect(settled).toBe(false);
				expect(sessionJournalLiveness(journalPath)).toBe("here");
				expect(isSessionLeaseHeld(manager.getSessionId())).toBe(true);
				release.resolve();
				expect(await outcome).toBe(rejects ? failure : undefined);
				expect(originalDispose).toHaveBeenCalledTimes(1);
				expect(isSessionLeaseHeld(manager.getSessionId())).toBe(false);
				expect(sessionJournalLiveness(journalPath)).toBe("free");
			} finally {
				release.resolve();
				await outcome;
				await manager.close();
			}
		});
	}
});
