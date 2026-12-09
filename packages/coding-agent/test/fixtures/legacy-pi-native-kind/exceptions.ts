/**
 * The approved loader exceptions that the native-kind rows assert instead of native parity,
 * each scoped to the exact frozen cell ids it covers. Every other physical native cell is
 * compared with native Bun unchanged.
 *
 * For each cell below, the native child must still give the frozen native observation
 * recorded here (so a Bun change shows), and the loader must give the documented exception
 * result. A loader result that equals neither fails.
 *
 * - `kind-open`: a type-less `.js` or `.jsx` file with no original-source fact that decides
 *   its kind takes the retained per-walk rule: a walk that does not own it as its entry
 *   classes it as CommonJS unless it is its package's declared `module` entry. Each listed
 *   cell reaches its file by one relative, `#imports`, absolute, file-URL import, symlink or
 *   package path of such a walk, by an import (E) or by a require (R). A literal `file:` URL
 *   require adds no discovery edge, so native `require` loads its file and its cell is native
 *   parity. `kind-open-ledger.json` records each candidate's facts. A file with a deciding
 *   fact (ES syntax, top-level `await`, `import.meta`, a live ambient-name use, a module-scope
 *   shadow, a strict directive, top-level `this`, a pragma or shebang form, a dead-branch
 *   marker or a manifest `type`) stays pure native parity and is not in this table. The
 *   expected loader result is native Bun's own CommonJS run of the same bytes reached the
 *   same way: for a require, a native twin with the file renamed to `.cjs`, which Bun
 *   requires as CommonJS; for an import, a native twin whose nearest package says
 *   `type: commonjs`. The observer's reads of the fixture's own manifest and workspace come
 *   from the cell's own native record, since a twin's manifest is rewritten.
 * - `walk-merge`: one walk reaches a kind-open file by an import and by a require. The walk
 *   gives every reach one record of the kind {@link WALK_MERGE_KIND} names, in either walk
 *   order, and the loader runs each cell in both orders. The expected loader result in each
 *   order is native Bun's run of that kind with the same reaches: the native cell of that
 *   order for an ES result, a native twin whose package says `type: commonjs` for a CommonJS
 *   result.
 * - `own-entry`: a neutral `.js` file in a `type: commonjs` package, loaded as the
 *   extension's own entry, is an ES module. The expected loader result is native Bun's ES
 *   run of the same bytes: a native twin of the fixture whose package says `type: module`.
 *   No other `type: commonjs` entry is in this table.
 * - `preparation`: a parse error in a graph source fails the load during mandatory
 *   preparation, before any body runs, where native Bun meets it only when the body imports
 *   or requires the file, or never.
 * - `rejected-source`: native Bun rejects the source before any body runs, and the loader
 *   rejects it during mandatory preparation.
 *
 * For `preparation` and `rejected-source` the expected loader result is the load's
 * rejection: no body, no completion, an error that names the invalid file and carries its
 * parse or read cause, and, for a `reload: false` entry, one error for every joined call.
 * The loader's error class is not compared with native.
 *
 * Each entry is the frozen native observation of the cell, from `matrix.json`:
 * `[outcome, typeof-arguments labels, bodies, completions, returned names, default present, error class]`.
 */
export const EXCEPTION_KINDS = ["kind-open", "walk-merge", "own-entry", "preparation", "rejected-source"] as const;
export type ExceptionKind = (typeof EXCEPTION_KINDS)[number];
export type FrozenNative = [
	outcome: string,
	labels: string[],
	bodies: number,
	completions: number,
	names: string[] | null,
	defaultPresent: boolean | null,
	error: string | null,
];

/** Each table's authority code and approved rule; the header above states each rule in full. */
export const EXCEPTION_AUTHORITY: Readonly<Record<ExceptionKind, string>> = {
	"kind-open": "D2.2: approved per-walk kind rule (retained rows I108 and K1) for a file with no kind-deciding fact",
	"walk-merge": "D1.3, D2.4: one record of one kind per walk that imports and requires one kind-open file",
	"own-entry": "D1.4: a neutral .js file loaded as the extension's own entry is an ES module",
	preparation: "D1.2: a graph source parse error rejects the load in mandatory preparation (rows M9 and M10)",
	"rejected-source": "D1.2: a source native Bun rejects is rejected in mandatory preparation",
};

