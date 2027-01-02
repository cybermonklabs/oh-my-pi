/**
 * Worker side of the MCP manager bridge: {@link RemoteMCPManager} implements
 * {@link MCPManagerApi} over the main thread's manager (remote-object kind
 * {@link MCP_MANAGER_KIND}). Workers never own MCP connections: every tool call,
 * resource read and change subscription runs on main.
 */
import type { TSchema } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { MCPToolDetails } from "../../tools/details/mcp";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import type {
	MCPManagerApi,
	MCPMountOptions,
	MCPResourceCatalog,
	MCPServerDetail,
	MCPServerSummary,
	MCPToolGrant,
	MCPToolScope,
} from "../../mcp/manager";
import type {
	MCPInputRequestOptions,
	MCPResource,
	MCPResourceReadResult,
	MCPResourceTemplate,
	MCPServerConfig,
} from "../../mcp/types";
import { type RemoteObject, remoteClass, type RpcMethod } from "../rpc";
import { localUnsubscribe, type WireUnsubscribe } from "./support";

/** Remote-object kind of a main-thread `MCPManager`. */
export const MCP_MANAGER_KIND = "mcp-manager";

/** Listener for server notification frames. */
export type McpNotificationListener = (serverName: string, method: string, params: unknown) => void;

/** Reply to {@link McpManagerProtocol.tools}. */
export interface McpToolsReply {
	/** Version of main's tool views; it changes whenever any session's view may have. */
	readonly version: number;
	/** The current tools; omitted when the caller already holds `version`. */
	readonly tools?: CustomTool<TSchema, MCPToolDetails>[];
}

