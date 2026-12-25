import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool, CustomToolSessionEvent } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { gatewaySessionOptions } from "../helpers/anthropic-gateway";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	keepGuard,
	macrotask,
	openFromCut,
	readPastNow,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import {
	deterministic,
	generateEveryKindSession,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
} from "./resume-tail-fixture";

for (const kind of ["deferred extension", "custom-tool onSession"] as const) {
	describe(`partial resume: ${kind}`, () => {
		it("loads older entries before its first callback and invokes it once", async () => {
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

/** Where the module {@link customToolModule} writes finds the tools it hands the SDK. */
const TOOLS_KEY = Symbol.for("omp.test.custom-tools-at-shutdown");

/**
 * A custom-tool module under `dir` whose factory answers `tools`: only a tool loaded from a module reaches the
 * session's custom-tool extension, which dispatches `onSession`, and this one hands over the tools a test built.
 */
async function customToolModule(dir: TempDir, tools: CustomTool[]): Promise<string> {
	(globalThis as Record<symbol, unknown>)[TOOLS_KEY] = tools;
	const module = dir.join("tools.ts");
	await Bun.write(module, `export default () => globalThis[Symbol.for(${JSON.stringify(TOOLS_KEY.description)})];\n`);
	return module;
}

describe("custom-tool onSession at session_shutdown", () => {
	// If this regresses, a class custom tool's onSession runs without its tool as `this` and fails, several tools'
	// shutdown work overlaps, or a guard failure one tool lets escape is lost or keeps the next tool from running.
	it.each(HISTORY_FAILURE_KINDS)(
		"runs each tool's onSession on its tool, one after another, and records a %s one lets escape",
		async kind => {
			using dir = TempDir.createSync("@omp-tool-shutdown-");
			const reads = await openFromCut(await writeSessionReadFromItsCut(dir.path()), dir.path());
			const view = reads.manager.extensionView();
			const kept = await keepGuard(view);
			const ran: string[] = [];
			class SlowReader implements CustomTool {
				name = "slow_reader";
				label = "Slow reader";
				description = "Reads the transcript as the session ends";
				parameters = Type.Object({});
				async execute() {
					return { content: [] };
				}
				async onSession(event: CustomToolSessionEvent): Promise<void> {
					if (event.reason !== "shutdown") return;
					ran.push(`${this.name} started`);
					// A tool started alongside would run its whole onSession in this turn.
					await macrotask();
					ran.push(`${this.name} finished`);
					readPastNow(kind, view, kept);
				}
			}
			const next: CustomTool = {
				name: "next_tool",
				label: "Next tool",
				description: "Notes the session's end",
				parameters: Type.Object({}),
				execute: async () => ({ content: [] }),
				onSession: event => {
					if (event.reason === "shutdown") ran.push("next_tool ran");
				},
			};
			const module = await customToolModule(dir, [new SlowReader(), next]);
			const authStorage = createInMemoryAuthStorage();
			const sink = captureHistoryFailureSink();
			try {
				const { session } = await createAgentSession({
					...gatewaySessionOptions(dir),
					authStorage,
					modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
					model: getBundledModel("openai", "gpt-4o-mini"),
					sessionManager: SessionManager.inMemory(dir.path()),
					settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
					toolNames: [],
					contextFiles: [],
					skills: [],
					rules: [],
					preloadedCustomToolPaths: [{ path: module }],
				});
				await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
				await session.dispose();
				expect(ran).toEqual(["slow_reader started", "slow_reader finished", "next_tool ran"]);
				expect(sink.reports).toEqual([
					{
						work: expect.stringContaining("an extension did not catch"),
						error: expect.any(kind === "fence" ? SessionHistoryNotLoadedError : HistoryGuardRevokedError),
					},
				]);
			} finally {
				sink.restore();
				authStorage.close();
				delete (globalThis as Record<symbol, unknown>)[TOOLS_KEY];
				await reads.manager.close();
			}
		},
	);
});
