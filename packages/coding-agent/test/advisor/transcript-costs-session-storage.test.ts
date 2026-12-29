/**
 * Resume restores advisor spend from the advisor transcripts the recorder
 * wrote next to the session (`<session>/__advisor*.jsonl`). The recorder
 * writes through the session storage, so under `session.storage: sql` those
 * transcripts are rows and nothing is on disk: the cost scan must list and
 * read them through the same storage, or a resumed session restarts its
 * advisor budget at zero.
 */
import { SQL } from "bun";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	AdvisorTranscriptRecorder,
	advisorTranscriptFilename,
	loadAdvisorTranscriptCosts,
} from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { line, MiB, raceAfterFirstChunk, TIMESTAMP } from "../session/chunked-read-race";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "../session/sql-session-lease-fixture";

const previous = defaultSessionStorage();
const clients: SQL[] = [];

afterEach(async () => {
	setDefaultSessionStorage(previous);
	for (const client of clients.splice(0)) await client.end();
});

const backends: Array<[string, () => Promise<SessionStorage>]> = [
	["file", async () => new FileSessionStorage()],
	[
		"sql",
		async () => {
			const client = new SQL("sqlite::memory:");
			clients.push(client);
			return SqlSessionStorage.create({ client });
		},
	],
];

function assistantMessage(cost: number): AgentMessage {
	const message = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "review" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-advisor-model",
		usage: {
			input: 1,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop" as const,
		timestamp: 1,
	};
	return message as unknown as AgentMessage;
}

