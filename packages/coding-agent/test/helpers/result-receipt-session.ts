import { expect, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { ResultIdentity } from "@oh-my-pi/pi-coding-agent/async/result-custody";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";
import { currentResult } from "./async-result-owner";

export const resultSessionModel = getBundledModel("anthropic", "claude-sonnet-4-5");

export interface ResultSessionFixture extends AsyncDisposable {
	temp: TempDir;
	auth: AuthStorage;
	jobs: AsyncJobManager;
	ownerId: string;
	registry: ModelRegistry;
	settings(): Settings;
	attach(store: SessionManager, id?: string): AgentSession;
	close(session: AgentSession): Promise<void>;
	producer(text: string, id?: string): { job: AsyncJob & ResultIdentity; complete(): Promise<void> };
	pump(session: AgentSession): Promise<void>;
	persistent(): SessionManager;
}

export async function resultSessionFixture(): Promise<ResultSessionFixture> {
	const temp = TempDir.createSync("@result-receipt-");
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "test-key");
	const jobs = new AsyncJobManager({});
	const sessions: AgentSession[] = [];
	const ownerId = "ReceiptOwner";
	const registry = new ModelRegistry(auth, temp.join("models.yml"));
	const settings = () =>
		Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "off",
			"autolearn.enabled": false,
			"todo.enabled": false,
		});
	function attach(store: SessionManager, id = ownerId) {
		const model = createMockModel({
			id: resultSessionModel.id,
			provider: resultSessionModel.provider,
			handler: { content: ["Result received."] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: resultSessionModel, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: model.stream,
		});
		const session = new AgentSession({
			agent,
			sessionManager: store,
			settings: settings(),
			modelRegistry: registry,
			agentId: id,
			asyncJobManager: jobs,
		});
		sessions.push(session);
		session.subscribe(() => {});
		return session;
	}
	function producer(text: string, id = ownerId) {
		const finish = Promise.withResolvers<string>();
		const jobId = jobs.register("task", text, () => finish.promise, { id: text, ownerId: id });
		const job = currentResult(jobs, jobId);
		return {
			job,
			async complete() {
				finish.resolve(text);
				await jobs.waitForAll();
			},
		};
	}
	async function pump(session: AgentSession) {
		await session.yieldQueue.flush("idle");
		await jobs.drainDeliveries({ timeoutMs: 500 });
		await session.waitForIdle();
		await session.sessionManager.flush();
	}
	return {
		temp,
		auth,
		jobs,
		ownerId,
		registry,
		settings,
		attach,
		async close(session) {
			try {
				await session.dispose();
			} finally {
				const index = sessions.indexOf(session);
				if (index >= 0) sessions.splice(index, 1);
			}
		},
		producer,
		pump,
		persistent: () => SessionManager.create(temp.path(), temp.join("journal")),
		async [Symbol.asyncDispose]() {
			for (const session of sessions.toReversed()) await session.dispose();
			await jobs.dispose({ timeoutMs: 500 });
			auth.close();
		},
	};
}

export async function seedJournal(store: SessionManager) {
	const user = store.appendMessage(userMsg("An established conversation"));
	const leaf = store.appendMessage({ ...assistantMsg("Established reply"), model: resultSessionModel.id });
	await store.ensureOnDisk();
	return { user, leaf };
}

export function journalPath(store: SessionManager): string {
	const file = store.getSessionFile();
	if (!file) throw new Error("Fixture requires a persistent session");
	return file;
}

export function resultCount(store: SessionManager, text: string, activeBranch = false): number {
	const entries = activeBranch ? store.getBranch() : store.getEntries();
	return entries.filter(
		entry =>
			entry.type === "custom_message" &&
			entry.customType === "async-result" &&
			JSON.stringify(entry.content).includes(text),
	).length;
}

export async function diskResultCount(file: string, cwd: string, text: string): Promise<number> {
	const store = await SessionManager.open(file, path.dirname(file), undefined, {
		initialCwd: cwd,
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	try {
		return resultCount(store, text);
	} finally {
		await store.close();
	}
}

export async function queueCompletedResult(fixture: ResultSessionFixture, session: AgentSession, text: string) {
	// Leave the real queue and receipt intact. Move its idle host callback behind the transition.
	const flush = spyOn(session.yieldQueue, "flush").mockResolvedValue(undefined);
	try {
		const producer = fixture.producer(text);
		await producer.complete();
		expect(session.yieldQueue.has("async-result")).toBe(true);
		expect(resultCount(session.sessionManager, text)).toBe(0);
		return { job: producer.job, release: () => flush.mockRestore() };
	} catch (error) {
		flush.mockRestore();
		throw error;
	}
}
