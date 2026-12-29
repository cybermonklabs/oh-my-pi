import { type MessagePort, parentPort } from "node:worker_threads";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../../src/config/model-registry";
import type { Settings } from "../../src/config/settings";
import { ModelRouter } from "../../src/session/model-router";
import { TurnRecovery, type TurnRecoveryHost } from "../../src/session/turn-recovery";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { authService } from "../../src/thread/services/auth";
import { runtimeThreadService } from "../../src/thread/services/runtime";
import { settingsThreadService } from "../../src/thread/services/settings";

/** One route-walk setup on the worker. */
export interface WalkCase {
	/** The requested model, `provider/id`. */
	requested: string;
	/** What the session manager reports as the last model change's role. */
	role?: string;
	/** A spawn's tail selectors (its `modelCandidates.tail`). */
	tail?: string[];
}

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface WalkProbe {
	/**
	 * Build a turn recovery over main's `registry` and `settings` as this worker decodes them (a registry mirror over
	 * a remote AuthStorage, a settings mirror over a remote agent storage); the class names of those two remotes.
	 */
	open(
		registry: ModelRegistry,
		settings: Settings,
		walkCase: WalkCase,
	): Promise<{ keys: string; agentStorage: string }>;
	/** At the next turn boundary (a macrotask), one route walk of the requested model; the candidates' ids. */
	walk(): Promise<string[]>;
}

function isTestGlobals(value: unknown): value is { ready(probe: WalkProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

function buildProbe(): WalkProbe {
	let recovery: TurnRecovery | undefined;
	let requested: Model | undefined;
	return {
		open: async (registry, settings, walkCase) => {
			const [provider, id] = walkCase.requested.split("/");
			const model = registry.find(provider!, id!);
			if (!model) throw new Error(`the worker's registry has no ${walkCase.requested}`);
			requested = model;
			const router = new ModelRouter({ registry, settings });
			const host = {
				model: () => model,
				requestedModel: () => model,
				thinkingLevelCeiling: () => undefined,
				thinkingLevel: () => undefined,
				sessionManager: {
					getSessionId: () => "walk-sync-calls",
					getLastModelChangeRole: () => walkCase.role,
					getLastModelChange: () => undefined,
				},
				settings,
				modelRegistry: registry,
				modelRouter: () => router,
				contextFitsModel: () => true,
				getContextUsage: () => undefined,
				configWarnings: [],
				assertDispatchModel: () => {},
			} as unknown as TurnRecoveryHost;
			recovery = new TurnRecovery(host, { deferFallbackChainValidation: true });
			if (walkCase.tail) {
				recovery.modelCandidates = {
					role: "subagent:walk-sync-calls",
					primary: walkCase.requested,
					chain: [],
					tail: walkCase.tail,
				};
			}
			return {
				keys: registry.authStorage.keys.constructor.name,
				agentStorage: settings.getStorage()?.constructor.name ?? "none",
			};
		},
		walk: async () => {
			if (!recovery || !requested) throw new Error("walk before open");
			const turnBoundary = Promise.withResolvers<void>();
			setImmediate(turnBoundary.resolve);
			await turnBoundary.promise;
			return recovery.routeCandidates(requested).map(candidate => candidate.model.id);
		},
	};
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "walk-sync-calls-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	const services = [settingsThreadService, runtimeThreadService, authService];
	for (const service of services) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of services) await service.boot?.(globals[service.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("walk sync-calls fixture: missing test globals");
		await test.ready(buildProbe());
	});
	port.postMessage({ ready: true });
});
