import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { collect, scanSources, sourceRoots } from "./census.mjs";
import { compare, parseRegistry, readRegistry } from "./registry.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const file = "packages/tui/src/lint-probe.ts";
const rpc = "packages/coding-agent/src/modes/rpc/rpc-client.ts";
const reader = `${rpc} :: RpcClient.start :: lines`;
const runner = "packages/coding-agent/src/extensibility/extensions/runner.ts";
const stdin = "packages/tui/src/stdin-buffer.ts";
const source = (text: string) => scanSources(new Map([[file, text]])).sites;
const baseOf = (name: string) => `${file} :: publish :: ${name}`;

const direct = `type Callback = (n: number) => void;
const subscriptions = new Set<Callback>();
function publish(n: number) { for (const cb of subscriptions) cb(n); }`;
const indirect = `const registry = new Set<(n: number) => void>();
function adapter(operation: (n: number) => void, n: number) { operation(n); }
function publish(n: number) {
  const snapshot = Array.from(registry);
  const alias = [...snapshot];
  for (const entry of alias) adapter(entry, n);
  alias.forEach(entry => adapter(entry, n));
  return Promise.allSettled(alias.map(entry => Promise.resolve(adapter(entry, n))));
}`;
const indexed = `async function publish(list: (() => Promise<void>)[]) {
  for (let i = 0; i < list.length; i++) await list[i]();
}`;
const emitter = `import { EventEmitter } from "node:events";
class StdinBuffer extends EventEmitter {
  publish(text: string) { this.emit("data", text); }
}`;
const helper = `import { notifyObservers as notify } from "@oh-my-pi/pi-utils/listener-failures";
const subscriptions = new Set<(n: number) => unknown>();
function publish(n: number) { notify(subscriptions, cb => cb(n), "failed"); }`;
const excluded = `function publish(entries: { label: () => string }[]) {
  for (const entry of entries) output.push(entry.label());
}`;

let inventory: Awaited<ReturnType<typeof collect>>;
let registry: ReturnType<typeof readRegistry>;
beforeAll(async () => {
	inventory = await collect(root);
	registry = readRegistry();
}, 60_000);

function reviewed(site: ReturnType<typeof source>[number], policy = {}) {
	return {
		kind: "fan-out",
		file: site.file,
		line: site.line,
		shape: site.shape,
		class: "observer",
		policy: "Report failure to the caller's diagnostic sink.",
		commit: 0,
		fingerprint: site.fingerprint,
		...policy,
	};
}

for (const [name, text, ids] of [
	["direct Set fan-out", direct, [baseOf("subscriptions")]],
	[
		"copied alias, local wrapper, forEach and promise join",
		indirect,
		[baseOf("alias"), `${baseOf("alias")} #2`, `${baseOf("alias")} #3`],
	],
	["indexed serial invocation", indexed, [baseOf("i < list.length")]],
	["native stdin emission", emitter, [`${file} :: StdinBuffer.publish :: EventEmitter "data"`]],
	["shared observer helper", helper, [baseOf("subscriptions")]],
] as const) {
	test(`diagnoses an unreviewed ${name} by ID`, () => {
		const sites = source(text);
		expect(sites.map(site => site.id)).toEqual([...ids]);
		expect(compare(sites, new Map())).toEqual(
			sites.map(site => `${file}:${site.line}: unreviewed candidate: ${site.id}`),
		);
		const rows = new Map(sites.map(site => [site.id, reviewed(site, site.helper ? { helper: site.helper } : {})]));
		expect(compare(sites, rows)).toEqual([]);
	});
}

test("accepts the complete registered inventory", () => {
	expect(inventory.stats.files).toBeGreaterThan(1);
	expect(compare(inventory.sites, registry)).toEqual([]);
});

test("reports the real RPC reader site when its exclusion is removed", () => {
	const withoutReader = new Map(registry);
	expect(withoutReader.get(reader)?.kind).toBe("excluded");
	withoutReader.delete(reader);
	expect(compare(inventory.sites, withoutReader)).toEqual([
		expect.stringMatching(new RegExp(`^${rpc}:\\d+: unreviewed candidate: ${reader.replace(".", "\\.")}$`)),
	]);
});

