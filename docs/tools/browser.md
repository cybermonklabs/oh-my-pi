# Browser Eval prelude

The Eval `browser` facade opens, reuses, scripts, and closes named Chromium, Electron, CDP, relay, Tern, or cmux tabs. Use [`read`](./read.md) for static URLs; use `browser` for authenticated state, JavaScript execution, or interaction.

## Source

- Host facade: `packages/coding-agent/src/tools/browser.ts`
- JavaScript/Python facades: `packages/coding-agent/src/tools/browser/prelude.{js,py}`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/browser.md`
- Tab lifecycle: `packages/coding-agent/src/tools/browser/tab-supervisor.ts`
- Browser worker and inner tab API: `packages/coding-agent/src/tools/browser/tab-worker.ts`
- Browser registry and launch modes: `packages/coding-agent/src/tools/browser/{registry,launch,attach}.ts`
- Relay: `packages/coding-agent/src/tools/browser/relay/`
- Cmux backend: `packages/coding-agent/src/tools/browser/cmux/`
- Tern backend: `packages/coding-agent/src/tools/browser/tern/`
- Public helper types and options: `packages/coding-agent/src/tools/browser/declarations.d.ts`
- Browser settings: `packages/coding-agent/src/tools/browser/settings.ts`

The prelude exists only while Eval and `browser.enabled` are enabled (`browser.enabled` defaults to `true`). It is not an AgentTool.
All browser host operations request exec-tier approval, including inspection helpers.

## JavaScript API

```js
const tab = await browser.open({
	name: "main",
	url: "https://example.com",
	wait_until: "load",
});

const observation = await tab.observe();
await tab.id(observation.elements[0].id).click();
const title = await tab.title();

const length = await tab.run(async ({ tab }, suffix) => ((await tab.title()) + suffix).length, {
	args: ["!"],
	timeout: 30,
});

await tab.close();
```

- `browser.open(options?) -> Promise<BrowserTab>` opens or reuses a named tab and returns its handle.
- `browser.tab(name = "main") -> BrowserTab` creates a proxy for that name; it does not open a tab or check that one exists.
- `browser.tabs() -> Promise<ManagedTabInfo[]>` lists live managed tabs with `name`, `url`, `title`, `targetId`, `kind`, and `persist`.
- `browser.close({ name?, all?, kill?, timeout? }) -> Promise<void>` releases one or all managed tabs.
- `tab.close({ kill?, timeout? }) -> Promise<void>` releases that handle's tab.

`close` and `run` resolve `timeout` like `open`: seconds, default 30, capped by positive `tools.maxTimeout`, then clamped to 1–300. `waitFor*` helpers take `timeout` in milliseconds and cannot outlast the enclosing call's `timeout`.

### Open options

| Option                | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Managed-tab name; default `"main"`.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `url`                 | Navigate the opened or reused tab to this URL. On Chromium-backed tabs, a navigation that outlasts `timeout` throws an error naming the tab and keeps it on what loaded; reach it with `browser.tab(name)`. A navigation that fails outright (refused connection, blocked domain, certificate error) or an open that is cancelled closes a tab the open created; a reused tab stays open.                                                                        |
| `app`                 | `{ cdp_url?, path?, args?, relay?, tern?, target? }`; backend selection is described below. `target` selects an attached page by exact target id or case-insensitive URL/title substring.                                                                                                                                                                                                                                                                        |
| `viewport`            | `{ width, height, scale? }`; `scale` becomes the device scale factor.                                                                                                                                                                                                                                                                                                                                                                                            |
| `wait_until`          | `"load"`, `"domcontentloaded"`, `"networkidle0"`, or `"networkidle2"`.                                                                                                                                                                                                                                                                                                                                                                                           |
| `dialogs`             | `"accept"` or `"dismiss"` automatic policy. Without one, alerts and beforeunload prompts are accepted; confirms and prompts remain pending.                                                                                                                                                                                                                                                                                                                      |
| `allowed_domains`     | Exact hostnames or `*.example.com` patterns (including the bare domain). The network manager aborts intercepted HTTP(S)/WS(S) requests to other hosts; an empty list leaves requests unrestricted. This is not a sandbox, and native-webview coverage differs below.                                                                                                                                                                                             |
| `init_scripts`        | Document-start JavaScript sources or cwd-relative source-file paths.                                                                                                                                                                                                                                                                                                                                                                                             |
| `downloads`           | Absolute or cwd-relative directory for this tab's downloads; defaults to a temporary folder per tab. Tabs in a managed or spawned Chromium keep separate folders while they share a browser, downloads their iframes start included; there a download no tab tracks keeps Chromium's GUID file name. Connected browsers also receive the user's own downloads, so they keep one browser-wide folder (the last tab to set it wins) and real file names. The relay cannot choose Chrome's folder, so a relay tab refuses `downloads`; it tracks its downloads from the moment it opens and reports each where Chrome saved it. |
| `user_agent`          | Per-tab user-agent override.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ignore_https_errors` | Ignore invalid HTTPS certificates for the tab.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `allow_file_access`   | Launch flag permitting local file pages to read local files; cannot change an already-running shared Chromium.                                                                                                                                                                                                                                                                                                                                                   |
| `headed`              | Override `browser.headless` for this open. It does not choose between Tern and Chromium: inside a Tern pane, use `app.tern: false` to opt out of Tern.                                                                                                                                                                                                                                                                                                           |
| `persist`             | Default `false`; opt out of settle-freeze and idle-close management. On a tab omp opened through the relay, also keep it open in the user's Chrome after the session ends. Explicit reuse by the owning session can change it. |
| `timeout`             | Seconds; default 30, capped by positive `tools.maxTimeout`, then clamped to 1–300. First-use Chromium installation is outside the open deadline. An open that runs out names the step it stalled in: launching or connecting to the browser, closing a tab to reopen it, or opening the tab.                                                                                                                                                                     |

