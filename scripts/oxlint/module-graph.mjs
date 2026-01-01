// The repository's module graph, read from the source text, for rules that follow an import to the module and the
// declaration it names: `moduleGraph(root)` resolves a specifier as bun does for this repository (a workspace
// package's `exports` map, a relative path, an index file, a `.ts`/`.tsx` extension) and reads each module's
// imports and exports.
//
// It reads only the top level of a module: a statement that starts at column 0 (the formatter puts every top-level
// statement there) outside a comment, string, template or regular expression. It also reads each `import("x")` and
// `require("x")` with a string literal, wherever it is. It reads declarations by their heads (`export function f`,
// `export const f`), not their bodies.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";

const graphs = new Map();

/** The module graph of the repository (or fixture tree) at `root`, cached per root. */
export function moduleGraph(root) {
	let graph = graphs.get(root);
	if (!graph) {
		graph = new ModuleGraph(root);
		graphs.set(root, graph);
	}
	return graph;
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

class ModuleGraph {
	constructor(root) {
		this.root = root;
		this.packagesByName = undefined;
		this.modules = new Map();
		this.origins = new Map();
		this.names = new Map();
	}

	/** Every workspace package (`packages/*` with a package.json): name -> { dir, json }. */
	packages() {
		if (this.packagesByName) return this.packagesByName;
		this.packagesByName = new Map();
		const dir = path.join(this.root, "packages");
		if (!existsSync(dir)) return this.packagesByName;
		for (const entry of readdirSync(dir).sort()) {
			const manifest = path.join(dir, entry, "package.json");
			if (!existsSync(manifest)) continue;
			let json;
			try {
				json = JSON.parse(readFileSync(manifest, "utf8"));
			} catch {
				continue;
			}
			if (typeof json.name === "string") this.packagesByName.set(json.name, { dir: `packages/${entry}`, json });
		}
		return this.packagesByName;
	}

	/** `packages/<name>` of a repository path, or undefined outside packages/. */
	packageDir(file) {
		const match = /^packages\/[^/]+/.exec(file);
		return match ? match[0] : undefined;
	}

	isFile(file) {
		try {
			return statSync(path.join(this.root, file)).isFile();
		} catch {
			return false;
		}
	}

	/** The source file a module path names: itself, `.js` read as `.ts`/`.tsx`, an added extension, an index file. */
	probe(file) {
		const candidates = [];
		if (SOURCE_EXTENSIONS.some(ext => file.endsWith(ext))) candidates.push(file);
		const js = /\.(m|c)?jsx?$/.exec(file);
		if (js) {
			const stem = file.slice(0, -js[0].length);
			candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, file);
		}
		for (const ext of SOURCE_EXTENSIONS) candidates.push(`${file}${ext}`);
		for (const ext of SOURCE_EXTENSIONS) candidates.push(`${file}/index${ext}`);
		candidates.push(file);
		return candidates.find(candidate => !candidate.endsWith(".d.ts") && this.isFile(candidate));
	}

	/**
	 * Where `specifier`, imported by the repository file `from`, leads: `{ file }` (a repository path), `{ external }`
	 * for a module outside the repository's packages (node builtins, npm packages), or `{ missing }` for a relative
	 * path or workspace package path that names no file.
	 */
	resolve(from, specifier) {
		if (typeof specifier !== "string") return { external: true };
		if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
			const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
			const file = this.probe(target);
			return file ? { file } : { missing: target };
		}
		const match = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(specifier);
		const pkg = match && this.packages().get(match[1]);
		if (!pkg) return { external: true };
		const subpath = `.${match[2] ?? ""}`;
		const target = this.exportTarget(pkg, subpath);
		const file = target && this.probe(path.posix.normalize(path.posix.join(pkg.dir, target)));
		return file ? { file } : { missing: `${specifier}` };
	}

	/** The target `subpath` maps to in the package's `exports` (or the package path itself without one). */
	exportTarget(pkg, subpath) {
		const exports = pkg.json.exports;
		if (exports === undefined) {
			if (subpath === ".") return typeof pkg.json.main === "string" ? pkg.json.main : "./src/index.ts";
			return subpath;
		}
		const map =
			typeof exports === "string" || !Object.keys(exports).some(key => key.startsWith("."))
				? { ".": exports }
				: exports;
		if (Object.hasOwn(map, subpath)) return conditionTarget(map[subpath]);
		let best;
		for (const key of Object.keys(map)) {
			const star = key.indexOf("*");
			if (star === -1) continue;
			const prefix = key.slice(0, star);
			const suffix = key.slice(star + 1);
			if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix) || subpath.length < key.length - 1) continue;
			if (
				best &&
				(prefix.length < best.prefix.length ||
					(prefix.length === best.prefix.length && key.length <= best.key.length))
			)
				continue;
			best = { key, prefix, match: subpath.slice(prefix.length, subpath.length - suffix.length) };
		}
		if (!best) return undefined;
		const target = conditionTarget(map[best.key]);
		return target?.split("*").join(best.match);
	}

	/** The parsed module at a repository path: `{ imports, exports, stars, dynamic }` (empty when unreadable). */
	module(file) {
		let parsed = this.modules.get(file);
		if (!parsed) {
			let text = "";
			try {
				text = readFileSync(path.join(this.root, file), "utf8");
			} catch {
				text = "";
			}
			parsed = parseModule(text);
			this.modules.set(file, parsed);
		}
		return parsed;
	}

	/**
	 * Where `name`, exported by `file`, is declared: `{ file, name }` for a declaration, `{ namespace: file }` for a
	 * module namespace object (`export * as ns`, an exported `import * as ns`), or undefined when `file` does not
	 * export `name` (or the chain reaches a module outside the repository).
	 */
	origin(file, name, seen = new Set()) {
		const key = `${file}\0${name}`;
		if (this.origins.has(key)) return this.origins.get(key);
		if (seen.has(key)) return undefined;
		seen.add(key);
		const result = this.findOrigin(file, name, seen);
		this.origins.set(key, result);
		return result;
	}

	findOrigin(file, name, seen) {
		const parsed = this.module(file);
		const entry = parsed.exports.get(name);
		if (entry) {
			if (entry.source !== undefined) return this.followImport(file, entry.source, entry.imported, seen);
			const binding = parsed.imports.get(entry.local);
			if (binding) return this.followImport(file, binding.source, binding.imported, seen);
			return { file, name };
		}
		if (name === "default") return undefined;
		for (const source of parsed.stars) {
			const target = this.resolve(file, source);
			if (!target.file) continue;
			const found = this.origin(target.file, name, seen);
			if (found) return found;
		}
		return undefined;
	}

	followImport(file, source, imported, seen) {
		const target = this.resolve(file, source);
		if (!target.file) return target.missing === undefined ? undefined : { missing: target.missing };
		if (imported === "*") return { namespace: target.file };
		return this.origin(target.file, imported, seen);
	}

	/** Every value export name of `file`, its `export *` sources' included (but their `default`). */
	exportNames(file, seen = new Set()) {
		if (this.names.has(file)) return this.names.get(file);
		if (seen.has(file)) return new Set();
		seen.add(file);
		const parsed = this.module(file);
		const names = new Set(parsed.exports.keys());
		for (const source of parsed.stars) {
			const target = this.resolve(file, source);
			if (!target.file) continue;
			for (const name of this.exportNames(target.file, seen)) if (name !== "default") names.add(name);
		}
		this.names.set(file, names);
		return names;
	}
}

