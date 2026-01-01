/**
 * Workers of `test/fixtures/runtime-service-worker.ts` with the identity and agents services on both ends too, as a
 * subagent worker has them: the worker's `IrcBus.global()` is its `RemoteIrcBus`, and main serves it with the agents
 * service's `serveBus`. The services are the product's (`THREAD_SERVICES`), in its order. This file loads the services
 * index before any service module of its import cycle: a service module loaded alone first throws
 * (`ReferenceError ... before initialization`).
 */
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { RuntimeWorkers } from "./runtime-service-workers";

const NAMES = new Set(["identity", "settings", "agents", "runtime", "async-job-manager"]);
const SERVICES = THREAD_SERVICES.filter(service => NAMES.has(service.name));
const agents = SERVICES.find(service => service.name === "agents");
if (SERVICES.length !== NAMES.size || !agents) {
	throw new Error(`the product's services lack one of ${[...NAMES].join(", ")}`);
}

/** {@link RuntimeWorkers} whose workers have the agents service: the real worker bus and its service on main. */
export class AgentsServiceWorkers extends RuntimeWorkers {
	constructor() {
		super({ services: SERVICES, init: { agents: true }, globals: peer => ({ agents: agents?.globals?.(peer) }) });
	}
}
