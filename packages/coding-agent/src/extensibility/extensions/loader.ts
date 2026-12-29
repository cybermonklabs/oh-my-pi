/**
 * Extension loader - loads TypeScript extension modules using native Bun import.
 */
import type * as fs1 from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as zod from "@oh-my-pi/omptype/zod";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type {
	ImageContent,
	Model,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
	TextContent,
	TSchema,
} from "@oh-my-pi/pi-ai";
import { isBuiltinComposerStyle, type KeyId } from "@oh-my-pi/pi-tui";
import { hasFsCode, isEacces, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type ExtensionModule, extensionModuleCapability } from "../../capability/extension-module";
import { type Hook, hookCapability } from "../../capability/hook";
import { isServiceTierFamily, isServiceTierForFamily } from "../../config/service-tier";
import { loadCapability } from "../../discovery";
import { getExtensionNameFromPath } from "../../discovery/helpers";
import { isOwnPackageRootHook } from "../../discovery/omp-extension-roots";
import type { ExecOptions } from "../../exec/exec";
import { execCommand } from "../../exec/exec";
import { getCodingAgentApi } from "../host-api";
import type { SendUserMessageOptions } from "../../session/agent-session";
import {
	type CarryRule,
	type CarryRuleOptions,
	type CarryRuleSpec,
	noteSessionReadingTool,
	registerCarryRule as registerEntryCarryRule,
} from "../../session/cold-entry-policy";
import type { CustomMessagePayload } from "../../session/messages";
import { isHistoryGuardFailure } from "../../session/session-history-error";
import {
	isSessionReducerOfAnotherOwner,
	registerSessionReducer,
	type SessionReducer,
} from "../../session/session-reducers";
import type { FileDeleteFallbackHandler, FileWriteFallbackHandler } from "../../tools/file-write-fallback";
import { isFilesystemSourcePath } from "../../tools/path-utils";
import { InternalUrlRouter } from "../../internal-urls/router";
import { EventBus } from "../../utils/event-bus";
import * as TypeBox from "../legacy-typebox";
import {
	bindExtensionFactory,
	bindExtensionFunction,
	bindExtensionMembers,
	bindExtensionOptions,
	bindOptionalExtensionFunction,
	extensionEventBus,
} from "./boundary";
import { resolveExtensionDirectory } from "./directory-resolution";
import { installLegacyPiSpecifierShim, loadLegacyPiModule } from "../plugins/legacy-pi-compat";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "../plugins/loader";

import { resolvePath, withHostGuard } from "../utils";
import type { ComposerShapeDefinition } from "@oh-my-pi/pi-tui/overlays/composer-shape-registry";
import { notifyTranscriptPresentersChanged } from "@oh-my-pi/pi-tui/chat/transcript-presentation";
import type {
	AssistantTextRenderer,
	AssistantThinkingRenderer,
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionPathEntry,
	ExtensionRuntime as IExtensionRuntime,
	ExtensionScope,
	LoadExtensionsResult,
	MessageRenderer,
	PreparedExtension,
	PreparedExtensionInput,
	ProviderConfig,
	RegisteredCommand,
	SendMessageHandler,
	SendUserInputOptions,
	SendUserInputResult,
	ShortcutConflict,
	SourceInfo,
	ToolDefinition,
	ToolInfo,
	TranscriptPresenter,
} from "./types";
import { toExtensionPathEntry } from "./types";

installLegacyPiSpecifierShim();

type HandlerFn = (...args: unknown[]) => Promise<unknown>;
type LoadedExtensionModule = ExtensionFactory | { default?: ExtensionFactory };

/** RFC 3986 scheme syntax, lowercased, two characters at least so `c` cannot capture `C:/` paths. */
const LINK_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]+$/;

/** Standard schemes an extension may not claim: web, file and mail links. omp's internal URLs are refused too. */
const STANDARD_LINK_SCHEMES: Readonly<Record<string, true>> = {
	about: true,
	blob: true,
	data: true,
	file: true,
	ftp: true,
	http: true,
	https: true,
	javascript: true,
	mailto: true,
	ssh: true,
	ws: true,
	wss: true,
};

function getExtensionFactory(module: LoadedExtensionModule): ExtensionFactory | null {
	const candidate = typeof module === "function" ? module : module.default;
	return typeof candidate === "function" ? candidate : null;
}

