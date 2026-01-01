// The forwarder passes its arguments out of order, so it is none: unbound, in a file not listed, and the file holds
// no forwarder.
export function serveManager(threadId: string): Serve {
	return {
		threadId,
		publishCompleted: (manager, type, label, result, options) =>
			manager.publishCompleted(label, type, result, options),
	};
}

// Arguments named as the forwarder's, outside it, exempt nothing.
export function forward(manager: Manager, type: string, label: string, result: Result, options: Options): string {
	return manager.publishCompleted(type, label, result, options);
}