If Chrome detaches the relay during an open's navigation and omp reattaches to the same page, the open returns that tab with a recovery notice instead of closing it. Check its current page before repeating the navigation; reattachment does not reload it or retry input that may already have landed.
If reattachment uses up the budget before navigation starts, the open still fails but keeps the recovered tab available through `browser.tab(name)`.

Reopening with init scripts, a download directory, a user-agent override, or `ignore_https_errors: true` recycles an existing tab so those worker-init options can take effect.

### Direct tab helpers

Direct helpers cross the host bridge and return real structured values. The complete option types are in `browser/declarations.d.ts`.

- Navigation: `url`, `title`, `goto`, `back`, `forward`, `reload`, `pushState` (SPA navigation without a document load).
- Inspection: `observe({ includeAll?, viewportOnly?, selector?, compact? })`, `ariaSnapshot(selector?, { depth?, boxes?, interactive?, compact?, urls?, diff? })`, `a11y`, `screenshot`, `diffScreenshot`, `pdf`, `extract(format?, { selector?, outline?, filter? })`, `text`, `html`, `value`, `attr`, `count`, `box`, `styles`, `isVisible`, `isEnabled`, `isChecked`.
- Interaction: `click`, `dblclick`, `hover`, `focus`, `check`, `uncheck`, `type`, `fill`, `press`, `keyDown`, `keyUp`, `mouseMove`, `mouseDown`, `mouseUp`, `clickAt`, `wheel`, `scroll`, `drag`, `highlight`, `scrollIntoView`, `select`, `uploadFile`. `click(selector, { button?, count? })`, on a tab or a frame, presses another mouse button or clicks more than once, like `BrowserElement.click` below.
- Waiting: `waitFor(selector, { timeout? })`, `waitForSelector(selector, { timeout?, visible?, hidden? })`, `waitForUrl(stringOrRegExp, { timeout? })`, `waitForText(text, { timeout?, selector?, exact? })`.
- Frames: `frames()` lists the frame tree; `frame(selectorOrNameOrUrl)` returns a scoped proxy with `click`, `fill`, `type`, `press`, `text`, `html`, `value`, `attr`, `count`, `isVisible`, `ariaSnapshot`, `evaluate`, `waitFor`, `waitForSelector`, and `screenshot`.
- Dialogs: `dialog`, `handleDialog`, `setDialogs`.
- Emulation: `emulate`, `devices`.
- Clipboard: `clipboardRead`, `clipboardWrite`, `clipboardCopy`, `clipboardPaste`.
- Storage: `cookies`, `setCookies`, `clearCookies`, `storage`, `setStorage`, `clearStorage`, `saveState`, `loadState`.
- Initialization/downloads: `addInitScript`, `removeInitScript`, `initScripts`, `waitForDownload`, `downloads`. `waitForDownload` holds the tab until a download finishes, so another call on the tab fails as busy while it waits, and on a tab opened without `downloads` a download started before the first wait is not tracked. Start the wait and the step that downloads in one run: `tab.run("const download = tab.waitForDownload(); await tab.click('#export'); return await download;")`.
- Diagnostics: `console`, `errors`, `clearConsole`, `traceStart`, `traceStop`, `profileStart`, `profileStop`, `metrics`.
- Recording: `recordStart`, `recordStop`, `recordRestart`, `recording`.
- Web Vitals/React: `vitals`, `reactEnable`, `reactTree`, `reactInspect`, `reactRenders`, `reactSuspense`; call `reactEnable` before other `react*` helpers (it installs the hook and reloads).
- Network: `route`, `unroute`, `routes`, `requests`, `request`, `clearRequests`, `harStart`, `harStop`, `allowedDomains`.
- Experimental page tools: `webmcpList`, `webmcpInvoke`, `webmcpEvents`, on Chromium tabs only. They read the tools a page registers with Chrome's native WebMCP through the DevTools `WebMCP` domain, including cross-origin iframes; omp injects no page script for them. Nothing runs until the first call. When Chrome offers the page no WebMCP (Chrome before 147, an insecure context, or a page without the WebMCP origin trial in a Chrome started without `--enable-features=WebMCP`), `webmcpList` returns `status: "unavailable"` with a `reason` naming what enables it, and `webmcpInvoke` throws it; invoking needs Chrome 149 or newer. Page-provided tool metadata and results are untrusted; discovery never authorizes invocation.
- Page execution: `evaluate(fnOrSource, ...args)`. A source string is a page-global expression, not a function body; top-level `return` is invalid. Use a function or an invoked IIFE string when needed.