function conditionTarget(value) {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		for (const item of value) {
			const target = conditionTarget(item);
			if (target) return target;
		}
		return undefined;
	}
	if (value && typeof value === "object") {
		for (const condition of ["bun", "import", "default", "node", "types"]) {
			if (Object.hasOwn(value, condition)) {
				const target = conditionTarget(value[condition]);
				if (target) return target;
			}
		}
	}
	return undefined;
}

// --- reading a module ----------------------------------------------------------------------------------------------

const REGEX_AFTER_WORD = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"case",
	"do",
	"else",
	"yield",
	"await",
]);

function isIdentifierStart(c) {
	return /[A-Za-z_$]/.test(c) || c > "\u007f";
}

function isIdentifierPart(c) {
	return /[\w$]/.test(c) || c > "\u007f";
}

/**
 * The code positions of `text`: calls `onWord(word, start)` for each identifier outside comments, strings, templates
 * (but inside their `${}` expressions) and regular expressions, and `onString(value, start)` for each string literal.
 */
function walkCode(text, onWord, onString) {
	const n = text.length;
	let previous = "";

	/** From `i` in code until the `}` that closes depth 0 (when `inExpression`) or the end; returns the index after. */
	function code(i, inExpression) {
		let depth = 0;
		while (i < n) {
			const c = text[i];
			if (c === "\n" || c === " " || c === "\t" || c === "\r") {
				i++;
				continue;
			}
			if (c === "/" && text[i + 1] === "/") {
				const end = text.indexOf("\n", i);
				i = end === -1 ? n : end;
				continue;
			}
			if (c === "/" && text[i + 1] === "*") {
				const end = text.indexOf("*/", i + 2);
				i = end === -1 ? n : end + 2;
				continue;
			}
			if (c === '"' || c === "'") {
				const start = i;
				let j = i + 1;
				let value = "";
				while (j < n && text[j] !== c && text[j] !== "\n") {
					if (text[j] === "\\") {
						value += text[j + 1] ?? "";
						j += 2;
					} else {
						value += text[j];
						j++;
					}
				}
				onString(value, start, j + 1);
				i = j + 1;
				previous = "a";
				continue;
			}
			if (c === "`") {
				i = template(i + 1);
				previous = "a";
				continue;
			}
			if (c === "/") {
				const regex = previous === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(previous) || REGEX_AFTER_WORD.has(previous);
				if (regex) {
					let j = i + 1;
					let inClass = false;
					while (j < n && text[j] !== "\n") {
						if (text[j] === "\\") j += 2;
						else if (text[j] === "[") ((inClass = true), j++);
						else if (text[j] === "]") ((inClass = false), j++);
						else if (text[j] === "/" && !inClass) break;
						else j++;
					}
					i = j + 1;
					while (i < n && isIdentifierPart(text[i])) i++;
					previous = "a";
					continue;
				}
				previous = "/";
				i++;
				continue;
			}
			if (isIdentifierStart(c)) {
				let j = i + 1;
				while (j < n && isIdentifierPart(text[j])) j++;
				const word = text.slice(i, j);
				onWord(word, i);
				previous = REGEX_AFTER_WORD.has(word) ? word : "a";
				i = j;
				continue;
			}
			if (/[0-9]/.test(c)) {
				let j = i + 1;
				while (j < n && /[\w.]/.test(text[j])) j++;
				i = j;
				previous = "a";
				continue;
			}
			if (c === "{") depth++;
			else if (c === "}") {
				if (inExpression && depth === 0) return i + 1;
				depth--;
			}
			previous = c === ")" || c === "]" ? "a" : c;
			i++;
		}
		return i;
	}

	/** From inside a template at `i`; returns the index after its closing backtick. */
	function template(i) {
		while (i < n) {
			const c = text[i];
			if (c === "\\") {
				i += 2;
			} else if (c === "`") {
				return i + 1;
			} else if (c === "$" && text[i + 1] === "{") {
				previous = "{";
				i = code(i + 2, true);
			} else {
				i++;
			}
		}
		return i;
	}

	code(0, false);
}

