import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import {
	applyOpsToPhases,
	getLatestTodoPhasesFromEntries,
	markdownToPhases,
	phasesToMarkdown,
	resolveTodoMarkdownPath,
	todoReducer,
} from "../../tools/todo";
import type { AgentSession } from "../../session/agent-session";
import { answerHistoryFenceAsync, SessionHistoryNotLoadedError } from "../../session/session-history-error";
import type { SessionManager } from "../../session/session-manager";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { commandConsumed, errorMessage, parseSubcommand, usage } from "./parse";

type TodoMutationVerb = "done" | "drop" | "rm";

interface TodoTaskMatch {
	task: { content: string; status: string };
	phase: TodoPhase;
}

function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inQuote = false;
	for (let index = 0; index < input.length; index++) {
		const ch = input[index];
		if (ch === "\\" && index + 1 < input.length) {
			current += input[++index];
			continue;
		}
		if (ch === '"') {
			inQuote = !inQuote;
			continue;
		}
		if (!inQuote && /\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

function titleCaseWords(text: string): string {
	return text
		.split(/\s+/)
		.filter(Boolean)
		.map(word => word[0].toUpperCase() + word.slice(1))
		.join(" ");
}

function titleCaseSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return trimmed;
	return trimmed[0].toUpperCase() + trimmed.slice(1);
}

function findPhaseFuzzy(phases: TodoPhase[], query: string): TodoPhase | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	const exact = phases.find(phase => phase.name.toLowerCase() === normalizedQuery);
	if (exact) return exact;
	const prefixMatches = phases.filter(phase => phase.name.toLowerCase().startsWith(normalizedQuery));
	if (prefixMatches.length === 1) return prefixMatches[0];
	const substringMatches = phases.filter(phase => phase.name.toLowerCase().includes(normalizedQuery));
	if (substringMatches.length === 1) return substringMatches[0];
	return undefined;
}

function findTaskFuzzy(phases: TodoPhase[], query: string): TodoTaskMatch | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.content.toLowerCase() === normalizedQuery) return { task, phase };
		}
	}
	const matches: TodoTaskMatch[] = [];
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.content.toLowerCase().includes(normalizedQuery)) matches.push({ task, phase });
		}
	}
	if (matches.length === 1) return matches[0];
	const active = matches.filter(match => match.task.status === "in_progress" || match.task.status === "pending");
	if (active.length === 1) return active[0];
	return undefined;
}

/** What `/todo` reads its phases from: the session, for its own list, and the session's manager. */
interface TodoHolder {
	readonly session: Pick<AgentSession, "getTodoPhases">;
	readonly sessionManager: SessionManager;
}

/**
 * The phases `/todo` acts on, read with no await: the newest to-do snapshot on the branch, else the session's own list.
 * A session read from its newest compaction on answers from the to-do reducer, since its branch walk meets the cut's
 * fence; where the reducer's stored state no longer serves the read (its rules or the clock changed), this answers
 * that fence, which a load of the entries before the cut answers.
 */
function readTodoPhases(holder: TodoHolder): TodoPhase[] | SessionHistoryNotLoadedError {
	const manager = holder.sessionManager;
	let fromEntries: TodoPhase[];
	if (manager.isHistoryLoaded?.() === false) {
		try {
			fromEntries = manager.readReducer(todoReducer, undefined).phases;
		} catch (error) {
			if (error instanceof SessionHistoryNotLoadedError) return error;
			throw error;
		}
	} else {
		fromEntries = getLatestTodoPhasesFromEntries(manager.getBranch());
	}
	return fromEntries.length > 0 ? fromEntries : holder.session.getTodoPhases();
}

/** What both `/todo` paths report, doing nothing, where the session changed while its older entries were read. */
export const TODO_SESSION_CHANGED = "The session changed while its older entries were read; /todo did nothing.";

/**
 * Runs `act` on the phases `/todo` acts on in the same synchronous section as their read, so a change it commits builds
 * on the list as it is then, whatever other `/todo` runs alongside. Where the read needs the entries before the newest
 * compaction's cut, only their load is awaited; where `holder` then holds another manager, or its manager another
 * session, `act` does not run and this answers `sessionChanged()`.
 */
