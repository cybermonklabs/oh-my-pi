import { afterEach, describe, expect, it, vi } from "bun:test";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistant,
	deterministic,
	FullReadStorage,
	MiB,
	openAgentSession,
	REOPEN_IDS,
	user,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

describe("message persistence after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, a prompt stamped in the millisecond of an older prompt with the same attribution (a frozen or
	// coarse clock) loads the whole session before the first provider request, though no stored message has its
	// content; or an exact older duplicate is appended a second time.
	it("persists a same-millisecond prompt without older history and refuses an exact older duplicate", async () => {
		using _cut = readFromCutInThisCase();
		using dir = TempDir.createSync("@omp-resume-persistence-");
		// Each release is registered as its resource is taken and runs newest first on every exit: the writer closes
		// before the fixed ids and clock are restored, and both before the directory is removed.
		await using generation = new AsyncDisposableStack();
		generation.defer(deterministic());
		const earlier = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "an earlier prompt in this millisecond" }],
			attribution: "user" as const,
			timestamp: Date.now(),
		};
		const writing = generation.use(new AsyncDisposableStack());
		const writer = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		writing.defer(() => writer.close());
		writer.appendModelChange("anthropic/claude-opus-5-5");
		await writer.ensureOnDisk();
		const file = writer.getSessionFile()!;
		const sizes = new FileSessionStorage();
		// Older turns past the partial-read threshold, all stamped by the same fixed clock.
		for (let n = 0; sizes.statSync(file).size < 1.25 * MiB; n++) {
			writer.appendMessage(
				n % 2 === 0
					? user(`older request ${n} ${"x".repeat(3800)}`)
					: assistant(`older answer ${n} ${"y".repeat(3700)}`, "anthropic"),
			);
		}
		writer.appendMessage(earlier);
		writer.appendMessage(assistant("an earlier answer in this millisecond", "anthropic"));
		const kept = writer.appendMessage(user("the turn the compaction keeps"));
		writer.appendCompaction("summary", undefined, kept, 1000);
		await writing.disposeAsync();
		const bytes = await Bun.file(file).bytes();
		await generation.disposeAsync();

		const prompt = "the resumed prompt in the same millisecond";
		const branches: string[] = [];
		const requests: string[] = [];
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(file, full ? withoutResumeRecords(bytes) : bytes);
			// Released newest first, also when the open itself fails: the session closes before the reopen's fixed ids
			// and clock are restored, as the fixture's other tests order it.
			await using reopened = new AsyncDisposableStack();
			reopened.defer(deterministic(REOPEN_IDS));
			const fences = SessionManager.historyFenceHits.total;
			const opened = await openAgentSession(file, dir.path(), storage);
			reopened.defer(() => opened.close());
			expect(opened.path).toBe(full ? "full" : "partial");
			const errors: unknown[] = [];
			await initializeExtensions(opened.session, {
				reportSendError: (_action, error) => errors.push(error),
				reportRuntimeError: error => errors.push(error),
			});
			expect(errors).toEqual([]);
			await opened.session.prompt(prompt);
			expect(opened.requests).toHaveLength(1);
			requests.push(JSON.stringify(opened.requests[0]));
			const resumed = opened.manager
				.getBranchFromCut()
				.flatMap(entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message.content).includes(prompt)
						? [entry.message]
						: [],
				);
			expect(resumed).toHaveLength(1);
			// The scenario: the resumed prompt shares the older prompt's persistence key, not its content.
			expect(sessionMessagePersistenceKey(resumed[0]!)).toBe(sessionMessagePersistenceKey(earlier));
			expect(SessionManager.historyFenceHits.total - fences).toBe(0);
			expect(opened.manager.isHistoryLoaded()).toBe(full);

			// An exact older duplicate that reaches persistence again is checked against complete history, not
			// answered from the stored filters, and is not appended again. The event's handler awaits its commit, and
			// waitForIdle drains in-flight event handlers; flush then waits for the manager's writes.
			opened.session.agent.emitExternalEvent({ type: "message_end", message: structuredClone(earlier) });
			await opened.session.waitForIdle();
			await opened.manager.flush();
			expect(opened.manager.isHistoryLoaded()).toBe(true);
			const messages = opened.manager.getBranch().flatMap(entry => {
				if (entry.type !== "message") return [];
				const { message } = entry;
				const content = "content" in message ? JSON.stringify(message.content) : undefined;
				return [{ key: sessionMessagePersistenceKey(message), content }];
			});
			const earlierKey = sessionMessagePersistenceKey(earlier);
			const earlierContent = JSON.stringify(earlier.content);
			expect(
				messages.filter(message => message.key === earlierKey && message.content === earlierContent),
			).toHaveLength(1);
			branches.push(JSON.stringify(messages));
		}
		expect(requests[0]).toBe(requests[1]);
		expect(branches[0]).toBe(branches[1]);
	}, 120_000);
});