Direct `waitFor` and `waitForSelector` return booleans for the resolved handle, but timeouts can throw. `tab.id(number)` and `tab.ref("e5")` return `BrowserElement` proxies. They support `click`, `dblclick`, `check`, `uncheck`, `highlight`, `type`, `fill`, `press`, `hover`, `focus`, `select`, `uploadFile`, `scrollIntoView`, `boundingBox`, `isVisible`, `isHidden`, `text`, `html`, `value`, `attr`, `styles`, `isEnabled`, `isChecked`, and `evaluate`. `click({ button, count })` presses another mouse button or clicks more than once; cmux tabs press the left button once and refuse other buttons and counts (use `dblclick()`). A string passed to `BrowserElement.evaluate` is a function expression invoked with the element as its first argument.

Selectors accept CSS and Puppeteer `aria/…`, `text/…`, `xpath/…`, `pierce/…`, plus `label/…`, `placeholder/…`, `testid/…`, `alt/…`, `title/…`, and `role/<role>[name="…"]` query handlers. Add ` exact` inside the role name filter for exact matching; names match case-insensitively either way. On Chromium-backed tabs `role/` asks Chrome's accessibility tree for each element's role and name, so it accepts Chrome's own roles such as `DescriptionList`, finds a table Chrome classes as a layout table as `role/table` too, reaches into open shadow roots, and skips hidden and `aria-hidden` elements. On Tern it uses the kit's own rules, which also reach open shadow roots, and every role and name its `observe()` reports for an element selects that element again (text-only `StaticText` entries have no `role/` selector, on either backend). Playwright-only pseudos such as `:has-text()` and `:visible` are rejected. Use `tab.select` for `<select>` elements; `tab.fill` does not support them.

`observe()` lists interactive elements and assigns numeric ids consumed by `tab.id`; `includeAll: true` adds non-interactive accessibility nodes, and `viewportOnly: true` keeps only elements intersecting the viewport (ignored on cmux). `ariaSnapshot()` assigns `[ref=eN]` ids consumed by `tab.ref`; `diff: true` returns a revisioned full, unchanged, or delta object. Navigation and re-rendering invalidate handles; re-observe and act in the same Eval cell.

