/**
 * A host's inline extension factory bound again for a child session (`bindPreparedExtensions`, as a subagent or a cold
 * revive binds the factories its parent forwarded): it keeps the mark that its handlers read no session history, so
 * its `session_start` hook on a session read from its newest compaction on loads none. A reducer it registers is owned
 * by that factory for this process only (nothing in a factory proves which code it runs elsewhere), so a record built
 * while one is registered is read in no other process, and a resume does not rewrite the session for such a record;
 * two different factories in one process still cannot take each other's reducer.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { bindPreparedExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import {
	type ExtensionFactory,
	type PreparedExtensionInput,
	readsNoSessionHistory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const KiB = 1024;
const SOURCE = path.resolve(import.meta.dir, "../../src");

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function inline(factory: ExtensionFactory, name = "<inline:probe>"): PreparedExtensionInput {
	return { path: name, scope: "inline", resolvedPath: name, factory, error: null };
}

describe("an inline factory bound again for a child session", () => {
	it("keeps its no-history mark: on a session read from its cut, its session_start hook runs and loads no history", async () => {
		using dir = TempDir.createSync("@omp-inline-rebind-");
		const storage = new FileSessionStorage();
		const sessionDir = dir.join("sessions");
		const writer = SessionManager.create(dir.path(), sessionDir, storage, { suppressBreadcrumb: true });
		await writer.ensureOnDisk();
		const padded: string[] = [];
		for (let n = 0; n < 420; n++) {
			const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
			padded.push(
				writer.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
			);
		}
		writer.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
		writer.appendMessage({ role: "user", content: "last", timestamp: Date.now() });
		const file = writer.getSessionFile()!;
		await writer.close();
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage);
		const results = [];
		try {
			for (const marked of [true, false]) {
				const ran: string[] = [];
				const factory: ExtensionFactory = api => {
					api.on("session_start", (_event, ctx) => {
						ran.push(ctx.sessionManager.getSessionId());
					});
				};
				const child = await bindPreparedExtensions(
					[inline(marked ? readsNoSessionHistory(factory) : factory)],
					dir.path(),
				);
				const manager = await SessionManager.open(file, sessionDir, storage, { suppressBreadcrumb: true });
				try {
					const fromCut = !manager.isHistoryLoaded();
					const runner = new ExtensionRunner(child.extensions, child.runtime, dir.path(), manager, modelRegistry);
					await runner.emit({ type: "session_start" });
					results.push({
						marked,
						errors: child.errors,
						fromCut,
						loadedByHook: manager.isHistoryLoaded(),
						ran: ran.length,
						mark: child.extensions[0]?.readsNoSessionHistory === true,
					});
				} finally {
					await manager.close();
				}
			}
		} finally {
			authStorage.close();
		}
		// The unmarked factory is the control: its hook loads the history first, so the probe can see a load.
		expect(results).toEqual([
			{ marked: true, errors: [], fromCut: true, loadedByHook: false, ran: 1, mark: true },
			{ marked: false, errors: [], fromCut: true, loadedByHook: true, ran: 1, mark: false },
		]);
	}, 60_000);
});

describe("a reducer an inline factory registers", () => {
	it("is owned for this process only: two processes give it different owners", async () => {
		using dir = TempDir.createSync("@omp-inline-identity-");
		const script = dir.join("probe.ts");
		await Bun.write(
			script,
			`import { bindPreparedExtensions } from ${JSON.stringify(`${SOURCE}/extensibility/extensions/loader.ts`)};
import { sessionReducerIdentities } from ${JSON.stringify(`${SOURCE}/session/session-reducers.ts`)};
const factory = api => {
	api.registerSessionReducer({
		id: "probe.inline-identity",
		version: 1,
		scope: "path",
		retains: "nothing",
		init: () => ({}),
		step() {},
		read: () => 0,
		validate: state => typeof state === "object" && state !== null,
	});
};
const result = await bindPreparedExtensions(
	[{ path: "<inline:identity-probe>", scope: "inline", resolvedPath: "<inline:identity-probe>", factory, error: null }],
	process.cwd(),
);
const identity = sessionReducerIdentities().find(item => item.id === "probe.inline-identity");
console.log(JSON.stringify({ errors: result.errors, owner: identity?.owner }));
`,
		);
		const runs = [];
		for (let n = 0; n < 2; n++) {
			const proc = Bun.spawn([process.execPath, script], { cwd: dir.path(), stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			runs.push({ exitCode, stderr: stderr.slice(-2000), report: stdout.trim().split("\n").at(-1) });
		}
		const shown = JSON.stringify(runs, null, 1);
		for (const run of runs) expect(run.exitCode, shown).toBe(0);
		const reports = runs.map(
			run => JSON.parse(run.report!) as { errors: unknown[]; owner?: string; outlives?: boolean },
		);
		for (const report of reports) {
			expect(report.errors, shown).toEqual([]);
			expect(report.owner, shown).toStartWith("<inline:identity-probe> (");
		}
		expect(reports[1]!.owner, shown).not.toBe(reports[0]!.owner);
	}, 60_000);

	it("still belongs to its factory in one process: another factory of the same source cannot take it, the same factory rebinds", async () => {
		using dir = TempDir.createSync("@omp-inline-owner-");
		const id = `probe.same-source-${crypto.randomUUID()}`;
		const make =
			(answer: number): ExtensionFactory =>
			api => {
				api.registerSessionReducer({
					id,
					version: 1,
					scope: "path",
					retains: "nothing",
					init: () => ({}),
					step() {},
					read: () => answer,
					validate: (state): state is object => typeof state === "object" && state !== null,
				});
			};
		const original = make(1);
		const first = await bindPreparedExtensions([inline(original)], dir.path());
		const other = await bindPreparedExtensions([inline(make(2))], dir.path());
		const again = await bindPreparedExtensions([inline(original)], dir.path());
		expect(first.errors).toEqual([]);
		expect(other.errors.map(error => error.error)).toEqual([
			expect.stringContaining(`Session reducer "${id}" belongs to`),
		]);
		expect(again.errors).toEqual([]);
	});
});