test("rejects a fabricated stale disposition", () => {
	const id = `${file} :: deleted :: subscribers`;
	const site = source(direct)[0];
	const stale = new Map(registry).set(id, reviewed({ ...site, line: 20 }));
	expect(compare(inventory.sites, stale)).toEqual([`${file}:20: stale disposition: ${id}`]);
});

test("accepts the reviewed collection-reading false positive and leaves plain iteration quiet", () => {
	const [site] = source(excluded);
	const rows = new Map([
		[
			baseOf("entries"),
			{
				kind: "excluded",
				file,
				line: 2,
				reason: "Reads a label for each record.",
				fingerprint: site.fingerprint,
			},
		],
	]);
	expect(compare(source(excluded), rows)).toEqual([]);
	expect(source("for (const entry of [1, 2]) { total += entry; }")).toEqual([]);
});

test("an adjacent callback cannot inherit a collection-reading exclusion", () => {
	const [site] = source(excluded);
	const rows = new Map([
		[
			site.id,
			{ kind: "excluded", file, line: 2, reason: "Reads a label for each record.", fingerprint: site.fingerprint },
		],
	]);
	const changed = excluded.replace("output.push(entry.label());", "{ output.push(entry.label()); entry(); }");
	expect(compare(source(changed), rows)).toEqual([`${file}:2: changed invocation fingerprint: ${baseOf("entries")}`]);
});

test("formatting and line shifts preserve a disposition but changing the payload does not", () => {
	const original = `function publish() { for (const cb of state.listeners) cb("a b"); }`;
	const [site] = source(original);
	const rows = new Map([[site.id, reviewed(site)]]);
	expect(
		compare(
			source(`\n// comment\n${original.replace("state.listeners", "state . listeners").replace("cb(", "cb ( ")}`),
			rows,
		),
	).toEqual([]);
	expect(compare(source(original.replace("a b", "a  b")), rows)).toEqual([
		`${file}:1: changed invocation fingerprint: ${site.id}`,
	]);
});

test("changing a literal in the collection alias invalidates the row", () => {
	const text = `function publish() { const listeners = registry.get("a b"); for (const cb of listeners) cb(); }`;
	const [site] = source(text);
	const rows = new Map([[site.id, reviewed(site)]]);
	expect(compare(source(text.replace("a b", "a  b")), rows)).toEqual([
		`${file}:1: changed invocation fingerprint: ${site.id}`,
	]);
});

test("indistinguishable neighboring loops fail before assigning an occurrence", () => {
	expect(() => source(direct.replace("cb(n);", "cb(n); for (const cb of subscriptions) cb(n);"))).toThrow(
		`ambiguous candidates: ${baseOf("subscriptions")}`,
	);
});

test("a reviewed helper must match the call and the disposition's failure policy", () => {
	const [site] = source(helper);
	const rows = (policy: object) => new Map([[site.id, reviewed(site, policy)]]);
	expect(compare([site], rows({ helper: "notifyObservers" }))).toEqual([]);
	expect(compare([site], rows({})).join("\n")).toContain("helper association");
	expect(compare([site], rows({ helper: "notifyObservers", shape: "serial await" })).join("\n")).toContain(
		"incorrect helper dispatch shape",
	);
	expect(compare([site], rows({ helper: "notifyObservers", class: "rethrow" })).join("\n")).toContain(
		"incompatible with rethrow",
	);
	const quiet = source(helper.replace('"failed"', "null"))[0];
	expect(compare([quiet], new Map([[quiet.id, reviewed(quiet, { helper: "notifyObservers" })]])).join("\n")).toContain(
		"quiet helper",
	);
});

