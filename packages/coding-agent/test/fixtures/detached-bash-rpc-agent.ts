/**
 * Real RPC dispatch, native Bash and a file-backed journal; model requests are forbidden. Writes `left-file` (the
 * journal of the session it starts in) at start. Each test command waits for its `go-*` file; a `new_session` that
 * switches away cancels them (their shell belongs to the session it left), and also writes those files, so a command
 * the switch did not cancel ends too. With `DETACHED_BASH_FAIL=yes`, the storage fails each write that holds one of
 * those commands' results, so the transcript the switch left cannot store them.
 */
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistantMsg, userMsg } from "../utilities";

const cwd = process.cwd();
const failing = process.env.DETACHED_BASH_FAIL === "yes";
const storage = new FileSessionStorage();
const write = (text: string) => {
	if (failing && /detached-rpc-[ab]/.test(text)) {
		throw Object.assign(new Error("No space left on device (injected RPC journal write failure)"), {
			code: "ENOSPC",
		});
	}
};
const openWriter = storage.openWriter.bind(storage);
storage.openWriter = (...args: Parameters<typeof openWriter>) => {
	const writer = openWriter(...args);
	const append = writer.append.bind(writer);
	writer.append = async (line, spend) => {
		write(line);
		await append(line, spend);
	};
	const appendSync = writer.appendSync?.bind(writer);
	if (appendSync) {
		writer.appendSync = (line, spend) => {
			write(line);
			appendSync(line, spend);
		};
	}
	return writer;
};
const writeTextAtomic = storage.writeTextAtomic.bind(storage);
storage.writeTextAtomic = async (file, content, options) => {
	write(content);
	await writeTextAtomic(file, content, options);
};
const writeTextSync = storage.writeTextSync.bind(storage);
storage.writeTextSync = (file, content, options) => {
	write(content);
	writeTextSync(file, content, options);
};

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"), storage);
const session = new AgentSession({
	agent: new Agent({
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: [], tools: [] },
		convertToLlm,
		streamFn: () => {
			throw new Error("detached-bash-rpc-agent must not call a model");
		},
	}),
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
});
sessionManager.appendMessage(userMsg("seed"));
sessionManager.appendMessage(assistantMsg("seed answer"));
await sessionManager.flush();
const leftFile = sessionManager.getSessionFile();
if (!leftFile) throw new Error("UNKNOWN: the session has no journal");
writeFileSync("left-file", leftFile);
const newSession = session.newSession.bind(session);
session.newSession = async (...args) => {
	const switched = await newSession(...args);
	if (session.sessionManager.getSessionFile() !== leftFile) {
		for (const name of ["go-a", "go-b"]) writeFileSync(name, "");
	}
	return switched;
};
await runRpcMode(session);