On Chromium-backed tabs, a page read, a selector action, `evaluate`, or a wait for page content (`waitFor`, `waitForSelector`, `waitForText`, `waitForUrl`) issued while a navigation the page asked for is on its way (a link or submit button just clicked, a script setting `location`) first waits for the new document to commit and finish parsing, so a click and the read of, or the next step on, the page it loads can share one cell. Raw pointer input (`clickAt`, `wheel`, `mouse*`) and waits for events (`waitForNavigation`, `waitForResponse`, `waitForDownload`) run at once. A request that never starts loading holds a call at most 5 s. A built-in read that loses its document to a navigation mid-call runs once more on the new one; `evaluate` never runs your code twice.

### `tab.run(fnOrCode, options?)`

A run accepts either a serialized function or a JavaScript function-body string, plus `{ args?, timeout? }`:

```js
const hrefs = await tab.run(async ({ page }) => {
	return await page.$$eval("a", links => links.map(link => link.href));
});

const title = await tab.run("return await tab.title();", { timeout: 10 });
```

Functions receive `{ tab, page, browser, wait, assert }` as their first argument. Additional `args` follow it. `args` that is neither an array nor `null`, or a non-empty `args` with a code string, throws before the run starts; `null` passes no arguments. Plain data, functions, and `RegExp` values are serialized; the function cannot capture Eval-cell closures. Code strings use the same names as globals and allow top-level `await`.

The inner `tab` is the full worker helper API. In addition to the direct surface it includes handle-returning `waitFor`/`waitForSelector` and run-scoped `waitForNavigation`/`waitForResponse`. Start a navigation/response wait before the action that triggers it.

Runs use a persistent, per-tab JavaScript runtime with ordinary Eval helpers and full Bun/Node and tool-bridge access. This is API isolation, not a security sandbox. Raw `page.setRequestInterception` and run-added request listeners are cleaned up at run end; `tab.route` handlers persist until `unroute` or tab close.

The return value stays structured. Nonempty text printed inside the run (`print`, `console.*`) prints in the outer Eval cell, printed images remain Eval output, and a run with no printed text emits no placeholder.

## Python API

Python exposes the same handles and direct method names, including `browser.tabs()`. `open` and `close` use keyword arguments, while `browser.tab` and `tab.id`/`tab.ref` synchronously create proxies. Keyword arguments on direct helpers become a trailing JavaScript options object.

```python
tab = await browser.open(name="main", url="https://example.com")
observation = await tab.observe(viewportOnly=True)
await tab.id(observation["elements"][0]["id"]).click()
title = await tab.run("return await tab.title();", timeout=30)
await tab.close()
```

Python `tab.run` accepts a JavaScript string only; it does not accept a Python callable.

## Browser modes

`browser.open` prefers explicit `app.cdp_url`, `app.path`, `app.relay: true`, then `app.tern: true`. Otherwise it considers configured relay (`browser.relay`, overridden either way by `PI_BROWSER_RELAY=1|0`), configured CDP (`browser.cdpUrl`), automatic Tern, cmux, then project-shared managed Chromium. `app.relay: false` skips the relay however it is enabled and `app.tern: false` skips Tern, each only its own mode: with the relay on, `app.tern: false` alone still opens the relay, and `app: { relay: false, tern: false }` falls through to configured CDP, cmux, then managed Chromium. Relay and Tern environment kill switches can disable those modes.

- **Managed Chromium:** creates an omp-owned page in project-shared Chromium and applies stealth patches. Installation happens automatically on first use. `headed` overrides the default hidden mode.
- **Spawned (`app.path`):** starts or reuses a CDP-enabled browser/Electron executable. `app.args` applies only here; Chromium-family processes use an omp-owned profile unless args specify `--user-data-dir`.
- **Connected (`app.cdp_url`):** attaches to an existing HTTP CDP discovery endpoint.
- **Relay (`app.relay: true`):** drives the user's real Chrome. Opening a new name without `app.target` creates omp's own background tab, leaving the user's selected tab and window focus alone (an extension installed before this release selects the new tab instead; reinstall it with `omp browser-relay install`); `url` navigates that tab, and screenshots capture it without raising it. With several browsers on one relay, a new tab opens in the browser of the tab omp used last on that relay (for a page `tab.run` opens, the browser of its own tab), else the browser showing the first selected tab in the relay's tab list (whether or not its window is minimized), else the browser whose extension connected last. `app.target` borrows an existing tab by exact CDP target id or URL/title substring. Reopening a name that is already open keeps its tab, borrowed or owned.
- **Tern:** inside a Tern pane, opens a visible browser picture-in-picture over the pane using native WKWebView, not Chromium. `app.tern: false` opts out; `headed` does not choose between Tern and Chromium. `app.tern: true` requires Tern. Automatic Tern selection falls back to Chromium with an explanatory result when Tern cannot host the page.
- **Cmux:** drives an available cmux WKWebView surface.