export async function withTodoPhases<T>(
	holder: TodoHolder,
	act: (phases: TodoPhase[]) => T,
	sessionChanged: () => T,
): Promise<T> {
	const read = readTodoPhases(holder);
	if (!(read instanceof SessionHistoryNotLoadedError)) return act(read);
	const manager = holder.sessionManager;
	const sessionId = manager.getSessionId();
	return answerHistoryFenceAsync(
		read,
		async () => {
			await manager.loadHistory(read.message);
			if (holder.sessionManager !== manager || manager.getSessionId() !== sessionId) return sessionChanged();
			const phases = readTodoPhases(holder);
			if (phases instanceof SessionHistoryNotLoadedError) throw phases;
			return act(phases);
		},
		"caller",
	);
}

/** What a `/todo` verb prints; `failed` marks a refusal, which is reported as a usage error. */
interface TodoReply {
	text: string;
	failed?: boolean;
}

const SESSION_CHANGED_REPLY: TodoReply = { text: TODO_SESSION_CHANGED, failed: true };

async function reply({ text, failed }: TodoReply, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (failed) return usage(text, runtime);
	await runtime.output(text);
	return commandConsumed();
}

function commitTodos(runtime: SlashCommandRuntime, phases: TodoPhase[]): void {
	runtime.session.commitTodoPhases(phases);
}

const TODO_HELP_TEXT = [
	"Usage: /todo <verb> [args]",
	"  /todo                              Show current todos",
	"  /todo edit                         (TUI only) open in $EDITOR",
	"  /todo copy                         Print todos as Markdown",
	"  /todo expand                       (TUI only) expand the sticky HUD",
	"  /todo collapse                     (TUI only) collapse the sticky HUD",
	"  /todo export [<path>]              Write todos to file (default: TODO.md)",
	"  /todo import [<path>]              Replace todos from file (default: TODO.md)",
	"  /todo append [<phase>] <task...>   Append a task",
	"  /todo start  <task>                Mark task in_progress (fuzzy match)",
	"  /todo done   [<task|phase>]        Mark task/phase/all completed",
	"  /todo drop   [<task|phase>]        Mark task/phase/all abandoned",
	"  /todo rm     [<task|phase>]        Remove task/phase/all",
].join("\n");

async function handleTodoCopyCommand(runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const copied = await withTodoPhases(
		runtime,
		phases => {
			const markdown = phases.length === 0 ? "" : phasesToMarkdown(phases).trimEnd();
			return { text: `Copy not available in ACP mode; printing instead:\n\n${markdown || "No todos."}` };
		},
		() => SESSION_CHANGED_REPLY,
	);
	return reply(copied, runtime);
}

async function handleTodoExportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const phases = await withTodoPhases(
		runtime,
		phases => phases,
		() => undefined,
	);
	if (!phases) return reply(SESSION_CHANGED_REPLY, runtime);
	if (phases.length === 0) {
		await runtime.output("No todos to export.");
		return commandConsumed();
	}
	let target: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		await Bun.write(target, phasesToMarkdown(phases));
	} catch (err) {
		return usage(`Failed to write todos: ${errorMessage(err)}`, runtime);
	}
	await runtime.output(`Wrote todos to ${target}`);
	return commandConsumed();
}

async function handleTodoImportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	let target: string;
	let content: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		content = await Bun.file(target).text();
	} catch (err) {
		return usage(`Failed to read todos: ${errorMessage(err)}`, runtime);
	}
	const { phases, errors } = markdownToPhases(content);
	if (errors.length > 0) return usage(`Could not parse ${target}:\n  ${errors.join("\n  ")}`, runtime);
	commitTodos(runtime, phases);
	const taskCount = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
	await runtime.output(`Imported ${phases.length} phase(s), ${taskCount} task(s) from ${target}.`);
	return commandConsumed();
}

async function handleTodoAppendCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const tokens = tokenize(restArgs);
	if (tokens.length === 0) return usage("Usage: /todo append [<phase>] <task...>", runtime);
	const phaseName = tokens.length === 1 ? undefined : tokens[0];
	const content = tokens.length === 1 ? tokens[0]! : tokens.slice(1).join(" ");
	const appended = await withTodoPhases(
		runtime,
		(current): TodoReply => {
			const next = current.map(phase => ({ ...phase, tasks: phase.tasks.slice() }));
			let targetPhase: TodoPhase;
			if (phaseName) {
				const existing = findPhaseFuzzy(next, phaseName);
				targetPhase = existing ?? { name: titleCaseWords(phaseName), tasks: [] };
				if (!existing) next.push(targetPhase);
			} else if (next.length > 0) {
				targetPhase = next[next.length - 1]!;
			} else {
				targetPhase = { name: "Todos", tasks: [] };
				next.push(targetPhase);
			}
			const finalContent = titleCaseSentence(content);
			targetPhase.tasks.push({ content: finalContent, status: "pending" });
			commitTodos(runtime, next);
			return { text: `Appended to ${targetPhase.name}: ${finalContent}` };
		},
		() => SESSION_CHANGED_REPLY,
	);
	return reply(appended, runtime);
}

