/**
 * The base of an owned `require`, read as Bun's own resolution reads the requiring module's `filename`. It is its own
 * module so that a test can compile it into a `bun build --compile` executable, whose resolver reads `/$bunfs/` bases
 * in another way.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** The name of the importer file that {@link importerPathOf} gives: the require helpers read only its directory. */
const IMPORTER_FILE = "[importer]";

/** The roots of a compiled executable's own files by platform separator (options_types/lib.rs:39-53). */
const STANDALONE_ROOTS: Readonly<Record<string, readonly string[]>> = {
	"/": ["/$bunfs/"],
	"\\": ["B:\\~BUN\\", "B:/~BUN/"],
};

/**
 * Whether Bun runs a `bun build --compile` executable, whose resolver first looks among the executable's own files
 * (resolver.rs:1346). Bun keeps them under `root` in the first root of {@link STANDALONE_ROOTS}
 * (StandaloneModuleGraph.rs:109-111, :1338-1349), and its `node:fs` shows that directory only then
 * (node_fs.rs:5452-5456), also to a Worker or a module that the executable loads from disk, whose `Bun.main` or
 * `import.meta.path` is on disk. `isCompiledBinary()` would also count `PI_COMPILED` in the environment, which gives
 * Bun no such files.
 */
const IN_COMPILED_EXECUTABLE = fs.existsSync(`${STANDALONE_ROOTS[path.sep]![0]}root`);

/** The extensions whose file a compiled executable keeps under the `.js` name (standalone_module_graph.rs:84-107). */
const STANDALONE_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(["ts", "tsx", "jsx", "mjs", "mts", "cjs", "cts"]);

/**
 * The importer of an owned `require` of `specifier` whose base is `base`: the requiring module's `filename` in its
 * string form, which user code can set to any value, or the base of a `createRequire`. Null leaves the request to
 * Bun's own resolution. It is read as Bun's resolution reads it, with the path functions `pathImpl` of the platform:
 * - a leading `file://` is cut, with no decoding (VirtualMachine.rs:4272-4277);
 * - `bun:main` and a `macro:` path, which Bun resolves from the working directory that `path.resolve` uses
 *   (VirtualMachine.rs:5355, :5379, node_path/lib.rs:198-201), name no absolute directory, so the steps below give it;
 * - in a compiled executable, a specifier under the root of its own files ({@link STANDALONE_ROOTS}) is Bun's own, and
 *   so is one that those files hold from a directory under that root; any other specifier from such a directory
 *   resolves from that working directory (resolver.rs:1346-1370);
 * - any other base resolves from its directory ({@link baseDirectoryOf}) as written where it is absolute, with no
 *   symlink followed and, on Windows, the working directory's drive in front of a directory that has none, and from
 *   that working directory where it is not absolute (resolver.rs:1380-1402, resolve_path.rs:2495-2520).
 */
export function importerPathOf(base: string, specifier: string, pathImpl: typeof path = path): string | null {
	const source = base.startsWith("file://") ? base.slice("file://".length) : base;
	const directory = baseDirectoryOf(source, pathImpl.sep === "\\");
	if (IN_COMPILED_EXECUTABLE) {
		const roots = STANDALONE_ROOTS[pathImpl.sep]!;
		if (roots.some(root => specifier.startsWith(root))) return null;
		if (roots.some(root => directory.startsWith(root))) {
			return isStandaloneFile(directory, specifier, pathImpl) ? null : pathImpl.resolve(IMPORTER_FILE);
		}
	}
	return pathImpl.resolve(pathImpl.isAbsolute(directory) ? directory : "", IMPORTER_FILE);
}

/**
 * The directory that Bun's resolver takes from `source`, as `PathName::init(source).dir_with_trailing_slash()` gives it
 * (paths/lib.rs:659-732): the text before the last separator that is not at the end, with that separator, and `./`
 * where that text is empty or no such separator exists. A separator is `/`, and also `\` on Windows
 * (resolve_path.rs:2346-2354). A drive designator such as `C:\` or `C:/` stays in front of that text
 * (paths/lib.rs:692-698, :730-732), so on Windows `C:\x.cjs` gives `C:\`.
 */
function baseDirectoryOf(source: string, windows: boolean): string {
	const separatorAt = (index: number): boolean => source[index] === "/" || source[index] === "\\";
	for (let end = source.length; end > 0;) {
		const slash = source.lastIndexOf("/", end - 1);
		const index = windows ? Math.max(slash, source.lastIndexOf("\\", end - 1)) : slash;
		if (index < 0) break;
		if (index + 1 < end) {
			if (index === 0) break;
			return separatorAt(index - 1) ? source.slice(0, index) : source.slice(0, index + 1);
		}
		end = index;
	}
	return "./";
}

/**
 * Whether a compiled executable's own files hold the file that the `./` or `../` specifier `specifier` names from
 * `directory`, as Bun's resolver looks it up there (standalone_module_graph.rs:55-108): joined onto `directory`, where
 * `\` separates as `/` does on every platform (standalone_module_graph.rs:74, resolve_path.rs:2204-2219), as spelled,
 * or else under the `.js` name of a source extension or of none. Bun looks only among those files
 * (standalone_module_graph.rs:66-81), so a joined path outside their root is none of them, whatever the disk holds.
 * Bun's `node:fs` reads those files.
 */
function isStandaloneFile(directory: string, specifier: string, pathImpl: typeof path): boolean {
	const separatorAt = (index: number): boolean =>
		specifier[index] === "/" || (pathImpl.sep === "\\" && specifier[index] === "\\");
	const relative = specifier[0] === "." && (separatorAt(1) || (specifier[1] === "." && separatorAt(2)));
	if (!relative || separatorAt(specifier.length - 1)) return false;
	const file = pathImpl.join(directory.replaceAll("\\", "/"), specifier.replaceAll("\\", "/"));
	const extension = pathImpl.extname(file);
	const candidates = [file];
	if (extension === "" || STANDALONE_SOURCE_EXTENSIONS.has(extension.slice(1).toLowerCase())) {
		candidates.push(`${file.slice(0, file.length - extension.length)}.js`);
	}
	const roots = STANDALONE_ROOTS[pathImpl.sep]!;
	return candidates.some(
		candidate =>
			roots.some(root => candidate.startsWith(root)) &&
			fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() === true,
	);
}