/** A small tokenizer for one statement's head: identifiers, string literals and punctuation, comments skipped. */
function tokens(text, start) {
	const out = [];
	let i = start;
	const n = text.length;
	let depth = 0;
	while (i < n && out.length < 4000) {
		const c = text[i];
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (c === "/" && text[i + 1] === "/") {
			const end = text.indexOf("\n", i);
			i = end === -1 ? n : end;
			continue;
		}
		if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end === -1 ? n : end + 2;
			continue;
		}
		if (c === '"' || c === "'") {
			let j = i + 1;
			let value = "";
			while (j < n && text[j] !== c && text[j] !== "\n") {
				if (text[j] === "\\") {
					value += text[j + 1] ?? "";
					j += 2;
				} else {
					value += text[j];
					j++;
				}
			}
			out.push({ string: value });
			i = j + 1;
			continue;
		}
		if (isIdentifierStart(c)) {
			let j = i + 1;
			while (j < n && isIdentifierPart(text[j])) j++;
			out.push({ word: text.slice(i, j) });
			i = j;
			continue;
		}
		const before = out.at(-1);
		out.push({ punct: c });
		if (depth === 0 && out[0]?.word === "export") {
			// An export's head ends at `;`, at `=` (an initializer), at `(` (parameters), at the `{` of a declaration's
			// body, and at the `}` that closes a specifier list unless `from` follows it.
			if (c === "=" || c === "(") break;
			if (c === "{" && before?.word !== undefined && !OPENS_LIST.has(before.word)) break;
		}
		if (depth === 0 && c === ";") break;
		if (c === "{" || c === "(" || c === "[") depth++;
		if (c === "}" || c === ")" || c === "]") depth--;
		i++;
		if (depth === 0 && (c === "}" || c === "]")) {
			FROM.lastIndex = i;
			if (!FROM.test(text)) break;
		}
	}
	return out;
}

