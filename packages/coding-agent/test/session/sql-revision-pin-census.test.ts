/**
 * SQLREV unit S, row SM5 (unit-s.md 4.4): a program check over `src/session/indexed-session-storage.ts` and
 * `src/session/session-manager.ts`. Every
 * backend write call there (`append`, `appendBatch`, `writeFull`, `writeFullStream`, `updateSessionTitle`,
 * `truncate`, `move`, `remove`, and a whole body's `publish`, which calls `writeFull` or `writeFullStream`) must take
 * its base from the one helper that applies the pin, `#withBase`: the call sits in the callback `#withBase` runs and
 * passes that callback's parameter as its base, and `#withBase` reads the path's pin. A reference to a write method
 * that is not such a call (an alias) fails too. `session-body.ts` must pass a publish's base on to the backend.
 * `#withBase` reads only the pin of the write's own owner (`#pinOf(path, owner)`), and a write that changed the row
 * releases only that owner's pin (`#settlePin`). In `session-manager.ts`, every storage write call of the manager's
 * journal (`writeTextAtomic`, `writeLinesAtomic`, `writeTextSync`, `writeLinesSync`, `updateSessionTitle`, `rename`,
 * `renameNoReplace`, `deleteSessionWithArtifacts`, `openWriter`, on `this.#storage` or `manager.#storage`) passes
 * `pinOwner`, so its write sends that manager's pin and no other manager's (unit-s.md 4.4, finding 2); and
 * `#sessionFile` is assigned only inside the one setter, which unpins the file it leaves (the design names it
 * `#setSessionFile`; E9 already has an `async #setSessionFile`, the switch, so the build's setter is
 * `#assignSessionFile`).
 *
 * The checker is also run on planted copies of the same source (each a fault it must catch, and a call written in a
 * comment and a string that it must not flag), so a checker that cannot see a fault fails here, not silently.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const SOURCE = path.join(import.meta.dir, "../../src/session/indexed-session-storage.ts");
const BODY_SOURCE = path.join(import.meta.dir, "../../src/session/session-body.ts");
const MANAGER_SOURCE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
/** The one setter of `#sessionFile` (unit-s.md 4.4). */
const SETTER = "#assignSessionFile";
const WRITES = [
	"append",
	"appendBatch",
	"writeFull",
	"writeFullStream",
	"updateSessionTitle",
	"truncate",
	"move",
	"remove",
] as const;

/** `src` with every comment, string, template text and regular expression literal blanked (lengths and lines kept). */
export function maskSource(src: string): string {
	const out = src.split("");
	const n = src.length;
	const blank = (from: number, to: number) => {
		for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
	};
	const templates: number[] = [];
	let depth = 0;
	const keywords = new Set(["return", "typeof", "case", "do", "else", "in", "of", "yield", "await", "void", "throw"]);
	const previous = (i: number): number => {
		let p = i - 1;
		while (p >= 0 && /\s/.test(out[p]!)) p--;
		return p;
	};
	const regexAllowed = (i: number): boolean => {
		const p = previous(i);
		if (p < 0) return true;
		const c = out[p]!;
		if (/[\w$]/.test(c)) {
			let s = p;
			while (s > 0 && /[\w$]/.test(out[s - 1]!)) s--;
			return keywords.has(out.slice(s, p + 1).join(""));
		}
		return !/[)\]}]/.test(c);
	};
	/** Blank template text from `j` to its end or its next `${`; returns where code resumes. */
	const template = (j: number): number => {
		const start = j;
		while (j < n) {
			if (src[j] === "\\") {
				j += 2;
				continue;
			}
			if (src[j] === "`") {
				blank(start, j);
				return j + 1;
			}
			if (src[j] === "$" && src[j + 1] === "{") {
				blank(start, j);
				templates.push(depth);
				return j + 2;
			}
			j++;
		}
		blank(start, n);
		return n;
	};
	let i = 0;
	while (i < n) {
		const c = src[i]!;
		const d = src[i + 1];
		if (c === "/" && d === "/") {
			const e = src.indexOf("\n", i);
			const end = e === -1 ? n : e;
			blank(i, end);
			i = end;
			continue;
		}
		if (c === "/" && d === "*") {
			const e = src.indexOf("*/", i + 2);
			const end = e === -1 ? n : e + 2;
			blank(i, end);
			i = end;
			continue;
		}
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
			blank(i + 1, j);
			i = j + 1;
			continue;
		}
		if (c === "`") {
			i = template(i + 1);
			continue;
		}
		if (c === "}" && templates.length > 0 && templates[templates.length - 1] === depth) {
			templates.pop();
			i = template(i + 1);
			continue;
		}
		if (c === "/" && regexAllowed(i)) {
			let j = i + 1;
			let inClass = false;
			while (j < n && src[j] !== "\n") {
				if (src[j] === "\\") {
					j += 2;
					continue;
				}
				if (src[j] === "[") inClass = true;
				else if (src[j] === "]") inClass = false;
				else if (src[j] === "/" && !inClass) break;
				j++;
			}
			blank(i + 1, j);
			i = j + 1;
			while (i < n && /[a-z]/.test(src[i]!)) i++;
			continue;
		}
		if (c === "{") depth++;
		else if (c === "}") depth--;
		i++;
	}
	return out.join("");
}

