/** Deferred core registration lives outside the reducer/reader import graph. This module has no dependencies. */
const loaders: (() => void)[] = [];

/** Queue registration without touching reducers whose modules can still be loading. */
export function addSessionReducerLoader(load: () => void): void {
	loaders.push(load);
}

/** Register core reducers before the registry is read, after their modules have initialized. */
export function loadSessionReducers(): void {
	while (loaders.length > 0) loaders.shift()!();
}
