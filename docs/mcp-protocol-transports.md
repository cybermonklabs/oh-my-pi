# MCP protocol and transport internals

How coding-agent speaks MCP: which revision, where each protocol concern lives, and how the host reaches servers.

## Two hops

```
session ── tunnel: NDJSON, MCP 2026-07-28 + omp/* ──► host unit ── upstream transport ──► server
(client.ts, link.ts)                                  (endpoint.ts)  (stdio / http / sse)
```

- **Session → host.** A session speaks MCP 2026-07-28 only. `HostLink` (`src/mcp/link.ts`) is its single transport: newline-delimited JSON-RPC on a tunnel to the server's host unit (a daemon tunnel, or an in-memory pipe to the in-process host). This is the stdio framing, which the specification extends to any byte stream.
- **Host → server.** The unit's peer (`src/mcp/host/peers.ts`) reaches the server over an upstream transport. A modern server is forwarded to as-is. A handshake-era server sits behind the legacy adapter, which holds its `initialize` session and answers in modern terms.

`docs/mcp-runtime-lifecycle.md` covers who owns what and when processes start and stop.

## The session's protocol (2026-07-28)

Constants and helpers are in `src/mcp/protocol.ts`.

- **Stateless requests.** Every request carries `_meta` with `io.modelcontextprotocol/protocolVersion`, `clientCapabilities` (`{ roots: {} }`) and `clientInfo`. There is no `initialize`, `notifications/initialized` or `ping`.
- **Discovery.** `server/discover` returns capabilities, instructions and, in result `_meta`, server info.
- **Results** carry `resultType`; absent means `complete`. An unknown value is an error.
- **Server asks (MRTR).** `tools/call`, `prompts/get` and `resources/read` may answer `input_required`. The client answers `roots/list` from the connection's roots and retries with `inputResponses` and the echoed `requestState`, at most 8 rounds; any other ask fails the call, since no other capability is declared.
- **Subscriptions.** `subscriptions/listen` replaces `resources/subscribe` and the HTTP GET stream. The session opens one list-change subscription per server and, when resource updates are wanted, one resource subscription holding the current URI set; changing the set opens a new one and cancels the old. Each stream starts with `notifications/subscriptions/acknowledged`; its notifications are tagged with the listen request's id.
- **Caching hints.** List and discover results carry `ttlMs` and `cacheScope`; the host's store honours them.
- **Cancellation.** `notifications/cancelled { requestId }`.

### Tunnel extensions

Declared in `src/mcp/host/contract.ts`; the host strips `omp/*` `_meta` keys before anything reaches a server.

| Extension | Direction | Meaning |
| --- | --- | --- |
| `_meta["omp/cache"] = "stale-ok"` | request | answer from the store even past its TTL without starting the server; the host revalidates and notifies on change |
| `_meta["omp/cache"] = "cache-only"` | request | answer only from the store, even past its TTL, never starting or revalidating the server; a miss is a host error with `code: "cache_miss"`. A dormant `lazy` server's link sends it; the host also reads results stored under the server's other `requestIdFormat` values |
| `cacheOnly: true` in the `resolve` spec | session → host | return stored era metadata or a typed `{ seed: tools }` snapshot without an era or capabilities; never probe (`cache_miss` when neither is available) |
| `catalogKey` / `catalogSeed` in the `resolve` spec | session → host | `catalogKey` is a hash scoped to the unresolved configuration, helper cwd and account/profile context. It selects an existing host catalog, not a live identity. A verified old `catalogSeed` imports tools only into the same result store; it cannot establish discovery or an era |
| `unresolvedCredentials: true` in the `resolve` spec | session → host | command references are not credential values: a dormant lookup may use its configuration-scoped tool seed, but cannot treat those references as a native endpoint identity |
| `_meta["omp/cache"] = "no-store"` | request | ask the server itself and leave the store untouched (connection tests, auth probes) |
| `_meta["omp/stale"] = true` | result | the served entry was past its TTL |
| `omp/status` | host → session | era, state (`idle`, `starting`, `running`, `failed`), pid, attached sessions, last exit |
| `omp/restart` | session → host | stop the upstream now and clear its crash history |
| `omp/roots` | session → host | the session's roots, for a handshake-era server's `roots/list` |
| `omp/credentials { requestId }` | host → session request | a handshake-era server refused to resume the stream of accepted request `requestId` with `401`/`403`; the session answers `{ headers }` with refreshed request headers or `{}` |

