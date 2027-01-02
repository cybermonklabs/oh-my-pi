import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { RpcOutputWriter } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-output";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";

const cwd = process.cwd();
const pauseAt = Bun.argv[2];
let holdRetry = false;
let failRetrySeed = true;
let holdReceiptProvider = true;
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

async function receiptFence(): Promise<void> {
	await waitForSignal("receipt-fence");
	await nextImmediate();
	await nextImmediate();
	session.emitNotice("info", "fence", "retry-receipt");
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

// `pending-input`: an extension branches from the newest user request and the branch is held after its selection began.
let holdBranch = false;
async function branchAtLastUser(ctx: ExtensionCommandContext): Promise<void> {
	await waitForSignal("branch-requested");
	const request = sessionManager
		.getBranch()
		.findLast(entry => entry.type === "message" && entry.message.role === "user");
	if (!request) throw new Error("The journal has no user request to branch at");
	holdBranch = true;
	const result = await ctx.branch(request.id);
	if (result.cancelled) throw new Error("The extension was refused the branch");
	reportSelection("binding-branch");
}

let leaving = false;
// `reload-send`: the wake of the tagged held send is held in its preparation.
let holdTaggedWake = false;

const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		if (pauseAt === "retry-receipt") {
			pi.registerCommand("receipt-noop", {
				handler: async () => session.emitNotice("info", "local command", "retry-receipt"),
			});
		}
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
		if (pauseAt === "reload-send") {
			pi.registerCommand("arm-leave", {
				// Called on the session itself, not through the command context, so no RPC session-change wrapper
				// closes the open prompt results: the held send alone decides this prompt's receipt.
				handler: async args => {
					leaving = true;
					const leave = args.trim() === "new" ? session.newSession() : session.reload();
					void Promise.resolve(leave).catch((error: unknown) =>
						session.emitNotice("error", String(error), "binding-leave-hook"),
					);
				},
			});
		}
		if (pauseAt === "pending-input") {
			pi.registerCommand("arm-branch", {
				// Like /arm-copy-switch: a file signal starts the branch while later RPC input owns the ordered dispatcher.
				handler: async (_args, ctx) => {
					void branchAtLastUser(ctx).catch((error: unknown) =>
						session.emitNotice("error", String(error), "binding-branch"),
					);
					await Bun.write(path.join(cwd, "branch-armed"), "");
				},
			});
		}
		if (pauseAt === "reload-send") {
			pi.on("before_agent_start", async event => {
				if (!holdTaggedWake || event.reason !== "wake") return undefined;
				holdTaggedWake = false;
				await hold("wake-preparation");
				return undefined;
			});
		}
		pi.on("session_before_switch", async event => {
			if (await Bun.file(path.join(cwd, "veto-switch")).exists()) return { cancel: true };
			if (pauseAt === "protocol-new" && event.reason === "new") await hold("protocol-new");
			return undefined;
		});
		pi.on("session_switch", async event => {
			if (pauseAt === "reload-send" && leaving) {
				leaving = false;
				reportSelection("binding-leave-hook");
				await waitForSignal("leave-hook-release");
			}
			if (
				pauseAt === "skill-read-switch-hook" &&
				event.reason === "resume" &&
				sessionManager.getSessionFile() === copyPath
			) {
				reportSelection("binding-switch-hook");
				await waitForSignal("session-switch-hook-release");
			}
		});
		pi.on("input", async (event, ctx) => {
			if (pauseAt === "retry-receipt" && event.source === "rpc" && event.text.startsWith("receipt ")) {
				if (event.text === "receipt custom follow-up") {
					pi.sendMessage(
						{ customType: "hook-receipt", content: "Queued custom follow-up.", display: true },
						{
							deliverAs: "followUp",
						},
					);
					return { handled: true };
				}
				if (event.text === "receipt late admission") {
					void pi.sendUserMessage("Late admission hook send.").catch(() => {});
					void receiptFence();
					return { handled: true };
				}
				if (event.text === "receipt local rewrite") {
					await pi.sendUserMessage("Failing hook send.").catch(() => {});
					return { text: "/receipt-noop" };
				}
				if (event.text === "receipt delete rewrite") {
					// The builtin consumes the input and, without a pinned provider session id, gives the session a new one.
					await pi.sendUserMessage("Failing hook send.").catch(() => {});
					return { text: "/session delete" };
				}
				if (event.text === "receipt withdraw tagged") {
					await pi.sendUserInput("Withdraw this hook send.", {
						tag: "receipt-withdraw",
						deliverAs: "followUp",
					});
					void waitForSignal("withdraw-receipt").then(() => {
						const result = ctx.withdrawQueued?.(["receipt-withdraw"]);
						session.emitNotice("info", `withdrew ${result?.withdrawn.length}`, "retry-receipt");
					});
					void receiptFence();
					return { handled: true };
				}
				holdRetry = event.text === "receipt scheduled-retry";
				if (holdRetry) void receiptFence();
				await pi.sendUserInput(holdRetry ? "/retry" : "Direct hook control.");
				return { handled: true };
			}
			if (event.source !== "rpc") return undefined;
			if (pauseAt === "reload-send" && event.text === "park a custom send") {
				pi.sendMessage(
					{ customType: "parked-send", content: "Parked custom send.", display: true },
					{ triggerTurn: true },
				);
				return { handled: true };
			}
			if (pauseAt === "reload-send" && event.text === "park a tagged send") {
				holdTaggedWake = true;
				pi.sendMessage(
					{ customType: "parked-send", content: "Parked tagged send.", display: true, tag: "parked-tag" },
					{ triggerTurn: true },
				);
				void waitForSignal("withdraw-parked").then(() => {
					const result = session.withdrawQueued(["parked-tag"]);
					session.emitNotice("info", `withdrew ${result.withdrawn.length}`, "binding-withdraw");
				});
				return { handled: true };
			}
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
	handler: async context => {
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
		if (pauseAt === "retry-receipt") {
			if (user === "Failing hook send.") return { stopReason: "error", errorMessage: "Hook provider failed." };
			if (
				holdReceiptProvider &&
				(user === "Hold a provider for receipt tests." || user === "Late admission hook send.")
			) {
				holdReceiptProvider = false;
				await hold("receipt-provider");
			}
			if (JSON.stringify(context.messages).includes("Queued custom follow-up.")) {
				session.emitNotice("info", "custom follow-up reached provider", "retry-receipt");
			}
		}
		if (pauseAt === "retry-receipt" && user === "Retry seed." && failRetrySeed) {
			failRetrySeed = false;
			return { stopReason: "error", errorMessage: "Retry seed failed." };
		}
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

if (pauseAt === "retry-receipt") {
	const sendUserMessage = session.sendUserMessage.bind(session);
	session.sendUserMessage = async (content, options) => {
		if (content === "Late admission hook send.") await hold("receipt-admission");
		return sendUserMessage(content, options);
	};
	const resume = agent.continue.bind(agent);
	agent.continue = async (...args) => {
		if (holdRetry) {
			holdRetry = false;
			await hold("retry-start");
		}
		return resume(...args);
	};
	const ticketStores = new Set<Map<unknown, unknown>>();
	const begin = RpcPromptResults.prototype.begin;
	spyOn(RpcPromptResults.prototype, "begin").mockImplementation(function (this: RpcPromptResults, ...args) {
		const insertions: { map: Map<unknown, unknown>; key: unknown }[] = [];
		const set = Map.prototype.set;
		Map.prototype.set = function <K, V>(this: Map<K, V>, key: K, value: V): Map<K, V> {
			insertions.push({ map: this, key });
			return set.call(this, key, value) as Map<K, V>;
		};
		try {
			const ticket = begin.apply(this, args);
			const insertion = insertions.find(entry => entry.key === ticket);
			if (!insertion) throw new Error("Did not observe the RPC receipt ticket's insertion");
			ticketStores.add(insertion.map);
			return ticket;
		} finally {
			Map.prototype.set = set;
		}
	});
	const close = RpcOutputWriter.prototype.close;
	spyOn(RpcOutputWriter.prototype, "close").mockImplementation(function (this: RpcOutputWriter) {
		const message = `ticket stores ${[...ticketStores].map(store => store.size).join(",")}`;
		this.write([`${JSON.stringify({ type: "notice", source: "retry-receipt", message })}\n`]);
		return close.call(this);
	});
}

if (pauseAt === "copy-rollback" || pauseAt === "pending-input") {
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
if (pauseAt === "pending-input") {
	// Called by the branch after its selection began (copied artifacts, main session): failing here rolls it back.
	const hydratePersistedSubagents = session.hydratePersistedSubagents.bind(session);
	session.hydratePersistedSubagents = async () => {
		if (!holdBranch) return hydratePersistedSubagents();
		holdBranch = false;
		reportSelection("binding-branch-held");
		await waitForSignal("branch-release");
		throw new Error("fixture failed while branching");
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