/** The index of the bracket that closes the one at `open` in masked text. */
function closing(masked: string, open: number): number {
	const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
	const stack: string[] = [];
	for (let i = open; i < masked.length; i++) {
		const c = masked[i]!;
		if (c in pairs) stack.push(pairs[c]!);
		else if (c === ")" || c === "]" || c === "}") {
			if (stack.pop() !== c) throw new Error(`unbalanced ${c} at ${i}`);
			if (stack.length === 0) return i;
		}
	}
	throw new Error(`no closing bracket for ${open}`);
}

/** The top-level arguments between `open` and its closing paren, each with its start offset. */
function args(masked: string, open: number): { text: string; start: number }[] {
	const close = closing(masked, open);
	const out: { text: string; start: number }[] = [];
	let start = open + 1;
	let level = 0;
	for (let i = open + 1; i < close; i++) {
		const c = masked[i]!;
		if (c === "(" || c === "[" || c === "{") level++;
		else if (c === ")" || c === "]" || c === "}") level--;
		else if (c === "," && level === 0) {
			out.push({ text: masked.slice(start, i), start });
			start = i + 1;
		}
	}
	if (masked.slice(start, close).trim() !== "") out.push({ text: masked.slice(start, close), start });
	return out;
}

function lineOf(src: string, index: number): number {
	return src.slice(0, index).split("\n").length;
}

export interface PinCensus {
	/** Every backend write call found, with its line and the helper callback it sits in. */
	calls: { method: string; line: number; viaHelper: boolean; passesBase: boolean }[];
	/** Each fault found: a call outside the helper, a call that does not pass the helper's base, an alias, or a helper without the pin. */
	faults: string[];
}

