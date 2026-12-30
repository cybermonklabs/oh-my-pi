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

The session uses ordinary `MCPTool` handles. Eager servers that miss the startup window contribute tools later through the manager's tools-changed callback. Lazy catalog reads finish before `connectServers` returns, so their tools are in the initial snapshot.

A server with `lazy: true` stays dormant. When its resolved identity has stored discovery and an era, its link uses `cache-only` reads: no probe, upstream start or revalidation. A valid lazy server is not reported as unavailable by print mode; an invalid config still reports its validation error. Catalog reads update last-use time, so catalogs read by dormant sessions survive a quiet month.

Dormant startup executes no credential commands and performs no OAuth refresh. A hashed reference connects an unresolved command configuration to the host catalog that configuration last reached. The reference includes the helper's project directory, profile database, declared credentials and inherited account selectors; it stores no command stdout. First use resolves live credentials and retargets to the real credential identity before sending upstream. A newer config replaces a pending lookup as well as an installed dormant link, so stale lookups cannot restore old tools.

Old `agent.db` `mcp_tools:<name>` rows are read only after a host-cache miss. The importer verifies their version, expiry and unresolved config hash, including the historical policy-exclusion hashes. It imports tools into the existing host result store, but writes no era, capabilities, instructions or `server/discover` result. The old database is not rewritten. Both imported tools and catalogs selected through an unresolved-command reference can supply a tool-only seed: `catalogState: "seed"` is availability, not discovery, and takes no host lease.

The first use of a tool-only seed resolves the real era and reloads discovery and tools before the invocation can be sent. It uses the existing shared activation, cancellation, deadline and retry paths; concurrent first calls do not duplicate an invocation. `connected` is emitted only after the real catalog is ready. For an already-discovered dormant link whose credentials change, catalog reload and the initiating call can still finish independently, so consumers needing the updated catalog wait for the lifecycle event.

`waitForStartup` waits for pending catalog publication, reconnects and reloads, including mounted servers outside the configured startup names. Print mode refreshes the session from that final snapshot before its first prompt. Dormant servers are still absent from the unavailable-server report: waiting for a local catalog does not ask them to start.

### Manager state

`MCPManager` keeps connections, pending connects, tools in stable name order, source metadata, unresolved configs (so reconnect can re-resolve credentials), listeners, per-session tool scopes, tracked resource subscriptions, the latest upstream status per server, and the startup retries described under [Reconnect](#reconnect). Each manager owns one instance id, sent with every attach; it identifies the manager's private unit for handshake-era remote servers.

`getConnectionStatus(name)` reports `connected` once discovery and `tools/list` succeeded on the link's current attachment, `connecting` during a connect, reconnect or re-attach, and `disconnected` otherwise; `waitForStartup` and print-mode readiness use the same test, so a server whose reload failed is not counted as ready even though its previous tools stay registered. `getServerRuntime(name)` returns the host's view (`McpUpstreamStatus`): era, `idle`/`starting`/`running`/`failed`, pid, how many sessions are attached, and the last exit. `/mcp list` shows it.

A dormant lazy link reports `disconnected` even though its stored tools are available. `/mcp list` and `/extensions` distinguish it with “connects on first use”. `/mcp test` releases its temporary probe before seeding the session through a manual reconnect; the release wait is bounded to two seconds. If seeding joins a failed automatic reconnect it makes its own attempt, and if that fails it reports the separate session failure.

### Tool calls

`MCPTool` calls through the connection's link. Deadlines, progress-based deadline extension and abort live in the link; on abort or deadline it sends `notifications/cancelled`. A call is sent again, once, after a reconnect only when the failure carries proof that it was never sent (`requestSent: false`): the link or upstream was not connected, the host could not start the upstream, the connection could not be opened, or the call failed while it still waited for activation, a re-attach, the tool's schema or room in the tunnel. Any other failure, and a tool-result auth challenge, which may trigger the auth handler, makes the result an unknown outcome (`details.mcpOutcome: "unknown"`); the call is never sent again, and whatever the failure repaired serves the next call. An unsent failure reports `mcpOutcome: "not_sent"`. The one call sent again after it reached the server is one refused with `HeaderMismatch`, which MCP 2026-07-28 defines as refused before the tool runs: the host fetches the tool list and sends it once more.

### Reconnect

There is no reconnect ladder or crash breaker in the session; restarting servers is the host's job. The session retries one case in the background: a remote server whose first connection failed after a header `!command` returned no value.

- `reconnectServer(name, { manual })` re-resolves credentials. If they changed, the link retargets to the new identity. A manual reconnect (`/mcp reconnect`) additionally sends `omp/restart`, which stops the upstream and clears the host's crash guard; automatic recovery never restarts an upstream, because a modern one is shared with other sessions. Then discovery and catalogs are reloaded.
- When the initial connection of a non-lazy server exceeds a deadline generated by its own link, the connection fails with `MCPConnectionTimeoutError` whether that deadline or the whole-connect bound settled first, and startup makes its existing automatic reconnect attempt. A caller abort, a forwarded host timeout and a server error remain unchanged.
- If the tunnel is lost (daemon restart), the link fails its in-flight requests as non-retryable, re-attaches, re-sends its roots, and the manager re-opens subscriptions and reloads catalogs.
- A 401/403 from a remote server, including one from the first era probe, calls the manager's refresh hook once; fresh headers retarget the link. A request other than a tool call is then retried once; a refused tool call fails with an unknown outcome, and the next call uses the fresh headers. A step-up challenge (`403` with `insufficient_scope`) asks for consent the same way: the scope granted serves the next call. Resource subscriptions of the old identity are not replayed; the manager re-derives them from the reloaded catalog.
- A handshake-era HTTP server that accepted a request and then refuses to resume its stream with `401`/`403` makes the host ask the session (`omp/credentials`). The same hook refreshes once; the host sends only the resume GET again with the fresh headers, never the request, and the link moves later requests to the refreshed identity while requests already sent finish on the old unit. The request's own deadline and abort bound the whole wait.
- A handshake-era HTTP server that expired its session answers 404: the host retires that session, the call fails with an unknown outcome, and the next call opens a new session.
- `/mcp test`, the OAuth discovery probe and other one-off connections pass `live: true`, which sends the `no-store` hint so every answer comes from the server, not the store.
- A remote server whose first connection fails after that attempt left out a header because its `!command` returned no value is retried after 15 s, then at double the wait after each failure, up to 5 minutes, until it connects, is disconnected, or its config is replaced, even by one that connects only on demand. Any other reconnect of the server that ends without a connection, such as a failed `/mcp reconnect` or a sign-in declined after an auth challenge, counts as a failure too: the next retry comes at the doubled wait after it. A failed retry is not reported again, since the startup already reported the failure. Each retry is a full connection attempt that runs the header commands again; a reconnect requested meanwhile shares it, and a retry that falls due during another reconnect joins that one. An aborted attempt, a header command that failed only for another request, stdio, and other first-connection failures start no retry.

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
| Remote startup leaves out a command-backed header and fails to connect | retried from 15 s, doubling up to 5 minutes; each retry runs the header command again and connects once the server accepts it |
| Server slower than the startup window | no tools at startup; they register when it answers |
| Server exits with requests in flight | those requests fail (non-retryable) with exit code and stderr; the next request starts a new process |
| Server crashes repeatedly | crash guard: requests fail immediately for 30 s; `/mcp reconnect` clears it |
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
- [`src/mcp/loader.ts`](../packages/coding-agent/src/mcp/loader.ts), [`src/sdk.ts`](../packages/coding-agent/src/sdk.ts) — startup wiring.
