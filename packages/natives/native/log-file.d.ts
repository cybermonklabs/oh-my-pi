/**
 * The omp log file the addon writes its own records to, named without loading
 * the addon: the name is kept until `index.js` loads it.
 */

/** Name the omp log part this process's logger is writing; `null` or `undefined` names none. */
export declare function setNativeLogFile(path: string | null | undefined): void;

/** For `index.js`: hand the kept name, and each later one, to the addon it loaded. */
export declare function adoptNativeLogFile(loaded: { setNativeLogFile?: (path: string | null) => void }): void;
