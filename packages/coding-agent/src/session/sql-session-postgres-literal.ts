/**
 * The only place where the SQL session store writes a value into PostgreSQL query text: the literal renderer
 * of the one-message transactions (a transaction sent as one simple-query message, which cannot bind values).
 *
 * It is an injection boundary, so it accepts only what it can prove safe:
 *
 * - A statement declares the type of each value it takes ({@link PgLiteralType}). A marker with no declared type,
 *   or a value of another JavaScript type than the declared one, throws {@link SqlLiteralError}. The error names
 *   the marker and the reason, never the value.
 * - Every form it writes is ASCII with no quote from the value and no backslash, so it reads the same under every
 *   `client_encoding`, `standard_conforming_strings` and `backslash_quote`. Text goes as the base64 of its UTF-8
 *   bytes, decoded and converted on the server. A NUL in text, which PostgreSQL text cannot hold, throws: the value
 *   is never cut short.
 * - Integers outside the declared type's range throw (a bound bigint past int64 would be sent as `numeric`).
 * - It has no form for bytea, so transcript content and blob bytes cannot be rendered: they are staged with bound
 *   statements instead.
 * - Markers (`@name`) are replaced only in code. A scanner of PostgreSQL's token rules skips string constants,
 *   quoted identifiers, dollar quotes and comments. A template with a backslash inside an ordinary string constant,
 *   or with a Unicode-escape string (`U&'...'`), is refused, so `standard_conforming_strings` cannot change how a
 *   template parses.
 *
 * A PL/pgSQL `DO` block is built from statements already rendered ({@link pgDoBlock}): no marker and no `$n` reaches
 * its body, and its dollar-quote tag is random and checked against the body.
 *
 * This module imports nothing from the store.
 */

/** The PostgreSQL type a statement declares for a value it renders. */
export type PgLiteralType = "text" | "int8" | "int4" | "float8" | "bool" | "text[]";

/** A value the renderer may be handed (the store's statement values). */
export type PgLiteralValue = string | number | bigint | boolean | Uint8Array | readonly string[] | null;

/** A value or a template the renderer refuses. Never carries the value. */
export class SqlLiteralError extends Error {
	constructor(
		readonly marker: string,
		readonly reason: string,
	) {
		super(`SqlSessionStorage: cannot render @${marker} into query text: ${reason}`);
		this.name = "SqlLiteralError";
	}
}

/** A statement template the renderer refuses. */
export class SqlTemplateError extends Error {
	constructor(readonly reason: string) {
		super(`SqlSessionStorage: a statement template the literal renderer refuses: ${reason}`);
		this.name = "SqlTemplateError";
	}
}

const INT8_MIN = -(2n ** 63n);
const INT8_MAX = 2n ** 63n - 1n;
const INT4_MIN = -(2 ** 31);
const INT4_MAX = 2 ** 31 - 1;

/** Text as the base64 of its UTF-8 bytes, decoded and converted on the server. */
function textForm(marker: string, value: string): string {
	if (value.includes("\u0000")) throw new SqlLiteralError(marker, "text holds a NUL character");
	// A lone surrogate becomes U+FFFD (EF BF BD), as Bun's bound text does.
	const base64 = Buffer.from(value, "utf8").toString("base64");
	return `pg_catalog.convert_from(pg_catalog.decode('${base64}', 'base64'), 'UTF8')`;
}

function integerForm(marker: string, value: PgLiteralValue, min: bigint, max: bigint, type: string): string {
	let n: bigint;
	if (typeof value === "bigint") n = value;
	else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
	else throw new SqlLiteralError(marker, `${type} needs a safe integer or a bigint`);
	if (n < min || n > max) throw new SqlLiteralError(marker, `outside the range of ${type}`);
	return `CAST('${n.toString()}' AS pg_catalog.${type})`;
}

function floatForm(value: number): string {
	let text: string;
	if (Number.isNaN(value)) text = "NaN";
	else if (value === Number.POSITIVE_INFINITY) text = "Infinity";
	else if (value === Number.NEGATIVE_INFINITY) text = "-Infinity";
	else if (Object.is(value, -0)) text = "-0";
	else text = String(value);
	return `CAST('${text}' AS pg_catalog.float8)`;
}

