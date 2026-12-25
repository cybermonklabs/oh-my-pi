/**
 * Each feature that reads the older entries of a session opened from its newest compaction before it answers, run while
 * the session switches during that read: the feature answers nothing of either session and says the session changed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	createAnnotationsAPI,
	type AnnotationContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/api";
import { selectSessionTextReviewSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/text-source";
import { ReviewCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review";
import type { CustomCommandAPI } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { HookCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/types";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/context";
import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { deterministic, generateEveryKindSession } from "./resume-tail-fixture";

/** What a feature said and what it did of its work (a menu, a picker, a delivery, an answer). */
interface Outcome {
	said: string[];
	did: string[];
}

interface SwitchRow {
	name: string;
	/** The words the feature names itself with in its message. */
	what: string;
	run(manager: SessionManager, dir: string): Promise<Outcome>;
}

const ROWS: SwitchRow[] = [
	{
		name: "history://current/full",
		what: "history://current/full",
		async run(manager, dir) {
			const settings = Settings.isolated();
			cfgCompactionExperimentalContextManagement.set(settings, true);
			const session = {
				cwd: dir,
				hasUI: false,
				getSessionFile: () => manager.getSessionFile(),
				getSessionSpawns: () => "*",
				settings,
				getSessionId: () => manager.getSessionId(),
				sessionManager: manager,
			} as unknown as ToolSession;
			try {
				const resource = await InternalUrlRouter.instance().resolve(
					"history://current/full",
					sessionResolveContext(session),
				);
				return { said: [], did: [`rendered ${resource.size} bytes`] };
			} catch (error) {
				return { said: [error instanceof Error ? error.message : String(error)], did: [] };
			}
		},
	},
	{
		name: "/review",
		what: "/review",
		async run(manager, dir) {
			const outcome: Outcome = { said: [], did: [] };
			const ctx = {
				hasUI: true,
				sessionManager: manager,
				ui: {
					select: async (title: string) => {
						outcome.did.push(`menu: ${title}`);
						return undefined;
					},
					notify: (message: string) => outcome.said.push(message),
				},
			} as unknown as HookCommandContext;
			const prompt = await new ReviewCommand({ cwd: dir } as unknown as CustomCommandAPI).execute([], ctx);
			if (prompt !== undefined) outcome.did.push(`prompt: ${prompt}`);
			return outcome;
		},
	},
	{
		name: "/annotate picker",
		what: "the annotation",
		async run(manager, dir) {
			const outcome: Outcome = { said: [], did: [] };
			const ctx = {
				cwd: dir,
				sessionManager: manager,
				ui: {
					notify: (message: string) => outcome.said.push(message),
					custom: async () => {
						outcome.did.push("picker");
						return undefined;
					},
				},
			} as unknown as Parameters<typeof selectSessionTextReviewSource>[0];
			const source = await selectSessionTextReviewSource(ctx);
			if (source) outcome.did.push(`source: ${source.id}`);
			return outcome;
		},
	},
	{
		name: "annotation API, last reply",
		what: "the annotation",
		async run(manager, dir) {
			const outcome: Outcome = { said: [], did: [] };
			const ctx = {
				mode: "tui",
				hasUI: true,
				cwd: dir,
				isIdle: () => true,
				sessionManager: manager.extensionView(),
				ui: {
					supportsEditor: true,
					pasteToEditor: (text: string) => outcome.did.push(`pasted: ${text}`),
					notify: (message: string) => outcome.said.push(message),
				},
			} as unknown as AnnotationContext;
			const send = (text: string) => outcome.did.push(`sent: ${text}`);
			try {
				const result = await createAnnotationsAPI(() => ctx, send).submit({
					source: { kind: "last" },
					notes: [{ line: 1, note: "check this" }],
				});
				outcome.did.push(`answered: ${result.text}`);
			} catch (error) {
				outcome.said.push(error instanceof Error ? error.message : String(error));
			}
			return outcome;
		},
	},
];

describe("a session switch while a feature reads the older entries", () => {
	let dir: TempDir;
	let file: string;
	let bytes: Uint8Array;

	beforeAll(async () => {
		dir = TempDir.createSync("@omp-history-load-switch-");
		const undo = deterministic();
		file = (await generateEveryKindSession(dir.path())).file;
		bytes = await Bun.file(file).bytes();
		undo();
	});

	afterAll(() => dir.removeSync());

	for (const row of ROWS) {
		it(`${row.name}: does nothing and says the session changed`, async () => {
			await Bun.write(file, bytes);
			const manager = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			const load = manager.loadHistory.bind(manager);
			const loading = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const hold = vi.spyOn(manager, "loadHistory").mockImplementation(async reason => {
				loading.resolve();
				await released.promise;
				return load(reason);
			});
			try {
				expect(manager.isHistoryLoaded()).toBe(false);
				const oldSessionId = manager.getSessionId();
				const outcome = row.run(manager, dir.path());
				const loaded = await Promise.race([loading.promise.then(() => true), outcome.then(() => false)]);
				expect(loaded).toBe(true);
				await manager.newSession();
				released.resolve();

				expect(await outcome).toEqual({
					said: [`The session changed while its older entries were read; ${row.what} did nothing.`],
					did: [],
				});
				expect(manager.getSessionId()).not.toBe(oldSessionId);
			} finally {
				released.resolve();
				hold.mockRestore();
				await manager.close();
			}
		}, 120_000);
	}
});
