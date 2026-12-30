import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";

const cwd = process.cwd();
const pauseAt = Bun.argv[2];
const redactionInput = "redact this prompt";
const skillPath = path.join(cwd, "reviewer", "SKILL.md");
await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
await sessionManager.ensureOnDisk();
const originalSessionId = sessionManager.getSessionId();
const originalPath = sessionManager.getSessionFile();
if (!originalPath) throw new Error("The original journal has no path");
const copyDir = path.join(cwd, "copy");
const copyPath = path.join(copyDir, path.basename(originalPath));

async function waitForSignal(name: string): Promise<void> {
	const signal = Bun.file(path.join(cwd, name));
	const deadline = performance.now() + 25_000;
	while (!(await signal.exists())) {
		if (performance.now() >= deadline) throw new Error(`Fixture did not receive ${name}`);
		await Bun.sleep(5);
	}
}

async function hold(name: string): Promise<void> {
	session.emitNotice("info", name, "binding-held");
	await waitForSignal(`${name}-release`);
}

function reportSelection(source: string): void {
	session.emitNotice(
		"info",
		JSON.stringify({ sessionFile: session.sessionFile, sessionId: sessionManager.getSessionId() }),
		source,
	);
}

async function selectCopy(ctx: ExtensionCommandContext): Promise<void> {
	await waitForSignal("copy-requested");
	const result = await ctx.switchSession(copyPath);
	if (result.cancelled) throw new Error("The extension was refused the copied journal");
	reportSelection("binding-selection");
}

const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		pi.registerCommand("arm-copy-switch", {
			handler: async (_args, ctx) => {
				// A file signal lets this command's context switch sessions while a later RPC
				// input still owns the ordered dispatcher. No switch_session frame is sent.
				void selectCopy(ctx).catch((error: unknown) =>
					session.emitNotice("error", String(error), "binding-selection"),
				);
				await Bun.write(path.join(cwd, "copy-armed"), "");
			},
		});
		pi.on("session_before_switch", async event => {
			if (await Bun.file(path.join(cwd, "veto-switch")).exists()) return { cancel: true };
			if (pauseAt === "protocol-new" && event.reason === "new") await hold("protocol-new");
			return undefined;
		});
		pi.on("session_switch", async event => {
			if (
				pauseAt === "skill-read-switch-hook" &&
				event.reason === "resume" &&
				sessionManager.getSessionFile() === copyPath
			) {
				reportSelection("binding-switch-hook");
				await waitForSignal("session-switch-hook-release");
			}
		});
		pi.on("input", async event => {
			if (event.source !== "rpc") return undefined;
			if (event.text === "hold this prompt" || event.text === redactionInput) await hold("input-hook");
			if (event.text === "consume this prompt") {
				await Bun.write(path.join(cwd, "input-consumed"), event.text);
				const result = await extensionRunner.createCommandContext().newSession();
				if (result.cancelled) throw new Error("The consuming hook was refused a new session");
				return { handled: true };
			}
			return undefined;
		});
		pi.on("input", async event => {
			if (event.source === "rpc" && event.text === redactionInput) {
				session.emitNotice("info", event.text, "binding-later-hook");
				return { text: "[redacted]" };
			}
			if (event.source === "rpc" && (event.text === "hold this prompt" || event.text === "queued behind hook")) {
				session.emitNotice("info", event.text, "binding-later-hook");
			}
			return undefined;
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"input-session-binding",
);
const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
const mock = createMockModel({
	handler: context => {
		const content = context.messages.findLast(message => message.role === "user")?.content;
		const user =
			typeof content === "string"
				? content
				: content?.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
		const images = Array.isArray(content) ? content.filter(part => part.type === "image").length : 0;
		session.emitNotice(
			"info",
			JSON.stringify({ sessionFile: sessionManager.getSessionFile(), user, images }),
			"binding-provider",
		);
		return { content: ["Done"] };
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	convertToLlm,
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
	modelRegistry,
	extensionRunner,
	skills: [
		{
			name: "reviewer",
			description: "Review code",
			filePath: skillPath,
			baseDir: path.dirname(skillPath),
			source: "project",
		},
	],
	skillsSettings: { enableSkillCommands: true },
});

if (pauseAt === "copy-rollback") {
	const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
	sessionManager.setSessionFile = async (...args) => {
		await setSessionFile(...args);
		if (sessionManager.getSessionFile() !== copyPath) return;
		reportSelection("binding-copy-installed");
		await waitForSignal("copy-install-release");
		throw new Error("fixture failed after installing the copy");
	};

	const emitInput = extensionRunner.emitInput.bind(extensionRunner);
	extensionRunner.emitInput = async (...args) => {
		const result = await emitInput(...args);
		if (args[0] === redactionInput && args[2] === "rpc") reportSelection("binding-input-returned");
		return result;
	};
}
if (pauseAt === "skill-read" || pauseAt === "skill-read-switch-hook") {
	const realFile = Bun.file.bind(Bun);
	spyOn(Bun, "file").mockImplementation((source, options) => {
		const file = realFile(source as string, options);
		if (source === skillPath) {
			const text = file.text.bind(file);
			file.text = async () => {
				await hold("skill-read");
				const contents = await text();
				if (pauseAt === "skill-read-switch-hook") reportSelection("binding-skill-read-returned");
				return contents;
			};
		}
		return file;
	});
}
if (pauseAt === "normalization") {
	const normalize = imageLoading.normalizeModelContextImages;
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
		const normalized = await normalize(images, options);
		if (images?.length) await hold("normalization");
		return normalized;
	});
}
if (pauseAt === "abort") {
	const abort = session.abort.bind(session);
	session.abort = async options => {
		await abort(options);
		// Let the real abort unwind in the original journal, then hold the promise
		// the RPC handler awaits before handing its replacement to the input gate.
		if (options?.reason === USER_INTERRUPT_LABEL) await hold("abort");
	};
}

await sessionManager.flush();
await fs.mkdir(copyDir);
await fs.copyFile(originalPath, copyPath);
// The real switch needs to acquire the writer claim for this ID at the copied path.
sessionManager.giveUpSessionClaim(originalSessionId);

await runRpcMode(session);
