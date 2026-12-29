/**
 * Dispose callbacks as an SDK session runs them: once, at `dispose()`, and at once for one registered after that.
 */
export function sdkDisposeCallbacks(): {
	registerDisposeCallback: (callback: () => void) => () => void;
	isDisposed: () => boolean;
	dispose: () => void;
} {
	const callbacks = new Set<() => void>();
	let ran = false;
	return {
		registerDisposeCallback: callback => {
			if (ran) {
				callback();
				return () => {};
			}
			callbacks.add(callback);
			return () => callbacks.delete(callback);
		},
		isDisposed: () => ran,
		dispose: () => {
			for (const callback of callbacks) callback();
			callbacks.clear();
			ran = true;
		},
	};
}
