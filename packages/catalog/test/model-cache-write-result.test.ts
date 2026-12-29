import { describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	type ModelCachePayload,
	type ModelCacheWriteResult,
	readModelCache,
	writeModelCache,
	writeModelCacheAsync,
} from "@oh-my-pi/pi-catalog/model-cache";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const TTL_MS = 24 * 60 * 60 * 1000;

function row(provider: string, id: string): Model<"openai-completions"> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://write-result.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

/** The provider's payload row as a read reports it: identity, the row's own authoritative flag, write time. */
function readPayload(provider: string, dbPath: string): ModelCachePayload | undefined {
	const entry = readModelCache(provider, TTL_MS, Date.now, dbPath);
	if (entry?.payloadIdentity === undefined) return undefined;
	return { identity: entry.payloadIdentity, authoritative: entry.payloadAuthoritative, updatedAt: entry.updatedAt };
}

/** A write's outcome, and whether the payload it reports is absent or the one a read right after reports. */
function described(result: ModelCacheWriteResult, provider: string, dbPath: string) {
	const read = readPayload(provider, dbPath);
	return {
		outcome: result.outcome,
		payload: result.payload === undefined ? "absent" : Bun.deepEquals(result.payload, read) ? "read" : "other",
	};
}

/** The payload row a read reports once `models` alone are written to the fresh database at `dbPath`. */
function storedAlone(
	dbPath: string,
	provider: string,
	models: Model<"openai-completions">[],
	updatedAt: number,
	authoritative: boolean,
) {
	writeModelCache(provider, updatedAt, models, authoritative, "fp", dbPath);
	return readPayload(provider, dbPath);
}

/**
 * Starts `writes` in one synchronous step. Each queues for the shared writer in the microtasks before the writer
 * drains, so one transaction lands them all, oldest first. Fake timers stop the clock the slice budget reads, so no
 * write yields to the event loop on the way and splits the batch.
 */
async function landTogether(writes: readonly (() => Promise<ModelCacheWriteResult>)[]) {
	vi.useFakeTimers();
	try {
		return await Promise.all(writes.map(write => write()));
	} finally {
		vi.useRealTimers();
	}
}

