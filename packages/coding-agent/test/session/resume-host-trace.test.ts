import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	deterministic,
	type EveryKindSession,
	generateEveryKindSession,
	recordsWithOffsets,
} from "./resume-tail-fixture";
import {
	installResumeHostManager,
	instrumentResumeHostStorage,
	resumeHostHandler,
	resumeHostOpen,
	type ResumeHostEvent,
} from "./resume-host-trace";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

let oldTrace: string | undefined;
let oldGate: string | undefined;
beforeEach(() => {
	oldTrace = process.env.OMP_TEST_RESUME_HOST_TRACE;
	oldGate = process.env.OMP_TEST_RESUME_PREFIX_GATE_URL;
	restoreEnvValue("OMP_TEST_RESUME_HOST_TRACE", undefined);
	restoreEnvValue("OMP_TEST_RESUME_PREFIX_GATE_URL", undefined);
});
afterEach(() => {
	restoreEnvValue("OMP_TEST_RESUME_HOST_TRACE", oldTrace);
	restoreEnvValue("OMP_TEST_RESUME_PREFIX_GATE_URL", oldGate);
});

describe("real prefix reads observed before history visibility", () => {
	for (const status of [200, 503]) {
		it(`keeps the actual old-entry reader pending and reports the gate's ${status} outcome without replay`, async () => {
			// FINDING (INFRA-9191): this subject cannot be covered under whole-open. A prefix read, and a load the gate can
			// hold, exist only where the open left the entries before the newest compaction's cut unread: `loadHistory`
			// returns at once for a session read whole, so the trace emits no `load.begin`, `load.held` or `load.end` and
			// the gate is never called. Pinned.
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-préfixe-中-😀-");
			const undo = deterministic();
			let fixture: EveryKindSession;
			try {
				fixture = await generateEveryKindSession(dir.path());
			} finally {
				undo();
			}
			const expected = (await recordsWithOffsets(fixture.file)).find(
				({ entry }) => entry.id === fixture.olderRequest,
			)!.entry;
			const output = dir.join("host.jsonl");
			process.env.OMP_TEST_RESUME_HOST_TRACE = output;
			const entered = Promise.withResolvers<{ sessionId: string; file: string; reason: string }>();
			const release = Promise.withResolvers<void>();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (new URL(request.url).pathname !== "/proof/hold-history") return new Response(null, { status: 404 });
					entered.resolve((await request.json()) as { sessionId: string; file: string; reason: string });
					await release.promise;
					return new Response(null, { status });
				},
			});
			process.env.OMP_TEST_RESUME_PREFIX_GATE_URL = `http://127.0.0.1:${server.port}/proof/hold-history`;
			const storage = new FileSessionStorage();
			const restoreStorage = instrumentResumeHostStorage(storage);
			const restoreManager = installResumeHostManager(SessionManager);
			let manager: SessionManager | undefined;
			let run: Promise<unknown> | undefined;
			try {
				manager = await resumeHostOpen(fixture.file, storage, () =>
					SessionManager.open(fixture.file, dir.path(), storage, { suppressBreadcrumb: true }),
				);
				expect(manager.isHistoryLoaded()).toBe(false);
				const session = manager;
				const effects: string[] = [];
				let calls = 0;
				run = resumeHostHandler(session, "session_start", "real-old-entry-reader", async () => {
					calls++;
					const older = await session.withHistory(() => session.getEntry(fixture.olderRequest));
					effects.push(JSON.stringify(older));
					return older;
				});
				const outcome = run.then(
					value => ({ value }),
					error => ({ error }),
				);
				const request = await entered.promise;
				expect(request.sessionId).toBe(session.getSessionId());
				expect(request.file).toBe(fixture.file);
				expect(session.isHistoryLoaded()).toBe(false);
				expect(effects).toEqual([]);
				expect(calls).toBe(1);
				const heldEvents = Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHostEvent[];
				const held = heldEvents.find(event => event.event === "load.held")!;
				expect(held.loaded).toBe(false);
				expect(held.bytes).toBeGreaterThan(0);
				expect(
					heldEvents
						.filter(event => event.event === "read.end" && event.operation === "prefix")
						.reduce((sum, event) => sum + event.bytes!, 0),
				).toBe(held.bytes!);
				expect(heldEvents.some(event => event.event === "load.end" || event.event === "hook.end")).toBe(false);
				// File storage has no observable SQL part rows: absent, never an inferred zero.
				expect(held.rows).toBeUndefined();
				expect(held.partBytes).toBeUndefined();
				const head = heldEvents.find(event => event.event === "read.end" && event.operation === "head")!;
				const actualHead = await Bun.file(fixture.file).slice(0, head.bytes!).text();
				expect(head.bytes).toBe(Buffer.byteLength(actualHead, "utf8"));
				expect(head.bytes!).toBeGreaterThan(actualHead.length);
				release.resolve();
				const result = await outcome;
				const completed = Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHostEvent[];
				expect(completed.filter(event => event.event === "load.begin")).toHaveLength(1);
				expect(completed.filter(event => event.event === "load.held")).toHaveLength(1);
				expect(completed.filter(event => event.event === "load.end")).toHaveLength(1);
				expect(completed.filter(event => event.event === "hook.begin")).toHaveLength(1);
				expect(completed.filter(event => event.event === "hook.end")).toHaveLength(1);
				expect(calls).toBe(1);
				if (status === 200) {
					expect(result).toHaveProperty("value");
					expect(effects).toEqual([JSON.stringify(expected)]);
					expect(session.isHistoryLoaded()).toBe(true);
					expect(completed.find(event => event.event === "load.end")!.loaded).toBe(true);
				} else {
					expect(result).toHaveProperty("error");
					expect(effects).toEqual([]);
					expect(session.isHistoryLoaded()).toBe(false);
					expect(completed.find(event => event.event === "load.end")!.loaded).toBe(false);
				}
			} finally {
				release.resolve();
				try {
					await run?.catch(() => {});
				} finally {
					restoreManager();
					restoreStorage();
					try {
						await manager?.close();
					} finally {
						await server.stop(true);
					}
				}
			}
		}, 120_000);
	}
});

