# MCP runtime lifecycle

How MCP servers are discovered, hosted, shared between sessions, exposed as tools, and stopped.

## Lifecycle at a glance

1. **Discovery** (`loadAllMCPConfigs`) resolves server configs from capability sources and filters disabled, project-level, browser, and Exa entries that the session's native Exa search already covers.
2. **Connect** (`MCPManager.connectServers`): for each server the session resolves credentials, asks the **MCP host** for the server's protocol era, attaches a tunnel to the server's host unit, and reads `server/discover` and `tools/list` over it.
3. **Host** (`src/mcp/host/`, served by the daemon's `mcp` module or in-process): owns every server process and remote connection. It answers discovery and list requests from a shared store and starts a server only when a request needs it.
4. **Startup window**: `connectServers` waits up to `mcp.startupTimeoutMs` (250 ms). Servers that answered contribute tools; the rest are merged when they are ready.
5. **Live session**: list changes arrive as notifications on the tunnel; `/mcp reload` rediscovers; `/mcp reconnect <name>` restarts one server.
6. **Teardown**: closing a link releases the session's lease on the unit. Units and processes nobody holds are stopped by the host.

A session never spawns an MCP server, opens an HTTP connection to one, or performs an `initialize` handshake. It speaks MCP 2026-07-28 to the host and nothing else.

## Session side

### Discovery and startup

`createAgentSession()` (`src/sdk.ts`) starts MCP when `enableMCP` is true and tool names are not restricted. A supplied `mcpManager` is reused without discovery. Otherwise:

- **Headless/SDK**: awaits `discoverAndLoadMCPTools()`. Print mode then waits for every configured server to list tools or fail before its first prompt, bounded by `OMP_MCP_TIMEOUT_MS` (default 30 s; `0` waits indefinitely); `OMP_MCP_REQUIRE_READY=1` exits 1 instead of warning.
- **Interactive** (`hasUI: true`): constructs `MCPManager` at once and runs `discoverAndConnect()` in the background. The first turn waits up to 1.5 s for it.

Sessions that bind process state hold `holdSharedMcp(mcp.shared)` for their lifetime; that hold decides whether links attach to the daemon or to the in-process host. With no hold (embedders, tests, `omp read`) the in-process host is used.

Discovery failures are isolated: a config discovery exception yields an empty tool set and one synthetic `.mcp.json` error; a failing server yields an entry in the `errors` map while the others continue.

### Connect pipeline

For each server, `connectServers()`:

1. validates the config (`validateServerConfig`),
2. resolves OAuth credentials and `!command`/environment values (`#resolveAuthConfig`),
3. builds an `McpServerSpec` (`buildServerSpec`): absolute cwd, declared env, complete spawn environment, or URL and final headers,
4. `connectToServer()`: creates a `HostLink`, which resolves the server's era, attaches to its unit and sends its roots; then `server/discover` gives capabilities, server info and instructions,
5. `listTools()`, then resources, templates and prompts in the background,
6. opens one list-change subscription; resource subscriptions are opened when `mcp.notifications` is on.

Discovery and list requests carry the `stale-ok` hint, so a server the host already knows answers within the startup window without a process. A stale entry is served at once and revalidated by the host; a difference arrives as a list-change notification. A server the host has never seen is probed first, which takes as long as the server takes to start.

A server that has not answered by the end of the startup window contributes nothing until it does, and then registers through the manager's tools-changed callback.

### Lazy servers

A server with `lazy: true` stops after validation. It gets no link, resolves no credentials and emits no `connecting` event, and `waitForStartup` leaves it out. `connectServers()` keeps its unresolved config and publishes the tools it had when it last connected, as `MCPTool`s over a `DormantMCPServer` instead of a connection.

- **Where the tools come from**: `MCPToolCache` (`mcp_tools:<name>` in agent.db). Every connect and tool refresh of a configured server writes it, lazy or not, so a server can become lazy later; a dormant start renews the 30-day expiry. The entry holds a hash of the unresolved config without `lazy`, `enabled`, `timeout`, `requestIdFormat` and `instructions`, and another hash is a miss. The host's store does not serve here: its key needs the resolved credentials. With no entry the server has no tools until `/mcp reconnect` or `/mcp test` connects it.
- **First call**: runs `reconnectServer(name)`, which concurrent calls share, waits until the owning session holds the server's own tools, then sends the call. From there the server is an ordinary connection; its instructions reach the model as a notice before the next request. A failed start fails the call and leaves the tools in place, so a later call starts the server again.
- **Processes of a first call**: one, when the host knows the protocol era of a stdio server. Otherwise the call waits for the era probe too, which starts up to two short-lived processes before the server's own: at the first start on a host, and for a handshake-era server again once its verdict is older than 7 days. A server that asks for an approval when it starts can then ask more than once.
- **Dormant again**: `/mcp reload`, a cwd change and a settings change drop the connection and publish the cached tools again. The model keeps the instructions it was told; a dormant server does not withdraw them.
- **Status**: `getConnectionStatus` stays `disconnected`. `listServers()` and `describeServer()` set `dormant` while no start has failed, and `/mcp list`, `/extensions` and `o2ctl mcp` then say that the server starts on first use, or, while no tools are known, that it is not started.
- Mounts ignore `lazy`: mounting is a request to connect.

### Manager state

`MCPManager` keeps connections, pending connects, tools in stable name order, source metadata, unresolved configs (so reconnect can re-resolve credentials), listeners, per-session tool scopes, tracked resource subscriptions, and the latest upstream status per server. Each manager owns one instance id, sent with every attach; it identifies the manager's private unit for handshake-era remote servers.

`getConnectionStatus(name)` reports `connected` once discovery and `tools/list` succeeded on the link's current attachment, `connecting` during a connect, reconnect or re-attach, and `disconnected` otherwise; `waitForStartup` and print-mode readiness use the same test, so a server whose reload failed is not counted as ready even though its previous tools stay registered. `getServerRuntime(name)` returns the host's view (`McpUpstreamStatus`): era, `idle`/`starting`/`running`/`failed`, pid, how many sessions are attached, and the last exit. `/mcp list` shows it.

### Tool calls

`MCPTool` calls through the connection's link. Deadlines, progress-based deadline extension and abort live in the link; on abort or deadline it sends `notifications/cancelled`. A call is sent again, once, after a reconnect only when the failure carries proof that it was never sent (`requestSent: false`): the link or upstream was not connected, the host could not start the upstream, the connection could not be opened, or the call failed while it still waited for a re-attach, the tool's schema or room in the tunnel. Any other failure, and a tool-result auth challenge, which may trigger the auth handler, makes the result an unknown outcome (`details.mcpOutcome: "unknown"`); the call is never sent again, and whatever the failure repaired serves the next call. An unsent failure reports `mcpOutcome: "not_sent"`. The one call sent again after it reached the server is one refused with `HeaderMismatch`, which MCP 2026-07-28 defines as refused before the tool runs: the host fetches the tool list and sends it once more.

### Reconnect

There is no reconnect ladder or crash breaker in the session; restarting servers is the host's job. Only a lost remote server is tried again without being asked.

- `reconnectServer(name, { manual })` re-resolves credentials. If they changed, the link retargets to the new identity. A manual reconnect (`/mcp reconnect`) additionally sends `omp/restart`, which stops the upstream and clears the host's crash guard; automatic recovery never restarts an upstream, because a modern one is shared with other sessions. Then discovery and catalogs are reloaded.
- If the tunnel is lost (daemon restart), the link fails its in-flight requests as non-retryable, re-attaches, re-sends its roots, and the manager re-opens subscriptions and reloads catalogs.
- A 401/403 from a remote server, including one from the first era probe, calls the manager's refresh hook once; fresh headers retarget the link. A request other than a tool call is then retried once; a refused tool call fails with an unknown outcome, and the next call uses the fresh headers. A step-up challenge (`403` with `insufficient_scope`) asks for consent the same way: the scope granted serves the next call. Resource subscriptions of the old identity are not replayed; the manager re-derives them from the reloaded catalog.
- A handshake-era HTTP server that expired its session answers 404: the host retires that session, the call fails with an unknown outcome, and the next call opens a new session.
- A lost `http` or `sse` server gets one quiet attempt after 15 s, with the pause doubled up to 5 minutes, until it runs again, is disconnected or is configured anew (`MCPReconnectPolicy`). It is lost when a reconnect or the reload after a re-attach failed, when the host reports its upstream `failed` after it was connected, or when its startup sent no header because the header's `!command` returned no value. An attempt asks the server itself, not the host's store, runs header commands again, is shared by a reconnect requested meanwhile, and reports nothing until it succeeds. The timer does not keep the process alive. A stdio server, a dormant lazy server and any other server that never connected are not tried again.
- `/mcp test`, the OAuth discovery probe and other one-off connections pass `live: true`, which sends the `no-store` hint so every answer comes from the server, not the store.

### Notifications

The manager refreshes tools, resources or prompts on the corresponding list-change notification, forwards `notifications/resources/updated` for subscribed URIs, and fans every notification out to listeners (`addNotificationListener`), buffering up to 100 until the first listener attaches.

### Reload and cwd changes

`/mcp reload` runs `disconnectAll()`, clears prompt commands, rediscovers and rebinds tools. A working-directory change calls `setCwd()`, which re-points project config discovery, re-sends roots on every link and reconnects, since a stdio server's identity includes its working directory.

### Mounting servers at runtime

Agents mount servers from the embedded shell with `o2ctl mcp` ([bash-tool-runtime](bash-tool-runtime.md#o2ctl-mcp)), which calls `mountServer(name, config)` on the session's manager. Mounts are ephemeral: they live in memory on the shared `MCPManager`, are never written to config, and are visible to every session using that manager, subagents included.

- The connect is awaited directly, outside the `mcp.startupTimeoutMs` window and with no background retry. A connect or `tools/list` failure, or an abort, leaves nothing mounted and no host lease.
- A remote server that refuses for want of OAuth (with no `Authorization` header of its own) is authorized in an interactive session: the login page opens in a Tern browser block beside omp's pane, else in the system browser (URL also copied to the clipboard), the call waits for the login, and the mount is retried. The credential lands in the profile's url-keyed row (`reauthorizeMcpServer` with a session-owned definition), so no config file is written; `/mcp reauth <name>` works on mounts the same way. Elsewhere, or after a refused `--token`, the failure names `--token`/`--header` and `/mcp add`.
- A mount may not take the name of a configured server; `--replace` replaces only another mount. `mountServer(name, undefined)` instead activates a configured but inactive server for this process; it never loads project servers while `mcp.enableProjectConfig` is off.
- `/mcp reload` and plugin reloads reconnect mounts after rediscovery. When config now defines the same name, the config entry wins and the mount is dropped with a warning. Project-config reconciliation, browser filtering, built-in transforms, and `disabledServers` never disconnect a mount.
- A mount lasts until it is unmounted or the manager is disposed: `/new`, `/resume`, forks, and branches keep it (a fresh conversation's prompt advertises it). `/mcp list` shows mounts in their own section.

## Host side

### Units and eras

One host unit (`McpEndpoint`) is one upstream server. How it is shared follows the protocol era of the server, which the host probes once and records:

- **Modern** (answers `server/discover`): stateless by specification. One unit per identity serves every session, multiplexing their requests onto one process or origin.
- **Handshake-era** (needs `initialize`; includes `sse`): the server holds a session. Each manager gets its own unit, keyed by its instance id, and the host's legacy adapter holds the `initialize` session and presents it as a modern endpoint.

Identity (`mcpIdentity`): for stdio the command, arguments, working directory, declared `env`, and every inherited variable whose name looks like a credential or account selector; for remote servers the URL and all headers. A refreshed token is therefore another unit.

### What a unit does

- **Multiplexing**: request ids, progress tokens and subscription ids are isolated per link; a link's `_meta` (revision, capabilities, client info) reaches the server unchanged.
- **Store**: results of `server/discover`, the four list methods and `resources/read` are kept in a sqlite store shared by all units, honouring `ttlMs` and `cacheScope`. Handshake-era results, which declare no TTL, are kept for 30 days and reconciled whenever the server runs.
- **Lazy start**: opening a unit starts nothing. The upstream starts on the first request the store cannot answer.
- **Freshness**: after every start, on `stale-ok` hits past their TTL, and on upstream list-change notifications the host refetches and notifies every session subscribed to that list.
- **Subscriptions**: the unit holds one upstream list-change subscription while the server runs and fans it out; list-change subscriptions of sessions never start a server. Resource subscriptions are forwarded and keep the server running.
- **Crash guard**: after 5 failed starts or unexpected exits within 30 s the unit refuses to start for 30 s and fails requests with the last error; `omp/restart` clears it.

### Lifetime and garbage collection

| Resource | Ends when |
| --- | --- |
| A session's lease on a unit | its link closes, or the session process dies (leases are bound to the daemon connection) |
| A unit | nothing holds a lease for `mcp.idleStopMinutes` (modern) or at once (handshake-era); daemon shutdown |
| A modern server process | its unit stops, or it had no request in flight and no resource subscription for `mcp.idleStopMinutes`; the next request starts it again |
| A handshake-era server process | its unit stops, i.e. its last attached session disconnected or died (for a remote server, its one session); or it has only served lists and reads so far (no session state yet) and sat idle for `mcp.idleStopMinutes` |
| An upstream request | it is answered, or its link cancels or disconnects |
| A probe process | always, before the probe returns |
| Stored results | replaced on refetch, invalidated on list change, dropped after 30 days unread |

Subprocess units survive a daemon re-exec with their pipes; sessions re-attach afterwards.

### Where the host runs

`mcpHostAccess()` picks the daemon's `mcp` module when sharing is held on and the daemon advertises the module; otherwise, or on any error, the in-process host (`LocalMcpHost`) runs the same units inside the session, shared only between managers of that process and stopped with their last lease.

## Failure modes

| Scenario | Behavior |
| --- | --- |
| Config discovery throws | empty tool set plus a synthetic `.mcp.json` error; the session starts |
| Invalid server config | that server is skipped with a validation error |
| Server cannot start or connect | error recorded for that server; status `failed` with exit code and stderr tail; others continue |
| Lazy server cannot start | the call that needed it fails and names the server; its tools stay and the next call tries again |
| Server slower than the startup window | no tools at startup; they register when it answers |
| Server exits with requests in flight | those requests fail (non-retryable) with exit code and stderr; the next request starts a new process |
| Server crashes repeatedly | crash guard: requests fail immediately for 30 s; `/mcp reconnect` clears it |
| Remote server goes away after it was connected | calls fail while it is down; quiet attempts bring it back, also with nobody calling it |
| Remote server's first connect fails | it stays away until `/mcp reconnect`, unless a header's `!command` returned no value: then quiet attempts go on |
| Daemon restarts | links re-attach; in-flight requests fail and are not replayed |
| Daemon unreachable | the in-process host is used |
| Owning session disposed | its manager disconnects (bounded to 3 s); leases drop and the host collects what is unused |

## Implementation files

- [`src/mcp/manager.ts`](../packages/coding-agent/src/mcp/manager.ts) — connect flow, catalogs, tool scopes, reconnect, status.
- [`src/mcp/client.ts`](../packages/coding-agent/src/mcp/client.ts) — MCP 2026-07-28 operations: discover, lists, calls with input rounds, subscriptions.
- [`src/mcp/link.ts`](../packages/coding-agent/src/mcp/link.ts) — `HostLink`: tunnel, deadlines, cancellation, re-attach, auth retarget.
- [`src/mcp/protocol.ts`](../packages/coding-agent/src/mcp/protocol.ts) — revision constants, `_meta` keys, result types.
- [`src/mcp/host/contract.ts`](../packages/coding-agent/src/mcp/host/contract.ts) — server spec, identity, unit key and policy, tunnel extensions, host errors.
- [`src/mcp/host/endpoint.ts`](../packages/coding-agent/src/mcp/host/endpoint.ts) — the unit: multiplexing, store, lazy start, crash guard, subscriptions.
- [`src/mcp/host/peers.ts`](../packages/coding-agent/src/mcp/host/peers.ts) — modern peer, legacy adapter, era probe.
- [`src/mcp/host/store.ts`](../packages/coding-agent/src/mcp/host/store.ts) — era records and cached results.
- [`src/mcp/host/local.ts`](../packages/coding-agent/src/mcp/host/local.ts), [`access.ts`](../packages/coding-agent/src/mcp/host/access.ts) — in-process host and host selection.
- [`src/daemon/modules/mcp.ts`](../packages/coding-agent/src/daemon/modules/mcp.ts) — the daemon module.
- [`src/mcp/tool-bridge.ts`](../packages/coding-agent/src/mcp/tool-bridge.ts) — `MCPTool`.
- [`src/mcp/tool-cache.ts`](../packages/coding-agent/src/mcp/tool-cache.ts) — tools of the last connect, for lazy servers.
- [`src/mcp/loader.ts`](../packages/coding-agent/src/mcp/loader.ts), [`src/sdk.ts`](../packages/coding-agent/src/sdk.ts) — startup wiring.