A session uses the daemon's host only when the daemon advertises the `mcp` module version (`MCP_MODULE_VERSION`, now 5) the session was built with; any other version, older or newer, means the in-process host. `omp/credentials` arrived with version 2, so neither end ever receives a request it cannot answer. Version 5 hosts never follow a redirect of a `tools/call` and report `requestSent`, so a session never uses an older host that could send a call again after it ran.

### Errors

A server's JSON-RPC error passes through both hops with its code, message and data. Failures of the upstream itself (spawn failure, exit, HTTP status, timeout) are sent as JSON-RPC error `1001` whose `data` is an `MCPTransportError` field for field (`transport`, `stage`, `failure`, `retryable`, `requestSent`, `code`, `data`, `traceId`, and the exit code and stderr tail when a process died); the link rebuilds the same error object. A server error that failed the upstream's start, such as a refused `initialize`, travels in that envelope too, as `rpc` with `requestSent: false`, because the request never reached the server. Tool diagnostics and retry classification therefore work as they did when transports lived in the session.

### Deadlines, progress, abort

`HostLink.request` applies the deadline: `OMP_MCP_TIMEOUT_MS`, else the server's `timeout`, else 10 minutes for `tools/call` (raised to a tool's own timeout argument plus 30 s) and 30 s otherwise; `0` disables. Without a configured timeout each progress notification restarts a tool call's deadline, up to one hour. `onProgress` adds `_meta.progressToken`; progress reaches only that request's callback. On abort or deadline the link rejects at once and sends `notifications/cancelled`; a pre-aborted request is never written. A subscription has a deadline only until it is acknowledged.

`connectToServer` also bounds the initial connection. A deadline generated by that link while connecting becomes `MCPConnectionTimeoutError`, with the original transport error as its cause, so the manager's existing startup retry applies whichever local timer settles first. Link deadline provenance is process-local and is not encoded in host errors. Post-connect deadlines remain transport errors and do not change tool-call replay policy.

Requests issued while the link is re-attaching wait for it. When the tunnel is lost, in-flight requests fail as non-retryable (`failure: "closed"`): they may have run.

## Request ids

The link and each upstream allocate their own ids. Upstream ids default to increasing integers, which servers such as Apple's `xcrun mcpbridge` require; `requestIdFormat: "string"` switches a server to snowflake strings. The unit maps each session's id to an upstream id and back, so ids of different sessions never collide on a shared server; progress tokens and subscription ids are isolated the same way.

## Era detection

`mcpUpstreams.probe` detects a server's era on a throwaway upstream, and the store remembers it.
A handshake-era verdict is rechecked after 7 days, so an upgraded server starts being shared.
The v1-to-v2 cache upgrade clears old era verdicts once, but keeps cached results.

- **stdio**: the probe writes `initialize` and then `server/discover`; strict handshake-era servers such as rmcp exit unless `initialize` comes first.
  A discover result that lists `2026-07-28` means modern. If `initialize` succeeds and `server/discover` is refused as an unknown method, a second process is asked `server/discover` first: servers of both eras (TypeScript SDK v2 `serveStdio`) pin the era to the first request. A discover result there means modern; anything else keeps the handshake-era verdict.
  If `initialize` fails, a discover result or a modern error still means modern.
  Probe processes are always killed.
- **http**: the probe sends a modern `server/discover` POST.
  A discover result that lists `2026-07-28`, or a recognized modern error, means modern. An unrecognized JSON-RPC reply or an eligible HTTP status (`400`, `404`, `405`, `415`, `422`) can fall back to a legacy `initialize`.
  An unsupported-version error that lists a handshake-era revision falls back under any status.
  `401`/`403` surface unchanged so OAuth discovery can read the challenge.