The native-webview backends do not provide full Puppeteer/CDP capabilities. Tern provides fetch/XHR and navigation-response logging, not complete CDP subresource coverage; routing accepts only fetch/XHR resource types. CPU/network throttling, timezone/headers/reduced-motion emulation, CSS-transformed frame input, and tracing/profiling are unsupported; `metrics` returns navigation timing and DOM counts rather than full CDP metrics. Tern PDF accepts only `path`; storage loading restores only the current origin; `webmcp*` helpers throw (WKWebView has no WebMCP). Inspect backend-specific errors rather than assuming Chromium behavior.

Reusing one tab name across browser kinds is rejected until the existing tab is closed. Closing omp-owned Chromium pages, tabs omp opened in the relay, Tern picture-in-pictures, and owned cmux surfaces closes them. Connected pages and borrowed relay tabs remain open. Spawned browser processes remain open unless `kill: true` releases their last managed tab and terminates an application owned by this process; reused processes are never killed.

On Linux under X11, Chrome 150 and later activates its window when a mouse button or touch goes down in the tab that window shows while the window is inactive, omp's CDP input included (`ContentsWebView::DidGetUserInteraction` requests focus for the page's view on such a press). In the relay, a connected browser or any other headed Chrome, `click`, `dblclick`, `tap`, `drag`, `mouseDown`, `clickAt`, a `check` or `uncheck` unless the element already has the requested state (one that refuses the change still presses; unchecking a native radio does not press), and `uploadFile` on anything but an `<input type=file>` therefore bring Chrome to the front when they target a shown tab while the user is in another window, and what the user types next goes to the page; omp does not put their app back. A control that opens a new tab or popup may still bring Chrome forward, however it is activated. The agent's browser guide carries this note on Linux hosts, and elsewhere when `browser.cdpUrl` or `browser.relayUrl` points at another machine. Keys (`type`, `fill`, `press`), `focus`, `select`, `hover`, wheel scrolling and screenshots leave the user's app in front, as does input to a tab its window is not showing; native-Wayland Chrome under GNOME does not activate either.

## Screenshots and output

`tab.screenshot({ selector?, fullPage?, silent?, annotate?, format?, quality?, ifChanged?, threshold? })` returns a saved path, or `{ path?, changed, revision, pixelChangeRatio }` when change detection is enabled. `format` is `png` or `jpeg`; integer `quality` (0–100) requires JPEG. `threshold` is a changed-pixel ratio from 0–1 and implies change detection. An unchanged tracked capture saves/emits nothing.

Chromium-backed captures never activate the tab or raise its window: a background tab, a minimized window, or a window behind other apps is captured where it is, with its current content, so the user's frontmost app keeps focus. On relay and CDP-attached browsers this includes an adopted tab the user has since switched away from.

Images are saved beneath `browser.screenshotDir`, or the OS temporary directory when unset. Chromium saves full resolution when that directory or an explicit format is supplied; otherwise it saves the resized image. Model-visible images are resized to at most 1024×1024 and 150 KiB. When the image's pixels are not CSS pixels (resized, or captured at a device scale other than 1), the capture text gives the factor from image coordinates to CSS pixels: viewport pixels for `clickAt` on a plain capture, page pixels for `fullPage`, element-relative pixels for `selector`. Unless `silent: true`, a capture emits an Eval image. `annotate: true` overlays numeric interactive-element labels and refreshes `tab.id` mappings. Screenshot options do not accept an output path; `diffScreenshot(baselinePath, { threshold?, output? })` does, and `pdf({ path?, ... })` writes a PDF.

Host result details preserve structured `value` separately from displayed content. Printed text is capped by the shared inline-output policy; over-cap text is stored as a session artifact and the capped text is printed.

## Safety and lifecycle

Relay and attached modes operate on real logged-in sessions; sites attribute actions to the user. Name a target or create a dedicated tab. Never navigate the user's visible tab or take a consequential action without direct authorization.

