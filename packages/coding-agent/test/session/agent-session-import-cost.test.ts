/**
 * Importing `agent-session.ts` costs native memory in proportion to the private names `AgentSession` declares.
 * JavaScriptCore gives every function defined in a class body its own copy of the class's private-name table (the
 * parent private-name environment its lazy compilation reads). A WTF hash table keeps up to 767 names in 1024 slots
 * and takes 2048 slots at 768, so each copy grows from 16 KB to 32 KB. `AgentSession` has about 900 methods: at 780
 * private names its import took 15 MB more native memory than at 748, with the JS heap unchanged, and each nested
 * function it compiles later takes a copy of the larger table too.
 *
 * The control measures that step in the running Bun with two generated classes, one name apart. The row counts the
 * private names `AgentSession` declares and keeps them under the step.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** The private-name count at which the table doubles. */
const TABLE_STEP = 768;
/** Methods in each generated class: each holds one copy of the table. */
const METHODS = 800;
const PROBE = `
import { readFileSync } from "node:fs";
const rssAnon = () => Number(/RssAnon:\\s+(\\d+)/.exec(readFileSync("/proc/self/status", "utf8"))[1]) * 1024;
for (let i = 0; i < 3; i++) Bun.gc(true);
const before = rssAnon();
await import(process.argv[2]);
for (let i = 0; i < 4; i++) Bun.gc(true);
console.log(rssAnon() - before);
`;

/**
 * RssAnon growth, after collection, of a fresh process that imports a class of `METHODS` methods, `privateNames` of
 * them private.
 */
function importGrowth(dir: string, privateNames: number): number {
	const members: string[] = [];
	for (let i = 0; i < METHODS; i++) members.push(`\t${i < privateNames ? "#" : ""}m${i}(a) { return a + ${i}; }`);
	const file = path.join(dir, `class-${privateNames}.js`);
	fs.writeFileSync(file, `export class Generated {\n${members.join("\n")}\n\tread() { return this.#m0(1); }\n}\n`);
	const probe = path.join(dir, "probe.mjs");
	fs.writeFileSync(probe, PROBE);
	const child = Bun.spawnSync({ cmd: [process.execPath, probe, file], stdout: "pipe", stderr: "pipe" });
	const out = child.stdout.toString().trim();
	if (child.exitCode !== 0 || !/^\d+$/.test(out)) {
		throw new Error(`probe failed (exit ${child.exitCode}): ${out} ${child.stderr.toString().slice(0, 400)}`);
	}
	return Number(out);
}

const MEMBER = /^\t(?:(?:static|async|get|set|readonly|declare|override|accessor)\s+)*\*?\s*#([A-Za-z_$][\w$]*)/;

/** The private names a class declares: its members at one tab of indentation whose name starts with `#`. */
function declaredPrivateNames(source: string, className: string): Set<string> {
	const lines = source.split("\n");
	const start = lines.findIndex(line => line.startsWith(`export class ${className} `));
	if (start < 0) throw new Error(`no class ${className}`);
	const names = new Set<string>();
	for (let i = start + 1; i < lines.length && !lines[i]!.startsWith("}"); i++) {
		const name = MEMBER.exec(lines[i]!)?.[1];
		if (name) names.add(name);
	}
	return names;
}

describe("agent-session.ts import cost", () => {
	test.skipIf(!fs.existsSync("/proc/self/status"))(
		"control: the functions of a class body take more memory once its private names reach the table step",
		() => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "private-names-"));
			try {
				const below = importGrowth(dir, TABLE_STEP - 1);
				const at = importGrowth(dir, TABLE_STEP);
				console.log(`PRIVATE-NAME-STEP ${TABLE_STEP - 1} names: +${below} B; ${TABLE_STEP} names: +${at} B`);
				// About 16 KB more for each method; half of that is the bound.
				expect(at - below).toBeGreaterThan(METHODS * 8 * 1024);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test("AgentSession declares fewer private names than the table step", () => {
		const source = fs.readFileSync(path.join(import.meta.dir, "../../src/session/agent-session.ts"), "utf8");
		const names = declaredPrivateNames(source, "AgentSession");
		console.log(`AGENT-SESSION-PRIVATE-NAMES ${names.size}`);
		// A scan that found no member has not passed.
		expect(names.size).toBeGreaterThan(100);
		expect(names.size).toBeLessThan(TABLE_STEP);
	});
});