- **sse**: always handshake-era.

Error codes `-32020` and `-32021` indicate a modern server.
An unsupported-version error (`-32022`) does too, unless its `data.supported` explicitly lists a compatible handshake-era revision (`2025-11-25`, `2025-06-18`, `2025-03-26`, or `2024-11-05`).
Missing, malformed, or future-only version lists do not trigger a legacy handshake.

If a modern unit's upstream returns `-32022`, the host expires its modern verdict without touching results or a newer handshake-era verdict.
The link then re-probes once for every request rejected on that attachment, and reconnects to a separate handshake-era unit only if the probe confirms that era.
Each rejected request waits for the re-probe within its own signal and remaining deadline, so its caller's next request finds the link moved.
It then fails with the original error, or with the abort reason if its caller cancelled meanwhile; it is never replayed automatically.
The re-probe belongs to the link: a caller that stops waiting neither ends it nor detaches the link.

## Upstream transports

All implement `MCPTransport` (`src/mcp/types.ts`) and apply no request deadline of their own; they honour the caller's abort signal.

### stdio (`host/stdio-upstream.ts`)

- The child is a daemon `ManagedChild`: own process group, raw pipe fds that survive a daemon re-exec. Command, arguments, cwd and the complete environment come from the session's spec, never from the host's own environment.
- Windows: the command is resolved to its full path (cwd, then `PATH` × `PATHEXT`; npm shims are run through `node` directly) and spawned with plain arguments; arguments containing NUL, CR or LF are rejected for batch targets.
- One JSON-RPC message per line. Non-JSON lines are skipped. The last 4 KiB of stderr are kept and attached to exit and start failures.
- Abort of a written request sends `notifications/cancelled`.
- Shutdown: close stdin, SIGTERM to the process group after 1 s, SIGKILL after 2 s, then one group SIGKILL sweep on POSIX for descendants.
- A request whose frame was written before the process died fails as non-retryable.

### Streamable HTTP (`host/http-upstream.ts`)

Modern mode:

