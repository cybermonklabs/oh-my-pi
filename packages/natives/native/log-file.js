let bindings;
let named = null;

/**
 * Name the omp log file the addon writes its own records to (see
 * `setNativeLogFile` in `index.d.ts`); `null` or `undefined` names none.
 * Importing this module never loads the addon: the logger calls it each time
 * it opens a log part, also in processes that never load the addon, so the
 * name is kept here and handed over when `index.js` loads the addon. An addon
 * predating the export ignores it.
 */
export function setNativeLogFile(path) {
	named = path ?? null;
	bindings?.setNativeLogFile?.(named);
}

/**
 * Called by `index.js` with the addon it loaded: from then on each name goes
 * to it, the one kept so far first.
 */
export function adoptNativeLogFile(loaded) {
	bindings = loaded;
	if (named !== null) loaded.setNativeLogFile?.(named);
}