/** Words after which a `{` opens a specifier list or a destructuring pattern, not a body. */
const OPENS_LIST = new Set(["export", "import", "type", "const", "let", "var", "using"]);
const FROM = /\s*from\b/y;

const word = (token, value) => token?.word !== undefined && (value === undefined || token.word === value);
const punct = (token, value) => token?.punct === value;
const nameOf = token => token?.word ?? token?.string;

/** `[{ imported, local, type }]` of a `{ ... }` specifier list starting at `tokens[i]` (`{`); and the index after. */
function specifierList(list, i) {
	const items = [];
	i++;
	while (i < list.length && !punct(list[i], "}")) {
		if (punct(list[i], ",")) {
			i++;
			continue;
		}
		let type = false;
		if (
			word(list[i], "type") &&
			list[i + 1] &&
			!punct(list[i + 1], ",") &&
			!punct(list[i + 1], "}") &&
			!word(list[i + 1], "as")
		) {
			type = true;
			i++;
		}
		const imported = nameOf(list[i]);
		let local = imported;
		i++;
		if (word(list[i], "as")) {
			local = nameOf(list[i + 1]);
			i += 2;
		}
		if (imported !== undefined) items.push({ imported, local, type });
		else i++;
	}
	return { items, next: i + 1 };
}

function fromSource(list, i) {
	return word(list[i], "from") && list[i + 1]?.string !== undefined ? list[i + 1].string : undefined;
}

/** The names a destructuring pattern binds (`{ a, b: c, ...d }`, `[a, , b]`), roughly: its binding identifiers. */
function patternNames(list, i) {
	const names = [];
	let depth = 0;
	for (; i < list.length; i++) {
		const token = list[i];
		if (punct(token, "{") || punct(token, "[")) depth++;
		else if (punct(token, "}") || punct(token, "]")) {
			depth--;
			if (depth === 0) break;
		} else if (token.word !== undefined) {
			const next = list[i + 1];
			if (!punct(next, ":")) names.push(token.word);
		}
	}
	return names;
}

/**
 * The module's value imports (`imports`: local -> { source, imported }, `imported` `*` for a namespace, `default`
 * for a default import), value exports (`exports`: name -> { local } or { source, imported }), `export *` sources
 * (`stars`) and dynamic `import()`/`require()` sources (`dynamic`).
 */