- POST only, `Accept: application/json, text/event-stream`. Every request carries `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `prompts/get` and `resources/read`, `Mcp-Name`; values that are not plain ASCII are sent as `=?base64?…?=`.
- `Mcp-Param-*` headers follow a tool's `x-mcp-header` annotations; tools with invalid annotations are dropped from `tools/list`.
- Responses are JSON or an SSE stream ending with the response. `subscriptions/listen` is a POST whose stream stays open. Closing the stream is the cancellation.
- No session id, GET stream, DELETE or `Last-Event-ID`.

Legacy mode (handshake-era servers) is the 2025-11-25 binding: `Mcp-Session-Id`, the optional GET listener started after `notifications/initialized`, `Last-Event-ID` resumption that never replays a POST, and DELETE on close. A GET answered with 405, another error status or a body that is not `text/event-stream` runs without a listener; a listener stream that ends without a resumable event id is dropped while the session stays open. Session loss is a 404 on a POST that carried the session id.

A resume GET refused with `401`/`403` is the one place an upstream asks for credentials, because the POST behind it was accepted and may have run. The unit asks the session of that request with `omp/credentials`; for a shared fetch it asks one whose request still waits, the next one when that one leaves first. The upstream asks once per stream and sends the answered headers instead of the configured ones on that stream's resume GETs only, with the same `Last-Event-ID`, `Mcp-Session-Id` and `MCP-Protocol-Version`; the POST is never sent again. No answer, or another refusal, fails the request as a non-retryable lost answer (`failure: "eof"`, no HTTP code). The wait belongs to the request: its deadline, counted from before the POST was accepted, its abort, the link's close and the tunnel's loss all end it. The unit's spec and identity never change.

A shared fetch that obtains fresh resume credentials stops accepting new waiters and does not cache its result under the old unit's identity. Its existing waiters still receive the result of the request they already shared.

The session uses the same credential hook and shared refresh as below. It answers only for a request still pending on the asking attachment. When credentials arrive, the link checks which requests still wait, regardless of which request started the refresh. While an accepted request waits to resume, the link moves later work to the refreshed identity without failing in-flight requests. An ordinary refused request sharing that refresh, other than a tool call, is sent again on the new attachment. Existing requests finish on their old attachment within their original deadlines; its subscriptions end as on any re-attach, and it closes after its last request settles.

If no accepted request still waits to resume, a refresh that an ordinary refused request joined retargets as before, even if that request gave up meanwhile. Only credentials that resumed requests alone asked for are dropped when all of them settled first; they are never sent for a request that already settled.

Both modes: generated headers win over configured ones case-insensitively; origin-locked headers are dropped on cross-origin redirects; headers a session answered for a resume pass the same policy. A non-OK response becomes `HTTP <status>: <text>` with `WWW-Authenticate` and `Mcp-Auth-Server` hints appended. The transport never refreshes the credentials of a refused POST: on `401`/`403` the session's refresh hook resolves new headers and the link retargets to that identity; a request other than a tool call is retried once, and a tool call fails with an unknown outcome. A `tools/call` POST never follows a redirect: the redirect fails the call, which may have run where it was sent. A successful request that followed a same-origin redirect moves later requests to its target; an `initialize` redirected to another origin is refused. Every failure carries `requestSent`, false only when the request provably never left: not connected, an upstream the host could not start, or a connection that could not be opened (`ECONNREFUSED`, `ENOTFOUND` and the like) before a `tools/call` was written.

### Legacy HTTP+SSE (`host/sse-upstream.ts`)

Revision 2024-11-05: GET the configured URL, read the `endpoint` event (same origin required), POST JSON-RPC there, receive responses on the stream. Stream loss fails accepted requests as non-retryable. POSTs follow the redirect, endpoint and `requestSent` rules of Streamable HTTP above.

## Legacy adapter

For a handshake-era server the peer performs `initialize` (revision 2025-11-25, roots capability) and `notifications/initialized`, then translates:

| Modern request | What the adapter does |
| --- | --- |
| `server/discover` | built from the `initialize` result |
| list methods | forwarded; result completed with `resultType`, a 30-day `ttlMs`, `cacheScope: "private"`; `resources/templates/list` answering `-32601` is an empty list |
| `tools/call`, `prompts/get`, `resources/read` | forwarded without modern-only `_meta` and MRTR fields |
| `subscriptions/listen` | acknowledged with what the server's capabilities support; resource URIs become refcounted `resources/subscribe`/`unsubscribe`; the server's notifications are routed to matching subscriptions |

Server requests are answered in the adapter: `ping` with `{}`, `roots/list` with the session's roots (`omp/roots`), anything else with `-32601`.

## `json-rpc.ts`

`callMCP()` and `readMcpJsonRpcResponse()` are a separate lightweight HTTP helper used by Exa and web-search providers. It is not hosted, manages no sessions, and applies a 60 s timeout when the caller supplies no signal.

## Who retries what

- **Upstream transports**: nothing, except that a modern HTTP peer sends a `tools/call` refused with `HeaderMismatch` (`-32020`) once more after it fetches the tool list again. The protocol defines that refusal as coming before the tool runs.
- **Host unit**: starts a stopped or crashed server on the next request, subject to the crash guard. A request that fails before it reaches the upstream (a start that failed, a wait for the tool's schema) is reported with `requestSent: false`.
- **Link**: after a credential refresh on `401`/`403`, retries a request other than `tools/call` once; a refused `tools/call` fails and the refreshed credentials serve the next call. A request that fails before it is written to the tunnel is reported with `requestSent: false`.
- **Manager**: retries a remote server whose first connection failed after that attempt left out a header because its `!command` returned no value: after 15 s, then doubling up to 5 minutes, until it connects, is disconnected or is reconfigured; each retry runs the header commands again. Aborted attempts, stdio and other first-connection failures get no retry.
- **Tool bridge**: one reconnect and retry only for a failure with `requestSent: false`; any other failure of a sent call reports an unknown outcome (`mcpOutcome: "unknown"`).