/** SM5's check over the text of `indexed-session-storage.ts`. */
export function pinCensus(src: string): PinCensus {
	const masked = maskSource(src);
	const faults: string[] = [];
	// The helper: `#withBase` reads the path's pin and passes the base it built to the write.
	const helper = /async\s+#withBase\s*<[^>]*>\s*\(/.exec(masked);
	if (!helper) faults.push("no #withBase helper");
	else {
		const paramsOpen = helper.index + helper[0].length - 1;
		const bodyOpen = masked.indexOf("{", closing(masked, paramsOpen));
		const body = masked.slice(bodyOpen, closing(masked, bodyOpen) + 1);
		// The pin it reads is the write's own owner's, and the base it builds from that pin (its size and tag) is what
		// it writes with; a write that changed the row releases that owner's pin alone.
		if (!/const\s+pin\s*=\s*this\.#pinOf\(\s*path\s*,\s*owner\s*\)\s*;/.test(body))
			faults.push("#withBase does not read the owner's pin");
		if (!/this\.#settlePin\(\s*path\s*,\s*owner\s*,\s*pin\s*,\s*undefined\s*\)/.test(body))
			faults.push("#withBase does not release the owner's pin alone");
		// `#pinOf`'s body: from its declaration to the end of its first statement.
		const pinOf = /\n\s*#pinOf\s*\(\s*path\s*:\s*string\s*,\s*owner\s*:/.exec(masked);
		const pinOfBody = pinOf
			? masked.slice(pinOf.index, masked.indexOf(";", masked.indexOf("return", pinOf.index)) + 1)
			: "";
		if (
			!/return\s+owner\s*===\s*undefined\s*\?\s*undefined\s*:\s*this\.#pins\.get\(\s*path\s*\)\?\.get\(\s*owner\s*\)\s*;$/.test(
				pinOfBody,
			)
		)
			faults.push("#pinOf does not read the owner's pin of the path");
		if (!/const\s+base\b[^;]*expectedSize\s*:\s*pin\.size[^;]*expectedTag\s*:\s*pin\.tag[^;]*;/.test(body)) {
			faults.push("#withBase does not build its base from the pin's size and tag");
		}
		if (!/write\(\s*base\s*\)/.test(body)) faults.push("#withBase does not pass the base it built to the write");
	}
	// Every helper call: its callback's range and parameter.
	const helpers: { from: number; to: number; param: string }[] = [];
	for (const match of masked.matchAll(/this\.#withBase\s*\(/g)) {
		const open = match.index + match[0].length - 1;
		const list = args(masked, open);
		// `#withBase(path, callerBase, owner, write, wrote?)`: the write is the fourth argument.
		const fn = list[3];
		const param = fn && /^\s*(?:async\s+)?\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>/.exec(fn.text);
		if (!fn || !param) {
			faults.push(`line ${lineOf(src, match.index)}: a #withBase call without a one-parameter callback`);
			continue;
		}
		helpers.push({ from: fn.start, to: fn.start + fn.text.length, param: param[1]! });
	}
	const calls: PinCensus["calls"] = [];
	const check = (method: string, at: number, open: number) => {
		const line = lineOf(src, at);
		const inner = helpers.filter(h => h.from <= at && at < h.to).sort((x, y) => y.from - x.from)[0];
		const list = args(masked, open);
		const last = list.at(-1)?.text.trim();
		const viaHelper = inner !== undefined;
		const passesBase = viaHelper && last === inner.param;
		calls.push({ method, line, viaHelper, passesBase });
		if (!viaHelper) faults.push(`line ${line}: ${method} called outside #withBase`);
		else if (!passesBase) faults.push(`line ${line}: ${method} does not pass #withBase's base (${last})`);
	};
	const writes = new RegExp(
		`(?:this\\.#backend|\\bbackend)\\s*\\.\\s*(${WRITES.join("|")})\\b(\\s*!)?\\s*(\\()?`,
		"g",
	);
	for (const match of masked.matchAll(writes)) {
		const method = match[1]!;
		if (match[3]) {
			check(method, match.index, match.index + match[0].length - 1);
			continue;
		}
		// Only an existence test (`backend.appendBatch && ...`) may name a write without calling it.
		const after = masked.slice(match.index + match[0].length).trimStart();
		if (!after.startsWith("&&"))
			faults.push(`line ${lineOf(src, match.index)}: ${method} named without a call (an alias)`);
	}
	for (const match of masked.matchAll(/\b[A-Za-z_$][\w$]*\s*\.\s*publish\s*\(/g)) {
		check("publish", match.index, match.index + match[0].length - 1);
	}
	if (calls.length === 0) faults.push("UNKNOWN: no backend write call found, nothing was checked");
	return { calls, faults };
}

/** Every backend whole write in `session-body.ts` passes the publish's base on as its last argument. */
export function bodyCensus(src: string): PinCensus {
	const masked = maskSource(src);
	const faults: string[] = [];
	const calls: PinCensus["calls"] = [];
	for (const match of masked.matchAll(/(?:\.writeFull\s*\(|writeFullStream\.call\s*\()/g)) {
		const open = match.index + match[0].length - 1;
		const last = args(masked, open).at(-1)?.text.trim();
		const line = lineOf(src, match.index);
		calls.push({ method: match[0].replace(/\s*\($/, ""), line, viaHelper: true, passesBase: last === "base" });
		if (last !== "base") faults.push(`line ${line}: ${match[0]} does not pass the publish's base (${last})`);
	}
	for (const match of masked.matchAll(/publish\s*:\s*(?:async\s*)?\(([^)]*)\)\s*=>/g)) {
		const params = match[1]!.split(",").map(param => param.trim());
		if (params.at(-1) !== "base") faults.push(`line ${lineOf(src, match.index)}: a publish that takes no base`);
	}
	if (calls.length === 0) faults.push("UNKNOWN: no backend whole write found in session-body.ts");
	return { calls, faults };
}

/**
 * `#sessionFile` is assigned only inside {@link SETTER}'s body, and that body unpins the file it leaves: every
 * assignment of the field (`=`, `??=`, `||=`, `&&=`, on `this` or another instance) outside it is a fault.
 */
export function sessionFileCensus(src: string): {
	assignments: { line: number; inSetter: boolean }[];
	faults: string[];
} {
	const masked = maskSource(src);
	const faults: string[] = [];
	const setter = new RegExp(`(?:^|\\n)\\s*${SETTER}\\s*\\(`).exec(masked);
	let body: { from: number; to: number } | undefined;
	if (!setter) faults.push(`no ${SETTER} setter`);
	else {
		const paramsOpen = setter.index + setter[0].length - 1;
		const bodyOpen = masked.indexOf("{", closing(masked, paramsOpen));
		body = { from: bodyOpen, to: closing(masked, bodyOpen) };
		const text = masked.slice(body.from, body.to + 1);
		if (!/this\.#storage\.unpinRevision\??\.?\(\s*previous\s*,\s*this\s*\)/.test(text)) {
			faults.push(`${SETTER} does not unpin the file it leaves`);
		}
	}
	const assignments: { line: number; inSetter: boolean }[] = [];
	for (const match of masked.matchAll(/\.\s*#sessionFile\s*(?:\?\?=|\|\|=|&&=|=(?![=>]))/g)) {
		const line = lineOf(src, match.index);
		const inSetter = body !== undefined && body.from < match.index && match.index < body.to;
		assignments.push({ line, inSetter });
		if (!inSetter) faults.push(`line ${line}: #sessionFile assigned outside ${SETTER}`);
	}
	if (assignments.length === 0) faults.push("UNKNOWN: no #sessionFile assignment found, nothing was checked");
	return { assignments, faults };
}

/** The storage write calls of a manager's journal: each must pass `pinOwner` (finding 2). */
const OWNED_WRITES = [
	"writeTextAtomic",
	"writeLinesAtomic",
	"writeTextSync",
	"writeLinesSync",
	"updateSessionTitle",
	"rename",
	"renameNoReplace",
	"deleteSessionWithArtifacts",
	"openWriter",
] as const;

/**
 * Every storage write call of `session-manager.ts` on `this.#storage` or `manager.#storage` passes `pinOwner`: in an
 * object literal argument, or in the `options` object the call passes, as declared last before the call.
 */
export function ownerCensus(src: string): {
	calls: { method: string; line: number; owned: boolean }[];
	faults: string[];
} {
	const masked = maskSource(src);
	const faults: string[] = [];
	const calls: { method: string; line: number; owned: boolean }[] = [];
	const pattern = new RegExp(`\\b(?:this|manager)\\.#storage\\s*\\.\\s*(${OWNED_WRITES.join("|")})\\s*\\(`, "g");
	for (const match of masked.matchAll(pattern)) {
		const method = match[1]!;
		const open = match.index + match[0].length - 1;
		const line = lineOf(src, match.index);
		let owned = false;
		for (const arg of args(masked, open)) {
			const text = arg.text.trim();
			if (text.startsWith("{") || text.includes("?")) {
				if (/\bpinOwner\s*:/.test(text)) owned = true;
				continue;
			}
			if (/^[A-Za-z_$][\w$]*$/.test(text)) {
				const before = masked.slice(0, match.index);
				const decl = before.lastIndexOf(`const ${text} =`);
				if (decl >= 0) {
					const declOpen = masked.indexOf("{", decl);
					if (
						declOpen >= 0 &&
						declOpen < match.index &&
						/\bpinOwner\s*:/.test(masked.slice(declOpen, closing(masked, declOpen) + 1))
					)
						owned = true;
				}
			}
		}
		calls.push({ method, line, owned });
		if (!owned) faults.push(`line ${line}: ${method} without pinOwner`);
	}
	if (calls.length === 0)
		faults.push("UNKNOWN: no storage write call found in session-manager.ts, nothing was checked");
	return { calls, faults };
}

function plant(src: string, from: string, to: string): string {
	if (!src.includes(from))
		throw new Error(`control could not be planted: ${JSON.stringify(from)} is not in the source`);
	return src.replace(from, to);
}

describe("SM5 every backend write in indexed-session-storage.ts takes the pinned base", () => {
	const src = fs.readFileSync(SOURCE, "utf8");

	it("the S build: every backend write call is in #withBase and passes its base", () => {
		const census = pinCensus(src);
		console.log("SM5 census", JSON.stringify(census));
		const methods = new Set(census.calls.map(call => call.method));
		expect({
			faults: census.faults,
			methods: [
				"append",
				"appendBatch",
				"writeFull",
				"updateSessionTitle",
				"truncate",
				"move",
				"remove",
				"publish",
			].filter(method => !methods.has(method)),
		}).toEqual({ faults: [], methods: [] });
	});

	it("session-body.ts passes a publish's base on to the backend", () => {
		const census = bodyCensus(fs.readFileSync(BODY_SOURCE, "utf8"));
		console.log("SM5 body census", JSON.stringify(census));
		expect(census.faults).toEqual([]);
	});

	it("the S build: session-manager.ts assigns #sessionFile only in its setter, which unpins", () => {
		const census = sessionFileCensus(fs.readFileSync(MANAGER_SOURCE, "utf8"));
		console.log("SM5 #sessionFile census", JSON.stringify(census));
		expect({ faults: census.faults, inSetter: census.assignments.filter(a => a.inSetter).length }).toEqual({
			faults: [],
			inSetter: 1,
		});
	});

	it("controls: the #sessionFile check flags a planted direct assignment and a setter without its unpin", () => {
		const manager = fs.readFileSync(MANAGER_SOURCE, "utf8");
		const direct = plant(manager, "this.#assignSessionFile(to);", "this.#sessionFile = to;");
		const coalescing = plant(manager, "this.#assignSessionFile(to);", "this.#sessionFile ??= to;");
		const noUnpin = plant(
			manager,
			"if (previous !== undefined && previous !== next) this.#storage.unpinRevision?.(previous, this);",
			"void previous;",
		);
		const quiet = plant(
			manager,
			"this.#assignSessionFile(to);",
			'this.#assignSessionFile(to);\n\t\t// this.#sessionFile = to;\n\t\tvoid "this.#sessionFile = to";\n\t\tvoid (this.#sessionFile === to);',
		);
		expect({
			direct: sessionFileCensus(direct).faults,
			coalescing: sessionFileCensus(coalescing).faults.length > 0,
			noUnpin: sessionFileCensus(noUnpin).faults,
			quiet: sessionFileCensus(quiet).faults,
		}).toEqual({
			direct: [expect.stringMatching(/^line \d+: #sessionFile assigned outside #assignSessionFile$/)],
			coalescing: true,
			noUnpin: ["#assignSessionFile does not unpin the file it leaves"],
			quiet: [],
		});
	});

	it("controls: the checker flags each planted fault and not a call in a comment or a string", () => {
		const truncate =
			"await this.#withBase(path, undefined, pinOwner, base => this.#backend.truncate(path, mtimeMs, base));";
		const planted = {
			"a call outside the helper": plant(src, truncate, "await this.#backend.truncate(path, mtimeMs);"),
			"a call in the helper without its base": plant(
				src,
				"this.#backend.remove([path], undefined, base)",
				"this.#backend.remove([path], undefined)",
			),
			"an alias": plant(
				src,
				truncate,
				`const write = this.#backend.truncate;\n\t\t\t\tawait write.call(this.#backend, path, mtimeMs);`,
			),
			"a helper whose base drops the pin's tag": plant(src, "expectedTag: pin.tag, pinned: true", "pinned: true"),
			"a helper without the pin": plant(
				src,
				"const pin = this.#pinOf(path, owner);",
				"const pin = undefined as { size: number; tag: string } | undefined;",
			),
			"a helper that reads any owner's pin": plant(
				src,
				"return owner === undefined ? undefined : this.#pins.get(path)?.get(owner);",
				"return this.#pins.get(path)?.values().next().value;",
			),
			"a helper that releases every owner's pin": plant(
				src,
				"if (pin && owner !== undefined && wrote(result)) this.#settlePin(path, owner, pin, undefined);",
				"if (pin && wrote(result)) this.#pins.delete(path);",
			),
		};
		const flagged = Object.fromEntries(
			Object.entries(planted).map(([name, text]) => [name, pinCensus(text).faults.length > 0]),
		);
		const quiet = plant(
			src,
			truncate,
			`${truncate}\n\t\t\t\t// this.#backend.append(path, "x", 0);\n\t\t\t\tvoid "this.#backend.writeFull(path, x)";\n\t\t\t\tvoid \`this.#backend.remove(\${path})\`;`,
		);
		const body = fs.readFileSync(BODY_SOURCE, "utf8");
		const bodyFlagged =
			bodyCensus(
				plant(
					body,
					"await this.#backend.writeFull(path, content, mtimeMs, title, expectedSize, spend, base);",
					"await this.#backend.writeFull(path, content, mtimeMs, title, expectedSize, spend);",
				),
			).faults.length > 0;
		expect({ flagged, quiet: pinCensus(quiet).faults, bodyFlagged }).toEqual({
			flagged: {
				"a call outside the helper": true,
				"a call in the helper without its base": true,
				"an alias": true,
				"a helper whose base drops the pin's tag": true,
				"a helper without the pin": true,
				"a helper that reads any owner's pin": true,
				"a helper that releases every owner's pin": true,
			},
			quiet: [],
			bodyFlagged: true,
		});
	});

	it("the S build: every storage write call of session-manager.ts passes pinOwner", () => {
		const census = ownerCensus(fs.readFileSync(MANAGER_SOURCE, "utf8"));
		console.log("SM5 owner census", JSON.stringify(census));
		const methods = new Set(census.calls.map(call => call.method));
		expect({
			faults: census.faults,
			missing: [
				"writeLinesAtomic",
				"writeTextAtomic",
				"writeLinesSync",
				"updateSessionTitle",
				"renameNoReplace",
				"deleteSessionWithArtifacts",
				"openWriter",
			].filter(method => !methods.has(method)),
		}).toEqual({ faults: [], missing: [] });
	});

	it("controls: the owner check flags a planted write call without pinOwner, and not one in a comment", () => {
		const manager = fs.readFileSync(MANAGER_SOURCE, "utf8");
		const title = plant(
			manager,
			"await this.#storage.updateSessionTitle(sessionFile, maskTitleUpdate(update, this.storeMask()), {\n\t\t\t\t\t\tpinOwner: this,\n\t\t\t\t\t});",
			"await this.#storage.updateSessionTitle(sessionFile, maskTitleUpdate(update, this.storeMask()));",
		);
		const writer = plant(
			manager,
			"\t\t\tpinOwner: this,\n\t\t\t// Another writer changed the file",
			"\t\t\t// Another writer changed the file",
		);
		const quiet = plant(
			manager,
			"// Unit S 4.4: the appends send this manager's pin of the file, and no other manager's.",
			"// this.#storage.rename(a, b);",
		);
		expect({
			title: ownerCensus(title).faults,
			writer: ownerCensus(writer).faults.length,
			quiet: ownerCensus(quiet).faults,
		}).toEqual({
			title: [expect.stringMatching(/^line \d+: updateSessionTitle without pinOwner$/)],
			writer: 1,
			quiet: [],
		});
	});
});
