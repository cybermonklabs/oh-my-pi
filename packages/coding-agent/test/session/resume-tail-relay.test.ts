import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { type ExtensionFactory, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SESSION_TAIL_FIRST_WINDOW_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer, type SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	FullReadStorage,
	openAgentSession,
	REOPEN_IDS,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { BOUNDED, FREE, longSession } from "./resume-record-relay-fixture";
import { HOUR, type RelayReads, relayReads } from "./resume-record-relay-kinds";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

const NOW = Date.parse("2026-12-01T00:00:00.000Z") + 8 * HOUR + 5 * 60_000;

describe("neutral relay readers through SDK hooks and the first request", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
	});

	for (const kinds of [FREE, BOUNDED]) {
		it(`preserves all relay answers for ${kinds === FREE ? "undeclared hooks" : "declared reducers"}`, async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-relay-");
			const names = new Set(Object.values(kinds));
			// This finite, eight-hour fixture retains its extension records, never the large core message bodies.
			// It exercises SDK consumption; it is not the installed plugins' retention or size proof.
			const reducer: SessionReducer<SessionEntry[], RelayReads, { sessionId: string; events: readonly string[] }> = {
				id: `fixture.resume-relay.${kinds.message}`,
				version: 1,
				scope: "path",
				retains: "all extension records in this eight-hour fixture",
				init: () => [],
				step(state, entry) {
					if ((entry.type === "custom" || entry.type === "custom_message") && names.has(entry.customType))
						state.push(entry);
				},
				read: (state, now, query) => relayReads(kinds, state, state, now, query.sessionId, query.events),
				validate: (state): state is SessionEntry[] => Array.isArray(state),
			};
			if (kinds === FREE) registerSessionReducer(reducer);
			const answers: string[] = [];
			let fullHistory = false;
			let hooks = 0;
			const extension: ExtensionFactory = pi => {
				if (kinds === BOUNDED) pi.registerSessionReducer(reducer);
				pi.on("session_start", (_event, ctx) => {
					hooks++;
					const manager = ctx.sessionManager;
					const events = ["evt-1", "evt-32"];
					const result =
						fullHistory || kinds === FREE
							? relayReads(
									kinds,
									manager.getEntries(),
									manager.getBranch(),
									Date.now(),
									manager.getSessionId(),
									events,
								)
							: manager.readReducer(reducer, { sessionId: manager.getSessionId(), events });
					answers.push(JSON.stringify(result));
				});
			};
			await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
			const undo = deterministic();
			const generated = longSession(kinds, 4, 8, (session, _compactionId, hour) => {
				// Put large core history before the final cut: small files intentionally take a full read. A session line
				// keeps a string of at most 500,000 characters (`MAX_PERSIST_CHARS` in session-persistence.ts), so the
				// writer below would cut one longer message and leave the file under the 1 MiB a partial open needs
				// (`canReadSessionTail`). Four messages of half a window each stay whole in every line.
				if (hour !== 4) return;
				for (let n = 0; n < 4; n++) session.appendMessage(user("x".repeat(SESSION_TAIL_FIRST_WINDOW_BYTES / 2)));
			});
			generated.session.appendModelChange("anthropic/claude-opus-5-5");
			generated.session.appendMessage(user("the request after the last compaction"));
			const file = dir.join("session.jsonl");
			await Bun.write(
				file,
				[
					JSON.stringify({ ...generated.session.getHeader(), cwd: dir.path() }),
					...generated.session.getEntries().map(entry => JSON.stringify(entry)),
					"",
				].join("\n"),
			);
			await generated.session.close();
			// The in-memory session wrote no file, so its records name no stored line range, and a session file holding
			// such a record opens whole (docs/session.md: a builder that cannot provide the ranges omits the record).
			// One full rewrite through the session writer gives each record the ranges of the lines it wrote.
			const writer = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				await writer.rewriteEntries();
			} finally {
				await writer.close();
			}
			undo();
			const bytes = await Bun.file(file).bytes();
			const requests: string[] = [];
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(file, full ? withoutResumeRecords(bytes) : bytes);
				const reset = deterministic(REOPEN_IDS);
				setSystemTime(new Date(NOW));
				fullHistory = full;
				hooks = 0;
				const fences = SessionManager.historyFenceHits.total;
				const opened = await openAgentSession(file, dir.path(), storage, { extensions: [extension] });
				try {
					expect(opened.path).toBe(full ? "full" : "partial");
					const errors: unknown[] = [];
					await initializeExtensions(opened.session, {
						reportSendError: (_action, error) => errors.push(error),
						reportRuntimeError: error => errors.push(error),
					});
					expect(errors).toEqual([]);
					expect(hooks).toBe(1);
					expect(opened.manager.isHistoryLoaded()).toBe(full || kinds === FREE);
					await opened.session.prompt("the first request after relay restoration");
					expect(opened.requests).toHaveLength(1);
					requests.push(JSON.stringify(opened.requests[0]));
					expect(opened.manager.isHistoryLoaded()).toBe(full || kinds === FREE);
					expect(SessionManager.historyFenceHits.total - fences).toBe(0);
				} finally {
					await opened.close();
					reset();
				}
			}
			expect(answers[1]).toContain("architect");
			expect(answers[0]).toBe(answers[1]);
			expect(requests[0]).toBe(requests[1]);
		}, 120_000);
	}
});
