import { rm } from "node:fs/promises";
import { logger } from "@oh-my-pi/pi-utils";
import type { MemoryBackend, MemoryBackendSearchItem, MemoryBackendStatus } from "../memory-backend/types";
import { truncateApproxTokens } from "../mnemopi/config";
import type { AgentSession } from "../session/agent-session";
import { runSharpshooterConsolidation, sharpshooterNextConsolidationAt } from "./consolidate";
import { maybeStartSharpshooterExtraction, resolveSharpshooterModel } from "./extract";
import {
	readSharpshooterState,
	sharpshooterBankDir,
	sharpshooterBankId,
	sharpshooterLockPath,
	sharpshooterMemoryFilePath,
} from "./paths";
import { listSharpshooterDeltas, sharpshooterQueueDepth } from "./queue";
import { startSharpshooterScheduler } from "./scheduler";
import { SHARPSHOOTER_MEMORY_FILES } from "./types";

import { cfgSharpshooterInjectionTokenLimit, cfgSharpshooterIntervalMinutes } from "./settings";

interface SharpshooterSessionResources {
	unsubscribe: () => void;
	/** Ends the session's hold on the bank's timer; settles once the passes started for that hold have ended. */
	disposeScheduler: () => Promise<void>;
}

interface SharpshooterFileSnapshot {
	name: (typeof SHARPSHOOTER_MEMORY_FILES)[number];
	content: string;
	lines: number;
	bytes: number;
}

const kSharpshooterSessionResources = Symbol("sharpshooter.sessionResources");
const kSharpshooterPasses = Symbol("sharpshooter.passes");

interface SharpshooterAgentSession extends AgentSession {
	[kSharpshooterSessionResources]?: SharpshooterSessionResources;
	/**
	 * What still bills the session's journal: its `/memory` consolidations, which end with its disposal, and the passes
	 * of each hold on the bank's timer it released, which end with that hold. Each leaves the set once it settles.
	 */
	[kSharpshooterPasses]?: Set<Promise<void>>;
}

/** Keeps `pass` among the session's outstanding passes until it settles, so the session's release waits for it. */
function trackPass(session: SharpshooterAgentSession, pass: Promise<unknown>): void {
	const passes = (session[kSharpshooterPasses] ??= new Set());
	const settled = pass.then(
		() => undefined,
		() => undefined,
	);
	passes.add(settled);
	void settled.then(() => passes.delete(settled));
}

/**
 * Release session-owned extraction and scheduler subscriptions. The passes the session's hold on the bank's timer
 * started end with the hold, and its `/memory` consolidations end with its disposal; each charges what it already
 * spent to the session's journal. The returned promise settles once every pass that still bills that journal has
 * ended, those of a hold an earlier release (a backend switch or restart) ended included: a disposal waits for it,
 * within its bound, before it seals the journal.
 */
export function releaseSharpshooterSession(session: AgentSession): Promise<void> {
	const ownedSession = session as SharpshooterAgentSession;
	const resources = ownedSession[kSharpshooterSessionResources];
	if (resources) {
		delete ownedSession[kSharpshooterSessionResources];
		try {
			resources.unsubscribe();
		} finally {
			trackPass(ownedSession, resources.disposeScheduler());
		}
	}
	return Promise.all(ownedSession[kSharpshooterPasses] ?? []).then(() => undefined);
}

async function readMemoryFile(
	agentDir: string,
	cwd: string,
	name: (typeof SHARPSHOOTER_MEMORY_FILES)[number],
): Promise<SharpshooterFileSnapshot> {
	const file = Bun.file(sharpshooterMemoryFilePath(agentDir, cwd, name));
	if (!(await file.exists())) return { name, content: "", lines: 0, bytes: 0 };
	const content = await file.text();
	const normalized = content.trimEnd();
	return {
		name,
		content,
		lines: normalized ? normalized.split(/\r?\n/).length : 0,
		bytes: file.size,
	};
}

function readMemoryFiles(agentDir: string, cwd: string): Promise<SharpshooterFileSnapshot[]> {
	return Promise.all(SHARPSHOOTER_MEMORY_FILES.map(name => readMemoryFile(agentDir, cwd, name)));
}

