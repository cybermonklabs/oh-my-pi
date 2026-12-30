import { expect, it } from "bun:test";
import { ptree, TempDir } from "@oh-my-pi/pi-utils";

const compatPath = import.meta.resolve("../../src/extensibility/plugins/legacy-pi-compat.ts");

/**
 * Babel's tokenizer fills a location buffer of 8 bytes per source character. No location buffer of this size may
 * outlive the rewrite: for a multi-megabyte bundled extension it would hold tens of MiB until the process exits. The
 * child process runs one rewrite and nothing else, so the only Uint32Array as large as its input is one the rewrite
 * left behind; a second snapshot, taken while the child holds an array the size of Babel's buffer, must count exactly
 * one more, which shows that the snapshot counts a typed array's backing store in its size.
 */
const PROBE = `import { __rewriteLegacyExtensionSourceForTests } from ${JSON.stringify(compatPath)};

// Several full collections, each from a fresh macrotask turn (a zero-length sleep, not a wait for time), so pending
// microtasks and the previous turn's bindings can be collected.
async function collectGarbage() {
	for (let round = 0; round < 4; round++) {
		await Bun.sleep(0);
		Bun.gc(true);
	}
}

// The nonce keeps the parse cache from answering in place of Babel.
const source = [
	'import value from "./dependency.js";',
	"// " + crypto.randomUUID(),
	"export const padding = " + JSON.stringify("x".repeat(3 * 1024 * 1024)) + ";",
	"",
].join("\\n");

function largeUint32ArraySizes() {
	const snapshot = JSON.parse(Bun.generateHeapSnapshot("v8"));
	const fields = snapshot.snapshot.meta.node_fields;
	const name = fields.indexOf("name");
	const selfSize = fields.indexOf("self_size");
	const sizes = [];
	for (let at = 0; at < snapshot.nodes.length; at += fields.length) {
		const size = snapshot.nodes[at + selfSize];
		if (snapshot.strings[snapshot.nodes[at + name]] === "Uint32Array" && size >= source.length) sizes.push(size);
	}
	return sizes;
}

async function rewriteMatches() {
	const rewritten = await __rewriteLegacyExtensionSourceForTests(source, "/tmp/extension.ts", "7");
	return rewritten === source.replace('"./dependency.js"', '"./dependency.js?mtime=7"');
}

const rewritten = await rewriteMatches();
await collectGarbage();
const retained = largeUint32ArraySizes();
const control = new Uint32Array((source.length + 1) * 2);
const controlSeen = largeUint32ArraySizes().length;
process.stdout.write(JSON.stringify({ inputLength: source.length, rewritten, retained, controlSeen, controlLength: control.length }));
`;

interface ProbeResult {
	inputLength: number;
	rewritten: boolean;
	retained: number[];
	controlSeen: number;
}

it("keeps no Babel location buffer after rewriting a multi-megabyte legacy extension", async () => {
	using dir = TempDir.createSync("@omp-legacy-parse-buffer-");
	const result = await ptree.exec([process.execPath, "-e", PROBE], {
		env: { ...Bun.env, PI_TEST_RUNTIME: "1", XDG_CACHE_HOME: dir.path(), PI_CODING_AGENT_DIR: dir.join("agent") },
		timeout: 60_000,
		allowNonZero: true,
	});
	expect(result.exitCode, result.stderr).toBe(0);
	const observed = JSON.parse(result.stdout) as ProbeResult;
	expect(observed.inputLength).toBeGreaterThanOrEqual(3 * 1024 * 1024);
	expect(observed.rewritten).toBe(true);
	expect(observed.controlSeen).toBe(observed.retained.length + 1);
	expect(observed.retained).toEqual([]);
}, 90_000);
