import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";

/** Synchronous storage operations whose callers must load their scope first. */
const SYNC_METHODS = [
	"existsSync",
	"existsConfirmedSync",
	"statSync",
	"listFilesSync",
	"listDirsSync",
	"listAllSync",
	"listPrefixSync",
	"writeTextSync",
	"writeLinesSync",
	"openWriter",
] as const;

/** Record scope errors even when a production caller catches them. */
export function recordScopeErrors(storage: SessionStorage, errors: string[]): void {
	const target = storage as unknown as Record<string, unknown>;
	for (const name of SYNC_METHODS) {
		const original = target[name];
		if (typeof original !== "function") continue;
		target[name] = function (this: unknown, ...args: unknown[]) {
			try {
				return (original as (...callArgs: unknown[]) => unknown).apply(this, args);
			} catch (error) {
				if (error instanceof SessionIndexScopeError) errors.push(`${name} ${String(args[0])}`);
				throw error;
			}
		};
	}
}
