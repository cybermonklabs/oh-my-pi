/**
 * The literal renderer of the SQL session store's one-message transactions (sql-session-postgres-literal.ts), the
 * only place a value enters PostgreSQL query text. Pure rows check each form and each refusal. With
 * `OMP_TEST_SQL_POSTGRES_URL` (and, when set, `OMP_TEST_SQL_POSTGRES_ASCII_URL`, `OMP_TEST_SQL_POSTGRES_C_URL`), the
 * server reads each rendered value back byte for byte as the bound value, under several client encodings and both
 * `standard_conforming_strings` settings.
 */
import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import {
	type PgLiteralType,
	type PgLiteralValue,
	pgDoBlock,
	pgLiteral,
	renderPgTemplate,
	SqlLiteralError,
	SqlTemplateError,
	scanPgTemplate,
} from "../../src/session/sql-session-postgres-literal";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const textForm = (text: string) => `pg_catalog.convert_from(pg_catalog.decode('${b64(text)}', 'base64'), 'UTF8')`;

/** Every rendered form is ASCII with no backslash, and a quote only around ASCII the renderer wrote. */
function expectInert(form: string) {
	expect(/^[\x20-\x7e]*$/.test(form)).toBe(true);
	expect(form.includes("\\")).toBe(false);
	expect(form.includes("$")).toBe(false);
	expect(form.includes("@")).toBe(false);
}

