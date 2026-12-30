/**
 * A session can close without reaching the point where a dispose ends its turns: a switch whose cwd rollback fails
 * closes it without that teardown, and a disposer that throws rejects the dispose before that point. A prompt still in
 * its preparation then ends by its own call when the preparation returns: it goes back to the host with its follow-ups,
 * as one an abort ends does, and sends no request.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const LISTS = [
	{ list: "alone", followUps: undefined },
	{ list: "with a follow-up", followUps: ["typed second"] },
];

describe("AgentSession closed without the teardown that ends its turns", () => {
	let cleanup = new AsyncDisposableStack();

	afterEach(async () => {
		const used = cleanup;
		cleanup = new AsyncDisposableStack();
		await used.disposeAsync();
	});

	/**
	 * A session in `dir` whose next prompt's preparation an await no abort ends holds (its pre-prompt maintenance here),
	 * until `release()`.
	 */
	function openHeld(dir: string) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled Anthropic model");
		const sessionManager = SessionManager.create(dir, dir);
		sessionManager.appendMessage({ role: "user", content: "current", timestamp: 1 });
		const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
		auth.keys.setRuntime("anthropic", "test-key");
		let requests = 0;
		const mock = createMockModel({
			handler: () => {
				requests++;
				return { content: ["answered"] };
			},
		});
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(auth),
		});
		const handedBack: DroppedPrompt[] = [];
		session.setPromptDropped(prompt => handedBack.push(prompt));
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = false;
		const maintenance = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			if (!held) {
				held = true;
				preparing.resolve();
				await release.promise;
			}
			return maintenance.apply(this, args);
		});
		cleanup.defer(async () => {
			release.resolve();
			vi.restoreAllMocks();
			await session.dispose().catch(() => {});
		});
		return {
			session,
			sessionManager,
			handedBack: () => handedBack.map(prompt => ({ text: prompt.text, followUps: prompt.followUps ?? [] })),
			requests: () => requests,
			preparing: preparing.promise,
			release: () => release.resolve(),
		};
	}

	it.each(LISTS)(
		"hands a prompt in its preparation back to the host when a switch's cwd rollback fails ($list)",
		async ({ followUps }) => {
			const dir = cleanup.adopt(TempDir.createSync("@omp-switch-failed-rollback-"), created => created.removeSync());
			const sourceDir = dir.join("source");
			const targetDir = dir.join("target");
			fs.mkdirSync(sourceDir, { recursive: true });
			fs.mkdirSync(targetDir, { recursive: true });
			const target = SessionManager.create(targetDir, targetDir);
			target.appendMessage({ role: "user", content: "target", timestamp: 2 });
			await target.ensureOnDisk();
			await target.flush();
			await target.close();
			const targetFile = target.getSessionFile();
			if (!targetFile) throw new Error("Expected the target session file");
			const held = openHeld(sourceDir);
			await held.sessionManager.flush();

			const prompting = held.session.prompt("typed while switching", { followUps }).catch(() => false);
			await held.preparing;
			const failures = ["settings reload failed", "cwd restore denied"];
			const switched = await held.session
				.switchSession(targetFile, {
					onCwdChange: async () => {
						const failure = failures.shift();
						if (failure) throw new Error(failure);
						return true;
					},
				})
				.then(
					() => "switched",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
			held.release();
			await prompting;

			expect({
				switchFailed: switched.includes("cwd restore denied"),
				closed: held.session.isDisposed,
				handedBack: held.handedBack(),
				requests: held.requests(),
			}).toEqual({
				switchFailed: true,
				closed: true,
				handedBack: [{ text: "typed while switching", followUps: followUps ?? [] }],
				requests: 0,
			});
		},
		30_000,
	);

	it.each(LISTS)(
		"hands a prompt in its preparation back to the host when a disposer throws and the dispose rejects ($list)",
		async ({ followUps }) => {
			const dir = cleanup.adopt(TempDir.createSync("@omp-throwing-disposer-"), created => created.removeSync());
			const held = openHeld(dir.path());
			held.session.addDisposer(() => {
				throw new Error("cleanup failed");
			});

			const prompting = held.session.prompt("typed while quitting", { followUps }).catch(() => false);
			await held.preparing;
			const disposeError = await held.session.dispose().then(
				() => undefined,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			held.release();
			await prompting;

			expect({ disposeError, handedBack: held.handedBack(), requests: held.requests() }).toEqual({
				disposeError: "cleanup failed",
				handedBack: [{ text: "typed while quitting", followUps: followUps ?? [] }],
				requests: 0,
			});
		},
		30_000,
	);
});
