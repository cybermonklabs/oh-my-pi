/**
 * A proxy that takes the stack of each read the way the recorder takes a site's (`codeSite()` in
 * `recording-client.ts`): in a trap of this module, through a function of its own. A row of
 * `sql-session-driver-text.test.ts` copies this file into a directory whose path has a space and parentheses, as a
 * checkout's can, and loads it from there, so the engine prints that path in this module's frames.
 */

/** This module's path, as the engine prints it in this module's frames. */
export const HERE = import.meta.path;

/** The stack of the read running now, taken one call below the trap, as `codeSite()` takes it. */
function taken(): string {
	return new Error().stack ?? "";
}

/** `target`, whose every read pushes the stack of that read onto `stacks`, taken in a trap of this module. */
export function capturing<T extends object>(target: T, stacks: string[]): T {
	return new Proxy(target, {
		get(inner, key) {
			stacks.push(taken());
			return Reflect.get(inner, key);
		},
	});
}
