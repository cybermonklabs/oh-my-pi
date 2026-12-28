import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isEntryPatchRecord } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry, RawFileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isEntryPatchData } from "@oh-my-pi/pi-utils/entry-patches";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const REASONING = "PRIVATE-REASONING";

function bundled(provider: GeneratedProvider, modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-opus-5-5");

function assistant(model: Model, content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** Archived turns long enough to image the middle even without their reasoning. */
function archivedTurns(): Message[] {
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
	return Array.from({ length: 40 }, (_, i) => [
		{ role: "user" as const, content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		assistant(gpt, [
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${filler}` },
		]),
	]).flat();
}

function requestText(messages: readonly Message[] | undefined): string {
	if (!messages?.length) throw new Error("UNKNOWN: no model request was captured");
	return messages
		.flatMap(message =>
			message.role !== "user"
				? []
				: typeof message.content === "string"
					? [message.content]
					: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
		)
		.join("\n");
}

function latestCompaction(sessionManager: SessionManager): CompactionEntry {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return entry;
}

/** Append an archive rendered under GPT and give its summary separate extension-authored text. */
async function seedArchive(manager: SessionManager, summary: string): Promise<void> {
	const keptId = manager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const archive = await snapcompact.compact(
		{
			firstKeptEntryId: keptId,
			messagesToSummarize: archivedTurns(),
			turnPrefixMessages: [],
			tokensBefore: 100_000,
			fileOps: snapcompact.createFileOps(),
		},
		{ model: gpt },
	);
	expect(snapcompact.getPreservedArchive(archive.preserveData)?.frames.length).toBeGreaterThan(0);
	expect(archive.summary).toContain("¶think:");
	manager.appendCompaction(summary, archive.shortSummary, keptId, archive.tokensBefore, {
		details: archive.details,
		preserveData: archive.preserveData,
		method: "snapcompact",
	});
	manager.appendMessage(assistant(gpt, [{ type: "text", text: "Kept reply." }]));
}

function startSession(manager: SessionManager, auth: AuthStorage): { session: AgentSession; mock: MockModel } {
	const mock = createMockModel({ handler: { content: ["ok"] } });
	const agent = new Agent({
		initialState: {
			model: claude,
			systemPrompt: ["Test"],
			tools: [],
			messages: manager.buildSessionContext().messages,
		},
		convertToLlm,
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth),
	});
	return { session, mock };
}

function editStoredSummary(
	journal: string,
	id: string,
	before: string,
	after: string,
	dropVariant: boolean,
): { body: string; appendedVariants: string[] } {
	let matched = 0;
	const appendedVariants: string[] = [];
	const body = journal
		.split("\n")
		.map(raw => {
			if (!raw.trim()) return raw;
			const row = JSON.parse(raw) as RawFileEntry;
			if (row.type === "compaction" && row.id === id) {
				expect(row.summary).toBe(before);
				matched++;
				row.summary = after;
				const slot = snapcompact.getPreservedArchive(row.preserveData);
				if (dropVariant && slot?.withoutThinking) {
					const { withoutThinking: _discarded, ...source } = slot;
					row.preserveData = { ...row.preserveData, [snapcompact.PRESERVE_KEY]: source };
				}
				return JSON.stringify(row);
			}
			if (!isEntryPatchRecord(row) || !isEntryPatchData(row.data)) return raw;
			const patches = row.data.patches.flatMap(patch => {
				if (patch.entryId !== id || !patch.entry?.preserveData) return [patch];
				const slot = snapcompact.getPreservedArchive(patch.entry.preserveData as Record<string, unknown>);
				if (!slot?.withoutThinking) return [patch];
				appendedVariants.push(slot.withoutThinking.summary);
				if (!dropVariant) return [patch];

				// Keep the patch node and unrelated fields so only the obsolete variant stops replaying.
				const { preserveData: _discarded, ...entry } = patch.entry;
				return Object.keys(entry).length > 0 ? [{ ...patch, entry }] : [];
			});
			return dropVariant ? JSON.stringify({ ...row, data: { patches } }) : raw;
		})
		.join("\n");
	if (matched !== 1) throw new Error(`UNKNOWN: expected one compaction ${id} in the journal, found ${matched}`);
	return { body, appendedVariants };
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`snapcompact summary revocation on ${adapter}`, () => {
		for (const action of ["keep", "rewrite summary", "rewrite summary and drop variant"] as const) {
			it(`does not replay an extension summary that the journal revised (${action})`, async () => {
				const old = "SYNTHETIC_OBSOLETE_SUMMARY_SPAN_V2R";
				const fresh = "SYNTHETIC_NEW_SUMMARY_TEXT_RESOLVED_AUDIO";
				const original = `Earlier work from an extension verbatim: ${old}.`;
				using dir = TempDir.createSync("@omp-snapcompact-reader-");
				await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
				const store = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
				const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
				const manager = SessionManager.create(dir.path(), dir.join("sessions"), store, {
					suppressBreadcrumb: true,
				});
				const auth = await AuthStorage.create(":memory:");
				auth.keys.setRuntime("anthropic", "test-key");
				let session: AgentSession | undefined;
				try {
					await seedArchive(manager, original);
					const reader = startSession(manager, auth);
					session = reader.session;
					await manager.flush();
					await session.prompt("Build and persist the variant.");
					await manager.flush();
					const entry = latestCompaction(manager);
					const oldVariant = snapcompact.getPreservedArchive(entry.preserveData)?.withoutThinking;
					if (!oldVariant) throw new Error("UNKNOWN: the first request did not persist a no-reasoning variant");
					expect(oldVariant.summary).toContain(old);
					expect(oldVariant.summary).not.toBe(original);
					expect(requestText(reader.mock.calls.at(-1)?.context.messages)).toContain(old);

					const file = manager.getSessionFile();
					if (!file) throw new Error("UNKNOWN: the session did not persist a journal");
					await other.refresh?.({ paths: [file] });
					const journal = await other.readText(file);
					const nextSummary = action === "keep" ? original : fresh;
					const dropVariant = action === "rewrite summary and drop variant";
					const { body, appendedVariants } = editStoredSummary(
						journal,
						entry.id,
						original,
						nextSummary,
						dropVariant,
					);
					expect(appendedVariants).toContain(oldVariant.summary);
					if (action !== "keep") {
						expect(body).not.toBe(journal);
						expect(body.includes(old)).toBe(!dropVariant);
						await other.writeText(file, body);
						await other.drain();
						expect(await other.readText(file)).toBe(body);
						expect(await manager.takeInForeignWrites()).toBe(true);
						expect(latestCompaction(manager).summary).toBe(fresh);
					}

					const calls = reader.mock.calls.length;
					await session.prompt("Read the active summary again.");
					await manager.flush();
					expect(reader.mock.calls.length).toBeGreaterThan(calls);
					const request = requestText(reader.mock.calls.at(-1)?.context.messages);
					expect(request).toContain("Read the active summary again.");
					expect(request).toContain("Kept turn.");
					expect({ old: request.includes(old), fresh: request.includes(fresh) }).toEqual({
						old: action === "keep",
						fresh: action !== "keep",
					});
				} finally {
					await session?.dispose();
					await manager.close();
					auth.close();
					await other.drain();
				}
			}, 60_000);
		}
	});
}
