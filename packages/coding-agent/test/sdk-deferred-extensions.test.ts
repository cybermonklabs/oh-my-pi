/**
 * Interactive startup binds startup-safe extensions after the composer accepts input (`deferredExtensionPaths`) and
 * gates the first request on them. Pins which sources may defer, and that a deferred source ends up as live as an
 * eagerly loaded one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type ExtensionPathEntry, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	partitionStartupExtensions,
	recordStartupVerdicts,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/startup-deferral";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const logSessionStart = (logPath: string, label: string) =>
	`pi.on("session_start", () => { require("node:fs").appendFileSync(${JSON.stringify(logPath)}, "${label}\\n"); });`;
const DEFERRED_TOOL_EXTENSION = (logPath: string) => `
	pi.registerTool({
		name: "deferred_probe",
		label: "Deferred probe",
		description: "Registered by a startup-deferred extension.",
		parameters: pi.typebox.Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
	${logSessionStart(logPath, "deferred")}`;

describe("startup-deferred extensions", () => {
	let kit: LeanSessionKit;
	/** Writes an extension whose factory body is `body` (with `pi` in scope); returns its path. */
	const extension = (name: string, body: string) => {
		const file = kit.dir.join(name);
		fs.writeFileSync(file, `export default function(pi) { ${body} }`);
		return file;
	};

	beforeEach(() => {
		kit = new LeanSessionKit("@omp-deferred-ext-");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	});

	it("defers only sources whose recorded verdict matches their current file", async () => {
		const storage = await AgentStorage.open(kit.dir.join("agent.db"));
		const toolOnly = extension("tool-only.ts", DEFERRED_TOOL_EXTENSION(kit.dir.join("unused.log")));
		const withShortcut = extension("with-shortcut.ts", `pi.registerShortcut("ctrl+shift+y", { handler: () => {} });`);
		// The first frame replays the transcript with message and reply renderers, and link schemes reach the
		// markdown renderer at UI init: each alone keeps an extension eager.
		const drawing = [
			extension("link-scheme.ts", `pi.registerLinkScheme("demo-link");`),
			extension("message-renderer.ts", `pi.registerMessageRenderer("demo-message", () => undefined);`),
			extension("text-renderer.ts", `pi.registerAssistantTextRenderer(() => undefined);`),
			extension("thinking-renderer.ts", `pi.registerAssistantThinkingRenderer(() => undefined);`),
		];
		// A resumed session's list goes to the selected todo backend as soon as the session starts.
		const todoBackend = extension("todo-backend.ts", `pi.registerTodoBackend({ id: "demo", replace() {} });`);
		const neverLoaded = extension("never-loaded.ts", "");

		const entry = (file: string): ExtensionPathEntry => ({ path: file, scope: "explicit" });
		const loaded = await loadExtensions([toolOnly, withShortcut, ...drawing, todoBackend].map(entry), kit.dir.path());
		expect(loaded.errors).toEqual([]);
		await recordStartupVerdicts(storage, loaded.extensions);
		const paths = [toolOnly, withShortcut, ...drawing, todoBackend, neverLoaded].map(entry);
		const partition = (todoBackendId: string) =>
			partitionStartupExtensions(storage, paths, kit.dir.path(), todoBackendId);
		expect(await partition("native")).toEqual({
			eager: [withShortcut, ...drawing, neverLoaded].map(entry),
			deferred: [toolOnly, todoBackend].map(entry),
		});
		expect(await partition("demo")).toEqual({
			eager: [withShortcut, ...drawing, todoBackend, neverLoaded].map(entry),
			deferred: [toolOnly].map(entry),
		});

		// An edited source may now register something startup needs: load it eagerly again.
		fs.appendFileSync(toolOnly, "\n// edited\n");
		expect(await partition("native")).toEqual({
			eager: [toolOnly, withShortcut, ...drawing, neverLoaded].map(entry),
			deferred: [todoBackend].map(entry),
		});
	});

	it("keeps a resources_discover contributor eager after recording its verdict", async () => {
		const storage = await AgentStorage.open(kit.dir.join("agent.db"));
		const skillsDir = kit.dir.join("skills");
		const contributor = extension(
			"skill-contributor.ts",
			`pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(skillsDir)}] }));`,
		);
		const entry: ExtensionPathEntry = { path: contributor, scope: "explicit" };
		const loaded = await loadExtensions([entry], kit.dir.path());
		await recordStartupVerdicts(storage, loaded.extensions);
		expect(await partitionStartupExtensions(storage, [entry], kit.dir.path(), "native")).toEqual({
			eager: [entry],
			deferred: [],
		});
	});

	// The startup `resources_discover` pass folds an extension's skill, prompt and theme directories
	// into the session before the first prompt, and a late bind replays only `session_start`. A
	// deferred contributor would lose its skills on every fresh interactive launch after its first.
	it("keeps an extension that answers resources_discover eager after its verdict is recorded", async () => {
		const storage = await AgentStorage.open(kit.dir.join("agent.db"));
		const skillsDir = kit.dir.join("skills");
		const contributor = extension(
			"skill-contributor.ts",
			`pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(skillsDir)}] }));`,
		);

		const contributorEntry: ExtensionPathEntry = { path: contributor, scope: "explicit" };
		const loaded = await loadExtensions([contributorEntry], kit.dir.path());
		await recordStartupVerdicts(storage, loaded.extensions);

		expect(await partitionStartupExtensions(storage, [contributorEntry], kit.dir.path(), "native")).toEqual({
			eager: [contributorEntry],
			deferred: [],
		});
	});

	it("binds a deferred extension into the live session and replays session_start to it alone", async () => {
		const logPath = kit.dir.join("session-start.log");
		const eagerPath = extension("eager.ts", logSessionStart(logPath, "eager"));
		const deferredPath = extension("deferred.ts", DEFERRED_TOOL_EXTENSION(logPath));
		const eventBus = new EventBus();
		const session = await kit.start({
			model: undefined,
			settings: Settings.isolated(),
			eventBus,
			disableExtensionDiscovery: undefined,
			preloadedExtensions: await loadExtensions([{ path: eagerPath, scope: "explicit" }], kit.dir.path(), eventBus),
			deferredExtensionPaths: [{ path: deferredPath, scope: "explicit" }],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});

		await session.extensionRunner!.emit({ type: "session_start" });
		expect(session.getAllToolNames()).not.toContain("deferred_probe");

		await session.loadDeferredExtensions();
		expect(session.getAllToolNames()).toContain("deferred_probe");
		expect(session.getEnabledToolNames()).toContain("deferred_probe");
		expect(fs.readFileSync(logPath, "utf8")).toBe("eager\ndeferred\n");
		expect(session.extensionPaths?.map(entry => entry.path)).toContain(deferredPath);
	});

	it("discovers deferred skill paths before dispatching startup sends, without replaying eager handlers", async () => {
		const log = kit.dir.join("resources.log");
		const skills = kit.dir.join("contributed");
		await Bun.write(
			kit.dir.join("contributed", "deferred-skill", "SKILL.md"),
			"---\nname: deferred-skill\ndescription: Discovered after the composer starts.\n---\nBody\n",
		);
		await Bun.write(
			kit.dir.join("contributed", "visible-skill", "SKILL.md"),
			"---\nname: visible-skill\ndescription: A visible discovered skill.\n---\nBody\n",
		);
		const eager = extension(
			"eager-resources.ts",
			`
			pi.on("resources_discover", event => {
				require("node:fs").appendFileSync(${JSON.stringify(log)}, "eager:" + event.reason + "\\n");
			});`,
		);
		const deferred = extension(
			"deferred-resources.ts",
			`
			pi.on("session_start", () => {
				pi.sendMessage({ customType: "deferred-ready", content: "ready", display: true }, { triggerTurn: false });
			});
			pi.on("resources_discover", event => {
				require("node:fs").appendFileSync(${JSON.stringify(log)}, "deferred:" + event.reason + "\\n");
				return { skillPaths: [${JSON.stringify(skills)}] };
			});`,
		);
		const eventBus = new EventBus();
		const session = await kit.start({
			disableExtensionDiscovery: undefined,
			preloadedExtensions: await loadExtensions([eager], kit.dir.path(), eventBus),
			deferredExtensionPaths: [{ path: deferred, scope: "explicit" }],
			mergeDiscoveredSkillPaths: true,
			inheritedHiddenSkillNames: ["deferred-skill"],
			eventBus,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const send = session.sendCustomMessage.bind(session);
		const visibleAtSend: boolean[] = [];
		const sent = Promise.withResolvers<void>();
		vi.spyOn(session, "sendCustomMessage").mockImplementation(async (...args) => {
			visibleAtSend.push(session.skills.some(skill => skill.name === "deferred-skill"));
			const result = await send(...args);
			sent.resolve();
			return result;
		});
		await session.loadDeferredExtensions();
		await sent.promise;
		expect(visibleAtSend).toEqual([true]);
		expect(await Bun.file(log).text()).toBe("eager:startup\ndeferred:startup\n");
		const systemPrompt = session.systemPrompt.join("\n");
		expect(systemPrompt).toContain("visible-skill");
		expect(systemPrompt).not.toContain("deferred-skill");
	});

	it("discovers deferred skill paths before dispatching startup sends, without replaying eager handlers", async () => {
		const log = kit.dir.join("resources.log");
		const skills = kit.dir.join("contributed");
		await Bun.write(
			kit.dir.join("contributed", "deferred-skill", "SKILL.md"),
			"---\nname: deferred-skill\ndescription: Discovered after the composer starts.\n---\nBody\n",
		);
		await Bun.write(
			kit.dir.join("contributed", "visible-skill", "SKILL.md"),
			"---\nname: visible-skill\ndescription: A visible discovered skill.\n---\nBody\n",
		);
		const eager = extension(
			"eager-resources.ts",
			`
			pi.on("resources_discover", event => {
				require("node:fs").appendFileSync(${JSON.stringify(log)}, "eager:" + event.reason + "\\n");
			});`,
		);
		const deferred = extension(
			"deferred-resources.ts",
			`
			pi.on("session_start", () => {
				pi.sendMessage({ customType: "deferred-ready", content: "ready", display: true }, { triggerTurn: false });
			});
			pi.on("resources_discover", event => {
				require("node:fs").appendFileSync(${JSON.stringify(log)}, "deferred:" + event.reason + "\\n");
				return { skillPaths: [${JSON.stringify(skills)}] };
			});`,
		);
		const eventBus = new EventBus();
		const session = await kit.start({
			disableExtensionDiscovery: undefined,
			preloadedExtensions: await loadExtensions([{ path: eager, scope: "explicit" }], kit.dir.path(), eventBus),
			deferredExtensionPaths: [{ path: deferred, scope: "explicit" }],
			mergeDiscoveredSkillPaths: true,
			inheritedHiddenSkillNames: ["deferred-skill"],
			eventBus,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const send = session.sendCustomMessage.bind(session);
		const visibleAtSend: boolean[] = [];
		const sent = Promise.withResolvers<void>();
		vi.spyOn(session, "sendCustomMessage").mockImplementation(async (...args) => {
			visibleAtSend.push(session.skills.some(skill => skill.name === "deferred-skill"));
			const result = await send(...args);
			sent.resolve();
			return result;
		});
		await session.loadDeferredExtensions();
		await sent.promise;
		expect(visibleAtSend).toEqual([true]);
		expect(await Bun.file(log).text()).toBe("eager:startup\ndeferred:startup\n");
		const systemPrompt = session.systemPrompt.join("\n");
		expect(systemPrompt).toContain("visible-skill");
		expect(systemPrompt).not.toContain("deferred-skill");
	});
});
