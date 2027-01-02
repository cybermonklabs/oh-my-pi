import { loadNative } from "./loader-state.js";

let bindings;

/**
 * Load the addon on first use, so importing this module (pi-utils' SQLite
 * helpers) costs nothing in processes that never open a database. An addon
 * that predates an export (including an older addon selected by PR CI) yields
 * `undefined`. A Linux SQLite connection must not open without lock protection.
 */
function native(symbolName) {
	bindings ??= loadNative();
	const value = bindings[symbolName];
	return typeof value === "function" ? value : undefined;
}

/** See `installSqliteLockShim` in `index.d.ts`; `false` from an addon predating it. */
export function installSqliteLockShim() {
	return native("installSqliteLockShim")?.() ?? false;
}

/** See `ensureSqliteOfdLocks` in `index.d.ts`; `false` from an older addon. */
export function ensureSqliteOfdLocks() {
	return native("ensureSqliteOfdLocks")?.() ?? false;
}

/** See `heldFileKind` in `index.d.ts`; `null` from an addon predating it. */
export function heldFileKind(path, rawRead) {
	return native("heldFileKind")?.(path, rawRead) ?? null;
}

/** See `heldFileMutation` in `index.d.ts`. Older addons can report just the kind. */
export function heldFileMutation(path) {
	const inspect = native("heldFileMutation");
	if (inspect) return inspect(path) ?? null;
	const kind = heldFileKind(path);
	return kind ? { kind } : null;
}