test("the private stdin adapter retains the original event row ID", () => {
	const [site] = source(emitter);
	const [wrapped] = source(emitter.replace('this.emit("data", text)', 'this.#notifyInputObservers("data", text)'));
	expect(wrapped.id).toBe(site.id);
	expect(wrapped.fingerprint).not.toBe(site.fingerprint);
	expect(compare([wrapped], new Map([[site.id, reviewed(site, { class: "transport" })]])).join("\n")).toContain(
		"changed invocation fingerprint",
	);
	expect(
		compare(
			[wrapped],
			new Map([[wrapped.id, reviewed(wrapped, { class: "transport", helper: "#notifyInputObservers" })]]),
		),
	).toEqual([]);
});

test("rejects duplicate disposition IDs before they can overwrite a reviewed row", () => {
	const [site] = source(direct);
	const entry = [site.id, reviewed(site)];
	expect(() => parseRegistry(JSON.stringify([entry, entry]))).toThrow(`duplicate disposition: ${site.id}`);
});

test("rejects an invalid disposition enum", () => {
	const [site] = source(direct);
	expect(() => parseRegistry(JSON.stringify([[site.id, reviewed(site, { class: "unknown" })]]))).toThrow(
		"invalid fan-out class",
	);
});

test("discovers an added file under the production roots", async () => {
	const fixture = mkdtempSync(join(tmpdir(), "listener-census-"));
	try {
		for (const dir of sourceRoots) mkdirSync(join(fixture, dir), { recursive: true });
		writeFileSync(join(fixture, sourceRoots[0], "index.ts"), "export {};\n");
		writeFileSync(join(fixture, file), direct);
		const { sites } = await collect(fixture);
		expect(compare(sites, new Map())).toEqual([`${file}:3: unreviewed candidate: ${baseOf("subscriptions")}`]);
	} finally {
		rmSync(fixture, { recursive: true });
	}
}, 15_000);

test("fails when a production source root is missing or empty", async () => {
	const fixture = mkdtempSync(join(tmpdir(), "listener-census-"));
	try {
		for (const dir of sourceRoots) mkdirSync(join(fixture, dir), { recursive: true });
		await expect(collect(fixture)).rejects.toThrow(`no TypeScript sources in ${sourceRoots[0]}`);
		rmSync(join(fixture, sourceRoots[0]), { recursive: true });
		await expect(collect(fixture)).rejects.toThrow(`source root unavailable: ${sourceRoots[0]}`);
	} finally {
		rmSync(fixture, { recursive: true });
	}
});

test("rejects a syntax error and an inventory with zero candidates", () => {
	expect(() => source("function publish( { ")).toThrow(`could not parse ${file}`);
	expect(compare([], new Map())).toEqual(["no listener fan-out candidates found"]);
});

for (const [name, id] of Object.entries({
	redraw: "packages/tui/src/chat/transcript-presentation.ts :: TranscriptPresentationState.#report :: redrawListeners",
	"aliased link": `${runner} :: ExtensionRunner.emitLinkActivate :: handlers`,
	"shutdown join": `${runner} :: ExtensionRunner.#emitTo :: handlers`,
	"registration join": `${runner} :: ExtensionRunner.#flushToolRegistrations :: pending`,
	"stdin data": `${stdin} :: StdinBuffer.#emitDataSequence :: EventEmitter "data"`,
	...Object.fromEntries(
		[
			"extensionUi",
			"subagentLifecycle",
			"subagentProgress",
			"subagentEvent",
			"live",
			"dictation",
			"sessionSettled",
			"promptResult",
			"availableCommandsUpdate",
			"btwDelta",
			"btwRecord",
			"sessionEvent",
			"event",
		].map(name => [`RPC ${name}`, `${rpc} :: RpcClient.#handleLine :: this.#${name}Listeners`]),
	),
})) {
	test(`reports an omitted ${name} disposition`, () => {
		const rows = new Map(registry);
		expect(rows.get(id)?.kind).toBe("fan-out");
		rows.delete(id);
		expect(compare(inventory.sites, rows).map(problem => problem.split(": unreviewed candidate: ")[1])).toEqual([id]);
	});
}