describe("loadAdvisorTranscriptCosts", () => {
	it.each(backends)("restores the session's advisor spend from the %s storage", async (_name, open) => {
		using tmp = TempDir.createSync("@omp-advisor-costs-storage-");
		setDefaultSessionStorage(await open());
		const sessionFile = tmp.join("sess.jsonl");
		const primary = new AdvisorTranscriptRecorder(
			() => sessionFile,
			() => tmp.path(),
		);
		const security = new AdvisorTranscriptRecorder(
			() => sessionFile,
			() => tmp.path(),
			advisorTranscriptFilename("security"),
		);
		// A subagent's advisor bills the subagent, not this session.
		const subagent = new AdvisorTranscriptRecorder(
			() => path.join(tmp.join("sess"), "Sub.jsonl"),
			() => tmp.path(),
		);
		primary.record(assistantMessage(0.25));
		security.record(assistantMessage(0.25));
		security.record(assistantMessage(0.5));
		subagent.record(assistantMessage(4));
		await Promise.all([primary.close(), security.close(), subagent.close()]);

		expect(Object.fromEntries(await loadAdvisorTranscriptCosts(sessionFile))).toEqual({
			"": 0.25,
			security: 0.75,
		});
	});

	it("does not restore a copied advisor call's cost twice", async () => {
		using tmp = TempDir.createSync("@omp-advisor-copied-cost-");
		setDefaultSessionStorage(new FileSessionStorage());
		const sessionFile = tmp.join("sess.jsonl");
		const recorder = new AdvisorTranscriptRecorder(
			() => sessionFile,
			() => tmp.path(),
		);
		recorder.record(assistantMessage(0.25));
		await recorder.close();
		const file = path.join(tmp.join("sess"), advisorTranscriptFilename(""));
		const text = await Bun.file(file).text();
		const entries: Array<Record<string, unknown>> = text
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const original = entries.find(entry => entry.type === "message");
		if (!original) throw new Error("Expected the recorded advisor call");
		await Bun.write(
			file,
			text + JSON.stringify({ ...original, id: "copied-call", parentId: original.id, copyOf: original.id }) + "\n",
		);
		expect(Object.fromEntries(await loadAdvisorTranscriptCosts(sessionFile))).toEqual({ "": 0.25 });
	});

	it("writes and restores advisor spend through its parent manager's SQL storage", async () => {
		using tmp = TempDir.createSync("@omp-advisor-costs-parent-storage-");
		const client = new SQL("sqlite::memory:");
		clients.push(client);
		const storage = await SqlSessionStorage.create({ client });
		// The store loads no row when it opens: the directory the session manager writes in is loaded first.
		await storage.refresh({ dirs: [tmp.path()] });
		setDefaultSessionStorage(new FileSessionStorage());
		const parent = SessionManager.create(tmp.path(), tmp.path(), storage);
		const sessionFile = parent.getSessionFile();
		if (!sessionFile) throw new Error("Expected the parent session file");
		const filename = advisorTranscriptFilename("");
		const advisorFile = path.join(sessionFile.slice(0, -".jsonl".length), filename);
		const recorder = new AdvisorTranscriptRecorder(
			() => sessionFile,
			() => parent.getCwd(),
			filename,
			undefined,
			parent.getStorage(),
		);

		recorder.record(assistantMessage(0.75));
		await recorder.close();

		expect(storage.existsSync(advisorFile)).toBe(true);
		expect(await Bun.file(advisorFile).exists()).toBe(false);
		expect(
			Object.fromEntries(await loadAdvisorTranscriptCosts(sessionFile, { storage: parent.getStorage() })),
		).toEqual({
			"": 0.75,
		});
		await parent.close();
	});

	it("lists the transcripts from the SQL store's index as it stands with refresh off, and refreshes it by default", async () => {
		using tmp = TempDir.createSync("@omp-advisor-costs-refresh-");
		const url = `sqlite://${tmp.join("sessions.db")}`;
		const [readerClient, writerClient] = [new SQL(url), new SQL(url)];
		clients.push(readerClient, writerClient);
		const reader = await SqlSessionStorage.create({ client: readerClient });
		const writer = await SqlSessionStorage.create({ client: writerClient });
		const sessionFile = tmp.join("sess.jsonl");
		// The reader's view holds the session's subdirectory from before the other client writes in it.
		await reader.refresh({ dirs: [sessionFile.slice(0, -".jsonl".length)] });
		const record = async (storage: SessionStorage, slug: string, cost: number): Promise<void> => {
			const recorder = new AdvisorTranscriptRecorder(
				() => sessionFile,
				() => tmp.path(),
				advisorTranscriptFilename(slug),
				undefined,
				storage,
			);
			recorder.record(assistantMessage(cost));
			await recorder.close();
			await storage.drain();
		};
		// One transcript is in the reader's index; another client writes the other after it loaded.
		await record(reader, "", 0.25);
		await record(writer, "security", 0.75);
		const refresh = spyOn(reader, "refresh");

		const asItStands = await loadAdvisorTranscriptCosts(sessionFile, { storage: reader, refresh: false });
		expect(Object.fromEntries(asItStands)).toEqual({ "": 0.25 });
		expect(refresh).not.toHaveBeenCalled();

		const refreshed = await loadAdvisorTranscriptCosts(sessionFile, { storage: reader });
		expect(Object.fromEntries(refreshed)).toEqual({ "": 0.25, security: 0.75 });
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`restores one body's advisor spend when another store rewrites the transcript after the first chunk (${adapter})`,
			async () => {
				// If this regresses, resuming a SQL session whose advisor transcript another process is rewriting
				// restarts that advisor's budget at zero, so it spends past its limit.
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = path.join(db.dir.path(), "sessions", "-project-", "sess.jsonl");
				const advisorFile = path.join(sessionFile.slice(0, -".jsonl".length), advisorTranscriptFilename(""));
				// A first chunk of 1 MiB holds no turn: the turns come after a large entry.
				const body = (fill: string, costs: number[]) => [
					line({ type: "session", version: 3, id: "advisor", timestamp: TIMESTAMP, cwd: "/project" }),
					line({
						type: "custom",
						customType: "pad",
						id: "pad",
						parentId: null,
						timestamp: TIMESTAMP,
						data: fill.repeat(MiB + MiB / 2),
					}),
					...costs.map((cost, n) =>
						line({
							type: "message",
							id: `a${n}`,
							parentId: null,
							timestamp: TIMESTAMP,
							message: assistantMessage(cost),
						}),
					),
				];
				// The holder stands for the session's process, which writes its advisor's transcript under the session's
				// claim: it claims the session first, as a store that claims sessions writes no id-less transcript it
				// holds no claim on.
				const holder = await db.open({ lease: STILL });
				const releaseHolder = await holder.acquireSessionClaim?.("sess", sessionFile, { writer: true });
				if (!releaseHolder) throw new Error("The holder could not claim the session.");
				// Released before the database closes (disposed in reverse order).
				await using _holderClaim = { [Symbol.asyncDispose]: async () => releaseHolder() };
				await holder.writeLinesAtomic(advisorFile, body("a", [0.25, 0.5]));
				await holder.drain();
				const reader = await db.open({ lease: STILL });
				const race = raceAfterFirstChunk(reader, advisorFile, async () => {
					await holder.writeLinesAtomic(advisorFile, body("b", [1.25, 1.5]), {
						expectedSize: holder.statSync(advisorFile).size,
					});
					await holder.drain();
				});

				const costs = await loadAdvisorTranscriptCosts(sessionFile, { storage: reader });

				expect(race.ran).toBe(true);
				expect([0.75, 2.75]).toContain(costs.get("") ?? 0);
			},
			120_000,
		);
	}
});