describe("pgLiteral forms", () => {
	it("renders text as the base64 of its UTF-8 bytes, whatever it holds", () => {
		for (const text of ["", "plain", "it's", "''", "back\\slash", "\\'", "E'x'", "$1 $$ $omp_00$", "@sid", "é ✓ 😀"]) {
			const form = pgLiteral("text", text, "v");
			expect(form).toBe(textForm(text));
			expectInert(form);
		}
	});
	it("renders a lone surrogate as U+FFFD, as Bun binds it", () => {
		expect(pgLiteral("text", "a\ud800b", "v")).toBe(textForm("a\ufffdb"));
	});
	it("refuses a NUL in text, naming the marker and not the value", () => {
		const secret = "transcript text\u0000tail";
		let thrown: unknown;
		try {
			pgLiteral("text", secret, "content");
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(SqlLiteralError);
		expect((thrown as SqlLiteralError).marker).toBe("content");
		expect((thrown as Error).message.includes("transcript")).toBe(false);
	});
	it("renders integers within their type and refuses the rest", () => {
		expect(pgLiteral("int8", 0, "n")).toBe("CAST('0' AS pg_catalog.int8)");
		expect(pgLiteral("int8", -42, "n")).toBe("CAST('-42' AS pg_catalog.int8)");
		expect(pgLiteral("int8", 2n ** 63n - 1n, "n")).toBe("CAST('9223372036854775807' AS pg_catalog.int8)");
		expect(pgLiteral("int8", -(2n ** 63n), "n")).toBe("CAST('-9223372036854775808' AS pg_catalog.int8)");
		expect(() => pgLiteral("int8", 2n ** 63n, "n")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("int8", -(2n ** 63n) - 1n, "n")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("int8", 2 ** 53, "n")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("int8", 1.5, "n")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("int8", "1", "n")).toThrow(SqlLiteralError);
		expect(pgLiteral("int4", 2 ** 31 - 1, "n")).toBe("CAST('2147483647' AS pg_catalog.int4)");
		expect(() => pgLiteral("int4", 2 ** 31, "n")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("int4", -(2 ** 31) - 1, "n")).toThrow(SqlLiteralError);
	});
	it("renders float8 with -0, NaN and the infinities spelled out", () => {
		expect(pgLiteral("float8", -0, "f")).toBe("CAST('-0' AS pg_catalog.float8)");
		expect(pgLiteral("float8", 0, "f")).toBe("CAST('0' AS pg_catalog.float8)");
		expect(pgLiteral("float8", Number.NaN, "f")).toBe("CAST('NaN' AS pg_catalog.float8)");
		expect(pgLiteral("float8", Number.POSITIVE_INFINITY, "f")).toBe("CAST('Infinity' AS pg_catalog.float8)");
		expect(pgLiteral("float8", Number.NEGATIVE_INFINITY, "f")).toBe("CAST('-Infinity' AS pg_catalog.float8)");
		expect(pgLiteral("float8", 1e21, "f")).toBe("CAST('1e+21' AS pg_catalog.float8)");
		expect(() => pgLiteral("float8", 1n, "f")).toThrow(SqlLiteralError);
	});
	it("renders bool, null of each type, and text arrays", () => {
		expect(pgLiteral("bool", true, "b")).toBe("true");
		expect(pgLiteral("bool", false, "b")).toBe("false");
		expect(() => pgLiteral("bool", 1, "b")).toThrow(SqlLiteralError);
		for (const type of ["text", "int8", "int4", "float8", "bool", "text[]"] as const) {
			expect(pgLiteral(type, null, "x")).toBe(`CAST(NULL AS pg_catalog.${type})`);
		}
		expect(pgLiteral("text[]", [], "h")).toBe("CAST('{}' AS pg_catalog.text[])");
		expect(pgLiteral("text[]", ["a", "it's"], "h")).toBe(
			`CAST(ARRAY[${textForm("a")}, ${textForm("it's")}] AS pg_catalog.text[])`,
		);
		expect(() => pgLiteral("text[]", ["a", "b\u0000"], "h")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("text[]", ["a", 1 as unknown as string], "h")).toThrow(SqlLiteralError);
		expect(() => pgLiteral("text[]", "a", "h")).toThrow(SqlLiteralError);
	});
	it("has no form for bytes", () => {
		for (const type of ["text", "int8", "text[]"] as const) {
			expect(() => pgLiteral(type, new Uint8Array([1, 2]), "content")).toThrow(SqlLiteralError);
		}
	});
});

describe("renderPgTemplate", () => {
	const types = { sid: "text", n: "int8" } as const;
	it("replaces markers in code only", () => {
		const template =
			"SELECT @sid, '@sid', \"@sid\", E'\\'@sid', $$@sid$$, $q$ @sid $q$, a$1, @n -- @sid\n/* @sid /* @sid */ */ @sid";
		const out = renderPgTemplate(template, types, { sid: "x", n: 7 });
		const x = textForm("x");
		expect(out).toBe(
			`SELECT ${x}, '@sid', "@sid", E'\\'@sid', $$@sid$$, $q$ @sid $q$, a$1, CAST('7' AS pg_catalog.int8) -- @sid\n/* @sid /* @sid */ */ ${x}`,
		);
	});
	it("refuses a marker with no declared type or no value", () => {
		expect(() => renderPgTemplate("SELECT @other", types, { other: "x" })).toThrow(SqlLiteralError);
		expect(() => renderPgTemplate("SELECT @sid", types, {})).toThrow(SqlLiteralError);
		expect(() => renderPgTemplate("SELECT @toString", types, {})).toThrow(SqlLiteralError);
	});
	it("refuses templates whose parse would depend on the session or that bind", () => {
		for (const bad of [
			"SELECT 'it\\'s'",
			"SELECT U&'d\\0061t'",
			"SELECT u&\"x\"",
			"SELECT $1",
			"SELECT 'open",
			"SELECT \"open",
			"SELECT $q$ open",
			"SELECT /* open",
			"SELECT E'open",
		]) {
			expect(() => renderPgTemplate(bad, types, { sid: "x", n: 1 })).toThrow(SqlTemplateError);
		}
	});
	it("keeps doubled quotes inside constants and identifiers", () => {
		expect(scanPgTemplate("SELECT 'a''@sid', \"b\"\"@sid\"")).toEqual([
			{ code: "SELECT " },
			{ kept: "'a''@sid'" },
			{ code: ", " },
			{ kept: '"b""@sid"' },
		]);
	});
});

describe("pgDoBlock", () => {
	it("quotes a rendered body under a random tag with the store's directives", () => {
		const block = pgDoBlock("BEGIN PERFORM 1; END");
		expect(block).toMatch(/^DO \$omp_[0-9a-f]{16}\$\n#variable_conflict error\n#print_strict_params on\nBEGIN PERFORM 1; END\n\$omp_[0-9a-f]{16}\$$/);
		const tags = new Set(Array.from({ length: 50 }, () => pgDoBlock("BEGIN NULL; END").slice(3, 24)));
		expect(tags.size).toBe(50);
	});
	it("refuses a body that holds its tag, a marker or a $n, or a tag the store did not make", () => {
		expect(() => pgDoBlock("BEGIN PERFORM '$omp_0123456789abcdef$'; END", "omp_0123456789abcdef")).toThrow(
			SqlTemplateError,
		);
		expect(() => pgDoBlock("BEGIN PERFORM @sid; END")).toThrow(SqlTemplateError);
		expect(() => pgDoBlock("BEGIN PERFORM $1; END")).toThrow(SqlTemplateError);
		expect(() => pgDoBlock("BEGIN NULL; END", "x$ ; DROP")).toThrow(SqlTemplateError);
		expect(pgDoBlock("BEGIN PERFORM '@sid $1'; END")).toContain("'@sid $1'");
	});
});

const URLS = [
	["UTF8 database", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["SQL_ASCII database", process.env.OMP_TEST_SQL_POSTGRES_ASCII_URL],
	["C-collation database", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
] as const;

const SAMPLES: Array<[PgLiteralType, PgLiteralValue]> = [
	["text", ""],
	["text", "plain"],
	["text", "it's \\ back\\slash E'x' $$ $1 @sid"],
	["text", "é ✓ 😀 \u2028"],
	["int8", 0],
	["int8", -1],
	["int8", Number.MAX_SAFE_INTEGER],
	["int8", 2n ** 63n - 1n],
	["int8", -(2n ** 63n)],
	["int4", -(2 ** 31)],
	["float8", -0],
	["float8", 0.1],
	["float8", 1e-310],
	["float8", Number.MAX_VALUE],
	["bool", true],
	["bool", false],
	["text", null],
	["int8", null],
];

for (const [label, url] of URLS) {
	describe.skipIf(!url)(`rendered values read back as bound ones (${label})`, () => {
		it("gives the same bytes for every sample under each client encoding and both string modes", async () => {
			// Two connections: one reserved for the client encoding under test, one for the bound reads.
			const sql = new SQL(url ?? "", { max: 2 });
			try {
				const [{ enc }] = (await sql.unsafe("SELECT pg_catalog.getdatabaseencoding() AS enc")) as Array<{
					enc: string;
				}>;
				for (const clientEncoding of ["UTF8", "LATIN1", "SQL_ASCII", "SJIS", "GB18030"]) {
					for (const scs of ["on", "off"]) {
						const conn = await sql.reserve();
						try {
							await conn.unsafe(`SET client_encoding = '${clientEncoding}'; SET standard_conforming_strings = ${scs}`);
							for (const [type, value] of SAMPLES) {
								// Compare on the server, as the UTF-8 bytes of the value's text form, so the client encoding
								// of the answer plays no part.
								const probe = (expr: string) =>
									`SELECT pg_catalog.md5(pg_catalog.convert_to(COALESCE((${expr})::text, '<null>'), 'UTF8')) AS h`;
								const rendered = await conn
									.unsafe(probe(pgLiteral(type, value, "v")))
									.then(r => (r as Array<{ h: string }>)[0]?.h, (e: { errno?: string }) => `error ${e.errno}`);
								const castType = type === "int8" ? "bigint" : type === "int4" ? "integer" : type === "float8" ? "double precision" : type === "bool" ? "boolean" : "text";
								const boundValue = typeof value === "bigint" ? value.toString() : value;
								const bound = await sql
									.unsafe(probe(`CAST($1 AS ${castType})`), [boundValue])
									.then(r => (r as Array<{ h: string }>)[0]?.h, (e: { errno?: string }) => `error ${e.errno}`);
								expect({ enc, clientEncoding, scs, type, value: String(value), rendered }).toEqual({
									enc,
									clientEncoding,
									scs,
									type,
									value: String(value),
									rendered: bound,
								});
							}
						} finally {
							await conn.unsafe("RESET client_encoding; RESET standard_conforming_strings").catch(() => {});
							conn.release();
						}
					}
				}
			} finally {
				await sql.close();
			}
		}, 60_000);
		it("runs a DO block of rendered statements, and the server refuses a $n left in one", async () => {
			const sql = new SQL(url ?? "", { max: 1 });
			try {
				const body = `BEGIN PERFORM pg_catalog.set_config('omp_store.answer', ${renderPgTemplate("@v", { v: "text" }, { v: "it's ✓" })}, true); END`;
				const r = await sql.unsafe(
					`BEGIN; ${pgDoBlock(body)}; SELECT pg_catalog.current_setting('omp_store.answer', true) AS a; COMMIT`,
				);
				expect((r as unknown as Array<Array<{ a: string }>>)[2]?.[0]?.a).toBe("it's ✓");
				// Control: what the renderer prevents. A $n inside a DO body is an error on the server.
				const raw = await sql.unsafe("DO $x$ BEGIN PERFORM $1; END $x$").then(
					() => "ran",
					(e: { errno?: string }) => e.errno,
				);
				expect(raw).toBe("42P02");
			} finally {
				await sql.close();
			}
		});
	});
}
