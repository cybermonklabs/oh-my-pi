/**
 * Worker side of the MCP manager bridge: {@link RemoteMCPManager} implements
 * {@link MCPManagerApi} over the main thread's manager (remote-object kind
 * {@link MCP_MANAGER_KIND}). Workers never own MCP connections: every tool call,
 * resource read and change subscription runs on main.
 */
import type { TSchema } from "@oh-my-pi/pi-ai";
import type { MCPToolDetails } from "../../tools/details/mcp";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import type {
	MCPManagerApi,
	MCPMountOptions,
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
	/** Subscribe; the returned unsubscribe is synchronous for the worker. */
	onToolsChanged: RpcMethod<[listener: () => void], () => void>;
	onNotification: RpcMethod<[listener: McpNotificationListener], () => void>;
	connectedServers: RpcMethod<[], string[]>;
	serverResources: RpcMethod<
		[name: string],
		{ resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined
	>;
	ensureServerResources: RpcMethod<[name: string], void>;
	waitForPendingConnections: RpcMethod<[], void>;
	readServerResource: RpcMethod<
		[name: string, uri: string, options: MCPInputRequestOptions | undefined],
		MCPResourceReadResult | undefined
	>;
	serverInstructions: RpcMethod<[], Map<string, string>>;
	/** Subscribe to `serverInstructions` changes; the returned unsubscribe is synchronous for the worker. */
	onServerInstructionsChanged: RpcMethod<[listener: () => void], () => void>;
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
	 * Main's server instructions as this worker last read them. A session reads them at every step of a turn, where a
	 * blocking read would wait for main's event loop. So only the first read blocks (a session makes it when it builds
	 * its system prompt); it also subscribes to main's changes, and each change starts a read that does not block. A
	 * step that runs before that read lands sees the instructions as they were.
	 */
	#instructions: Map<string, string> | undefined;
	#instructionsWatched = false;
	/** Changes main reported; the read of an earlier change does not replace a later one's. */
	#instructionsChanges = 0;

	constructor(remote: RemoteObject<McpManagerProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	getServerInstructions(): Map<string, string> {
		if (!this.#instructionsWatched) {
			this.#remote.callSync("onServerInstructionsChanged", () => this.#readChangedInstructions());
			this.#instructionsWatched = true;
		}
		this.#instructions ??= this.#remote.callSync("serverInstructions");
		return new Map(this.#instructions);
	}

	#readChangedInstructions(): void {
		const change = ++this.#instructionsChanges;
		this.#remote.call("serverInstructions").then(
			instructions => {
				if (change === this.#instructionsChanges) this.#instructions = instructions;
			},
			() => {
				// Not read (the link is closing): the next read asks main again.
				if (change === this.#instructionsChanges) this.#instructions = undefined;
			},
		);
	}

	/** `scope`'s current tools; the views cross only when main's tool views changed since this scope's last call. */
	getTools(scope?: MCPToolScope): CustomTool<TSchema, MCPToolDetails>[] {
		const cached = this.#toolsByScope.get(scope);
		const reply = this.#remote.callSync("tools", cached?.version ?? 0, scope);
		if (!reply.tools) return cached?.tools ?? [];
		this.#toolsByScope.set(scope, { version: reply.version, tools: reply.tools });
		return reply.tools;
	}

	/** Closes the view on main and drops this worker's cached copy of it. */
	closeToolScope(scope: MCPToolScope): MCPToolGrant[] {
		const grants = this.#remote.callSync("closeToolScope", scope);
		this.#toolsByScope.delete(scope);
		return grants;
	}
}
