// The `seance` consult: a read-only `task` agent that answers a question from an earlier session's
// conversation. omp 18 has it built in; omp 19 dropped it. This extension brings it back on an omp
// whose own agents have no `seance`, and does nothing on one whose agents do, so both versions can
// run from one agent directory.
//
// The caller names the source in the task text, since the `task` tool drops fields it does not
// know: `sourceSession: <session ID, or path of its .jsonl file>` on the first line, the question
// after it. The spawn is refused when the source cannot be read. In the consult, every request
// carries the source's conversation before the consult's own messages; the source is read whole,
// once, through omp's session storage, with no writer and no lock, so a session that is still
// running can be consulted. The consult's own file holds only its own messages. When the source
// cannot be read there, the request asks for that report and nothing else, so no answer comes from
// a consult that never saw its source.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";

const AGENT = "seance";
// The agent file names the same tools; other extensions and MCP servers can add theirs to its list.
const TOOLS = ["read", "grep", "glob"];
// Holds agents/seance.md alone. It is not in omp/agents, which every omp reads: an agent file there
// would replace omp 18's built-in one.
const AGENT_ROOT = join(import.meta.dir, "package");
const SOURCE_LINE = /^[ \t]*sourceSession:[ \t]*[`"']?(.+?)[`"']?[ \t]*$/m;
const USAGE =
	"Name the source session in the first line of `task`, and ask after it:\nsourceSession: <session ID, or path of its .jsonl file>\nThe `task` tool of this omp has no `sourceSession` field and drops it.";
// omp gives a handler 30 s and then sends the request without its changes, here the bare question.
const READ_LIMIT_MS = 25_000;

type Message = { role: string; content?: unknown };
type Item = { agent?: string; task?: string; model?: unknown };
type Source = { messages: Message[]; model?: string; folder: string };
/** A method of omp's session manager that its type for extensions leaves out. */
type ImageReader = { resolveReadOnlyImages?(messages: Message[]): Promise<Message[]> };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Where omp keeps the subagents and stored outputs of the session at `path`: the root session's folder, for a subagent's transcript too. */
function folderOf(path: string): string {
	let folder = path.replace(/\.jsonl$/, "");
	while (existsSync(`${dirname(folder)}.jsonl`)) folder = dirname(folder);
	return folder;
}

const text = (content: unknown): string =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map(part => part?.text ?? "").join("") : "";

/**
 * `path`, one address or several joined by `;`, with each address of a stored output or a subagent
 * as the file it names in the source's folder. An ID the source does not have is refused, since omp
 * would look for it among the caller's agents and outputs.
 */
function inSource(folder: string, path: string): string {
	const files = (options?: { recursive: boolean }): string[] => {
		try {
			return readdirSync(folder, options).map(String);
		} catch {
			return [];
		}
	};
	return path
		.split(";")
		.map(address => {
			const [, scheme, name, lines = ""] = /^(artifact|local|history|agent):\/\/([^:]*)(:.*)?$/.exec(address.trim()) ?? [];
			if (!scheme) return address;
			const all = files({ recursive: true });
			if (!name) {
				if (all.length === 0) throw new Error("The source session has no subagents and no stored outputs.");
				return folder;
			}
			if (scheme === "local") return all.includes(join("local", name)) ? join(folder, "local", name) + lines : address;
			const id = name.split(/[/?#]/)[0];
			const file =
				scheme === "artifact"
					? files().find(entry => entry.startsWith(`${id}.`))
					: all.find(entry => basename(entry) === `${id}${scheme === "history" ? ".jsonl" : ".md"}`);
			if (!file) throw new Error(`The source session's folder has no file for ${address}.`);
			return join(folder, file) + lines;
		})
		.join(";");
}

export default function seance(pi: ExtensionAPI, readLimitMs = READ_LIMIT_MS): void {
	if (loadBundledAgents().some(agent => agent.name === AGENT)) return;
	const omp = pi.pi;
	const roots = cfgExtensions.get(omp.settings);
	if (!roots.includes(AGENT_ROOT)) cfgExtensions.override(omp.settings, [...roots, AGENT_ROOT]);

	const locate = async (name: string, cwd: string): Promise<string> => {
		if (/[/\\]|\.jsonl$/.test(name)) return resolve(cwd, name.replace(/^~(?=\/)/, homedir()));
		const found = await omp.resolveResumableSession(name, cwd);
		if (found?.session.id === name) return found.session.path;
		throw new Error(`No stored session has the ID ${name}. Give the whole ID, or the path of the session's .jsonl file.`);
	};

	const read = async (task: string, ctx: ExtensionContext): Promise<Source> => {
		const name = SOURCE_LINE.exec(task)?.[1];
		if (!name) throw new Error(USAGE);
		const path = await locate(name, ctx.cwd);
		const entries = await omp.loadEntriesFromFile(path, undefined, { throwIfMissing: true });
		if (entries[0]?.type !== "session") throw new Error(`${path} is not a session file.`);
		omp.migrateToCurrentVersion(entries);
		omp.applyToolResultPrunes(entries);
		omp.applyEntryPatches(entries);
		// With the reader's model, a summary only another vendor can read gives way to the messages it replaced.
		const { messages, models } = omp.buildSessionContext(entries.filter(entry => entry.type !== "session"), undefined, undefined, { model: ctx.model });
		if (messages.length === 0) throw new Error(`${path} holds no conversation.`);
		const images = ctx.sessionManager as ImageReader;
		return { messages: (await images.resolveReadOnlyImages?.(messages)) ?? messages, model: models.default, folder: folderOf(path) };
	};

	// In the caller: the items of each `task` call that asks for a consult, then their spawns.
	const calls = new Map<string, Item[]>();
	// In the consult: its source, read once.
	let source: Promise<Source> | undefined;

	pi.on("tool_call", async (event, ctx) => {
		const input = event.input as { path?: unknown; tasks?: Item[] };
		if (ctx.agent.name === AGENT) {
			if (!TOOLS.includes(event.toolName)) return { block: true, reason: `A seance consult is read-only: it has ${TOOLS.join(", ")} and no other tool.` };
			if (!source || typeof input.path !== "string") return undefined;
			try {
				return { input: { ...input, path: inSource((await source).folder, input.path) } };
			} catch (error) {
				return { block: true, reason: messageOf(error) };
			}
		}
		const items = event.toolName === "task" ? (input.tasks ?? [input as Item]) : [];
		if (items.some(item => item.agent === AGENT)) calls.set(event.toolCallId, items);
		return undefined;
	});

	pi.on("before_subagent_spawn", async (event, ctx) => {
		if (event.agent !== AGENT) return undefined;
		const item = calls.get(event.parentToolCallId ?? "")?.[event.itemIndex ?? 0];
		try {
			const { model } = await read(item?.task ?? "", ctx);
			if (!model || item?.model) return undefined;
			const usual = event.patterns.length > 0 || !ctx.model ? event.patterns : [`${ctx.model.provider}/${ctx.model.id}`];
			return { model: [model, ...usual], note: "the source session's model first" };
		} catch (error) {
			return { block: true, reason: messageOf(error) };
		}
	});

	pi.on("context", async (event, ctx) => {
		if (ctx.agent.name !== AGENT) return undefined;
		if (!source) {
			// The source's messages are not in the consult's own file, so a compaction there could not
			// shorten them. Registered here because omp turns features off in every session that has a
			// handler for this event.
			pi.on("session_before_compact", () => ({ cancel: true }));
			const task = event.messages.map(message => text((message as Message).content)).find(content => SOURCE_LINE.test(content));
			const late = Promise.withResolvers<never>();
			setTimeout(() => late.reject(new Error(`Reading the source took longer than ${readLimitMs / 1000} s.`)), readLimitMs).unref();
			source = Promise.race([read(task ?? "", ctx), late.promise]);
		}
		try {
			return { messages: [...(await source).messages, ...event.messages] as typeof event.messages };
		} catch (error) {
			const report = `The source session of this consult could not be read. Reply with exactly this and nothing else: "The consult could not read its source session: ${messageOf(error)}"`;
			return { messages: [{ role: "user", content: [{ type: "text", text: report }], timestamp: Date.now() }] };
		}
	});
}