/** One value as a literal of its declared type. `marker` names it in errors. */
export function pgLiteral(type: PgLiteralType, value: PgLiteralValue, marker: string): string {
	if (value === null) return `CAST(NULL AS pg_catalog.${type})`;
	if (value instanceof Uint8Array) throw new SqlLiteralError(marker, "bytes are never rendered; stage them bound");
	switch (type) {
		case "text":
			if (typeof value !== "string") throw new SqlLiteralError(marker, "text needs a string");
			return textForm(marker, value);
		case "int8":
			return integerForm(marker, value, INT8_MIN, INT8_MAX, "int8");
		case "int4":
			return integerForm(marker, value, BigInt(INT4_MIN), BigInt(INT4_MAX), "int4");
		case "float8":
			if (typeof value !== "number") throw new SqlLiteralError(marker, "float8 needs a number");
			return floatForm(value);
		case "bool":
			if (typeof value !== "boolean") throw new SqlLiteralError(marker, "bool needs a boolean");
			return value ? "true" : "false";
		case "text[]": {
			if (!Array.isArray(value)) throw new SqlLiteralError(marker, "text[] needs an array of strings");
			const items = value as readonly unknown[];
			if (items.length === 0) return "CAST('{}' AS pg_catalog.text[])";
			const forms = items.map(item => {
				if (typeof item !== "string") throw new SqlLiteralError(marker, "text[] needs an array of strings");
				return textForm(marker, item);
			});
			return `CAST(ARRAY[${forms.join(", ")}] AS pg_catalog.text[])`;
		}
	}
	throw new SqlLiteralError(marker, `no form for the type ${String(type)}`);
}

const IDENT_START = /[A-Za-z_\u0080-\uffff]/;
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
const MARKER = /^@(\w+)/;
const DOLLAR_TAG = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

/** A piece of a template: code, where markers count, or a token the scanner keeps as it is. */
type Piece = { code: string } | { kept: string };

/**
 * Split `template` into code and the tokens PostgreSQL reads as one constant, identifier or comment: ordinary and
 * escape string constants, quoted identifiers, dollar quotes, line comments and nested block comments. Refuses an
 */
export function scanPgTemplate(template: string): Piece[] {
	const pieces: Piece[] = [];
	let code = "";
	let i = 0;
	const keep = (end: number) => {
		if (code) pieces.push({ code });
		code = "";
		pieces.push({ kept: template.slice(i, end) });
		i = end;
	};
	const prevIsIdent = () => i > 0 && IDENT_CHAR.test(template[i - 1]!);
	while (i < template.length) {
		const c = template[i]!;
		const next = template[i + 1];
		if (c === "-" && next === "-") {
			const end = template.indexOf("\n", i);
			keep(end === -1 ? template.length : end + 1);
			continue;
		}
		if (c === "/" && next === "*") {
			let depth = 0;
			let j = i;
			for (; j < template.length; j++) {
				if (template[j] === "/" && template[j + 1] === "*") {
					depth++;
					j++;
				} else if (template[j] === "*" && template[j + 1] === "/") {
					depth--;
					j++;
					if (depth === 0) break;
				}
			}
			if (depth !== 0) throw new SqlTemplateError("an unclosed block comment");
			keep(j + 1);
			continue;
		}
		if ((c === "U" || c === "u") && next === "&" && !prevIsIdent()) {
			throw new SqlTemplateError("a Unicode-escape string or identifier (U&)");
		}
		if ((c === "E" || c === "e") && next === "'" && !prevIsIdent()) {
			// Escape string: a backslash escapes the next character; '' is a quote.
			let j = i + 2;
			for (; j < template.length; j++) {
				if (template[j] === "\\") j++;
				else if (template[j] === "'") {
					if (template[j + 1] === "'") j++;
					else break;
				}
			}
			if (j >= template.length) throw new SqlTemplateError("an unclosed escape string");
			keep(j + 1);
			continue;
		}
		if (c === "'") {
			let j = i + 1;
			for (; j < template.length; j++) {
				if (template[j] === "\\") throw new SqlTemplateError("a backslash inside an ordinary string constant");
				if (template[j] === "'") {
					if (template[j + 1] === "'") j++;
					else break;
				}
			}
			if (j >= template.length) throw new SqlTemplateError("an unclosed string constant");
			keep(j + 1);
			continue;
		}
		if (c === '"') {
			let j = i + 1;
			for (; j < template.length; j++) {
				if (template[j] === '"') {
					if (template[j + 1] === '"') j++;
					else break;
				}
			}
			if (j >= template.length) throw new SqlTemplateError("an unclosed quoted identifier");
			keep(j + 1);
			continue;
		}
		if (c === "$" && !prevIsIdent()) {
			const tag = DOLLAR_TAG.exec(template.slice(i));
			if (tag) {
				const close = template.indexOf(tag[0], i + tag[0].length);
				if (close === -1) throw new SqlTemplateError("an unclosed dollar quote");
				keep(close + tag[0].length);
				continue;
			}
		}
		code += c;
		i++;
	}
	if (code) pieces.push({ code });
	return pieces;
}

