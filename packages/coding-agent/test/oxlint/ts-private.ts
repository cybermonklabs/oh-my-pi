/**
 * A fixture's classes with their `#name` members written as TypeScript's `private name`, line for line, so a rule
 * test can lint the same tree under both spellings and compare. The omp rules key a private member `#name` whichever
 * way the class writes it (scripts/oxlint/lib/class-members.mjs `elementKey`, `memberName`).
 */

const MODIFIERS = String.raw`(?:static\s+)?(?:readonly\s+)?(?:async\s+)?(?:get\s+|set\s+)?`;

/**
 * `text` with each `#name` member a class declares written `private name`: its declaration, and each `this.#name`
 * read. A name read off another object (`other.#name`), which TypeScript's spelling would leave unmarked, and a name
 * the file also declares or reads plain, stay `#name`. Throws when a rewritten name is still written `#name` (a form
 * this rewrite does not know, such as `#name in other`), so the copy never holds a private name nothing declares.
 */
export function asTsPrivate(text: string): { text: string; names: string[] } {
	const declared = new Set(
		[...text.matchAll(new RegExp(String.raw`^[ \t]*${MODIFIERS}#(\w+)`, "gm"))].map(match => match[1]),
	);
	const names = [...declared].filter(
		name =>
			!new RegExp(String.raw`(?<!\bthis\??)\.#${name}\b`).test(text) &&
			!new RegExp(String.raw`^[ \t]*${MODIFIERS}${name}\b|\bthis\??\.${name}\b`, "m").test(text),
	);
	let out = text;
	for (const name of names) {
		out = out
			.replace(new RegExp(String.raw`^([ \t]*)(${MODIFIERS})#${name}\b`, "gm"), `$1private $2${name}`)
			.replace(new RegExp(String.raw`\bthis(\??)\.#${name}\b`, "g"), `this$1.${name}`);
		if (new RegExp(String.raw`#${name}\b`).test(out.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))) {
			throw new Error(`asTsPrivate: #${name} is still written in a form it does not rewrite`);
		}
	}
	return { text: out, names };
}
