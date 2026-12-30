import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeId, sourceRoots } from "./census.mjs";

const classes = new Set([
	"rethrow",
	"observer",
	"quiet-observer",
	"transport",
	"detached",
	"decision",
	"selection",
	"transform",
	"ordered-report",
	"completion",
	"join",
	"delegate",
]);
const shapes = new Set([
	"sync loop",
	"serial await",
	"promise join",
	"delegated",
	"forEach",
	"map",
	"flatMap",
	"reduce",
	"reduceRight",
	"some",
	"every",
	"find",
	"findLast",
	"filter",
]);
const helpers = new Set(["notifyObservers", "#notifyInputObservers"]);

export function readRegistry(file = new URL("./dispositions.json", import.meta.url)) {
	return parseRegistry(readFileSync(file, "utf8"));
}

export function parseRegistry(text) {
	const entries = JSON.parse(text);
	assert(Array.isArray(entries), "the disposition registry must be an array of [id, disposition] entries");
	const registry = new Map();
	const normalized = new Set();
	for (const entry of entries) {
		assert(
			Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && entry[0].trim(),
			"invalid disposition entry",
		);
		const [id, row] = entry;
		const key = normalizeId(id);
		assert(!normalized.has(key), `duplicate disposition: ${id}`);
		assert(row && typeof row === "object", `invalid disposition: ${id}`);
		assert(
			typeof row.file === "string" &&
				sourceRoots.some(root => row.file.startsWith(`${root}/`)) &&
				id.startsWith(`${row.file} :: `) &&
				Number.isInteger(row.line) &&
				row.line > 0,
			`invalid source provenance: ${id}`,
		);
		assert(
			typeof row.fingerprint === "string" && /^[a-f0-9]{64}$/.test(row.fingerprint),
			`invalid invocation fingerprint: ${id}`,
		);
		const location = `${row.file}:${row.line}: ${id}`;
		if (row.kind === "excluded") {
			assert(typeof row.reason === "string" && row.reason.trim(), `missing exclusion reason: ${location}`);
			assert(row.helper === undefined, `an exclusion cannot name a helper: ${location}`);
		} else {
			assert(row.kind === "fan-out", `invalid disposition kind: ${location}`);
			assert(classes.has(row.class), `invalid fan-out class: ${location}`);
			assert(shapes.has(row.shape), `invalid dispatch shape: ${location}`);
			assert(typeof row.policy === "string" && row.policy.trim(), `missing policy: ${location}`);
			assert(Number.isInteger(row.commit) && row.commit >= 0, `missing implementation commit: ${location}`);
			assert(row.helper === undefined || helpers.has(row.helper), `unknown helper: ${location}`);
		}
		normalized.add(key);
		registry.set(id, row);
	}
	return registry;
}

export function compare(sites, registry) {
	if (sites.length === 0) return ["no listener fan-out candidates found"];
	const remaining = new Map([...registry].map(([id, row]) => [normalizeId(id), [id, row]]));
	const problems = [];
	for (const site of sites) {
		const key = normalizeId(site.id);
		const row = remaining.get(key)?.[1];
		remaining.delete(key);
		let problem;
		if (!row) problem = "unreviewed candidate";
		else if (row.fingerprint !== site.fingerprint) problem = "changed invocation fingerprint";
		else if (row.helper !== site.helper || (site.helper && row.kind !== "fan-out"))
			problem = "incorrect helper association";
		else if (site.helper && row.shape !== site.shape) problem = "incorrect helper dispatch shape";
		else if (site.helper && row.class === "rethrow") problem = `${site.helper} is incompatible with rethrow`;
		else if (site.helper === "notifyObservers" && site.quiet !== (row.class === "quiet-observer")) {
			problem = site.quiet
				? "quiet helper used for a reporting disposition"
				: "quiet disposition uses a reporting helper";
		}
		if (problem) problems.push(`${site.file}:${site.line}: ${problem}: ${site.id}`);
	}
	for (const [id, row] of remaining.values()) problems.push(`${row.file}:${row.line}: stale disposition: ${id}`);
	return problems;
}