/**
 * Render `template`: each `@name` marker in code becomes the literal of `values[name]` as `types[name]` declares it.
 * Throws {@link SqlLiteralError} for a marker with no declared type or no value, and {@link SqlTemplateError} for a
 * template the scanner refuses, or one that still holds a `$n` parameter in code.
 */
export function renderPgTemplate(
	template: string,
	types: Readonly<Record<string, PgLiteralType>>,
	values: Readonly<Record<string, PgLiteralValue>>,
): string {
	let text = "";
	for (const piece of scanPgTemplate(template)) {
		if ("kept" in piece) {
			text += piece.kept;
			continue;
		}
		const code = piece.code;
		for (let i = 0; i < code.length; ) {
			const c = code[i]!;
			if (c === "$" && /[0-9]/.test(code[i + 1] ?? "") && !(i > 0 && IDENT_CHAR.test(code[i - 1]!))) {
				throw new SqlTemplateError("a $n parameter; declare a marker (@name) instead");
			}
			const marker = c === "@" ? MARKER.exec(code.slice(i)) : null;
			if (!marker) {
				text += c;
				i++;
				continue;
			}
			const name = marker[1]!;
			const type = Object.hasOwn(types, name) ? types[name] : undefined;
			if (type === undefined) throw new SqlLiteralError(name, "the statement declares no type for it");
			if (!Object.hasOwn(values, name) || values[name] === undefined) {
				throw new SqlLiteralError(name, "no value given");
			}
			text += pgLiteral(type, values[name]!, name);
			i += marker[0].length;
		}
	}
	return text;
}

function randomTag(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return `omp_${Buffer.from(bytes).toString("hex")}`;
}

/**
 * A PL/pgSQL `DO` block of `body` (already rendered: it must hold no marker and no `$n`), with the directives every
 * block of the store carries: `#variable_conflict error` and `#print_strict_params on`, so the login's settings of
 * those (which a plain role cannot set back) do not change the block. Its dollar-quote tag is random; a body that
 * holds it is refused.
 */
export function pgDoBlock(body: string, tag: string = randomTag()): string {
	if (!/^omp_[0-9a-f]{16}$/.test(tag)) throw new SqlTemplateError("a DO block tag the store did not make");
	const quote = `$${tag}$`;
	if (body.includes(quote)) throw new SqlTemplateError("a DO block body holds its own tag");
	for (const piece of scanPgTemplate(body)) {
		if ("code" in piece && /(^|[^A-Za-z0-9_$])(@\w|\$[0-9])/.test(piece.code)) {
			throw new SqlTemplateError("a DO block body with a marker or a $n parameter left");
		}
	}
	return `DO ${quote}\n#variable_conflict error\n#print_strict_params on\n${body}\n${quote}`;
}