export function parseModule(text) {
	const imports = new Map();
	const exports = new Map();
	const stars = [];
	const dynamic = [];
	const heads = [];
	let pendingCall;
	walkCode(
		text,
		(found, start) => {
			if ((found === "import" || found === "export") && (start === 0 || text[start - 1] === "\n")) {
				heads.push({ keyword: found, start });
			}
			pendingCall = found === "import" || found === "require" ? { word: found, start } : undefined;
		},
		(value, start, end) => {
			const call = pendingCall;
			pendingCall = undefined;
			if (!call || !/^\s*\(\s*$/.test(text.slice(call.start + call.word.length, start))) return;
			// `import("x").Name` and `typeof import("x")` name a type: no module is loaded.
			const member = /^\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/.exec(text.slice(end, end + 200));
			if (call.word === "import" && member && !["then", "catch", "finally"].includes(member[1])) return;
			if (/\btypeof\s*$/.test(text.slice(Math.max(0, call.start - 20), call.start))) return;
			dynamic.push(value);
		},
	);
	for (const head of heads) {
		const list = tokens(text, head.start);
		if (head.keyword === "import") readImport(list, imports);
		else readExport(list, exports, stars);
	}
	return { imports, exports, stars, dynamic };
}

function readImport(list, imports) {
	let i = 1;
	if (list[i]?.string !== undefined || punct(list[i], "(") || punct(list[i], ".")) return;
	if (word(list[i], "type") && !punct(list[i + 1], ",") && !word(list[i + 1], "from") && !punct(list[i + 1], "="))
		return;
	const bindings = [];
	if (list[i]?.word !== undefined && !punct(list[i], "{") && !punct(list[i], "*")) {
		const local = list[i].word;
		if (punct(list[i + 1], "=")) {
			// import x = require("y")
			if (word(list[i + 2], "require") && list[i + 4]?.string !== undefined) {
				imports.set(local, { source: list[i + 4].string, imported: "*" });
			}
			return;
		}
		bindings.push({ local, imported: "default" });
		i++;
		if (punct(list[i], ",")) i++;
	}
	if (punct(list[i], "*") && word(list[i + 1], "as")) {
		bindings.push({ local: list[i + 2]?.word, imported: "*" });
		i += 3;
	} else if (punct(list[i], "{")) {
		const { items, next } = specifierList(list, i);
		for (const item of items) if (!item.type) bindings.push({ local: item.local, imported: item.imported });
		i = next;
	}
	const source = fromSource(list, i);
	if (source === undefined) return;
	for (const binding of bindings)
		if (binding.local) imports.set(binding.local, { source, imported: binding.imported });
}

function readExport(list, exports, stars) {
	let i = 1;
	const next = list[i];
	if (
		word(next, "type") ||
		word(next, "interface") ||
		word(next, "declare") ||
		punct(next, "=") ||
		word(next, "import")
	)
		return;
	if (word(next, "default")) {
		exports.set("default", { local: "default" });
		return;
	}
	if (punct(next, "*")) {
		if (word(list[i + 1], "as")) {
			const name = nameOf(list[i + 2]);
			const source = fromSource(list, i + 3);
			if (name !== undefined && source !== undefined) exports.set(name, { source, imported: "*" });
		} else {
			const source = fromSource(list, i + 1);
			if (source !== undefined) stars.push(source);
		}
		return;
	}
	if (punct(next, "{")) {
		const { items, next: after } = specifierList(list, i);
		const source = fromSource(list, after);
		for (const item of items) {
			if (item.type) continue;
			exports.set(item.local, source !== undefined ? { source, imported: item.imported } : { local: item.imported });
		}
		return;
	}
	if (word(next, "async")) i++;
	if (word(list[i], "abstract")) i++;
	const kind = list[i]?.word;
	if (kind === "function") {
		i++;
		if (punct(list[i], "*")) i++;
		if (list[i]?.word !== undefined) exports.set(list[i].word, { local: list[i].word });
	} else if (kind === "class" || kind === "enum" || kind === "namespace" || kind === "module") {
		if (list[i + 1]?.word !== undefined) exports.set(list[i + 1].word, { local: list[i + 1].word });
	} else if (kind === "const" || kind === "let" || kind === "var" || kind === "using") {
		i++;
		if (word(list[i], "enum")) i++;
		if (punct(list[i], "{") || punct(list[i], "[")) {
			for (const name of patternNames(list, i)) exports.set(name, { local: name });
		} else if (list[i]?.word !== undefined) {
			exports.set(list[i].word, { local: list[i].word });
		}
	}
}