async function handleTodoStartCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!restArgs) return usage("Usage: /todo start <task>", runtime);
	const query = tokenize(restArgs).join(" ") || restArgs;
	const started = await withTodoPhases(
		runtime,
		(current): TodoReply => {
			const hit = findTaskFuzzy(current, query);
			if (!hit) return { text: `No task matched "${restArgs}". Use /todo to list current tasks.`, failed: true };
			const { phases } = applyOpsToPhases(current, [{ op: "start", task: hit.task.content }]);
			commitTodos(runtime, phases);
			return { text: `Started: ${hit.task.content}` };
		},
		() => SESSION_CHANGED_REPLY,
	);
	return reply(started, runtime);
}

async function handleTodoMutationCommand(
	verb: TodoMutationVerb,
	restArgs: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const trimmedArg = restArgs.trim();
	const changed = await withTodoPhases(
		runtime,
		(current): TodoReply => {
			if (!trimmedArg) {
				if (verb === "rm") {
					commitTodos(runtime, []);
					return { text: "Cleared all todos." };
				}
				const { phases } = applyOpsToPhases(current, [{ op: verb }]);
				commitTodos(runtime, phases);
				return { text: verb === "done" ? "Marked all tasks completed." : "Marked all tasks abandoned." };
			}

			const taskHit = findTaskFuzzy(current, trimmedArg);
			if (taskHit) {
				const { phases } = applyOpsToPhases(current, [{ op: verb, task: taskHit.task.content }]);
				commitTodos(runtime, phases);
				const label = verb === "done" ? "Marked completed" : verb === "drop" ? "Marked abandoned" : "Removed";
				return { text: `${label}: ${taskHit.task.content}` };
			}

			const phaseHit = findPhaseFuzzy(current, trimmedArg);
			if (phaseHit) {
				const { phases } = applyOpsToPhases(current, [{ op: verb, phase: phaseHit.name }]);
				commitTodos(runtime, phases);
				return {
					text:
						verb === "done"
							? `Marked phase ${phaseHit.name} completed.`
							: verb === "drop"
								? `Marked phase ${phaseHit.name} abandoned.`
								: `Removed phase: ${phaseHit.name}`,
				};
			}

			return { text: `No task or phase matched "${trimmedArg}".`, failed: true };
		},
		() => SESSION_CHANGED_REPLY,
	);
	return reply(changed, runtime);
}

/** ACP/text-mode `/todo` handler. Shared by both dispatchers via the spec. */
export async function handleTodoAcp(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const trimmed = command.args.trim();
	if (!trimmed) {
		const shown = await withTodoPhases(
			runtime,
			phases => ({
				text:
					phases.length === 0
						? "No todos. Use /todo append <task> to start one."
						: phasesToMarkdown(phases).trimEnd(),
			}),
			() => SESSION_CHANGED_REPLY,
		);
		return reply(shown, runtime);
	}

	const { verb, rest } = parseSubcommand(trimmed);
	switch (verb) {
		case "copy":
			return await handleTodoCopyCommand(runtime);
		case "export":
			return await handleTodoExportCommand(rest, runtime);
		case "import":
			return await handleTodoImportCommand(rest, runtime);
		case "append":
			return await handleTodoAppendCommand(rest, runtime);
		case "start":
			return await handleTodoStartCommand(rest, runtime);
		case "done":
		case "drop":
		case "rm":
			return await handleTodoMutationCommand(verb, rest, runtime);
		case "edit":
			return usage(
				"/todo edit requires the TUI editor; use /todo export then /todo import for non-interactive edits.",
				runtime,
			);
		case "expand":
		case "collapse":
			return usage(`/todo ${verb} controls the interactive HUD and is unavailable in this mode.`, runtime);
		case "help":
		case "?":
			await runtime.output(TODO_HELP_TEXT);
			return commandConsumed();
		default:
			return usage("Unknown /todo subcommand. Use append, start, done, drop, rm, copy, export, import.", runtime);
	}
}
