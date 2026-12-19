/**
 * Parse-cache probe for `legacy-pi-native-kind.test.ts`: loads extension entries with the public
 * loader in a fresh process, whose environment points the persistent parse cache at a test-owned
 * directory, and reports what the parser read.
 *
 * `parse-cache-probe <entry>` (NC-REVISION) loads one entry and prints its `result` and every source
 * text that the parser read; an empty `parsed` list is a warm load.
 *
 * `parse-cache-probe --cache-span <plan.json>` (CACHE-SPAN) runs a {@link ProbePlan} and prints one
 * observation per case. In `memory` mode it plants into the analysis that the loader holds in memory
 * for the subject's cache key between two loads of the entry: no seam reaches that map, so the probe
 * observes the map's writes for that one key while a load runs and changes the object it holds.
 */
import { spyOn } from "bun:test";
import { createRequire } from "node:module";
import * as path from "node:path";
import { loadLegacyPiModule } from "../../../src/extensibility/plugins/legacy-pi-compat";
import type { Json } from "./child";
import { type LoadObservation, type MemoryObservation, type ProbePlan, plantFor } from "./cache-span";

/** A load that has not settled by then is recorded as failed, and the plan goes on. */
const LOAD_TIMEOUT_MS = 30_000;
/** The parse cache key layout: schema, analysis revision, extension, `Bun.hash` of the source in hex. */
const ANALYSIS_KEY = /^\d+:\d+:\.[a-z]+:[0-9a-f]+$/;

const [mode, argument] = process.argv.slice(2);
if (!mode) throw new Error("usage: parse-cache-probe <entry> | parse-cache-probe --cache-span <plan.json>");
// The loader requires the parser at each parse, so the spy goes on the exports object it requires.
const loaderFile = path.join(import.meta.dir, "../../../src/extensibility/plugins/legacy-pi-compat.ts");
const babel: { parse: (source: string, options?: unknown) => unknown } = createRequire(loaderFile)("@babel/parser");
const parseSpy = spyOn(babel, "parse");

/** Load `entry` and report whether the parser read `source` meanwhile. */
async function observeLoad(entry: string, source: string): Promise<LoadObservation> {
	const before = parseSpy.mock.calls.length;
	const { promise: timeout, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => reject(new Error(`the load of ${entry} did not settle in ${LOAD_TIMEOUT_MS} ms`)),
		LOAD_TIMEOUT_MS,
	);
	let outcome: { result?: Json; error?: string };
	try {
		const loaded = await Promise.race([loadLegacyPiModule(entry), timeout]);
		outcome = { result: Reflect.get(Object(loaded), "result") };
	} catch (error) {
		outcome = { error: String(error) };
	} finally {
		clearTimeout(timer);
	}
	const parsedSubject = parseSpy.mock.calls.slice(before).some(call => String(call[0]) === source);
	return { ...outcome, parsedSubject };
}

/** Run `load` while recording each object that a `Map` stores under a parse cache key ending in `suffix`. */
async function watchAnalyses<T>(suffix: string, load: () => Promise<T>): Promise<{ value: T; stored: object[] }> {
	const stored: object[] = [];
	const nativeSet = Map.prototype.set;
	function watchingSet(this: Map<unknown, unknown>, key: unknown, value: unknown): Map<unknown, unknown> {
		if (typeof key === "string" && key.endsWith(suffix) && ANALYSIS_KEY.test(key) && typeof value === "object") {
			if (value !== null) stored.push(value);
		}
		return Reflect.apply(nativeSet, this, [key, value]);
	}
	Map.prototype.set = watchingSet;
	try {
		return { value: await load(), stored };
	} finally {
		Map.prototype.set = nativeSet;
	}
}

async function runPlan(plan: ProbePlan): Promise<Record<string, LoadObservation | MemoryObservation>> {
	const observations: Record<string, LoadObservation | MemoryObservation> = {};
	for (const item of plan.cases) {
		const source = await Bun.file(item.subject).text();
		if (plan.mode === "loads") {
			observations[item.id] = await observeLoad(item.entry, source);
			continue;
		}
		const planted = item.plant;
		if (!planted) throw new Error(`failed setup: memory case ${item.id} names no plant`);
		const suffix = `:${path.extname(item.subject).toLowerCase()}:${Bun.hash(source).toString(16)}`;
		const first = await watchAnalyses(suffix, () => observeLoad(item.entry, source));
		const held = first.stored[0];
		const plant = held === undefined ? undefined : plantFor(held as Record<string, unknown>, planted, source);
		plant?.();
		const second = await watchAnalyses(suffix, () => observeLoad(item.entry, source));
		observations[item.id] = {
			first: first.value,
			captured: held !== undefined,
			populated: plant !== undefined,
			second: second.value,
			replaced: second.stored.some(value => value !== held),
		};
	}
	return observations;
}

try {
	if (mode === "--cache-span") {
		if (!argument) throw new Error("usage: parse-cache-probe --cache-span <plan.json>");
		const plan: ProbePlan = JSON.parse(await Bun.file(argument).text());
		process.stdout.write(`${JSON.stringify({ observations: await runPlan(plan) })}\n`);
	} else {
		let outcome: { result: unknown } | { error: string };
		try {
			outcome = { result: Reflect.get(Object(await loadLegacyPiModule(mode)), "result") };
		} catch (error) {
			outcome = { error: String(error) };
		}
		const parsed = parseSpy.mock.calls.map(call => String(call[0]));
		process.stdout.write(`${JSON.stringify({ ...outcome, parsed })}\n`);
	}
} finally {
	parseSpy.mockRestore();
}