/**
 * The kind of each walk-merge cell's file in its walk, by the stated rule. A relative import
 * or require alone classes a kind-open file that is not its package's `module` entry as
 * CommonJS (`splitKindOwnFiles` of I108 in `legacy-pi-one-module.test.ts`; K1 in
 * `legacy-pi-load-context.test.ts`). A walk that meets both kinds keeps the ES module kind
 * of a file on its package's ESM branch: `dual`'s `import` condition puts `esm.js`, and the
 * `subject.js` it imports, on that branch.
 */
export const WALK_MERGE_KIND: Readonly<Record<string, "esm" | "commonjs">> = {
	"NK-HINT-PATH/dual-import-first/js/typeless/E": "esm",
	"NK-HINT-PATH/dual-import-first/js/typeless/R": "esm",
	"NK-HINT-PATH/dual-require-first/js/typeless/E": "esm",
	"NK-HINT-PATH/dual-require-first/js/typeless/R": "esm",
	"NK-ORACLE-ADDITIONAL/import-first-empty/js/typeless/entry": "commonjs",
	"NK-ORACLE-ADDITIONAL/import-first-observation/js/typeless/entry": "commonjs",
	"NK-ORACLE-ADDITIONAL/require-first-empty/js/typeless/entry": "commonjs",
	"NK-ORACLE-ADDITIONAL/require-first-observation/js/typeless/entry": "commonjs",
};

