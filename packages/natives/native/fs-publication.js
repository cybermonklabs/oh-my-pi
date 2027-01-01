import { loadNative, missingNativeExportMessage } from "./loader-state.js";

let bindings;

/**
 * Load the addon on first use, so importing this module (the session archive
 * does, on every session open) costs nothing until something is published. An
 * addon built before this export existed fails with rebuild guidance.
 */
function nativeFn(symbolName) {
	bindings ??= loadNative();
	const fn = bindings[symbolName];
	if (typeof fn !== "function") throw new Error(missingNativeExportMessage(symbolName));
	return fn;
}

/** See `renameNoReplace` in `fs-publication.d.ts`; a load failure rejects instead of throwing. */
export async function renameNoReplace(source, destination) {
	return nativeFn("renameNoReplace")(source, destination);
}

/** See `renameExchange` in `fs-publication.d.ts`; a load failure rejects instead of throwing. */
export async function renameExchange(source, destination) {
	return nativeFn("renameExchange")(source, destination);
}