/** Protocol a {@link RemoteMCPManager} speaks to its main-thread manager. */
export type McpManagerProtocol = {
	/** One scope's tools as plain cross-thread views (data + `execute` running on main), unless `knownVersion` is current. */
	tools: RpcMethod<[knownVersion: number, scope: MCPToolScope | undefined], McpToolsReply>;
	openToolScope: RpcMethod<[scope: MCPToolScope, seed: MCPToolScope | null | undefined], boolean>;
	closeToolScope: RpcMethod<[scope: MCPToolScope], MCPToolGrant[]>;
	grantToolScope: RpcMethod<[scope: MCPToolScope, tools: readonly MCPToolGrant[]], void>;
	/** Attribute a tool call; the returned release is synchronous for the worker. */
	trackToolCall: RpcMethod<[scope: MCPToolScope, toolCallId: string], () => void>;
	/** {@link trackToolCall} for a call inside a turn: neither the attribution nor its release waits for main. */
	trackToolCallAsync: RpcMethod<[scope: MCPToolScope, toolCallId: string], WireUnsubscribe>;
	/** Subscribe; the returned unsubscribe is synchronous for the worker. */
	onToolsChanged: RpcMethod<[listener: () => void], () => void>;
	onNotification: RpcMethod<[listener: McpNotificationListener], () => void>;
	connectedServers: RpcMethod<[], string[]>;
	serverResources: RpcMethod<
		[name: string],
		{ resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined
	>;
	/** Every connected server's catalog, read in one handler on main, so the names and catalogs come from one moment. */
	resourceCatalogs: RpcMethod<[], MCPResourceCatalog[]>;
	ensureServerResources: RpcMethod<[name: string], void>;
	waitForPendingConnections: RpcMethod<[], void>;
	readServerResource: RpcMethod<
		[name: string, uri: string, options: MCPInputRequestOptions | undefined],
		MCPResourceReadResult | undefined
	>;
	/** The instructions and the dormant servers, read in one handler on main, so the two come from one moment. */
	serverInstructionsState: RpcMethod<[], { instructions: Map<string, string>; dormant: string[] }>;
	reconcileBrowserFilter: RpcMethod<[enabled: boolean], void>;
	mountServer: RpcMethod<
		[name: string, config: MCPServerConfig | undefined, options: MCPMountOptions | undefined],
		MCPServerSummary
	>;
	unmountServer: RpcMethod<[name: string], void>;
	restartServer: RpcMethod<[name: string], MCPServerSummary>;
	listServers: RpcMethod<[], MCPServerSummary[]>;
	describeServer: RpcMethod<[name: string], MCPServerDetail | undefined>;
};

/** Worker-side proxy of one main-thread `MCPManager`. */
export class RemoteMCPManager
	extends remoteClass<McpManagerProtocol>()({
		openToolScope: "callSync",
		grantToolScope: "callSync",
		trackToolCall: "callSync",
		addToolsChangedListener: ["callSync", "onToolsChanged"],
		addNotificationListener: ["callSync", "onNotification"],
		getConnectedServers: ["callSync", "connectedServers"],
		getServerResources: ["callSync", "serverResources"],
		getResourceCatalogsAsync: ["call", "resourceCatalogs"],
		ensureServerResources: "call",
		waitForPendingConnections: "call",
		readServerResource: "call",
		reconcileBrowserFilter: "call",
		mountServer: "call",
		unmountServer: "call",
		restartServer: "call",
		listServers: "callSync",
		describeServer: "callSync",
	})
	implements MCPManagerApi
{
	readonly #remote: RemoteObject<McpManagerProtocol>;
	/** Each scope's tool views at the version main last sent them; absent before the first fetch. */
	#toolsByScope = new Map<
		MCPToolScope | undefined,
		{ version: number; tools: CustomTool<TSchema, MCPToolDetails>[] }
	>();
	/**
	 * The scopes with a tools fetch out, each with how many fetches are out and how often it closed since the first
	 * of them. A reply asked for before its scope closed does not bring back the copy the close dropped.
	 */
	#toolFetches = new Map<MCPToolScope | undefined, { out: number; closes: number }>();

	/**
	 * Main's server instructions as this worker last read them, empty before the first read lands. A session reads
	 * them at every step of a turn, where a blocking read would wait for main's event loop, so no read here blocks:
	 * {@link refreshServerInstructions} asks main without waiting, and a session calls it when it starts and at each
	 * step boundary. A change on main reaches this copy at the first refresh main answers after it.
	 */
	#instructions = new Map<string, string>();
	/** Main's lazy servers that wait for their first use, read with {@link #instructions}. */
	#dormant = new Set<string>();
	/** The refresh main has not answered yet; a second caller shares it. */
	#instructionsRead: Promise<boolean> | undefined;

	constructor(remote: RemoteObject<McpManagerProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	getServerInstructions(): Map<string, string> {
		return new Map(this.#instructions);
	}

	/** Answers from the copy {@link refreshServerInstructions} keeps: false before the first read lands. */
	isServerDormant(name: string): boolean {
		return this.#dormant.has(name);
	}

	/**
	 * Reads main's server instructions, and which servers are dormant, into this worker's copy; resolves whether the
	 * copy changed. One read is in flight at a time. A read main does not answer (the link is closing) keeps the copy,
	 * and the next refresh asks again.
	 */
	refreshServerInstructions(): Promise<boolean> {
		this.#instructionsRead ??= this.#remote.call("serverInstructionsState").then(
			({ instructions, dormant }) => {
				this.#instructionsRead = undefined;
				const dormantNow = new Set(dormant);
				const changed =
					!sameInstructions(this.#instructions, instructions) ||
					dormantNow.size !== this.#dormant.size ||
					dormant.some(name => !this.#dormant.has(name));
				if (changed) {
					this.#instructions = instructions;
					this.#dormant = dormantNow;
				}
				return changed;
			},
			error => {
				this.#instructionsRead = undefined;
				logger.debug("MCP server instructions not read from main", { error: String(error) });
				return false;
			},
		);
		return this.#instructionsRead;
	}

	/** `scope`'s current tools; the views cross only when main's tool views changed since this scope's last call. */
	getTools(scope?: MCPToolScope): CustomTool<TSchema, MCPToolDetails>[] {
		const cached = this.#toolsByScope.get(scope);
		return this.#keepTools(scope, cached, this.#remote.callSync("tools", cached?.version ?? 0, scope));
	}

	/** {@link getTools} without holding this thread while main's event loop is busy. */
	async getToolsAsync(scope?: MCPToolScope): Promise<CustomTool<TSchema, MCPToolDetails>[]> {
		const cached = this.#toolsByScope.get(scope);
		let fetch = this.#toolFetches.get(scope);
		if (!fetch) {
			fetch = { out: 0, closes: 0 };
			this.#toolFetches.set(scope, fetch);
		}
		fetch.out++;
		const closes = fetch.closes;
		let reply: McpToolsReply;
		try {
			reply = await this.#remote.call("tools", cached?.version ?? 0, scope);
		} finally {
			if (--fetch.out === 0) this.#toolFetches.delete(scope);
		}
		if (fetch.closes !== closes) return reply.tools ?? cached?.tools ?? [];
		return this.#keepTools(scope, cached, reply);
	}

	/** The tools `reply` gives for `scope`; a reply older than the copy held now leaves that copy. */
	#keepTools(
		scope: MCPToolScope | undefined,
		asked: { version: number; tools: CustomTool<TSchema, MCPToolDetails>[] } | undefined,
		reply: McpToolsReply,
	): CustomTool<TSchema, MCPToolDetails>[] {
		if (!reply.tools) return asked?.tools ?? [];
		const held = this.#toolsByScope.get(scope);
		if (!held || held.version <= reply.version) {
			this.#toolsByScope.set(scope, { version: reply.version, tools: reply.tools });
		}
		return reply.tools;
	}

	async trackToolCallAsync(scope: MCPToolScope, toolCallId: string): Promise<() => void> {
		return localUnsubscribe(await this.#remote.call("trackToolCallAsync", scope, toolCallId));
	}

	/** Closes the view on main and drops this worker's cached copy of it. */
	closeToolScope(scope: MCPToolScope): MCPToolGrant[] {
		const grants = this.#remote.callSync("closeToolScope", scope);
		this.#toolsByScope.delete(scope);
		const fetch = this.#toolFetches.get(scope);
		if (fetch) fetch.closes++;
		return grants;
	}
}

function sameInstructions(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
	if (left.size !== right.size) return false;
	for (const [name, text] of left) if (right.get(name) !== text) return false;
	return true;
}
