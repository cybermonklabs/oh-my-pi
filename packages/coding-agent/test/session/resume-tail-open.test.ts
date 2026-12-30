import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { answer, toolCallAnswer } from "../helpers/anthropic-gateway";
import { type ExtensionFactory, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	imageDropsReducer,
	recordedImageDrops,
	sessionImageDropRecord,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import { autoresearchControlReducer } from "@oh-my-pi/pi-coding-agent/autoresearch/state";
import { closeAllAutoresearchStorages } from "@oh-my-pi/pi-coding-agent/autoresearch/storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	deterministic,
	foldedCardsReducer,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
	type OpenedSession,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { countSuffixReads, readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

async function start(opened: OpenedSession): Promise<void> {
	const errors: unknown[] = [];
	await initializeExtensions(opened.session, {
		reportSendError: (_action, error) => errors.push(error),
		reportRuntimeError: error => errors.push(error),
	});
	expect(errors).toEqual([]);
}

describe("real resume through SDK, hooks and the first provider request", () => {
	afterEach(() => vi.restoreAllMocks());

	it("keeps a declared extension and core readers partial after hooks and one turn", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-open-");
		registerFoldedCards();
		// A distinct declaration keeps this inline factory from claiming the fixture's host-owned reducer.
		const reducer = { ...foldedCardsReducer, id: "fixture.resume-open.cards" };
		const hookAnswers: string[] = [];
		let hooks = 0;
		const extension: ExtensionFactory = pi => {
			pi.registerSessionReducer(reducer);
			pi.on("session_start", (_event, ctx) => {
				hooks++;
				hookAnswers.push(JSON.stringify(ctx.sessionManager.readReducer(reducer)));
			});
		};
		await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const requests: string[] = [];
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(fixture.file, full ? withoutResumeRecords(bytes) : bytes);
			const reset = deterministic(REOPEN_IDS);
			hooks = 0;
			const fences = SessionManager.historyFenceHits.total;
			const opened = await openAgentSession(fixture.file, dir.path(), storage, { extensions: [extension] });
			try {
				expect(opened.path).toBe(full ? "full" : "partial");
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				await start(opened);
				expect(hooks).toBe(1);
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				await opened.session.prompt("one turn after resume");
				expect(opened.requests).toHaveLength(1);
				requests.push(JSON.stringify(opened.requests[0]));
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			} finally {
				await opened.close();
				reset();
			}
		}
		expect(hookAnswers).toEqual(["[1,2]", "[1,2]"]);
		expect(requests[0]).toBe(requests[1]);
	}, 120_000);

	it("loads and retries only an injected side-effect-free reader, without replaying a hook", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-injected-");
		registerFoldedCards();
		const reducer = { ...foldedCardsReducer, id: "fixture.resume-injected.cards" };
		let hooks = 0;
		const extension: ExtensionFactory = pi => {
			pi.registerSessionReducer(reducer);
			pi.on("session_start", () => {
				hooks++;
			});
		};
		await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const original = SessionManager.prototype.buildSessionContext;
		const seen = new WeakSet<SessionManager>();
		vi.spyOn(SessionManager.prototype, "buildSessionContext").mockImplementation(
			function (this: SessionManager, options) {
				if (!this.isHistoryLoaded() && !seen.has(this)) {
					seen.add(this);
					this.getEntries();
				}
				return original.call(this, options);
			},
		);
		const requests: string[] = [];
		for (const storage of [new FileSessionStorage(), new FullReadStorage()]) {
			await Bun.write(fixture.file, storage instanceof FullReadStorage ? withoutResumeRecords(bytes) : bytes);
			const reset = deterministic(REOPEN_IDS);
			hooks = 0;
			const fences = SessionManager.historyFenceHits.total;
			const opened = await openAgentSession(fixture.file, dir.path(), storage, { extensions: [extension] });
			try {
				expect(opened.manager.isHistoryLoaded()).toBe(true);
				expect(SessionManager.historyFenceHits.total - fences).toBe(storage instanceof FullReadStorage ? 0 : 1);
				await start(opened);
				await opened.session.prompt("one turn after resume");
				expect(hooks).toBe(1);
				requests.push(JSON.stringify(opened.requests[0]));
			} finally {
				await opened.close();
				reset();
			}
		}
		expect(requests[0]).toBe(requests[1]);
	}, 120_000);

	it("loads before the first undeclared hook and before a changed declaration can cause a side effect", async () => {
		// The subject is the record this open takes and the admission that refuses it: with the read from the cut on
		// the open is bounded, and the complete history is loaded before the first undeclared hook runs and before a
		// changed declaration can cause a side effect (INFRA-9191 review).
		using _cut = readFromCutInThisCase();
		using suffix = countSuffixReads();
		using dir = TempDir.createSync("@omp-resume-hooks-");
		const reducer = { ...foldedCardsReducer, id: "fixture.resume-changed.cards" };
		let declare = true;
		let version = reducer.version;
		const observations: boolean[] = [];
		const extension: ExtensionFactory = pi => {
			if (declare) pi.registerSessionReducer({ ...reducer, version });
			pi.on("session_start", (_event, ctx) => {
				observations.push((ctx.sessionManager as SessionManager).isHistoryLoaded());
				expect(ctx.sessionManager.getEntry(fixture.olderRequest)?.type).toBe("message");
			});
		};
		await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
		const undo = deterministic();
		registerFoldedCards();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		for (const changed of [false, true]) {
			await Bun.write(fixture.file, bytes);
			const reset = deterministic(REOPEN_IDS);
			observations.length = 0;
			declare = changed;
			version = reducer.version + (changed ? 1 : 0);
			const before = suffix.count;
			const opened = await openAgentSession(fixture.file, dir.path(), new FileSessionStorage(), {
				extensions: [extension],
			});
			const reads = suffix.count - before;
			try {
				// The open read windows back from the end to find the cut; a whole open reads none.
				expect(reads).toBeGreaterThan(0);
				// The one transcript load of the open read from the cut; the admission loads the rest after it.
				expect(opened.path).toBe("partial");
				if (changed) expect(opened.manager.isHistoryLoaded()).toBe(true);
				await start(opened);
				expect(observations).toEqual([true]);
				await opened.session.prompt("one turn after resume");
				expect(opened.requests).toHaveLength(1);
			} finally {
				await opened.close();
				registerFoldedCards();
				declare = true;
				version = reducer.version;
				await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
				reset();
			}
		}
	}, 120_000);

	it("restores host-owned autoresearch state through a real partial SDK open and preserves the first request", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-autoresearch-");
		const previousDbDir = process.env.OMP_AUTORESEARCH_DB_DIR;
		process.env.OMP_AUTORESEARCH_DB_DIR = dir.join("autoresearch-db");
		try {
			registerFoldedCards();
			const goal = "Measure the parser checkpoint without losing its state.";
			// Establish this real factory's process-local identity before fixing the entry-id clock for either lane.
			await loadExtensionFromFactory(
				createAutoresearchExtension,
				dir.path(),
				new EventBus(),
				new ExtensionRuntime(),
			);
			const undo = deterministic();
			let file: string;
			try {
				const fixture = await generateEveryKindSession(dir.path());
				file = fixture.file;
				const writer = await SessionManager.open(file, dir.path(), new FullReadStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					writer.appendCustomEntry("autoresearch-control", { mode: "on", goal });
					const kept = writer.appendMessage(user("the kept autoresearch request"));
					writer.appendCompaction("autoresearch state before the cut", undefined, kept, 1000);
				} finally {
					await writer.close();
				}
			} finally {
				undo();
			}
			const bytes = await Bun.file(file).bytes();
			const requests: string[] = [];
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(file, full ? withoutResumeRecords(bytes) : bytes);
				const reset = deterministic(REOPEN_IDS);
				const fences = SessionManager.historyFenceHits.total;
				// Unrestricted tools bind the actual built-in adapter, unlike the fixture's default empty tool list.
				const opened = await openAgentSession(file, dir.path(), storage, { toolNames: undefined });
				try {
					expect(opened.path).toBe(full ? "full" : "partial");
					expect(opened.manager.isHistoryLoaded()).toBe(full);
					await start(opened);
					expect(opened.manager.readReducer(autoresearchControlReducer)).toEqual({
						autoresearchMode: true,
						goal,
						lastMode: "on",
					});
					expect(opened.manager.isHistoryLoaded()).toBe(full);
					await opened.session.prompt("Report the next experiment without running it.");
					expect(opened.requests).toHaveLength(1);
					const request = JSON.stringify(opened.requests[0]);
					expect(request).toContain("Autoresearch Mode");
					expect(request).toContain(goal);
					requests.push(request);
					expect(opened.manager.isHistoryLoaded()).toBe(full);
					expect(SessionManager.historyFenceHits.total - fences).toBe(0);
				} finally {
					await opened.close();
					reset();
				}
			}
			expect(requests[0]).toBe(requests[1]);
		} finally {
			closeAllAutoresearchStorages();
			restoreEnvValue("OMP_AUTORESEARCH_DB_DIR", previousDbDir);
		}
	}, 120_000);

	it("restores the image-drop journal across branches and compactions without loading older entries", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-image-drops-");
		registerFoldedCards();
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const writer = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		const drop = (turn: string, budget: number, dropped: string[]) =>
			writer.appendCustomEntry("provider-image-drop", { version: 1, turn, budget, dropped });
		const tip = writer.getLeafId()!;
		drop("other-branch", 10, ["branch-image"]);
		writer.branch(tip);
		drop("conversation", 10, ["older-image"]);
		drop("conversation", 20, ["other-budget-image"]);
		const firstKept = writer.appendMessage(user("the first kept image-drop request"));
		writer.appendCompaction("image drops one", undefined, firstKept, 1000);
		drop("conversation", 10, ["older-image", "newer-image"]);
		const secondKept = writer.appendMessage(user("the second kept image-drop request"));
		writer.appendCompaction("image drops two", undefined, secondKept, 1000);
		drop("conversation", 20, ["other-budget-image", "tail-image"]);
		const expected = [...recordedImageDrops(writer.getEntries())];
		expect(expected).toHaveLength(3);
		await writer.close();
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const requests: string[] = [];
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(fixture.file, full ? withoutResumeRecords(bytes) : bytes);
			const reset = deterministic(REOPEN_IDS);
			const fences = SessionManager.historyFenceHits.total;
			const opened = await openAgentSession(fixture.file, dir.path(), storage);
			try {
				expect(opened.path).toBe(full ? "full" : "partial");
				await start(opened);
				expect([...opened.manager.readReducer(imageDropsReducer)]).toEqual(expected);
				expect([...sessionImageDropRecord(opened.manager).drops()]).toEqual(expected);
				await opened.session.prompt("one turn after restoring image drops");
				expect(opened.requests).toHaveLength(1);
				requests.push(JSON.stringify(opened.requests[0]));
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			} finally {
				await opened.close();
				reset();
			}
		}
		expect(requests[0]).toBe(requests[1]);
	}, 120_000);

	it("keeps a real resumed SDK session partial through a turn that runs one real subagent", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-task-");
		registerFoldedCards();
		await Bun.write(
			dir.join(".omp", "agents", "reader.md"),
			"---\nname: reader\ndescription: Reads the supplied file and replies once\ntools: [read]\n---\nRead the supplied path, then reply once.\n",
		);
		const source = dir.join("reader-input.txt");
		await Bun.write(source, "A real subagent read this file from its task workspace.");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const firstRequests: string[] = [];
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(fixture.file, full ? withoutResumeRecords(bytes) : bytes);
			const reset = deterministic(REOPEN_IDS);
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"task.workerThreads": 0,
				"task.batch": false,
				"task.structured": false,
				"async.enabled": false,
			});
			const fences = SessionManager.historyFenceHits.total;
			const opened = await openAgentSession(
				fixture.file,
				dir.path(),
				storage,
				{ settings, toolNames: ["read", "task"] },
				turn =>
					turn === 1
						? toolCallAnswer(turn, "task", {
								agent: "reader",
								name: "Reader",
								task: `Read ${source}, then reply once.`,
							})
						: turn === 2
							? toolCallAnswer(turn, "read", { path: source })
							: answer(turn),
			);
			try {
				await start(opened);
				await opened.session.prompt("Delegate once, then report the answer.");
				expect(opened.requests).toHaveLength(4);
				firstRequests.push(JSON.stringify(opened.requests[0]));
				expect(JSON.stringify(opened.requests[1])).toContain(source);
				expect(JSON.stringify(opened.requests[2])).toContain(
					"A real subagent read this file from its task workspace.",
				);
				expect(JSON.stringify(opened.requests[3])).toContain("seen 3");
				expect(opened.manager.isHistoryLoaded()).toBe(full);
				expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			} finally {
				await opened.close();
				reset();
			}
		}
		expect(firstRequests[0]).toBe(firstRequests[1]);
	}, 180_000);
});