On macOS, when omp's input to a relay tab opens a new tab or popup while the user is in another app, Chrome makes itself the active app; the relay puts the user's app back in front for the next half second, unless the user clicks, holds ⌘/⌃, picks an app from Spotlight or a launcher, or switches to another app, or the computer tool owns the desktop. `PI_BROWSER_RELAY_KEEP_FRONT=0` in the relay's environment turns this off.

Each named tab permits one active run; Chromium-backed tabs have one worker, while Tern/cmux use their own backend. A timed-out or aborted run can recycle the worker and invalidate handles. A call on a Chromium tab whose renderer crashed (under it, or earlier while idle) fails at once and recycles the worker before returning, which reloads the page; its error says so. A page that does not come back (it crashes again as it loads, or a relay tab, which reattaching leaves crashed) closes the tab, as does any crash on a tab whose worker runs inline in the omp process. An open that navigates or resizes such a tab reloads it first and reports it. Tabs belong to the agent that opened them (its advisors included) for that agent's lifetime, across `/new`, `/resume`, fork, and branch; `browser.close({ all: true })` releases the calling agent's tabs and leaves other agents' tabs (a parent's, a subagent's) alone, and each agent's tabs close when it ends. `kill` never closes or kills relay/CDP-attached browsers.

By default, omp-owned managed Chromium tabs freeze at turn settle and unfreeze on next use (`browser.freezeOnTurnEnd = true`). Owned Chromium and Tern tabs idle for 1,800 seconds are closed (`browser.idleCloseSec`; `0` disables this). `persist: true` opts a tab out of both policies, but explicit close still releases it. Relay, connected, spawned, and cmux tabs are not auto-frozen or idle-closed. When a session ends, the relay tabs omp opened close, except `persist` ones, which stay open in the user's Chrome.

Project-shared managed Chromium stays running for an open tab even if the connection omp used to open it drops. Opening and closing another tab after that disconnect does not close the first one. Chromium stops shortly after the last tab or other client using it lets go.

## Common recovery

- Missing/dead tab: call `browser.open` again.
- Stale id/ref: call `observe` or `ariaSnapshot` again, then reacquire the handle.
- Busy tab: await the active helper/run before issuing another.
- Selector timeout: re-observe and use a supported selector.
- Relay unavailable: install/start the relay and verify its Chrome extension connection.
- Attached target missing: inspect available pages and use a precise `app.target`.

`tab.run` and direct helpers execute against live browser state. Verify the actual page after every UI-changing action.

## Known limits

### A navigation Chromium never finishes (Chrome for Testing 150)

On Chrome for Testing 150.0.7871.24, the version puppeteer-core 25.3.0 pins, a tab's navigation can rarely stay unfinished in the browser process. Chromium's own log then shows, at the moment the navigation commits:

```
ERROR:mojo/public/cpp/bindings/lib/interface_endpoint_client.cc:748] Message 1589202710 rejected by interface content.mojom.NavigationClient
```

The renderer commits and loads the page (CDP still reports `Page.frameNavigated` and `Page.loadEventFired`), but the browser never finishes the navigation: no `Target.targetInfoChanged` carries the new URL, and `RenderFrameDevToolsAgentHost` keeps the page's DevTools sessions suspended. While they are suspended, the browser holds every command it would forward to the renderer's main thread, for example `Page.createIsolatedWorld` and `Runtime.callFunctionOn`, and never answers it; commands the renderer handles on its I/O thread, such as `Debugger.pause`, still go through. After each navigation puppeteer acquires the page's execution contexts with `Page.createIsolatedWorld`, so every call that needs a context, such as `tab.evaluate` and the title read that ends an open, waits too. A held command ends when the target closes or the client gives up on it. The user-visible failure is the open's own deadline: an open fails at its default 30 s budget with `Browser open timed out after 30000ms while opening tab "<name>"`, which is what the traced stalls show; a call on an open tab fails with its own execution timeout. Closing the tab works. How long the title read itself would wait with the target left open was not measured. Read from omp's patched puppeteer (`patches/puppeteer-core@25.3.0.patch`), it first awaits the context pull: the held `Page.createIsolatedWorld`, then `Runtime.evaluate` (also held: it is not on the `ShouldSendOnIO` list in `content/browser/devtools/devtools_session.cc` at 150.0.7871.24, so a suspended session queues it), each up to the tab worker's 60 s CDP protocol timeout, and only then puppeteer's 30 s wait for a context event, about 150 s in all.