describe("a read that asks for no bytes", () => {
	// If this regresses, the proof counts a claim's check of the stored size as a suffix read: a near-end
	// fallback that reads one genuine suffix reports two, and a resume's tail total holds a read of no tail.
	it("is reported as metadata, while a read of bytes from an offset stays a suffix read", async () => {
		using dir = TempDir.createSync("@omp-metadata-read-");
		const file = dir.join("session.jsonl");
		const at = Date.UTC(2026, 10, 1);
		const timestamp = new Date(at).toISOString();
		const header = {
			type: "session",
			version: 3,
			id: "019ea530-5e55-7000-8000-00000000a11d",
			cwd: dir.path(),
			timestamp,
		};
		const prompt = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "a prompt", timestamp: at },
		};
		await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(prompt)}\n`);
		const output = dir.join("host.jsonl");
		process.env.OMP_TEST_RESUME_HOST_TRACE = output;
		const storage = new FileSessionStorage();
		const restoreStorage = instrumentResumeHostStorage(storage);
		let manager: SessionManager | undefined;
		try {
			manager = await resumeHostOpen(file, storage, () =>
				SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true }),
			);
			const text = await Bun.file(file).text();
			const second = text.indexOf("\n") + 1;
			// The read `SessionManager` makes once it holds a claim, to see whether another holder wrote meanwhile.
			expect(await storage.readTextFrom(file, Number.MAX_SAFE_INTEGER, 0)).toEqual({
				text: "",
				size: Buffer.byteLength(text),
			});
			expect((await storage.readTextFrom(file, second, 8)).text).toBe(text.slice(second, second + 8));
			const reads = (Bun.JSONL.parse(await Bun.file(output).text()) as ResumeHostEvent[]).filter(
				event =>
					event.event === "read.end" && (event.offset === Number.MAX_SAFE_INTEGER || event.offset === second),
			);
			expect(reads.map(({ operation, offset, bytes }) => ({ operation, offset, bytes }))).toEqual([
				{ operation: "metadata", offset: Number.MAX_SAFE_INTEGER, bytes: 0 },
				{ operation: "suffix", offset: second, bytes: 8 },
			]);
		} finally {
			restoreStorage();
			await manager?.close();
		}
	});
});