/**
 * Upstream-shaped provenance for an extension-registered tool. Consumers that
 * read `sourceInfo` off `getAllRegisteredTools()` (e.g. pi-fabric) receive an
 * absolute on-disk path: the tool's own `sourcePath` when it is filesystem-
 * absolute, otherwise the extension's resolved entry (`fallbackPath`). A tool
 * with no absolute origin at all falls back to the synthetic `<extension:name>`.
 */
export function extensionToolSourceInfo(
	definition: Pick<ToolDefinition, "name" | "sourcePath">,
	fallbackPath: string,
): SourceInfo {
	const sourcePath = definition.sourcePath;
	const path =
		sourcePath && isFilesystemSourcePath(sourcePath)
			? sourcePath
			: isFilesystemSourcePath(fallbackPath)
				? fallbackPath
				: `<extension:${definition.name}>`;
	return { path, source: "extension", scope: "temporary", origin: "top-level" };
}

export class ExtensionRuntimeNotInitializedError extends Error {
	constructor() {
		super("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	}
}

/**
 * Extension runtime with throwing stubs for action methods.
 * These are replaced with real implementations during initialization.
 */
export class ExtensionRuntime implements IExtensionRuntime {
	flagValues = new Map<string, boolean | string>();
	pendingProviderRegistrations: Array<{ name: string; config: ProviderConfig; sourceId: string }> = [];
	#recordFailure: ((error: unknown) => void) | undefined;
	/** Guard failures extension code let escape (a factory's, at binding) before the runner set the recorder. */
	readonly #earlyFailures: unknown[] = [];

	get recordExtensionFailure(): (error: unknown) => void {
		return error => {
			if (this.#recordFailure) this.#recordFailure(error);
			else if (isHistoryGuardFailure(error)) this.#earlyFailures.push(error);
		};
	}

	/** Set by the runner once it exists; a failure recorded before then is recorded now. */
	set recordExtensionFailure(record: ((error: unknown) => void) | undefined) {
		this.#recordFailure = record;
		if (record) for (const error of this.#earlyFailures.splice(0)) record(error);
	}

	registerProvider(name: string, config: ProviderConfig, sourceId: string): void {
		this.pendingProviderRegistrations.push({ name, config, sourceId });
	}

	unregisterProvider(name: string): void {
		const remaining = this.pendingProviderRegistrations.filter(registration => registration.name !== name);
		this.pendingProviderRegistrations.splice(0, this.pendingProviderRegistrations.length, ...remaining);
	}

	getShortcutConflict(): ShortcutConflict | undefined {
		throw new ExtensionRuntimeNotInitializedError();
	}

	sendMessage(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	sendUserMessage(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	sendUserInput(): Promise<SendUserInputResult> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	appendEntry(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	agentsList(): never {
		throw new ExtensionRuntimeNotInitializedError();
	}

	agentsGet(): never {
		throw new ExtensionRuntimeNotInitializedError();
	}

	agentsEnsureLive(): Promise<never> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	agentsPrompt(): Promise<never> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setLabel(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getActiveTools(): string[] {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getAllTools(): ToolInfo[] {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setActiveTools(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getCommands(): never {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setModel(): Promise<boolean> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getThinkingLevel(): ThinkingLevel {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setThinkingLevel(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getServiceTiers(): ServiceTierByFamily {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setServiceTier(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getSessionName(): string | undefined {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setSessionName(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}
}

/**
 * ExtensionAPI implementation for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
class ConcreteExtensionAPI implements ExtensionAPI, IExtensionRuntime {
	readonly logger = logger;
	readonly typebox = TypeBox;
	readonly arktype = type;
	readonly zod = zod;
	/**
	 * A promise about every reader of the host, not about the reducers alone: it goes up only when that promise changes,
	 * and a host carries it only once all of its own readers are right on a session that is read from its newest
	 * compaction on.
	 */
	readonly sessionReducerReads = 1;
	readonly flagValues = new Map<string, boolean | string>();
	readonly pendingProviderRegistrations: Array<{
		name: string;
		config: ProviderConfig;
		sourceId: string;
	}> = [];

	get pi() {
		return getCodingAgentApi();
	}

	readonly agents = {
		list: () => this.runtime.agentsList(),
		get: (id: string) => this.runtime.agentsGet(id),
		ensureLive: (id: string, options?: { parentSessionFile?: string }) => this.runtime.agentsEnsureLive(id, options),
		prompt: (id: string, text: string, options?: { deliverAs?: "steer" | "followUp" }) =>
			this.runtime.agentsPrompt(id, text, options),
	};

	/** The event bus as this extension sees it: listeners it subscribes are bound ({@link extensionEventBus}). */
	readonly events: EventBus;

	constructor(
		private readonly extension: Extension,
		private readonly runtime: IExtensionRuntime,
		private readonly cwd: string,
		events: EventBus,
		private readonly reducerOwner: string,
	) {
		this.events = extensionEventBus(events, runtime);
		// Extensions destructure `pi.on` or forward API methods as callbacks, so every
		// prototype method must keep its receiver when detached. Walk the prototype
		// rather than listing methods: a new method is bound without touching this.
		const prototype = ConcreteExtensionAPI.prototype;
		for (const name of Object.getOwnPropertyNames(prototype)) {
			if (name === "constructor") continue;
			const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
			if (typeof descriptor?.value !== "function") continue;
			Object.defineProperty(this, name, { value: descriptor.value.bind(this), writable: true, configurable: true });
		}
	}

	on<F extends HandlerFn>(event: string, handler: F): void {
		const list = this.extension.handlers.get(event) ?? [];
		list.push(this.#bind(handler));
		this.extension.handlers.set(event, list);
	}

	registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(tool: ToolDefinition<TParams, TDetails>): void {
		const registered = {
			definition: bindExtensionMembers(tool, this.runtime),
			extensionPath: this.extension.path,
			sourceInfo: extensionToolSourceInfo(tool, this.extension.resolvedPath),
		};
		this.extension.tools.set(tool.name, registered);
		// A tool whose `onSession` reads the session gets its results carried wherever they lie, unless it declares
		// a rule for them (`registerCarryRule`).
		if (tool.onSession) noteSessionReadingTool(tool.name);
		for (const listener of this.extension.toolRegistrationListeners ?? []) listener(tool.name);
	}

	registerFileWriteFallback(handler: FileWriteFallbackHandler): void {
		this.extension.fileWriteFallbackHandlers.push(this.#bind(handler));
	}

	registerFileDeleteFallback(handler: FileDeleteFallbackHandler): void {
		this.extension.fileDeleteFallbackHandlers.push(this.#bind(handler));
	}

	/** `fn`, which this extension hands to core, wrapped at the boundary ({@link bindExtensionFunction}). */
	#bind<F extends (...args: never[]) => unknown>(fn: F): F {
		return bindExtensionFunction(fn, this.runtime);
	}

	registerCommand(
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: RegisteredCommand["getArgumentCompletions"];
			handler: RegisteredCommand["handler"];
		},
	): void {
		this.extension.commands.set(name, {
			name,
			...options,
			getArgumentCompletions: bindOptionalExtensionFunction(options.getArgumentCompletions, this.runtime, options),
			handler: bindExtensionFunction(options.handler, this.runtime, options),
		});
	}

	setLabel(label: string): void {
		this.extension.label = label;
	}

	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ExtensionContext) => Promise<void> | void;
		},
	): void {
		this.extension.shortcuts.set(shortcut, {
			shortcut,
			extensionPath: this.extension.path,
			...options,
			handler: bindExtensionFunction(options.handler, this.runtime, options),
		});
	}

	getShortcutConflict(shortcut: KeyId): ShortcutConflict | undefined {
		return this.runtime.getShortcutConflict(shortcut, this.extension.path);
	}

	registerFlag(
		name: string,
		options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
	): void {
		this.extension.flags.set(name, { name, extensionPath: this.extension.path, ...options });
		if (options.default !== undefined) {
			this.runtime.flagValues.set(name, options.default);
		}
	}

	registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
		this.extension.messageRenderers.set(customType, bindExtensionFactory(renderer as MessageRenderer, this.runtime));
	}

	registerAssistantThinkingRenderer(renderer: AssistantThinkingRenderer): void {
		this.extension.assistantThinkingRenderers.push(bindExtensionFactory(renderer, this.runtime));
	}

	registerAssistantTextRenderer(renderer: AssistantTextRenderer): void {
		if (typeof renderer !== "function") {
			throw new TypeError(
				`registerAssistantTextRenderer expects a function, got ${typeof renderer} (extension ${this.extension.path})`,
			);
		}
		this.extension.assistantTextRenderers.push(this.#bind(renderer));
	}

	registerTranscriptPresenter(presenter: TranscriptPresenter): () => void {
		if (typeof presenter !== "function") {
			throw new TypeError(
				`registerTranscriptPresenter expects a function, got ${typeof presenter} (extension ${this.extension.path})`,
			);
		}
		const presenters = this.extension.transcriptPresenters;
		const bound = this.#bind(presenter);
		presenters.push(bound);
		notifyTranscriptPresentersChanged();
		let registered = true;
		return () => {
			if (!registered) return;
			registered = false;
			const index = presenters.indexOf(bound);
			if (index >= 0) presenters.splice(index, 1);
			notifyTranscriptPresentersChanged();
		};
	}

	registerLinkScheme(scheme: string): void {
		const normalized = scheme.toLowerCase();
		if (!LINK_SCHEME_PATTERN.test(normalized)) {
			throw new Error(
				`registerLinkScheme: "${scheme}" is not a URL scheme of two or more characters (letters, digits, "+", "-", ".")`,
			);
		}
		// `=== true`: inherited keys such as `constructor` are not reserved.
		if (STANDARD_LINK_SCHEMES[normalized] === true || InternalUrlRouter.instance().isBuiltin(normalized)) {
			throw new Error(`registerLinkScheme: "${scheme}" is reserved for standard or omp-internal links`);
		}
		if (!this.extension.linkSchemes.includes(normalized)) this.extension.linkSchemes.push(normalized);
	}

	registerComposerShape(definition: ComposerShapeDefinition): void {
		const id = definition.style.id;
		if (id.length === 0 || id !== id.trim()) {
			throw new TypeError("Composer shape id must be a non-empty trimmed string");
		}
		if (definition.label.trim().length === 0) {
			throw new TypeError(`Composer shape "${id}" must have a label`);
		}
		if (isBuiltinComposerStyle(id)) {
			throw new Error(`Cannot replace built-in composer shape "${id}"`);
		}
		this.extension.composerShapes.set(id, {
			...definition,
			style: bindExtensionMembers(definition.style, this.runtime),
		});
	}

	getFlag(name: string): boolean | string | undefined {
		if (!this.extension.flags.has(name)) return undefined;
		return this.runtime.flagValues.get(name);
	}

	sendMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options?: Parameters<SendMessageHandler>[1],
	): Promise<void> {
		const sent = Promise.resolve(this.runtime.sendMessage(message, options));
		// The host reports a failed send itself, so an extension that does not await this leaves nothing unhandled.
		sent.catch(() => {});
		return sent;
	}

	sendUserMessage(content: string | (TextContent | ImageContent)[], options?: SendUserMessageOptions): Promise<void> {
		return this.runtime.sendUserMessage(content, options);
	}

	sendUserInput(text: string, options?: SendUserInputOptions): Promise<SendUserInputResult> {
		return this.runtime.sendUserInput(text, options);
	}

	appendEntry(customType: string, data?: unknown): void {
		this.runtime.appendEntry(customType, data);
	}

	registerCarryRule(name: string, rule: CarryRule | CarryRuleSpec, options?: CarryRuleOptions): void {
		registerEntryCarryRule(name, rule, options, this.extension.moduleHash, fn =>
			bindExtensionFunction(fn, this.runtime),
		);
	}

	registerSessionReducer<State, Answer, Query = void>(
		reducer: SessionReducer<State, Answer, Query>,
		settings?: unknown,
	): void {
		if (reducer.id.startsWith("core.")) {
			throw new Error(
				`Extensions cannot replace a core session reducer: "${reducer.id}" belongs to "host", ` +
					`not "${this.extension.resolvedPath}"`,
			);
		}
		// The very object another owner registered joins its registration: its settings and binding stand.
		if (!isSessionReducerOfAnotherOwner(reducer, this.reducerOwner)) {
			registerSessionReducer(reducer, {
				owner: this.reducerOwner,
				moduleHash: this.extension.moduleHash,
				settings:
					typeof settings === "function"
						? bindExtensionFunction(settings as (...args: never[]) => unknown, this.runtime)
						: settings,
				bind: declared => bindExtensionMembers(declared, this.runtime),
			});
		}
		(this.extension.sessionReducerIds ??= new Set()).add(reducer.id);
	}

	agentsList() {
		return this.runtime.agentsList();
	}

	agentsGet(id: string) {
		return this.runtime.agentsGet(id);
	}

	agentsEnsureLive(id: string, options?: { parentSessionFile?: string }) {
		return this.runtime.agentsEnsureLive(id, options);
	}

	agentsPrompt(id: string, text: string, options?: { deliverAs?: "steer" | "followUp" }) {
		return this.runtime.agentsPrompt(id, text, options);
	}

	exec(command: string, args: string[], options?: ExecOptions) {
		return execCommand(command, args, options?.cwd ?? this.cwd, options);
	}

	getActiveTools(): string[] {
		return this.runtime.getActiveTools();
	}

	getAllTools(): ToolInfo[] {
		return this.runtime.getAllTools();
	}

	setActiveTools(toolNames: string[]): Promise<void> {
		return this.runtime.setActiveTools(toolNames);
	}

	getCommands() {
		return this.runtime.getCommands();
	}

	setModel(model: Model): Promise<boolean> {
		return this.runtime.setModel(model);
	}

	getThinkingLevel(): ThinkingLevel | undefined {
		return this.runtime.getThinkingLevel();
	}

	setThinkingLevel(level: ThinkingLevel, persist?: boolean): void {
		this.runtime.setThinkingLevel(level, persist);
	}

	getServiceTiers(): Readonly<ServiceTierByFamily> {
		return { ...this.runtime.getServiceTiers() };
	}

	setServiceTier(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		if (!isServiceTierFamily(family) || (tier !== undefined && !isServiceTierForFamily(family, tier))) {
			throw new TypeError(`Invalid service tier "${String(tier)}" for family "${String(family)}"`);
		}
		this.runtime.setServiceTier(family, tier);
	}

	getSessionName(): string | undefined {
		return this.runtime.getSessionName();
	}

	setSessionName(name: string): Promise<void> {
		return this.runtime.setSessionName(name);
	}

	registerProvider(name: string, config: ProviderConfig): void {
		this.extension.registersProviders = true;
		// The provider's stream, model fetch, login and usage functions are this extension's code that core calls.
		const bound = bindExtensionOptions(config, this.runtime) ?? config;
		this.runtime.registerProvider(
			name,
			{
				...bound,
				...(config.oauth ? { oauth: bindExtensionOptions(config.oauth, this.runtime) } : {}),
				...(config.usage ? { usage: bindExtensionMembers(config.usage, this.runtime) } : {}),
			},
			this.extension.path,
		);
	}

	unregisterProvider(name: string): void {
		this.runtime.unregisterProvider(name, this.extension.path);
	}
}

/**
 * Hash the module before import. Prepared factories keep this value, so rebinding cannot accidentally name bytes
 * that changed on disk after the code was loaded. Inline factories have no module file.
 */
async function extensionModuleHash(resolvedPath: string): Promise<string | undefined> {
	try {
		return new Bun.CryptoHasher("sha256").update(await Bun.file(resolvedPath).bytes()).digest("hex");
	} catch {
		return undefined;
	}
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	return {
		path: extensionPath,
		resolvedPath,
		handlers: new Map(),
		tools: new Map(),
		toolRegistrationListeners: new Set(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

/**
 * Runs an extension factory with provider registration rollback on failure.
 * Restores the complete registration queue when the factory throws because an
 * extension may unregister entries queued by an earlier extension.
 */
async function runExtensionFactory(
	factory: ExtensionFactory,
	api: ExtensionAPI,
	runtime: IExtensionRuntime,
): Promise<void> {
	const providerRegistrationCheckpoint = [...runtime.pendingProviderRegistrations];

	try {
		// A factory run again on reload may read a view it kept from an earlier session: a guard failure it lets escape
		// is recorded once the runner has set the recorder, before the loader turns the throw into a load error.
		await bindExtensionFunction(factory, runtime)(api);
	} catch (error) {
		runtime.pendingProviderRegistrations.splice(
			0,
			runtime.pendingProviderRegistrations.length,
			...providerRegistrationCheckpoint,
		);
		throw error;
	}
}

/**
 * Import one extension module and resolve its factory without binding it to a session. The prepared extension keeps
 * the path and scope of `input`'s entry (a bare path is `explicit`, see {@link toExtensionPathEntry}).
 */
export async function importExtensionModule(
	input: string | ExtensionPathEntry,
	cwd: string,
): Promise<PreparedExtension> {
	const { path: extensionPath, scope } = toExtensionPathEntry(input);
	const resolvedPath = resolvePath(extensionPath, cwd);
	try {
		const moduleHash = await extensionModuleHash(resolvedPath);
		const module = (await withHostGuard(() => loadLegacyPiModule(resolvedPath))) as LoadedExtensionModule;
		const factory = getExtensionFactory(module);

		if (typeof factory !== "function") {
			return {
				path: extensionPath,
				scope,
				factory: null,
				resolvedPath,
				error: `Extension does not export a valid factory function: ${extensionPath}`,
			};
		}

		return { path: extensionPath, scope, factory, resolvedPath, moduleHash, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			path: extensionPath,
			scope,
			factory: null,
			resolvedPath,
			error: `Failed to load extension: ${message}`,
		};
	}
}

async function bindExtension(
	extensionPath: string,
	imported: PreparedExtension,
	cwd: string,
	eventBus: EventBus,
	runtime: IExtensionRuntime,
): Promise<{ extension: Extension | null; error: string | null }> {
	const factory = imported.factory;
	if (imported.error !== null || factory === null) {
		return { extension: null, error: imported.error };
	}
	try {
		const extension = createExtension(extensionPath, imported.resolvedPath);
		extension.moduleHash = imported.moduleHash;
		// A host's inline factory has no module path: a child session rebinds it at `inline` scope, under the owner
		// that factory already has.
		const owner = imported.scope === "inline" ? inlineReducerOwner(factory, extensionPath) : imported.resolvedPath;
		const api = new ConcreteExtensionAPI(extension, runtime, cwd, eventBus, owner);
		await withHostGuard(() => runExtensionFactory(factory, api, runtime));

		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/** Inline factories have no module path: their ownership lasts for that factory, not for its display name. */
const inlineReducerOwners = new WeakMap<ExtensionFactory, string>();

/**
 * The reducer owner of inline factory `factory`: the process-local identity its first binding gave it, kept for every
 * later binding of the same factory (a child session's included), whatever its display name; another factory under
 * the same `name` gets its own.
 */
function inlineReducerOwner(factory: ExtensionFactory, name: string): string {
	let owner = inlineReducerOwners.get(factory);
	if (owner === undefined) {
		owner = `${name} (${crypto.randomUUID()})`;
		inlineReducerOwners.set(factory, owner);
	}
	return owner;
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: IExtensionRuntime,
	name = "<inline>",
): Promise<Extension> {
	const extension = createExtension(name, name);
	const api = new ConcreteExtensionAPI(extension, runtime, cwd, eventBus, inlineReducerOwner(factory, name));
	await runExtensionFactory(factory, api, runtime);
	return extension;
}

/**
 * Load extensions from path entries; each prepared extension keeps its entry's scope, and a bare path is `explicit`.
 *
 * Module import (the dominant cold-start cost — file I/O plus module
 * evaluation) runs concurrently across extensions; factory binding then runs
 * sequentially in the original path order, so registration semantics
 * (last-wins collisions, shared runtime flag defaults) stay deterministic.
 */
export async function loadExtensions(
	entries: readonly (string | ExtensionPathEntry)[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: IExtensionRuntime,
): Promise<LoadExtensionsResult> {
	const preparedExtensions = await Promise.all(entries.map(entry => importExtensionModule(entry, cwd)));
	return bindPreparedExtensions(preparedExtensions, cwd, eventBus, runtime);
}

/**
 * Bind previously imported extension factories. A fresh session runtime is
 * created unless `runtime` is given: deferred startup extensions bind into the
 * live session's runtime so they share its flag values and wired actions. A
 * host-built prepared extension with no scope is bound and returned as `explicit`.
 */
export async function bindPreparedExtensions(
	preparedInputs: readonly PreparedExtensionInput[],
	cwd: string,
	eventBus?: EventBus,
	runtime: IExtensionRuntime = new ExtensionRuntime(),
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const resolvedEventBus = eventBus ?? new EventBus();
	const preparedExtensions = preparedInputs.map(prepared => toExtensionPathEntry(prepared));

	for (const prepared of preparedExtensions) {
		const { extension, error } = await bindExtension(prepared.path, prepared, cwd, resolvedEventBus, runtime);

		if (error) {
			errors.push({ path: prepared.path, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
		}
	}

	return {
		extensions,
		errors,
		runtime,
		preparedExtensions,
	};
}

/** Whether a file name is a JS/TS module the loader imports; hook factories and directory scans use it. */
export function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

const CONFIGURED_EXTENSION_DIRECTORY_OPTIONS = {
	indexNames: ["index.ts", "index.js"],
	isScanFile: isExtensionFile,
	throwUnexpectedStatErrors: true,
	onReadError: (filePath: string, error: unknown) => {
		logger.warn("Failed to resolve extension directory", { path: filePath, error: String(error) });
	},
};

async function discoverHooksInPackageRoot(root: string): Promise<string[]> {
	const hooks: string[] = [];
	for (const hookType of ["pre", "post"]) {
		const hookDir = path.join(root, "hooks", hookType);
		let entries: fs1.Dirent[];
		try {
			entries = await fs.readdir(hookDir, { withFileTypes: true });
		} catch (err) {
			if (isEnoent(err) || isEacces(err) || hasFsCode(err, "ENOTDIR") || hasFsCode(err, "EPERM")) continue;
			throw err;
		}
		for (const entry of entries) {
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				hooks.push(path.join(hookDir, entry.name));
			}
		}
	}
	return hooks;
}

/**
 * Extension module entry from an installed plugin manifest or a configured
 * `extensions` path — the lanes {@link discoverExtensionPaths} appends after
 * native capability discovery. `/extensions` lists the toggleable ones beside
 * native modules so the dashboard shows what the loader actually loads.
 */
export interface PackageExtensionModule {
	/** Entry file; a missing configured path keeps its resolved spelling so the loader reports it. */
	path: string;
	/** Plugin install scope, or the provenance of the configured paths. */
	level: "user" | "project";
	/**
	 * Whether `disabledExtensions` (`extension-module:<name>`) gates the entry.
	 * False for configured file paths, which load regardless of that list.
	 */
	toggleable: boolean;
}

/**
 * List installed-plugin entries (when `plugins` is set) followed by configured
 * path entries, in load order. Configured directories expand through their
 * manifest, index, or one-level scan.
 *
 * @throws When a configured path exists but cannot be stat'ed (anything but ENOENT).
 */
export async function listPackageExtensionModules(
	configuredPaths: readonly string[],
	cwd: string,
	options: { plugins: boolean; configuredLevel?: "user" | "project" },
): Promise<PackageExtensionModule[]> {
	const modules: PackageExtensionModule[] = [];
	if (options.plugins) {
		for (const plugin of await getEnabledPlugins(cwd)) {
			for (const entry of resolvePluginExtensionPaths(plugin)) {
				modules.push({ path: entry, level: plugin.scope, toggleable: true });
			}
		}
	}

	const level = options.configuredLevel ?? "user";
	for (const configuredPath of configuredPaths) {
		const resolved = resolvePath(configuredPath, cwd);

		let stat: fs1.Stats | null = null;
		try {
			stat = await fs.stat(resolved);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}

		if (stat?.isDirectory()) {
			for (const entry of resolveExtensionDirectory(resolved, CONFIGURED_EXTENSION_DIRECTORY_OPTIONS).files) {
				modules.push({ path: entry, level, toggleable: true });
			}
			continue;
		}

		modules.push({ path: resolved, level, toggleable: false });
	}
	return modules;
}

/**
 * Discover the extensions to load, each as its path and the scope it was found
 * at, without importing or binding factories. Hot path on session startup — the
 * scan walks native `.omp`/`.pi` extension capabilities, JS/TS hook factories,
 * the installed-plugin tree, and any configured paths.
 *
 * The root session imports these paths once and forwards prepared factories to
 * subagents. Each child rebinds fresh Extension instances to its OWN
 * ExtensionAPI (cwd, eventBus, runtime) without re-evaluating the module graph.
 */
export interface DiscoverExtensionPathOptions {
	/** Include ambient native extensions, hooks, and installed plugins. */
	ambient?: boolean;
	/** Include ambient hook factories. Disable for read-only catalog commands. */
	includeAmbientHooks?: boolean;
}

/**
 * The key discovery counts an extension path once by: its real file, so a symlink and its target load once (an
 * extensions/ symlink plus the same file passed with --extension); a missing path keeps its lexical key so the
 * loader still reports it.
 */
export async function extensionPathKey(extPath: string): Promise<string> {
	const resolved = path.resolve(extPath);
	return fs.realpath(resolved).catch(() => resolved);
}

export async function discoverExtensionPaths(
	configuredPaths: string[],
	cwd: string,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<ExtensionPathEntry[]> {
	const entries: ExtensionPathEntry[] = [];
	/** Each entry by its key, so a file found again keeps the one entry. */
	const byKey = new Map<string, ExtensionPathEntry>();
	const disabled = new Set(disabledExtensionIds ?? []);
	const loadOptions = disabledExtensionIds ? { cwd, disabledExtensions: disabledExtensionIds } : { cwd };

	const isDisabledName = (name: string): boolean => disabled.has(`extension-module:${name}`);

	const addPath = async (extPath: string, scope: ExtensionScope): Promise<void> => {
		const key = await extensionPathKey(extPath);
		const found = byKey.get(key);
		if (!found) {
			const entry = { path: extPath, scope };
			byKey.set(key, entry);
			entries.push(entry);
		} else if (found.scope === "project") {
			// A file found at project level and at another level is not a project's own.
			found.scope = scope;
		}
	};

	const ambient = options.ambient !== false;
	if (ambient) {
		// 1. Discover extension modules via capability API (native .omp/.pi only).
		// Scope the load to the native provider — the extension-module capability
		// also has claude/codex/gemini/opencode providers, and their items were
		// discarded here anyway (see #4198). The provider filter skips the walk
		// entirely instead of running four foreign directory scans and dropping
		// the results.
		const discovered = await loadCapability<ExtensionModule>(extensionModuleCapability.id, {
			...loadOptions,
			providers: ["native"],
		});
		for (const ext of discovered.items) {
			await addPath(ext.path, ext.level);
		}
	}

	// 2. Discover JS/TS hook factories and bind them through the extension
	// runner, which owns the current runtime event bus. Non-ambient discovery
	// scans only this invocation's configured package roots; it must not consult
	// settings, installed packages, or process-global CLI injection state.
	if (ambient) {
		if (options.includeAmbientHooks !== false) {
			const hooks = await loadCapability<Hook>(hookCapability.id, loadOptions);
			for (const hook of hooks.items.filter(item => isExtensionFile(path.basename(item.path)))) {
				// A hook of an explicit or configured package root is explicit, as that root's module entries are at
				// step 4; a native or installed-plugin hook keeps its level.
				await addPath(hook.path, isOwnPackageRootHook(hook._source) ? "explicit" : hook.level);
			}
		}
	} else {
		for (const configuredPath of configuredPaths) {
			for (const hookPath of await discoverHooksInPackageRoot(resolvePath(configuredPath, cwd))) {
				if (isDisabledName(getExtensionNameFromPath(hookPath))) continue;
				await addPath(hookPath, "explicit");
			}
		}
	}

	// 3. Installed-plugin entries (ambient only), at their plugin's scope.
	for (const module of await listPackageExtensionModules([], cwd, { plugins: ambient })) {
		if (module.toggleable && isDisabledName(getExtensionNameFromPath(module.path))) continue;
		await addPath(module.path, module.level);
	}
	// 4. Explicitly configured paths, never a project's own whatever level their setting came from. Configured file
	// paths bypass the disabled-name filter.
	for (const module of await listPackageExtensionModules(configuredPaths, cwd, { plugins: false })) {
		if (module.toggleable && isDisabledName(getExtensionNameFromPath(module.path))) continue;
		await addPath(module.path, "explicit");
	}

	return entries;
}

/**
 * Discover and load extensions from standard locations. Composed of
 * {@link discoverExtensionPaths} (FS scan) + {@link loadExtensions}
 * (per-session binding).
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	eventBus?: EventBus,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<LoadExtensionsResult> {
	const paths = await discoverExtensionPaths(configuredPaths, cwd, disabledExtensionIds, options);
	return loadExtensions(paths, cwd, eventBus);
}