Measured on 2026-12-18 in repeat loops of release 9ae88b95 with diagnostic tracing added (Chromium logging and timed open stages; the test-file loops also logged every CDP message), counting every attempt. Traces were kept only for iterations that failed, were slow or logged the line. The first test-file loops did not look for the line in passing iterations (16,100 iterations, 369,629 opens); the later loops counted it in every iteration (2,892 iterations, 1,381,953 opens) and found it once, with the stress-loop stall below. Four stalls of this kind were traced; each has the log line above, and no other uploaded trace has it. A fifth stall trace, an 18.4 s `tab.goto` timeout in the fresh-browser cycle loop, has no such line and a different shape. Every population ran Chrome 150.0.7871.24: the test-file traces report `"product":"Chrome/150.0.7871.24"` to `Browser.getVersion`, each stall's message id is the ordinal for that version only, and the stress and cycle runs resolved Chrome the same way.

- ts-ca browser test files: 3 stalls in 401,248 mixed opens (fresh and reused tabs, HTTP and `data:` URLs, opens without a URL) over 17,422 runs of the file sets, about 1 in 134,000 opens. Two ran into the 30 s open timeout; the third was cut short at 14 s when its test closed the tab.
- A stress test making attempts to open a fresh tab on a local HTTP page, Chrome 150, in three switch configurations (default, RenderDocument off, without the WebMCP switches): 1 stall in 1,208,806 open attempts. An arm meant to run Chrome 159.0.8154.112 ran Chrome 150 as well, because the test preload removes `PUPPETEER_EXECUTABLE_PATH`; its 312,234 attempts are counted here with the default configuration. No other Chrome version was measured.
- A separate test launching a fresh Chrome 150 browser per cycle, each cycle a `data:` open then a local HTTP open: 0 of this kind in 70,764 cycles (141,528 opens). These counts are too small to show that any switch configuration changes the rate, and none of them measures the rate of the exact sequence in the filing notes below.

It has not been seen in CI. The earlier ts-ca timeouts of this shape had no Chromium log, so this defect explains their failure shape but was not confirmed in them.

omp does not recover from this on purpose: the only recovery found is closing the stuck target and opening it again, a retry whose code and masking cost outweigh a failure this rare. After the timeout, close the tab with `browser.close` before opening it again. An open under a name whose tab is still alive on the same browser normally reuses that tab, and a changed `app.target` alone does not replace it; an open that fails rolls back only a tab it created itself. For a tab omp created, `browser.close` also closes its page, so the next open gets a fresh one. A borrowed tab is a page omp adopted rather than created: on a connected (`app.cdp_url`), spawned (`app.path`) or relay browser, the page the open selected with `app.target`; without `app.target`, on a connected browser the page it picks, preferring the one its user is looking at, and on a spawned app that is not Chromium the first page it lists that omp can use. For a borrowed tab, `browser.close` releases omp's hold but leaves the stuck page open. On a connected or spawned browser, close that page in the browser before you open again: every open that picks a page there reads each page's title first and waits on the stuck one, even with `app.target` set to another page. On a relay browser you can instead open with `app.target` set to a different page's exact target ID.

Bug report for Chromium (drafted, not filed):

> Chrome for Testing 150.0.7871.24 headless on Linux x64. Rarely (3 stalls in 401,248 mixed CDP-driven tab opens in a test suite, and 1 in 1,208,806 attempts to open a fresh tab on a local HTTP page across three switch configurations in a stress loop; neither is the rate of one exact sequence), the browser logs `interface_endpoint_client.cc:748 Message 1589202710 rejected by interface content.mojom.NavigationClient` when the navigation commits; 1589202710 is the scrambled ordinal of NavigationClient.CommitNavigation in this version, so the browser rejected the CommitNavigation reply. The renderer commits and fires load. The browser never finishes the navigation (no targetInfoChanged with the URL), so RenderFrameDevToolsAgentHost keeps the sessions suspended and every command forwarded to the renderer's main thread on that page, for example Page.createIsolatedWorld or Runtime.callFunctionOn, gets no answer until the target is closed. There is no standalone reproducer; CDP logs and Chromium logs of the stalls are attached.

Notes for filing:

- Navigation: `Page.navigate` from `about:blank` to a page a local Bun server serves on `localhost` or `127.0.0.1` (a few bytes of HTML), on a target created moments earlier with `Target.createTarget` (`about:blank`) over a browser-level session.
- Sequence on the page session before the navigation, in summary (the attached CDP logs have every command): auto-attach with `waitForDebuggerOnStart: true` and `Runtime.runIfWaitingForDebugger`, `Page.enable`, `Page.getFrameTree`, `Page.setLifecycleEventsEnabled`, `Page.addScriptToEvaluateOnNewDocument`, `Network.setUserAgentOverride` and `Emulation.setUserAgentOverride`, `Emulation.setDeviceMetricsOverride`, `Page.createIsolatedWorld`, `Runtime.evaluate`, a second attached session with `Runtime.enable` and `Network.enable`; then `Page.navigate`, answered, then `Page.frameNavigated` through `Page.frameStoppedLoading`, then `Page.createIsolatedWorld` never answered.
- Message id: official desktop builds scramble Mojo method ordinals as the first 4 bytes, little-endian, of `sha256(salt + "NavigationClient" + str(i))`, masked with `0x7fffffff`, where the salt is the contents of `chrome/VERSION` (`mojo/public/tools/bindings/mojom_bindings_generator.py` `ScrambleMethodOrdinals` and `mojom.gni` at 150.0.7871.24). With that VERSION file (`MAJOR=150`, `MINOR=0`, `BUILD=7871`, `PATCH=24`), i=1 (`CommitNavigation`) gives 1589202710 and i=2 (`CommitFailedNavigation`) gives 1015939140. The browser receives only replies on `NavigationClient`, so the rejected message is the `CommitNavigation` reply; this assumes Chrome for Testing scrambles as an official build does, which the exact match indicates.
- Launch: puppeteer-core 25.3.0 `launch({ headless: true, protocolTimeout: 60000 })` from `launchHeadlessBrowser` in `packages/coding-agent/src/tools/browser/launch.ts`, with `--no-sandbox`, `--disable-setuid-sandbox`, `--disable-blink-features=AutomationControlled`, `--hide-scrollbars`, `--enable-features=WebMCPTesting,DevToolsWebMCPSupport`, `--window-size` of the viewport (default 1365,768), a fresh `--user-data-dir`, `--remote-debugging-pipe` and `--remote-debugging-port=0`, plus puppeteer's default switches less omp's stealth list (`STEALTH_IGNORE_DEFAULT_ARGS` there). The traced runs added `--enable-logging`, `--log-file`, `--v=0` and `--vmodule=*/devtools/*=1`. omp's tab supervisor drives the browser over the launch pipe; each tab worker connects with `puppeteer.connect` over the WebSocket that `DevToolsActivePort` names (protocol timeout 60 s). The stall also occurred without the WebMCP switches.
- Measured tree and load: release 9ae88b95 plus diagnostic patches that write a file line per event (stage traces in `tab-supervisor.ts`, `tab-worker.ts` and `browser.ts`, the Chromium logging switches in `launch.ts`, a puppeteer `Connection.js` that logs every CDP message in the test-file loops) and, for the stress loops, a scratch test that opens and closes tabs in a loop. Each loop ran in its own pod on 4 pinned CPUs shared with one or three busy loops (all four stalls ran with one), with bun 1.4.5 running each test file in a fresh global object inside one process (`--isolate`, without `--parallel`). The patches can change timing.
- No standalone reproducer exists; at this rate the traces are the evidence, and they support triage, not exact replay: the CDP logs keep every command in order but cut parameters to 240 characters and reply bodies to 120. Attach the CDP log and Chromium log of trace `trace-focus 13-76` (two tab workers on one browser) and of `trace-dl 14-70` (one tab, one worker, its own browser), and the three files those runs used: the diagnostic patch `trace.patch`, the CDP logger `Connection.traced.js` (copied over puppeteer-core's `lib/puppeteer/cdp/Connection.js`; it is not part of the patch), and the loop harness `job-loop.0818.sh` (generation 1797581916224311 of the staged `job-loop.sh`). The later `job-loop.sh` beside it adds the stress set, the Chrome version switch, the extra-switch and stress variables, and the per-iteration rejection count; its runs of the two test-file sets use the same `bun test` command.
