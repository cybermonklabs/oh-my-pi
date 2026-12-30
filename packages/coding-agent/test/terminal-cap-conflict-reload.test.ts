import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CustomEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
	SessionWriteConflictError,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const foreignEntry = { type: "custom", customType: "foreign-writer", id: "f0re1gn0" } as const;
const discardMarker = "discarded-entry-branch";
const markerKind = `"kind":"${discardMarker}"`;

type Race = "before marker" | "after marker" | "continues marker";

class TerminalMarkerStorage extends MemorySessionStorage {
	refuseWrites = false;
	conflicts = 0;
	parentId: string | null = null;
	foreignLine: string | undefined;
	raceAtRewrite = false;

	constructor(
		readonly compete: boolean,
		readonly markerNumber: number,
	) {
		super();
	}

	#refuseWrite(): void {
		if (this.refuseWrites) throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
	}

	override openWriter(
		file: string,
		options?: Parameters<MemorySessionStorage["openWriter"]>[1],
	): SessionStorageWriter {
		const writer = super.openWriter(file, options);
		const appendSync = writer.appendSync!.bind(writer);
		writer.appendSync = (...args) => {
			this.#refuseWrite();
			appendSync(...args);
		};
		return writer;
	}

	#appendForeign(file: string): void {
		const entry: CustomEntry = { ...foreignEntry, parentId: this.parentId, timestamp: new Date().toISOString() };
		this.foreignLine = `${JSON.stringify(entry)}\n`;
		super.appendSync(file, this.foreignLine);
	}

	override async writeTextAtomic(file: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (this.raceAtRewrite) {
			this.raceAtRewrite = false;
			if (this.compete) this.#appendForeign(file);
		}
		return super.writeTextAtomic(file, content, options);
	}

	override writeTextSync(file: string, content: string, options?: SessionStorageWriteOptions): void {
		if (this.refuseWrites && content.split(markerKind).length === this.markerNumber + 1) {
			this.refuseWrites = false;
			if (this.compete) this.#appendForeign(file);
		}
		this.#refuseWrite();
		try {
			super.writeTextSync(file, content, options);
		} catch (error) {
			if (error instanceof SessionWriteConflictError) this.conflicts++;
			throw error;
		}
	}
}

const caps: [string, MockResponse, boolean][] = [
	["empty-stop", { content: [], stopReason: "stop", usage: { output: 0, cacheRead: 100 } }, false],
	[
		"length-stop",
		{
			content: [{ type: "thinking", thinking: "planning", thinkingSignature: "reasoning_content" }],
			stopReason: "length",
		},
		true,
	],
];

async function checkCap(
	response: MockResponse,
	lengthRecovery: boolean,
	race: Race,
	compete: boolean,
	checkForeignBytes = false,
): Promise<void> {
	using dir = TempDir.createSync("pi-terminal-cap-conflict-");
	const cwd = dir.path();
	const storage = new TerminalMarkerStorage(compete, lengthRecovery ? 1 : 4);
	const manager = SessionManager.create(cwd, cwd, storage);
	const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
	const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
	const model = createMockModel({
		responses: [{ content: ["seeded"] }, ...Array.from({ length: 4 }, () => response)],
	});
	auth.keys.setRuntime(model.provider, "test-key");
	const getAvailable = registry.getAvailable.bind(registry);
	const available = spyOn(registry, "getAvailable").mockImplementation(role =>
		role === "all" ? [model] : getAvailable(role),
	);
	const selector = `${model.provider}/${model.id}`;
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: model.stream,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": lengthRecovery,
			"retry.enabled": false,
			"retry.fallbackChains": { judge: [] },
			"todo.enabled": false,
			modelRoles: { default: selector, judge: selector },
		}),
		modelRegistry: registry,
		toolRegistry: new Map(),
	});
	try {
		await session.prompt("seed");
		await session.waitForIdle();
		storage.parentId = manager.getLeafId();
		if (race === "before marker") {
			let replies = 0;
			session.subscribe(event => {
				if (event.type === "message_start" && event.message.role === "assistant" && ++replies === 4) {
					// The marker is the first write the store will take after the final turn.
					storage.refuseWrites = true;
				}
			});
		}
		await session.prompt("finish");
		await session.waitForIdle();
		await manager.flush();
		expect(model.calls).toHaveLength(5);
		const marker = manager.getEntries().findLast(entry => entry.type === "branch_summary");
		if (!marker) throw new Error("The capped turn did not write a discard marker");
		expect(marker.details).toMatchObject({ kind: discardMarker });
		expect(manager.getLeafId()).toBe(marker.id);
		const file = manager.getSessionFile()!;
		if (race !== "before marker") {
			expect(storage.readTextSync(file)).toContain(`"id":"${marker.id}"`);
			if (race === "continues marker") storage.parentId = marker.id;
			storage.raceAtRewrite = true;
			await manager.rewriteEntries();
			await manager.flush();
		}
		expect(storage.conflicts).toBe(compete ? 1 : 0);
		const reopened = await SessionManager.open(file, cwd, storage);
		try {
			const entries = reopened.getEntries();
			const kept = entries.find(entry => entry.id === foreignEntry.id);
			if (compete) {
				expect(kept).toMatchObject({ ...foreignEntry, parentId: storage.parentId });
				const parentAt = entries.findIndex(entry => entry.id === storage.parentId);
				const foreignAt = entries.findIndex(entry => entry.id === foreignEntry.id);
				expect(parentAt).toBeGreaterThanOrEqual(0);
				expect(foreignAt).toBeGreaterThan(parentAt);
			} else {
				expect(kept).toBeUndefined();
			}
			if (checkForeignBytes) {
				if (!storage.foreignLine) throw new Error("The competing writer did not append its record");
				const storedLine = storage
					.readTextSync(file)
					.split("\n")
					.find(line => line.includes(`"id":"${foreignEntry.id}"`));
				expect(`${storedLine}\n`).toBe(storage.foreignLine);
			}
			if (!checkForeignBytes) {
				const expectedLeaf = race === "continues marker" ? foreignEntry.id : marker.id;
				expect(reopened.getLeafId()).toBe(expectedLeaf);
			}
		} finally {
			await reopened.close();
		}
	} finally {
		try {
			await session.dispose();
		} finally {
			available.mockRestore();
			auth.close();
		}
	}
}

for (const [cap, response, lengthRecovery] of caps) {
	for (const race of ["before marker", "after marker"] as const) {
		for (const compete of [false, true]) {
			it(`${cap} ${race} (${compete ? "competing writer" : "no competing writer"})`, () =>
				checkCap(response, lengthRecovery, race, compete));
		}
	}
}

it("reopens at the competing entry when it continues from the marker", () =>
	checkCap(caps[0]![1], false, "continues marker", true));

it("keeps the competing writer's journal line byte-identical", () =>
	checkCap(caps[0]![1], false, "after marker", true, true));
