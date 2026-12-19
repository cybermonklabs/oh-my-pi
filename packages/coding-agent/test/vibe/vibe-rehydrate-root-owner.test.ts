/**
 * A vibe worker restored from its parent's journal belongs to that parent session's agent tree: its registry record,
 * parked or killed, holds the parent's root owner (`AgentRef.rootOwner`), never one taken from another session that
 * holds the same agent id. The parent's close then releases it, and another top-level session's close does not.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { VIBE_CLI_AGENT, type VibeParentSession, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";

const PARENT_ROOT_OWNER = "root-owner-of-the-vibe-parent";
const OTHER_ROOT_OWNER = "root-owner-of-another-main";

describe("a vibe worker restored from its parent's journal", () => {
	const dirs: TempDir[] = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
	});

	afterEach(() => {
		for (const dir of dirs.splice(0)) dir.removeSync();
		VibeSessionRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function transcript(id: string): string {
		const header = { type: "session", version: 3, id, timestamp: "2026-11-02T00:00:00.000Z", cwd: "/tmp" };
		const init = {
			type: "session_init",
			id: "i1",
			parentId: null,
			timestamp: "2026-11-02T00:00:00.500Z",
			systemPrompt: "",
			task: "work",
			tools: [],
		};
		const prompt = {
			type: "message",
			id: "u1",
			parentId: "i1",
			timestamp: "2026-11-02T00:00:01.000Z",
			message: { role: "user", content: "work", timestamp: 1 },
		};
		return [header, init, prompt]
			.map(line => JSON.stringify(line))
			.join("\n")
			.concat("\n");
	}

	function event(id: string, fields: object): object {
		return { version: VIBE_LIFECYCLE_VERSION, id, ownerId: MAIN_AGENT_ID, parentSessionId: "vibe-parent", ...fields };
	}

	function spawned(id: string): object {
		return event(id, {
			action: "spawn",
			cli: "good",
			agent: VIBE_CLI_AGENT.good,
			childSessionFile: `${id}.jsonl`,
			createdAt: 1,
		});
	}

	/** The parent whose journal holds `events` and whose own tree's root owner is {@link PARENT_ROOT_OWNER}. */
	function vibeParent(parentFile: string, storage: SessionStorage, events: object[]): VibeParentSession {
		const entries = events.map((data, i) => ({
			type: "custom",
			customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
			id: `e${i}`,
			parentId: i === 0 ? null : `e${i - 1}`,
			timestamp: new Date(Date.UTC(2026, 10, 21, 0, 0, i)).toISOString(),
			data,
		}));
		return {
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => "vibe-parent",
			getSessionFile: () => parentFile,
			getAgentRootOwner: () => PARENT_ROOT_OWNER,
			sessionManager: {
				getEntries: () => entries,
				getBranch: () => entries,
				getStorage: () => storage,
			} as unknown as VibeParentSession["sessionManager"],
			settings: Settings.isolated(),
		};
	}

	async function parentWithWorkers(workers: string[]) {
		const dir = TempDir.createSync("@omp-vibe-root-owner-");
		dirs.push(dir);
		const storage = new FileSessionStorage();
		const root = dir.join("main.jsonl");
		await storage.writeText(root, transcript("main"));
		for (const id of workers) await storage.writeText(dir.join("main", `${id}.jsonl`), transcript(id));
		// Another top-level session holds the same agent id in the registry, with an owner of its own.
		AgentRegistry.global().register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: null,
			status: "running",
			rootOwner: OTHER_ROOT_OWNER,
		});
		return { root, storage };
	}

	it("records the parent's root owner on a parked worker and on a killed one", async () => {
		const { root, storage } = await parentWithWorkers(["Vibe-Parked", "Vibe-Killed"]);
		const parent = vibeParent(root, storage, [
			spawned("Vibe-Parked"),
			event("Vibe-Parked", { action: "turn-settled", turn: 1 }),
			spawned("Vibe-Killed"),
			event("Vibe-Killed", { action: "turn-settled", turn: 1 }),
			event("Vibe-Killed", { action: "tombstone", reason: "explicit-kill" }),
		]);

		await VibeSessionRegistry.global().rehydrate(parent);

		const registry = AgentRegistry.global();
		expect({
			parked: [registry.get("Vibe-Parked")?.status, registry.get("Vibe-Parked")?.rootOwner],
			killed: [registry.get("Vibe-Killed")?.status, registry.get("Vibe-Killed")?.rootOwner],
		}).toEqual({ parked: ["parked", PARENT_ROOT_OWNER], killed: ["aborted", PARENT_ROOT_OWNER] });
	});

	it("is released by its parent's close and kept by another top-level session's", async () => {
		const { root, storage } = await parentWithWorkers(["Vibe-Parked"]);
		const parent = vibeParent(root, storage, [
			spawned("Vibe-Parked"),
			event("Vibe-Parked", { action: "turn-settled", turn: 1 }),
		]);
		await VibeSessionRegistry.global().rehydrate(parent);
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();

		await lifecycle.releaseUnder(MAIN_AGENT_ID, { ownedJobsEnd: "stop", rootOwner: OTHER_ROOT_OWNER });
		const keptByOtherClose = registry.get("Vibe-Parked") !== undefined;
		await lifecycle.releaseUnder(MAIN_AGENT_ID, { ownedJobsEnd: "stop", rootOwner: PARENT_ROOT_OWNER });

		expect({ keptByOtherClose, releasedByParentClose: registry.get("Vibe-Parked") === undefined }).toEqual({
			keptByOtherClose: true,
			releasedByParentClose: true,
		});
	});
});