function formatTimestamp(timestamp: number | undefined): string {
	return timestamp ? new Date(timestamp).toISOString() : "never";
}

export const sharpshooterBackend: MemoryBackend = {
	id: "sharpshooter",

	start(options): void {
		if (options.taskDepth > 0) return;
		const { session, settings, modelRegistry, agentDir } = options;
		try {
			void releaseSharpshooterSession(session);
			const disposeScheduler = startSharpshooterScheduler({
				agentDir,
				cwd: session.sessionManager.getCwd(),
				settings,
				modelRegistry,
				sessionId: session.sessionId,
				getSessionProvider: () => session.model?.provider,
				usageLedger: session.sessionManager,
				// The pass spends this session's money while it holds the timer, so it reads this session's gate.
				costGate: () => session.costGate,
				signal: session.disposalSignal,
			});
			try {
				const unsubscribe = session.subscribe(event => {
					// message_start is the only event that carries the committed user
					// prompt itself (agent_start fires before the transcript appends),
					// and it also covers mid-turn steering prompts.
					if (event.type !== "message_start" || event.message.role !== "user") return;
					maybeStartSharpshooterExtraction({ session, settings, modelRegistry, agentDir, message: event.message });
				});
				// Backend startup can race the first turn's events (print mode
				// submits while resolveMemoryBackend is still importing us).
				// Catch up when the newest transcript message is already a user prompt.
				if (session.messages.at(-1)?.role === "user") {
					maybeStartSharpshooterExtraction({ session, settings, modelRegistry, agentDir });
				}
				(session as SharpshooterAgentSession)[kSharpshooterSessionResources] = {
					unsubscribe,
					disposeScheduler,
				};
			} catch (error) {
				trackPass(session as SharpshooterAgentSession, disposeScheduler());
				throw error;
			}
		} catch (error) {
			logger.warn("Sharpshooter: backend startup failed; memory backend inert.", { error: String(error) });
		}
	},

	async buildDeveloperInstructions(agentDir, cwd, settings): Promise<string | undefined> {
		const files = await readMemoryFiles(agentDir, cwd);
		const populated = files.filter(file => file.content.trim().length > 0);
		if (populated.length === 0) return undefined;
		const parts = [
			"Project decision memory (sharpshooter). These are friction-earned decisions; follow them unless the user overrides.",
		];
		for (const file of populated) parts.push(`## ${file.name.slice(0, -3)}\n\n${file.content.trim()}`);
		return truncateApproxTokens(parts.join("\n\n"), cfgSharpshooterInjectionTokenLimit.get(settings));
	},

	async clear(agentDir, cwd): Promise<void> {
		await rm(sharpshooterBankDir(agentDir, cwd), { recursive: true, force: true });
	},

	// `model`, `minPromptLength`, and `intervalMinutes` are read per extraction/scheduler
	// tick; only the prompt-injected budget needs a rebuild to take effect.
	async applySettings(session, changed): Promise<void> {
		if (changed.includes("sharpshooter.injectionTokenLimit")) await session.proposeHeadRefresh();
	},

	async enqueue(agentDir, cwd, session): Promise<void> {
		if (!session) {
			logger.debug("Sharpshooter: consolidation skipped without an active session.");
			return;
		}
		const pass = runSharpshooterConsolidation({
			agentDir,
			cwd,
			settings: session.settings,
			modelRegistry: session.modelRegistry,
			sessionId: session.sessionId,
			getSessionProvider: () => session.model?.provider,
			force: true,
			usageLedger: session.sessionManager,
			signal: session.disposalSignal,
			costGate: () => session.costGate,
		});
		// The session's release waits for it: it bills the journal that the session's disposal seals.
		trackPass(session as SharpshooterAgentSession, pass);
		await pass;
	},

	async status({ agentDir, cwd }): Promise<MemoryBackendStatus> {
		const [files, queueDepth, state] = await Promise.all([
			readMemoryFiles(agentDir, cwd),
			sharpshooterQueueDepth(agentDir, cwd),
			readSharpshooterState(agentDir, cwd),
		]);
		const fileSummary = files.map(file => `${file.name}: ${file.lines} lines`).join(", ");
		return {
			backend: "sharpshooter",
			active: true,
			writable: false,
			searchable: true,
			scope: sharpshooterBankId(cwd),
			message: `${fileSummary}; queue: ${queueDepth}; last consolidated: ${formatTimestamp(state.lastConsolidatedAt)}`,
		};
	},

	async stats(agentDir, cwd): Promise<string> {
		const [files, sessions, state] = await Promise.all([
			readMemoryFiles(agentDir, cwd),
			listSharpshooterDeltas(agentDir, cwd),
			readSharpshooterState(agentDir, cwd),
		]);
		const queueDepth = sessions.reduce((sum, group) => sum + group.deltas.length, 0);
		const lines = ["# Sharpshooter Memory Stats", "", "## Files"];
		for (const file of files) lines.push(`- ${file.name}: ${file.lines} lines, ${file.bytes} bytes`);
		lines.push("", "## Queue", `- Total: ${queueDepth} deltas across ${sessions.length} sessions`);
		for (const group of sessions) lines.push(`- ${group.sessionId}: ${group.deltas.length} deltas`);
		lines.push("", "## Consolidation");
		if (state.lastResult) {
			lines.push(
				`- Last result: ${formatTimestamp(state.lastResult.at)} — ${state.lastResult.sessions} sessions, ${state.lastResult.deltas} deltas, ${state.lastResult.model}`,
			);
		} else {
			lines.push("- Last result: none");
		}
		lines.push(
			state.lastError
				? `- Last error: ${formatTimestamp(state.lastError.at)} — ${state.lastError.message}`
				: "- Last error: none",
		);
		return lines.join("\n");
	},

	async diagnose(agentDir, cwd, session): Promise<string> {
		const state = await readSharpshooterState(agentDir, cwd);
		const intervalMinutes = session
			? cfgSharpshooterIntervalMinutes.get(session.settings)
			: cfgSharpshooterIntervalMinutes.default;
		const dueInMs = Math.max(0, sharpshooterNextConsolidationAt(state, intervalMinutes) - Date.now());
		const model = session
			? await resolveSharpshooterModel(session.settings, session.modelRegistry, session.model?.provider)
			: undefined;
		return [
			"# Sharpshooter Diagnostics",
			"",
			`- Model: ${model ? `${model.provider}/${model.id}` : "unavailable"}`,
			`- Interval: ${intervalMinutes} minutes`,
			`- Lock: ${sharpshooterLockPath(agentDir, cwd)}`,
			`- Due in: ${Math.ceil(dueInMs / 1000)} seconds`,
			state.lastError
				? `- Last error: ${formatTimestamp(state.lastError.at)} — ${state.lastError.message}`
				: "- Last error: none",
		].join("\n");
	},

	async queuePreview({ agentDir, cwd }): Promise<string> {
		const sessions = await listSharpshooterDeltas(agentDir, cwd);
		if (sessions.length === 0) return "Queue is empty.";
		const lines = ["# Pending Sharpshooter Deltas"];
		for (const group of sessions) {
			lines.push("", `## Session ${group.sessionId}`);
			for (const { delta } of group.deltas) {
				lines.push(
					`- \`${delta.kind}\` ${delta.statement} _(friction: corrective=${delta.friction.corrective}, regression=${delta.friction.regression}, subtle=${delta.friction.subtle})_`,
				);
			}
		}
		return lines.join("\n");
	},

	async search({ agentDir, cwd }, query, options) {
		if (options?.signal?.aborted) {
			return { backend: "sharpshooter", query, count: 0, items: [], message: "Search aborted." };
		}
		const needle = query.toLowerCase();
		if (!needle) return { backend: "sharpshooter", query, count: 0, items: [] };
		const files = await readMemoryFiles(agentDir, cwd);
		const items: MemoryBackendSearchItem[] = [];
		for (const file of files) {
			for (const line of file.content.split(/\r?\n/)) {
				if (line.toLowerCase().includes(needle)) items.push({ content: line, source: file.name });
			}
		}
		const limit = Math.max(0, options?.limit ?? items.length);
		const limited = items.slice(0, limit);
		return { backend: "sharpshooter", query, count: limited.length, items: limited };
	},
};
