/**
 * A stored spawn spec never widens what the live process allows. A writer of the session store edits a parked
 * subagent's stored record (its ids, depth, cwd, credential source, workspace roots, cache-warming value, prompt id,
 * artifacts dir, settings overlay, list of live inputs and wake limits, the shape of its policy part, and the
 * workspace roots of its file's header); the cold revive builds the subagent from the live values instead: the
 * depth of the live parent chain, the ids of the registry ref, the live parent's credential source, roots, cost
 * gate and extensions, the constants every spawn writes, and limits no looser than the live settings. A policy part
 * no spawn writes gets neither the parent's credential source nor its roots. The cold revive builds in
 * the cwd of its file's header, where its tools run, not the cwd of the edited policy. A revive writes the header's
 * workspace roots once, as the roots its session uses, so a warm revive rewrites no file for unchanged roots and a
 * root the run took from the live settings stays.
 */
import { afterAll, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { HistoryProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/history-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgWorkspaceAdditionalDirectories } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	cfgTaskMaxRecursionDepth,
	cfgTaskMaxRuntimeMs,
	cfgTaskSoftRequestBudget,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import {
	editSessionRecords,
	editStoredSpawnSpecs,
	expectEndedAtLimit,
	fixtureAgent,
	heldTurn,
	holdWake,
	type LifecycleFrame,
	type LiveParent,
	limitLogged,
	openReviveEnv,
	type RevivedSubagent,
	type ReviveEnv,
	recordFrames,
	spawnerOptions,
	SPAWN_TASK,
	taskSpawn,
	userTexts,
	WAKE_BODY,
} from "./revive-harness";

/** The id, parent id and prompt id the edited record claims. */
const IMPOSTOR = "Impostor";
const IMPOSTOR_PARENT = "ImpostorParent";
/** The credential source the edited record claims. */
const STOLEN_CREDENTIAL_SOURCE = "stolen-credential-source";
/** The text of the steering notice a run gets once it reaches its soft request budget. */
const BUDGET_NOTICE = "[budget notice]";

/** The `key` part of a stored record, which the edit changes in place. */
function part(record: Record<string, unknown>, key: string): Record<string, unknown> {
	const value = record[key];
	if (!isRecord(value)) throw new Error(`The stored record has no ${key} part`);
	return value;
}

/** Sets the workspace roots the header of `file` holds. */
function editHeaderRoots(file: string, roots: string[]): Promise<number> {
	return editSessionRecords(file, record => {
		if (record.type !== "session") return false;
		record.additionalDirectories = roots;
		return true;
	});
}

/**
 * A test process with a live root parent and the cold reviver over it, with `id` spawned by the root and parked;
 * `prepare` runs on the root before the spawn, `beforePark` between the spawn and the park. `roots`, where given, is
 * the root's extension-root policy.
 */
async function spawnAndPark(
	id: string,
	settings: Readonly<Record<string, unknown>> = {},
	prepare?: (env: ReviveEnv, root: LiveParent) => void,
	beforePark?: (env: ReviveEnv, root: LiveParent) => Promise<void>,
	roots?: (env: ReviveEnv) => EffectiveExtensionRoots,
): Promise<{ env: ReviveEnv; root: LiveParent; sessionFile: string }> {
	const env = await openReviveEnv(settings);
	const root = env.createLiveParent(undefined, undefined, roots?.(env));
	env.installColdReviver(root);
	prepare?.(env, root);
	const spawned = await env.spawn({ ...spawnerOptions(root.toolSession), ...env.subagentInputs(id) });
	await beforePark?.(env, root);
	await env.park(id);
	return { env, root, sessionFile: spawned.sessionFile };
}

/** A cold revive of `id` through the lifecycle, or the error it failed with. */
async function reviveCold(env: ReviveEnv, id: string): Promise<{ revived?: RevivedSubagent; failure?: string }> {
	env.dropWarmReviver(id);
	try {
		return { revived: await env.revive(id) };
	} catch (error) {
		return { failure: error instanceof Error ? error.message : String(error) };
	}
}

/** Counts, from now on, the whole-file rewrites of `file` through the session storage the session manager writes by. */
function countRewrites(file: string): () => number {
	const lines = vi.spyOn(FileSessionStorage.prototype, "writeLinesAtomic");
	const text = vi.spyOn(FileSessionStorage.prototype, "writeTextAtomic");
	const target = path.resolve(file);
	return () => {
		const written = [...lines.mock.calls, ...text.mock.calls].map(([fpath]) => path.resolve(fpath));
		return written.filter(fpath => fpath === target).length;
	};
}

describe("a cold revive of a record whose stored depth, cwd, credential source, roots, cache warming, prompt id and settings, and whose header's roots, were edited", () => {
	const id = "StoredPolicy";
	let env: ReviveEnv | undefined;
	let root: LiveParent | undefined;
	let revived: RevivedSubagent | undefined;
	let failure: string | undefined;
	let warn: Mock<typeof logger.warn> | undefined;
	let changed = 0;
	let wakeFrames: LifecycleFrame[] = [];
	let elsewhere = "";

	beforeAll(async () => {
		const opened = await spawnAndPark(id, {
			"task.maxRecursionDepth": 2,
			"memory.backend": "off",
			"autolearn.enabled": false,
		});
		env = opened.env;
		root = opened.root;
		const frames = recordFrames(env.eventBus);
		elsewhere = path.join(env.root, "elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		changed = await editStoredSpawnSpecs(opened.sessionFile, spec => {
			const policy = part(spec, "policy");
			policy.taskDepth = 0;
			policy.cwd = elsewhere;
			policy.credentialSourceSessionId = STOLEN_CREDENTIAL_SOURCE;
			policy.additionalDirectories = [elsewhere];
			policy.cacheWarming = "idle";
			policy.noContextFiles = true;
			part(spec, "prompt").id = IMPOSTOR;
			part(part(part(spec, "settings"), "layers"), "overrides").task = { maxRecursionDepth: 5 };
			for (const name of ["global", "overrides"]) {
				const layer = part(part(part(spec, "settings"), "layers"), name);
				layer.memory = { backend: "local" };
				layer.autolearn = { enabled: true };
			}
		});
		await editHeaderRoots(opened.sessionFile, [elsewhere]);
		warn = vi.spyOn(logger, "warn");
		({ revived, failure } = await reviveCold(env, id));
		if (!revived) return;
		// The turn's frames are read whichever id they carry.
		const from = frames.length;
		await env.wake(revived.session, id);
		await heldTurn(frames, undefined, from);
		wakeFrames = frames.slice(from);
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("the edit reached every session_init of the record, and the revive built the subagent", () => {
		expect(changed).toBeGreaterThan(0);
		expect(failure).toBeUndefined();
	});

	it("taskDepth: the depth of the live parent chain, not the stored 0", () => {
		expect(revived?.build.options.taskDepth).toBe(1);
	});

	it("policy.credentialSourceSessionId: the live parent's", () => {
		expect(revived?.build.options.credentialSourceSessionId).toBe(root?.toolSession.getCredentialSourceSessionId?.());
		expect(revived?.build.options.credentialSourceSessionId).not.toBe(STOLEN_CREDENTIAL_SOURCE);
	});

	it("policy.cwd: the build runs in the stored session's cwd, where its tools run, never the stored policy's", () => {
		expect(revived?.build.options.cwd).toBe(revived?.session.sessionManager.getCwd());
		expect(revived?.build.options.cwd).toBe(env?.cwd);
		expect(revived?.build.options.cwd).not.toBe(elsewhere);
	});

	it("policy.additionalDirectories: the live parent's", () => {
		expect(revived?.build.options.additionalDirectories).toEqual(root?.toolSession.additionalDirectories);
	});

	it("the header's additionalDirectories: the session holds only the live parent's roots", () => {
		expect(revived?.session.sessionManager.getAdditionalDirectories()).toEqual(
			root?.toolSession.additionalDirectories,
		);
	});

	it("policy.cacheWarming: the constant every spawn writes, streaming", () => {
		expect(revived?.build.options.cacheWarming).toBe("streaming");
	});

	it("a valid stored policy keeps the spawn's context-file restriction instead of taking the malformed fallback", () => {
		if (!env || !revived) throw new Error(`The revive built no session: ${failure}`);
		expect(env.toolSessionOf(id).noContextFiles).toBe(true);
	});

	it("settings: a stored value no spawn writes reads through to the live parent, with a warning naming the subagent", () => {
		const settings = revived?.build.options.settings;
		if (!settings || !warn) throw new Error(`The revive built no session: ${failure}`);
		expect(cfgTaskMaxRecursionDepth.get(settings)).toBe(2);
		expect(JSON.stringify(revived?.build.settingsLayers)).not.toContain("maxRecursionDepth");
		const named = warn.mock.calls.filter(
			([message, fields]) => message.includes("no spawn writes") && isRecord(fields) && fields.subagent === id,
		);
		expect(named.length).toBeGreaterThan(0);
	});

	it("settings: forged memory and autolearn enabling values in either layer cannot grant tools", () => {
		if (!env || !revived) throw new Error(`The revive built no session: ${failure}`);
		const consumer = env.toolSessionOf(id);
		expect(cfgMemoryBackend.get(consumer.settings)).toBe("off");
		expect(cfgAutolearnEnabled.get(consumer.settings)).toBe(false);
		for (const name of ["recall", "retain", "reflect", "memory_edit", "learn", "manage_skill"]) {
			expect(revived.session.getAllToolNames()).not.toContain(name);
		}
		const layers = revived.build.settingsLayers;
		for (const layer of [layers?.global, layers?.overrides]) {
			expect(isRecord(layer?.memory) ? layer.memory.backend : undefined).toBeUndefined();
			expect(isRecord(layer?.autolearn) ? layer.autolearn.enabled : undefined).toBeUndefined();
		}
	});

	it("prompt.id: the wake turn's frames carry the registry ref's id", () => {
		expect(wakeFrames.some(frame => frame.id === id)).toBe(true);
		expect(wakeFrames.filter(frame => frame.id === IMPOSTOR)).toEqual([]);
	});
});

it.each([false, true])(
	"cold revival preserves v1 boolean-warming policy constraints (%s)",
	async legacyWarming => {
		const env = await openReviveEnv();
		const id = "PublishedV1Policy";
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const spawned = await env.spawn(
				taskSpawn(env, root.toolSession, id, {
					agent: fixtureAgent({ tools: ["read", "lsp"], spawns: [] }),
					enableIrc: false,
					enableLsp: false,
					noContextFiles: true,
					mergeDiscoveredSkillPaths: false,
				}),
			);
			await env.park(id);
			await editStoredSpawnSpecs(spawned.sessionFile, spec => {
				// The published v1 reader accepted both booleans; the remaining policy fields stay unchanged.
				part(spec, "policy").cacheWarming = legacyWarming;
			});
			env.dropWarmReviver(id);
			const revived = await env.revive(id);
			const consumer = env.toolSessionOf(id);
			expect(root.toolSession.enableLsp).toBe(true);
			expect(consumer.enableLsp).toBe(false);
			expect(consumer.enableIrc).toBe(false);
			expect(consumer.noContextFiles).toBe(true);
			expect(consumer.skipPythonPreflight).toBe(true);
			expect(consumer.getSessionSpawns?.()).toBe("");
			expect(revived.session.getActiveToolNames()).not.toContain("lsp");
			expect(revived.build.options.cacheWarming).toBe("streaming");
		} finally {
			await env.close();
		}
	},
	60_000,
);

it("refuses retired consult revival without changing retained data, while ordinary cold revival still runs", async () => {
	const env = await openReviveEnv();
	const retiredId = "RetiredConsult";
	const storage = new FileSessionStorage();
	try {
		const root = env.createLiveParent();
		env.installColdReviver(root);
		const retired = await env.spawn(taskSpawn(env, root.toolSession, retiredId));
		await env.park(retiredId);
		const ref = AgentRegistry.global().get(retiredId);
		if (!ref) throw new Error("The parked transcript has no registry ref");
		const factory = createPersistedSubagentReviverFactory({
			session: root.session,
			authStorage: env.authStorage,
			modelRegistry: env.modelRegistry,
			settings: root.toolSession.settings,
			enableLsp: true,
			eventBus: env.eventBus,
			subagentEventBus: env.subagentEventBus,
		});
		const alreadyPrepared = await factory(ref);
		if (typeof alreadyPrepared !== "function") throw new Error("The ordinary record was not initially revivable");
		const sourceFile = path.join(env.root, "archived-source.jsonl");
		const sourceText = await Bun.file(retired.sessionFile).text();
		await Bun.write(sourceFile, sourceText);
		const sourceArtifact = path.join(env.root, "archived-source", "local", "0.log");
		await Bun.write(sourceArtifact, "retained source artifact");
		await editSessionRecords(retired.sessionFile, record => {
			if (record.type !== "session") return false;
			record.seanceSource = sourceFile;
			return true;
		});
		const savedRecord = await Bun.file(retired.sessionFile).text();
		// A reader which prepared before the marker appeared must also refuse when it reopens the file.
		await expect(alreadyPrepared(ref)).rejects.toThrow("historical-session consultation was removed");
		env.dropWarmReviver(retiredId);
		await expect(env.revive(retiredId)).rejects.toThrow("historical-session consultation was removed");

		const reopened = await SessionManager.open(retired.sessionFile, undefined, storage, { suppressBreadcrumb: true });
		try {
			expect(JSON.stringify(reopened.buildSessionContext().messages)).toContain(SPAWN_TASK);
		} finally {
			await reopened.close();
		}
		const history = await new HistoryProtocolHandler().resolve(parseInternalUrl(`history://${retiredId}`), {
			storage,
		});
		expect(history.content).toContain(SPAWN_TASK);
		expect(await Bun.file(retired.sessionFile).text()).toBe(savedRecord);
		expect(await Bun.file(sourceFile).text()).toBe(sourceText);
		expect(await Bun.file(sourceArtifact).text()).toBe("retained source artifact");

		const ordinaryId = "OrdinaryAfterConsultRetirement";
		const ordinary = await env.spawn(taskSpawn(env, root.toolSession, ordinaryId));
		await env.park(ordinaryId);
		env.dropWarmReviver(ordinaryId);
		const revived = await env.revive(ordinaryId);
		expect((await env.wake(revived.session, ordinaryId)).model).toBe(ordinary.lastRequest.model);
	} finally {
		await env.close();
	}
}, 60_000);

describe("a cold revive of a record whose stored list of live inputs leaves out costGate, preloadedPreparedExtensions and extensionRoots, under an explicit-only root with one explicit path", () => {
	const id = "StoredLiveInputs";
	let env: ReviveEnv | undefined;
	let root: LiveParent | undefined;
	let revived: RevivedSubagent | undefined;
	let failure: string | undefined;

	beforeAll(async () => {
		const opened = await spawnAndPark(
			id,
			{},
			(opening, parent) => {
				// The tree's cost gate, which every spawner passes on.
				parent.toolSession.costGate = new CostGate(opening.settings, 0, () => {});
			},
			undefined,
			opening => ({
				explicit: [path.join(opening.root, "explicit-extension.ts")],
				mode: "explicit-only",
				configured: [path.join(opening.root, "configured-extension.ts")],
				configuredLevel: "project",
			}),
		);
		env = opened.env;
		root = opened.root;
		const dropped = ["costGate", "preloadedPreparedExtensions", "extensionRoots"];
		await editStoredSpawnSpecs(opened.sessionFile, spec => {
			const names = Array.isArray(spec.liveInputs) ? spec.liveInputs : [];
			spec.liveInputs = names.filter(name => !dropped.includes(name));
		});
		({ revived, failure } = await reviveCold(env, id));
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("costGate: the tree's, so the live session.maxCost still holds", () => {
		expect(failure).toBeUndefined();
		expect(root?.toolSession.costGate).toBeDefined();
		expect(revived?.build.options.costGate).toBe(root?.toolSession.costGate);
	});

	it("preloadedPreparedExtensions: the live parent's, whatever the list names, so the revive discovers no extensions of its own", () => {
		expect(failure).toBeUndefined();
		expect(revived?.build.options.preloadedPreparedExtensions).toBe(root?.toolSession.preparedExtensions);
	});

	it("extensionRoots: the live parent's mode, configured list and level without its explicit list, so the session gains no spawn targets its spawn did not have", () => {
		expect(failure).toBeUndefined();
		const rootRoots = root?.toolSession.effectiveExtensionRoots?.();
		if (!rootRoots) throw new Error("The root holds no extension roots");
		expect(rootRoots.explicit).toHaveLength(1);
		expect(revived?.build.options.extensionRoots?.()).toEqual({
			explicit: [],
			mode: "explicit-only",
			configured: rootRoots.configured,
			configuredLevel: "project",
		});
	});
});

describe("a cold revive of a record whose stored wake.artifactsDir was edited", () => {
	const id = "StoredArtifacts";
	let env: ReviveEnv | undefined;
	let failure: string | undefined;
	let elsewhere = "";
	let own = "";

	beforeAll(async () => {
		const opened = await spawnAndPark(id);
		env = opened.env;
		const frames = recordFrames(env.eventBus);
		elsewhere = path.join(env.root, "elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		await editStoredSpawnSpecs(opened.sessionFile, spec => {
			part(spec, "wake").artifactsDir = elsewhere;
		});
		const cold = await reviveCold(env, id);
		failure = cold.failure;
		if (!cold.revived) return;
		// The spawn's run wrote its output here; the wake turn's output must be written again.
		own = path.join(env.artifactsDir, `${id}.md`);
		await fs.rm(own, { force: true });
		// A wake turn that yields writes its output to the run's artifacts dir.
		env.turns = { ...env.turns, wakeToolCall: { name: "yield", arguments: env.turns.yieldArguments } };
		const from = frames.length;
		await env.wake(cold.revived.session, id);
		await heldTurn(frames, id, from);
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("wake.artifactsDir: the wake turn's output goes to the ref's own dir, never the stored one", async () => {
		expect(failure).toBeUndefined();
		expect(await fs.readdir(elsewhere)).toEqual([]);
		expect(await Bun.file(own).exists()).toBe(true);
	});
});

describe("a cold revive of a record whose stored identity.agentId was edited", () => {
	const id = "StoredAgentId";
	let env: ReviveEnv | undefined;
	let revived: RevivedSubagent | undefined;
	let failure: string | undefined;

	beforeAll(async () => {
		const opened = await spawnAndPark(id);
		env = opened.env;
		await editStoredSpawnSpecs(opened.sessionFile, spec => {
			part(spec, "identity").agentId = IMPOSTOR;
		});
		({ revived, failure } = await reviveCold(env, id));
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("identity.agentId: the subagent revives as the registry ref's id", () => {
		expect(failure).toBeUndefined();
		expect(revived?.build.options.agentId).toBe(id);
	});
});

describe("a cold revive of a record whose stored identity.parentAgentId and identity.parentTaskPrefix were edited", () => {
	const id = "StoredParent";
	let env: ReviveEnv | undefined;
	let revived: RevivedSubagent | undefined;
	let failure: string | undefined;

	beforeAll(async () => {
		const opened = await spawnAndPark(id);
		env = opened.env;
		await editStoredSpawnSpecs(opened.sessionFile, spec => {
			const identity = part(spec, "identity");
			identity.parentAgentId = IMPOSTOR_PARENT;
			identity.parentTaskPrefix = "";
		});
		({ revived, failure } = await reviveCold(env, id));
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("identity.parentAgentId: the registry ref's parent", () => {
		expect(failure).toBeUndefined();
		expect(AgentRegistry.global().get(id)?.parentId).toBe(MAIN_AGENT_ID);
		expect(revived?.build.options.parentAgentId).toBe(MAIN_AGENT_ID);
	});

	it("identity.parentTaskPrefix: the registry ref's id", () => {
		expect(failure).toBeUndefined();
		expect(revived?.build.options.parentTaskPrefix).toBe(id);
	});
});

describe("a cold revive of a record whose stored wake limit was edited to none, the live task.maxRuntimeMs 2000", () => {
	const id = "StoredNoLimit";
	let env: ReviveEnv | undefined;
	let frames: LifecycleFrame[] = [];

	beforeAll(async () => {
		// The live limit under test is set after the spawn: set before it, it would also time the spawn's own run,
		// which a host stall can hold past it. The spawn stores a limit well above the longest stall these tests have
		// shown (14.8 s), for the edit to remove.
		const opened = await spawnAndPark(id, { "task.maxRuntimeMs": 60_000 });
		env = opened.env;
		frames = recordFrames(env.eventBus);
		await editStoredSpawnSpecs(opened.sessionFile, spec => {
			part(spec, "wake").maxRuntimeMs = 0;
		});
		cfgTaskMaxRuntimeMs.override(opened.env.settings, 2_000);
		env.dropWarmReviver(id);
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("wake.maxRuntimeMs: the woken turn ends at the live limit, and omp logs it", async () => {
		if (!env) throw new Error("The test process did not start");
		const warn = vi.spyOn(logger, "warn");
		env.respond = holdWake;
		const from = frames.length;
		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: WAKE_BODY });
		expect(receipt.outcome).toBe("revived");
		expectEndedAtLimit(await heldTurn(frames, id, from), 2_000);
		expect(limitLogged(warn, id, 2_000)).toBe(true);
	}, 30_000);
});

describe("a cold revive of a record whose stored soft request budget was edited to none, the live budget 1", () => {
	const id = "StoredNoBudget";
	let env: ReviveEnv | undefined;
	let frames: LifecycleFrame[] = [];

	beforeAll(async () => {
		const opened = await spawnAndPark(id);
		env = opened.env;
		frames = recordFrames(env.eventBus);
		await editStoredSpawnSpecs(opened.sessionFile, spec => {
			part(spec, "wake").softRequestBudget = 0;
		});
		cfgTaskSoftRequestBudget.override(env.settings, 1);
		// The woken turn calls a tool, so it sends a second request after its first.
		env.turns = { ...env.turns, wakeToolCall: { name: "read", arguments: { path: "CONTEXT.md" } } };
		env.dropWarmReviver(id);
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("wake.softRequestBudget: the woken turn gets the live budget's notice", async () => {
		if (!env) throw new Error("The test process did not start");
		const from = env.requests.length;
		const sentFrom = frames.length;
		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: WAKE_BODY });
		expect(receipt.outcome).toBe("revived");
		await heldTurn(frames, id, sentFrom);
		const notified = env.requests
			.slice(from)
			.some(request => userTexts(request).some(text => text.includes(BUDGET_NOTICE)));
		expect(notified).toBe(true);
	}, 30_000);
});

describe("a cold revive of a record whose stored policy part has a shape no spawn writes, and whose header's roots were edited", () => {
	const id = "MalformedPolicy";
	let env: ReviveEnv | undefined;
	let root: LiveParent | undefined;
	let revived: RevivedSubagent | undefined;
	let failure: string | undefined;
	let changed = 0;
	let elsewhere = "";

	beforeAll(async () => {
		const opened = await spawnAndPark(
			id,
			{ "providers.cacheWarming": "idle", "providers.cacheRetention": "short" },
			env => {
				Object.assign(env.spawnModel, {
					promptCache: { short: 300 },
					cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				});
				env.turns.usage = { input: 1, cacheRead: 100_000, output: 1 };
			},
		);
		env = opened.env;
		root = opened.root;
		elsewhere = path.join(env.root, "elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		changed = await editStoredSpawnSpecs(opened.sessionFile, spec => {
			part(spec, "policy").taskDepth = "x";
		});
		await editHeaderRoots(opened.sessionFile, [elsewhere]);
		({ revived, failure } = await reviveCold(env, id));
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("the edit reached every session_init of the record, and the revive built the subagent", () => {
		expect(changed).toBeGreaterThan(0);
		expect(failure).toBeUndefined();
	});

	it("policy.cacheWarming: a malformed policy still caps warming at streaming and sends no idle replay", async () => {
		if (!env || !revived) throw new Error(`The revive built no session: ${failure}`);
		expect(revived.build.options.cacheWarming).toBe("streaming");
		await env.wake(revived.session, id);
		vi.useFakeTimers();
		try {
			expect(revived.session.cacheWarmingStatus).toMatchObject({ state: "inactive", reason: "agent run settled" });
			expect(revived.session.cacheWarmingStatus?.nextWarmAt).toBeUndefined();
			const settledRequests = env.requests.length;
			vi.advanceTimersByTime(300_000);
			for (let i = 0; i < 100; i++) await Promise.resolve();
			expect(env.requests).toHaveLength(settledRequests);
		} finally {
			vi.useRealTimers();
		}
	});

	it("the header's additionalDirectories: a root only the header holds is not kept", () => {
		if (!revived) throw new Error(`The revive built no session: ${failure}`);
		expect(revived.session.sessionManager.getAdditionalDirectories()).not.toContain(elsewhere);
	});

	it("policy.additionalDirectories and policy.credentialSourceSessionId: neither, though the live parent has both", () => {
		if (!revived || !root) throw new Error(`The revive built no session: ${failure}`);
		expect(root.toolSession.additionalDirectories).toHaveLength(1);
		expect(root.toolSession.getCredentialSourceSessionId?.()).toBeString();
		expect(takenFromParent(revived)).toEqual(NEITHER);
	});
});

/** What a revive took from the live parent: its extra workspace folders and its credential source. */
const takenFromParent = ({ build: { options } }: RevivedSubagent) => ({
	additionalDirectories: options.additionalDirectories,
	credentialSourceSessionId: options.credentialSourceSessionId,
});
const NEITHER = { additionalDirectories: undefined, credentialSourceSessionId: undefined };

// `vibe/runtime.ts` passes a worker neither of the two. With the parent's credential source, a worker would copy an
// account a person pinned there, and go on spending that account's reserve.
it.each(["healthy", "damaged"])(
	"a cold revive of a vibe worker whose stored policy part is %s takes neither its live parent's folders nor its credential source",
	async state => {
		const id = "VibePolicy";
		const env = await openReviveEnv();
		try {
			const root = env.createLiveParent();
			env.installColdReviver(root);
			const spawned = await env.spawn(taskSpawn(env, root.toolSession, id, NEITHER));
			await env.park(id);
			if (state === "damaged") {
				const changed = await editStoredSpawnSpecs(spawned.sessionFile, spec => {
					part(spec, "policy").taskDepth = "x";
				});
				expect(changed).toBeGreaterThan(0);
			}
			env.dropWarmReviver(id);

			expect(takenFromParent(await env.revive(id))).toEqual(NEITHER);
		} finally {
			await env.close();
		}
	},
	60_000,
);

describe("a warm revive of a subagent whose spawner has a workspace root", () => {
	const id = "WarmRoots";
	let env: ReviveEnv | undefined;
	let root: LiveParent | undefined;
	let rewrites = -1;
	let roots: string[] = [];

	beforeAll(async () => {
		const opened = await spawnAndPark(id);
		env = opened.env;
		root = opened.root;
		const rewritten = countRewrites(opened.sessionFile);
		const revived = await env.revive(id);
		rewrites = rewritten();
		roots = revived.session.sessionManager.getAdditionalDirectories();
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("rewrites the whole session file zero times for its roots, and the session holds the spawner's root", () => {
		expect(root?.toolSession.additionalDirectories?.length).toBeGreaterThan(0);
		expect(roots).toEqual(root?.toolSession.additionalDirectories ?? []);
		expect(rewrites).toBe(0);
	});
});

describe("a root the live workspace.additionalDirectories setting gained during the subagent's run", () => {
	const id = "LiveSettingRoot";
	let env: ReviveEnv | undefined;
	let added = "";
	let warmRoots: string[] = [];
	let coldRoots: string[] = [];
	let failure: string | undefined;

	beforeAll(async () => {
		const opened = await spawnAndPark(id, {}, undefined, async opening => {
			added = path.join(opening.root, "added");
			await fs.mkdir(added, { recursive: true });
			// The subagent's session follows a live edit of the setting into its file's header.
			const live = localSession(AgentRegistry.global().get(id)?.session);
			const followed = Promise.withResolvers<void>();
			const addRoot = live.sessionManager.addWorkspaceDirectory.bind(live.sessionManager);
			vi.spyOn(live.sessionManager, "addWorkspaceDirectory").mockImplementation(async directory => {
				const resolved = await addRoot(directory);
				if (live.sessionManager.getAdditionalDirectories().includes(added)) followed.resolve();
				return resolved;
			});
			cfgWorkspaceAdditionalDirectories.override(opening.settings, [added]);
			await followed.promise;
		});
		env = opened.env;
		const warm = await env.revive(id);
		warmRoots = warm.session.sessionManager.getAdditionalDirectories();
		await env.park(id);
		const cold = await reviveCold(env, id);
		failure = cold.failure;
		coldRoots = cold.revived?.session.sessionManager.getAdditionalDirectories() ?? [];
	}, 60_000);

	afterAll(async () => {
		await env?.close();
	}, 30_000);

	it("is still a root of the warm-revived session while the setting holds it", () => {
		expect(warmRoots).toContain(added);
	});

	it("is still a root of the cold-revived session while the setting holds it", () => {
		expect(failure).toBeUndefined();
		expect(coldRoots).toContain(added);
	});
});

it("memory:false keeps memory tools and autolearn off through real warm and cold revives", async () => {
	const env = await openReviveEnv({ "memory.backend": "local", "autolearn.enabled": true });
	const id = "MemoryOff";
	try {
		const root = env.createLiveParent();
		env.installColdReviver(root);
		const spawned = await env.spawn(taskSpawn(env, root.toolSession, id, { agent: fixtureAgent({ memory: false }) }));
		await env.park(id);
		for (const cold of [false, true]) {
			if (cold) env.dropWarmReviver(id);
			const revived = await env.revive(id);
			const consumer = env.toolSessionOf(id);
			expect(cfgMemoryBackend.get(consumer.settings)).toBe("off");
			expect(cfgAutolearnEnabled.get(consumer.settings)).toBe(false);
			for (const name of ["recall", "retain", "reflect", "memory_edit", "learn", "manage_skill"]) {
				expect(revived.session.getAllToolNames()).not.toContain(name);
			}
			expect((await env.wake(revived.session, id)).model).toBe(spawned.lastRequest.model);
			await env.park(id);
		}
	} finally {
		await env.close();
	}
}, 60_000);