export const EXCEPTIONS: Readonly<Record<ExceptionKind, Readonly<Record<string, FrozenNative>>>> = {
	"kind-open": {
		"NK-ES/dynamic/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-ES/dynamic/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/js/none/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/js/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/jsx/none/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/jsx/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/jsx/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/jsx/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/absolute/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/absolute/js/typeless/E-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/absolute/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/absolute/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/commonjs-unknown-type/js/commonjs/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/commonjs-unknown-type/js/commonjs/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/conditional/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/file/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/file/js/typeless/E-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/file/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/imports/js/typeless/E": ["ok", ["undefined"], 1, 1, ["value"], false, null],
		"NK-HINT-PATH/imports/js/typeless/E-same-mode": ["ok", ["undefined"], 1, 1, ["value"], false, null],
		"NK-HINT-PATH/imports/js/typeless/R": ["ok", ["undefined"], 1, 1, ["value"], false, null],
		"NK-HINT-PATH/imports/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/module-main/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/module-unknown-type/js/module/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/module-unknown-type/js/module/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/symlink/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/symlink/js/typeless/E-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/symlink/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/symlink/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-comment/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-key/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-label/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-member/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-regex/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-string/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-typeof/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-comment/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-key/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-label/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-member/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-regex/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-string/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-typeof/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-comment/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-key/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-label/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-member/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-read/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-read/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-regex/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-shorthand/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-shorthand/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-string/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-typeof/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-comment/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-key/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-label/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-member/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-read/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-read/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-regex/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-shorthand/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-shorthand/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-string/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-typeof/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-comment/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-key/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-label/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-member/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-regex/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-string/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-typeof/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-ORACLE/empty/js/typeless/E": ["ok", [], 0, 0, [], false, null],
		"NK-ORACLE/empty/js/typeless/R": ["ok", [], 0, 0, [], false, null],
		"NK-ORACLE/observation-only/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-ORACLE/observation-only/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-block/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-catch/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-nested-function/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-nested-var/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-param/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-block/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-catch/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-nested-function/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-nested-var/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-param/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-block/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-catch/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-nested-function/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-nested-var/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-param/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-block/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-catch/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-nested-function/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-nested-var/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-param/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-block/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-catch/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-nested-function/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-nested-var/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-param/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-marker/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-marker/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-neutral/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/js/none/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/js/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/jsx/none/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/jsx/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/jsx/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/jsx/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/accessor/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/accessor/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/class-accessor/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/class-accessor/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/field/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/field/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/nested/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/nested/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/static-block/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/static-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/static-field/js/typeless/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/static-field/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/commonjs-unknown-type/js/commonjs/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/commonjs-unknown-type/js/commonjs/E-jsonc": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/commonjs-unknown-type/js/commonjs/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/commonjs-unknown-type/js/commonjs/R-jsonc": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/module-unknown-type/js/module/E": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/module-unknown-type/js/module/E-jsonc": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/module-unknown-type/js/module/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/module-unknown-type/js/module/R-jsonc": ["ok", ["undefined"], 1, 1, [], false, null],
	},
	"walk-merge": {
		"NK-HINT-PATH/dual-import-first/js/typeless/E": ["ok", ["undefined"], 1, 1, ["first", "second"], false, null],
		"NK-HINT-PATH/dual-import-first/js/typeless/R": ["ok", ["undefined"], 1, 1, ["first", "second"], false, null],
		"NK-HINT-PATH/dual-require-first/js/typeless/E": ["ok", ["undefined"], 1, 1, ["first", "second"], false, null],
		"NK-HINT-PATH/dual-require-first/js/typeless/R": ["ok", ["undefined"], 1, 1, ["first", "second"], false, null],
		"NK-ORACLE-ADDITIONAL/import-first-empty/js/typeless/entry": ["ok", [], 0, 0, null, null, null],
		"NK-ORACLE-ADDITIONAL/import-first-observation/js/typeless/entry": ["ok", ["undefined"], 1, 1, null, null, null],
		"NK-ORACLE-ADDITIONAL/require-first-empty/js/typeless/entry": ["ok", [], 0, 0, null, null, null],
		"NK-ORACLE-ADDITIONAL/require-first-observation/js/typeless/entry": ["ok", ["undefined"], 1, 1, null, null, null],
	},
	"own-entry": {
		"NK-CLEAN-ENV/neutral/js/commonjs/entry": ["ok", ["object"], 1, 1, ["default"], true, null],
		"NK-ES/dynamic/js/commonjs/entry": ["ok", ["object"], 1, 1, ["default"], true, null],
		"NK-EXT/neutral/js/commonjs/entry": ["ok", ["object"], 1, 1, ["default"], true, null],
	},
	preparation: {
		"RF-PREP/called/mjs/typeless/E": ["native-error", ["undefined"], 1, 0, null, null, "BuildMessage"],
		"RF-PREP/called/mjs/typeless/R": ["native-error", ["undefined"], 1, 0, null, null, "TypeError"],
		"RF-PREP/called/mjs/typeless/entry": ["native-error", ["undefined"], 1, 0, null, null, "BuildMessage"],
		"RF-PREP/require/mjs/typeless/E": ["native-error", ["object"], 1, 0, null, null, "BuildMessage"],
		"RF-PREP/require/mjs/typeless/R": ["native-error", ["undefined"], 1, 0, null, null, "BuildMessage"],
		"RF-PREP/require/mjs/typeless/entry": ["native-error", ["object"], 1, 0, null, null, "BuildMessage"],
		"RF-PREP/uncalled/mjs/typeless/E": ["ok", ["undefined"], 1, 1, ["later"], false, null],
		"RF-PREP/uncalled/mjs/typeless/R": ["ok", ["undefined"], 1, 1, ["later"], false, null],
		"RF-PREP/uncalled/mjs/typeless/entry": ["ok", ["undefined"], 1, 1, ["later"], false, null],
	},
	"rejected-source": {
		"RF-PARSER/const-no-initializer/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/js/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/js/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/js/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/ts/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/ts/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/const-no-initializer/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-constructor/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/js/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/js/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/js/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/ts/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/ts/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-constructor/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/duplicate-default/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/js/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/js/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/js/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/ts/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/ts/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-default/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/js/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/js/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/js/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/ts/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/ts/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/duplicate-lexical/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/js/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/js/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/js/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/ts/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/ts/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/nested-import/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/new-target/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/js/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/js/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/js/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/ts/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/ts/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/new-target/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/super-outside/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/js/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/js/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/js/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/ts/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/ts/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/super-outside/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/top-return/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/js/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/js/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/js/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/ts/typeless/E": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/ts/typeless/R": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/top-return/ts/typeless/entry": ["native-error", [], 0, 0, null, null, "SyntaxError"],
		"RF-PARSER/undeclared-export/cjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/undeclared-export/cjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/undeclared-export/cjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/undeclared-export/js/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/undeclared-export/js/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PARSER/undeclared-export/js/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PREP/static/mjs/typeless/E": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PREP/static/mjs/typeless/R": ["native-error", [], 0, 0, null, null, "BuildMessage"],
		"RF-PREP/static/mjs/typeless/entry": ["native-error", [], 0, 0, null, null, "BuildMessage"],
	},
};

/** The exception that covers a cell id, if any. */
export function exceptionOf(id: string): ExceptionKind | undefined {
	for (const kind of EXCEPTION_KINDS) if (EXCEPTIONS[kind][id]) return kind;
	return undefined;
}
