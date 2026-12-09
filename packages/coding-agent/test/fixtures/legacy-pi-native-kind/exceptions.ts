/**
 * The three approved loader exceptions that the native-kind rows assert instead of native
 * parity, each scoped to the exact frozen cell ids it covers. Every other physical native
 * cell is compared with native Bun unchanged.
 *
 * For each cell below, the native child must still give the frozen native observation
 * recorded here (so a Bun change shows), and the loader must give the documented exception
 * result. A loader result equal to the native one fails on purpose.
 *
 * - `kind-open` (plan v60 lines 864, 1053, 8527, 8988): a type-less `.js` or `.jsx` file with
 *   no ES syntax and no native CommonJS marker is classed by the edge that reaches it. Each
 *   listed cell reaches its file through a `require` of a walk that does not own it as its
 *   entry, and the file is not its package's declared `module` entry, so the loader runs it
 *   as CommonJS. The expected loader result is native Bun's own CommonJS run of the same
 *   bytes: a native twin of the fixture with the file renamed to `.cjs`, which Bun requires
 *   as CommonJS whatever the package says.
 * - `own-entry` (plan v60 lines 1063, 1064, 1088): a neutral `.js` file in a `type: commonjs`
 *   package, loaded as the extension's own entry, is an ES module. The expected loader result
 *   is native Bun's ES run of the same bytes: a native twin of the fixture whose package says
 *   `type: module`.
 * - `preparation` (plan v60 lines 927, 1392 and the M9/M10 rows): a parse error in a graph
 *   source fails the load during mandatory preparation, before any body runs, where native
 *   Bun meets it only when the body imports or requires the file, or never. The expected
 *   loader result is that rejection: no body, no completion, and an error that names the
 *   invalid file's path.
 *
 * Each entry is the frozen native observation of the cell, from `matrix.json`:
 * `[outcome, typeof-arguments labels, bodies, completions, returned names, default present, error class]`.
 */
export const EXCEPTION_KINDS = ["kind-open", "own-entry", "preparation"] as const;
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

export const EXCEPTION_AUTHORITY: Readonly<Record<ExceptionKind, string>> = {
	"kind-open": "plan v60:864,1053,8527,8988 (kind-open per-walk rule)",
	"own-entry": "plan v60:1063,1064,1088 (explicit ES own-entry exception)",
	preparation: "plan v60:927,1392 (M9/M10 mandatory preparation rejection)",
};

export const EXCEPTIONS: Readonly<Record<ExceptionKind, Readonly<Record<string, FrozenNative>>>> = {
	"kind-open": {
		"NK-DEAD/conditional-development/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/conditional-production/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/conditional-test/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/conditional-unset/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/if-false-development/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/if-false-production/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/if-false-test/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/if-false-unset/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/logical-development/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/logical-production/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/logical-test/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-DEAD/logical-unset/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-ES/dynamic/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/js/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/jsx/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-EXT/neutral/jsx/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/absolute/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/commonjs-unknown-type/js/commonjs/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/conditional/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/file/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/imports/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/module-main/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/module-unknown-type/js/module/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-HINT-PATH/symlink/js/typeless/R-same-mode": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__dirname-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/__filename-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-read/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-shorthand/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/exports-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-read/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-shorthand/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/module-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-comment/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-key/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-label/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-member/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-regex/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-string/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-MARK/require-typeof/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-ORACLE/empty/js/typeless/R": ["ok", [], 0, 0, [], false, null],
		"NK-ORACLE/observation-only/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE-CONSUMED/__dirname-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE-CONSUMED/__filename-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE-CONSUMED/require-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-class/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-const/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-destructure/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-let/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__dirname-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-class/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-const/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-destructure/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-let/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/__filename-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-class/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-const/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-destructure/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-let/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/exports-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-class/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-const/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-destructure/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-let/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/module-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-catch/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-class/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-const/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-destructure/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-let/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-nested-function/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-nested-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-param/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SCOPE/require-var/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-marker/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-shebang-marker/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/bom-shebang-neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/crlf-marker/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/crlf-neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/lf-marker/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-SHEBANG/lf-neutral/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/js/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/jsx/none/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-STRICT/nested-alone/jsx/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/accessor/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/class-accessor/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/field/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/nested/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/static-block/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"NK-THIS/static-field/js/typeless/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/commonjs-unknown-type/js/commonjs/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/commonjs-unknown-type/js/commonjs/R-jsonc": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/module-unknown-type/js/module/R": ["ok", ["undefined"], 1, 1, [], false, null],
		"RF-MANIFEST/module-unknown-type/js/module/R-jsonc": ["ok", ["undefined"], 1, 1, [], false, null],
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
};

/** The exception that covers a cell id, if any. */
export function exceptionOf(id: string): ExceptionKind | undefined {
	for (const kind of EXCEPTION_KINDS) if (EXCEPTIONS[kind][id]) return kind;
	return undefined;
}