describe("writeModelCacheAsync result", () => {
	it("settles every queued write with its own outcome when one caller's handling of its result throws", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const first = writeModelCacheAsync("result-first", 1_000, [row("result-first", "a")], true, "fp", dbPath);
		const second = writeModelCacheAsync("result-second", 1_000, [row("result-second", "b")], true, "fp", dbPath);
		const handled = first.then(() => {
			throw new Error("caller handling failed");
		});

		await expect(handled).rejects.toThrow("caller handling failed");
		const outcomes = [
			described(await first, "result-first", dbPath),
			described(await second, "result-second", dbPath),
		];
		expect(outcomes).toEqual([
			{ outcome: "written", payload: "read" },
			{ outcome: "written", payload: "read" },
		]);
	});

	it("reports, for a write that finds its payload stored, the stored row with the row's own authoritative flag", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "result-stored";
		const models = [row(provider, "a")];
		const write = async (updatedAt: number, authoritative: boolean) => ({
			result: await writeModelCacheAsync(provider, updatedAt, models, authoritative, "fp", dbPath),
			read: readPayload(provider, dbPath),
		});

		const stored = await write(1_000, true);
		const identity = stored.result.payload?.identity;
		if (identity === undefined) throw new Error("the first write reported no payload");
		const payload = (authoritative: boolean, updatedAt: number) => ({ identity, authoritative, updatedAt });
		const writes = [
			stored,
			// The same rows, time and authority.
			await write(1_000, true),
			// The same rows at a later time.
			await write(2_000, true),
			// The same rows and time from a non-authoritative refresh; the payload row keeps its own flag.
			await write(2_000, false),
			// That refresh again.
			await write(2_000, false),
		];
		expect(writes).toEqual([
			{ result: { outcome: "written", payload: payload(true, 1_000) }, read: payload(true, 1_000) },
			{ result: { outcome: "skipped", payload: payload(true, 1_000) }, read: payload(true, 1_000) },
			{ result: { outcome: "refreshed", payload: payload(true, 2_000) }, read: payload(true, 2_000) },
			{ result: { outcome: "refreshed", payload: payload(true, 2_000) }, read: payload(true, 2_000) },
			{ result: { outcome: "skipped", payload: payload(true, 2_000) }, read: payload(true, 2_000) },
		]);
	});

	it("reports for each of two writes one transaction lands the row that write left, and the later row stays", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "batch-replaced";
		const first = [row(provider, "first")];
		const second = [row(provider, "second")];
		const results = await landTogether([
			() => writeModelCacheAsync(provider, 1_000, first, true, "fp", dbPath),
			() => writeModelCacheAsync(provider, 1_000, second, true, "fp", dbPath),
		]);
		const secondAlone = storedAlone(temp.join("second.db"), provider, second, 1_000, true);
		expect({
			results: results.map(({ outcome, payload }) => ({ outcome, payload })),
			stored: readPayload(provider, dbPath),
		}).toEqual({
			results: [
				{ outcome: "written", payload: storedAlone(temp.join("first.db"), provider, first, 1_000, true) },
				{ outcome: "written", payload: secondAlone },
			],
			stored: secondAlone,
		});
	});

	it("reports the row a write left although a later write in the same transaction refreshes it", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "batch-refreshed";
		const models = [row(provider, "a")];
		const results = await landTogether([
			() => writeModelCacheAsync(provider, 1_000, models, true, "fp", dbPath),
			// The same rows later, from a non-authoritative refresh: the payload row keeps its own flag.
			() => writeModelCacheAsync(provider, 2_000, models, false, "fp", dbPath),
		]);
		const alone = storedAlone(temp.join("alone.db"), provider, models, 1_000, true);
		const refreshed = alone && { ...alone, updatedAt: 2_000 };
		expect({
			results: results.map(({ outcome, payload }) => ({ outcome, payload })),
			stored: readPayload(provider, dbPath),
		}).toEqual({
			results: [
				{ outcome: "written", payload: alone },
				{ outcome: "refreshed", payload: refreshed },
			],
			stored: refreshed,
		});
	});

	it("keeps the payload of a write whose row a later write in the same transaction found unchanged", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "batch-unchanged";
		const models = [row(provider, "a")];
		const results = await landTogether([
			() => writeModelCacheAsync(provider, 1_000, models, true, "fp", dbPath),
			() => writeModelCacheAsync(provider, 1_000, models, true, "fp", dbPath),
		]);
		expect(results.map(result => described(result, provider, dbPath))).toEqual([
			{ outcome: "written", payload: "read" },
			{ outcome: "skipped", payload: "read" },
		]);
	});

	it("reports no payload when the row leaves out a model the reader would reject", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "result-rejected";
		// No input modality: the reader refuses such a row, so the writer leaves it out.
		const models = [row(provider, "kept"), { ...row(provider, "rejected"), input: [] }];

		const written = await writeModelCacheAsync(provider, 1_000, models, true, "fp", dbPath);
		const again = await writeModelCacheAsync(provider, 1_000, models, true, "fp", dbPath);
		expect({
			written: described(written, provider, dbPath),
			again: described(again, provider, dbPath),
			stored: readModelCache(provider, TTL_MS, Date.now, dbPath)?.models.map(model => model.id),
		}).toEqual({
			written: { outcome: "written", payload: "absent" },
			again: { outcome: "skipped", payload: "absent" },
			stored: ["kept"],
		});
	});

	it("reports the identity a later read reports, which names the row's omitted and unrestorable header models", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "result-headers";
		const staticHeaders = { "x-static": "bundled" };
		const restorable = { ...row(provider, "restorable"), headers: staticHeaders };
		const unrestorable = { ...row(provider, "unrestorable"), headers: { "x-live": "per-request" } };

		const staticRows = [{ ...row(provider, "restorable"), headers: staticHeaders }];
		const result = await writeModelCacheAsync(
			provider,
			1_000,
			[restorable, unrestorable],
			true,
			"fp",
			dbPath,
			staticRows,
		);
		const read = readModelCache(provider, TTL_MS, Date.now, dbPath);
		expect({
			...described(result, provider, dbPath),
			omitted: read?.headerOmittedModelIds,
			unrestorable: read?.unrestorableHeaderModelIds,
		}).toEqual({
			outcome: "written",
			payload: "read",
			omitted: ["restorable", "unrestorable"],
			unrestorable: ["unrestorable"],
		});
	});

	it("reports the stored row's identity although the row drops a request field set to undefined", async () => {
		await using temp = await TempDir.create("@model-cache-write-result-");
		const dbPath = temp.join("models.db");
		const provider = "result-undefined";
		const base = row(provider, "suppressed");
		// An undefined extraBody field overrides the caller's request value; JSON stores no such field.
		const live = { ...base, compat: { ...base.compat, extraBody: { temperature: undefined } } };

		const result = await writeModelCacheAsync(provider, 1_000, [live], true, "fp", dbPath);
		const stored = readModelCache<"openai-completions">(provider, TTL_MS, Date.now, dbPath)?.models[0];
		expect({
			...described(result, provider, dbPath),
			live: Object.keys(live.compat.extraBody),
			stored: stored?.compat.extraBody && Object.keys(stored.compat.extraBody),
		}).toEqual({ outcome: "written", payload: "read", live: ["temperature"], stored: [] });
	});
});
