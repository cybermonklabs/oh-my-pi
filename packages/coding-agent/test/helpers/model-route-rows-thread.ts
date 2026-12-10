/**
 * A worker thread's model registry for LINUX-2309's `c-member-tests` rows: a mirror of the row file's
 * registry, joined as the thread services join a subagent worker's (`thread/services/auth.ts`), with the
 * link between the two in the row's hands. Like `model-route-rows.ts`, it uses only interfaces every
 * commit the rows run at has.
 */
import { ModelRegistry, type ModelRegistryMirrorBatch } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ModelRegistryProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/auth-protocol";
import { RemoteModelRegistryOwner } from "@oh-my-pi/pi-coding-agent/thread/services/model-registry-mirror";
import { type RowSession, type RowSessionOptions, routeOf } from "./model-route-rows";

/** What the mirror takes from a row file's harness (`useRouteRows`): its cleanups and its sessions. */
export interface RowHarness {
	onCleanup(cleanup: () => void | Promise<void>): void;
	session(options: RowSessionOptions): RowSession;
}

/**
 * A worker thread's mirror of `owner`: built from the owner's construction inputs over its AuthStorage, it
 * applies the owner's snapshot, then each change batch the owner sends (`subscribeMirror`), and it calls
 * the owner through `RemoteModelRegistryOwner`, so a cooldown it records goes to the owner (a sync call where
 * the commit makes it one, answered at once as main answers a worker's sync call, else a notification). Each
 * other message waits on the link (`toWorker`, `toOwner`), in order, until the row delivers it, so a row orders
 * the two directions. The owner puts a batch on the link when its mirror flush (a microtask) runs. A cooldown
 * change crosses the wire as it is (`toWireMirrorBatch` converts only provider registrations).
 */
export function joinWorker(rows: RowHarness, owner: ModelRegistry) {
	const toWorker: ModelRegistryMirrorBatch[] = [];
	const toOwner: Array<() => void> = [];
	// The owner's side of the link: a method of the protocol, run on the owner (`serveModelRegistry` does the same).
	const dispatch = <K extends keyof ModelRegistryProtocol & string>(
		method: K,
		args: ModelRegistryProtocol[K]["args"],
	): ModelRegistryProtocol[K]["result"] =>
		Reflect.apply(Reflect.get(owner, method), owner, args) as ModelRegistryProtocol[K]["result"];
	const remote: RemoteObject<ModelRegistryProtocol> = {
		id: 1,
		call: <K extends keyof ModelRegistryProtocol & string>(method: K, ...args: ModelRegistryProtocol[K]["args"]) => {
			const deferred = Promise.withResolvers<ModelRegistryProtocol[K]["result"]>();
			queueMicrotask(() => {
				try {
					deferred.resolve(dispatch(method, args));
				} catch (error) {
					deferred.reject(error);
				}
			});
			return deferred.promise;
		},
		callSync: <K extends keyof ModelRegistryProtocol & string>(
			method: K,
			...args: ModelRegistryProtocol[K]["args"]
		) => dispatch(method, args),
		notify: (method, ...args) => {
			toOwner.push(() => {
				dispatch(method, args);
			});
		},
	};
	const { snapshot, unsubscribe } = owner.subscribeMirror(batch => toWorker.push(batch));
	rows.onCleanup(unsubscribe);
	const inputs = owner.mirrorInputs();
	const worker = new ModelRegistry(owner.authStorage, inputs.modelsPath, {
		ignoreLocalModelConfig: inputs.ignoreLocalModelConfig,
		cacheDbPath: inputs.cacheDbPath,
		settings: inputs.settings,
		owner: new RemoteModelRegistryOwner(remote),
	});
	worker.applyMirrorBatch(snapshot);
	return {
		worker,
		/** The owner's batches on the link, not yet received. */
		toWorker: toWorker as readonly ModelRegistryMirrorBatch[],
		/** Delivers the first `count` batches on the link to the worker (every one when omitted). */
		deliverToWorker(count = toWorker.length): void {
			for (const batch of toWorker.splice(0, count)) worker.applyMirrorBatch(batch);
		},
		/** Delivers every notification the worker sent to the owner, in order. */
		deliverToOwner(): void {
			for (const send of toOwner.splice(0)) send();
		},
		/** A session in the worker thread: on the mirror, and on the mirror's copy of `options.model`. */
		session(options: RowSessionOptions): RowSession {
			const model = worker.find(options.model.provider, options.model.id);
			if (!model) throw new Error(`Expected ${routeOf(options.model)} in the worker's mirror`);
			return rows.session({ ...options, model, extra: { ...options.extra, modelRegistry: worker } });
		},
	};
}
