import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

export const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
type Backend = (typeof BACKENDS)[number];

export function witness<T>(value: T | undefined | null | false, description: string): T {
	if (value === undefined || value === null || value === false) throw new Error(`UNKNOWN: ${description}`);
	return value;
}

export const user = (content: string): UserMessage => ({ role: "user", content, timestamp: Date.now() });

export function rows(body: string): FileEntry[] {
	const entries = Bun.JSONL.parse(body) as FileEntry[];
	witness(
		entries.find(entry => entry.type === "session"),
		"journal has no session header",
	);
	return entries;
}

export async function fixture(backend: Backend, resources: AsyncDisposableStack) {
	const dir = resources.adopt(TempDir.createSync("@omp-fc4b-independent-"), value => value.remove());
	const db =
		backend.adapter === "file" ? undefined : resources.use(await openLeaseDb(backend.adapter, backend.url ?? ""));
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const sessions = dir.join("sessions");
	const seed = SessionManager.create(dir.path(), sessions, storage, { suppressBreadcrumb: true });
	resources.defer(() => seed.close());
	const file = () => witness(seed.getSessionFile(), "seed did not publish a journal");
	const read = async () => {
		await other.refresh?.({ paths: [file()] });
		return witness(await other.readText(file()), "independent reader did not find the journal");
	};
	return {
		seed,
		file,
		read,
		async write(body: string) {
			await other.writeText(file(), body);
			await other.drain();
			if ((await read()) !== body) throw new Error("UNKNOWN: independent writer's rewrite did not land");
		},
		async append(entry: FileEntry) {
			await other.refresh?.({ paths: [file()] });
			const writer = other.openWriter(file());
			try {
				await writer.append(`${JSON.stringify(entry)}\n`);
			} finally {
				await writer.close();
			}
			await other.drain();
			witness(
				rows(await read()).find(row => row.id === entry.id),
				"independent writer's append did not land",
			);
		},
		async open() {
			await storage.refresh?.({ paths: [file()] });
			const manager = await SessionManager.open(file(), sessions, storage, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			resources.defer(() => manager.close());
			if (db) await manager.claimOpenedSession();
			else manager.claimForWriting();
			return manager;
		},
	};
}

export const thinkingModel = witness(getBundledModel("anthropic", "claude-sonnet-4-5"), "missing test model");
export const archiveReaderModel = () =>
	witness(getBundledModel("anthropic", "claude-opus-5-5"), "missing archive-reader model");

export async function reader(manager: SessionManager, resources: AsyncDisposableStack, model: Model = thinkingModel) {
	const auth = await AuthStorage.create(":memory:");
	resources.defer(() => auth.close());
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: { content: ["Accepted test response."] } });
	const messages = await manager.withHistory(() => manager.buildSessionContext({ model }).messages);
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"compaction.dropUseless": false,
			"features.unexpectedStopDetection": "none",
			"retry.enabled": false,
			"todo.enabled": false,
		}),
		modelRegistry: new ModelRegistry(auth),
	});
	resources.defer(() => session.dispose());
	return {
		session,
		async prompt(text: string) {
			const before = mock.calls.length;
			await session.prompt(text);
			await manager.flush();
			witness(mock.calls.length > before, "the SDK prompt did not reach the test provider transport");
			const request = JSON.stringify(witness(mock.calls.at(-1), "missing last provider call").context.messages);
			witness(request.includes(text), "the captured request predates this prompt");
			return request;
		},
	};
}
