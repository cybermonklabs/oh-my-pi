import { describe, expect, it } from "bun:test";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readFromCutInThisCase } from "../helpers/read-from-cut";
import {
	deterministic,
	generateEveryKindSession,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
} from "./resume-tail-fixture";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

for (const kind of ["deferred extension", "custom-tool onSession"] as const) {
	describe(`partial resume: ${kind}`, () => {
		it("loads older entries before its first callback and invokes it once", async () => {
			// The subject is the admission that loads the history a read from the cut left unread before the first
			// callback runs; on a whole open the entry is there already, so the trace alone cannot tell (INFRA-9191
			// review).
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-hook-");
			registerFoldedCards();
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path());
			undo();
			const trace = dir.join("hook.jsonl");
			const module = dir.join("hook.ts");
			const observation = `JSON.stringify({ old: ctx.sessionManager.getEntry(${JSON.stringify(fixture.olderRequest)})?.type, loaded: ctx.sessionManager.isHistoryLoaded() }) + "\\n"`;
			if (kind === "deferred extension") {
				await Bun.write(
					module,
					`import * as fs from "node:fs";
export default function(pi) {
  pi.on("session_start", (_event, ctx) => fs.appendFileSync(${JSON.stringify(trace)}, ${observation}));
}`,
				);
			} else {
				await Bun.write(
					module,
					`import * as fs from "node:fs";
export default function(api) {
  return {
    name: "resume_state_probe", label: "Resume state probe", description: "Reads its persisted state at startup",
    parameters: api.typebox.Type.Object({}),
    async execute() { return { content: [{ type: "text", text: "probe" }] }; },
    onSession(event, ctx) {
      if (event.reason === "start") fs.appendFileSync(${JSON.stringify(trace)}, ${observation});
    }
  };
}`,
				);
			}
			const reset = deterministic(REOPEN_IDS);
			const opened = await openAgentSession(
				fixture.file,
				dir.path(),
				new FileSessionStorage(),
				kind === "deferred extension"
					? { deferredExtensionPaths: [{ path: module, scope: "explicit" }] }
					: { preloadedCustomToolPaths: [{ path: module }] },
			);
			try {
				// The open read from the cut: only then is there older history for the admission to load.
				expect(opened.path).toBe("partial");
				const errors: unknown[] = [];
				await initializeExtensions(opened.session, {
					reportSendError: (_action, error) => errors.push(error),
					reportRuntimeError: error => errors.push(error),
				});
				await opened.session.loadDeferredExtensions();
				expect(errors).toEqual([]);
				expect(await Bun.file(trace).text()).toBe('{"old":"message","loaded":true}\n');
				await opened.session.prompt("one turn after the callback");
				expect(opened.requests).toHaveLength(1);
				expect(await Bun.file(trace).text()).toBe('{"old":"message","loaded":true}\n');
			} finally {
				await opened.close();
				reset();
			}
		}, 120_000);
	});
}
