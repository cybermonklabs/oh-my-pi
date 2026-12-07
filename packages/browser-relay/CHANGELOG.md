# Changelog

## [Unreleased]

### Fixed

- Fixed the extension opening several connections to the relay when it first starts and then reconnecting once more after saving its browser id, which could make omp miss a tab opened in those first moments
- Fixed the relay dropping the tab changes the extension sends while its hello is on its way. This left a tab closed in that moment listed, or a tab opened in it missing. The hello now says how many of those changes its tab list already shows. The relay applies only the later ones.
- Fixed a hello from a connection the extension had already replaced arriving on the new connection after that connection's own hello, which made the relay drop the tabs opened in between
- Fixed a tab whose attach was cut off by the extension reconnecting. The tab stayed hidden as if Chrome had refused it, or stayed listed but never attached. The relay now attaches it again at the next hello. When the cut-off attach went through after all, the extension takes over its own attachment.
- Fixed lost page and frame debugger events and detaches during an extension reconnect. The relay delivers buffered events before it retires sessions for tabs that closed, were discarded or lost their debugger.
- Fixed an attach cut off by a lost extension connection failing with a bare "Cannot attach to tab"; the error now says the relay lost the extension's socket, apart from Chrome refusing the tab
- Fixed a closed tab coming back in omp's tab list after a late report about it, such as Chrome's answer about its activation. Opening a tab that closes before Chrome answers now fails with an error. It no longer returns the closed tab.
- Fixed a tab's URL, title or selection going back to an older state. This happened when Chrome's answer about an activation, or about a tab omp opened, arrived after a newer change.
- Fixed a tab taken as attached after the user cancelled Chrome's debugging bar while omp was attaching it. Once the tab navigated, omp's commands on it failed with "Debugger is not attached".
- Fixed the relay putting a tab back in the omp group after the user dragged it out while omp was still grouping it
- Fixed the relay accepting messages from a connection that it closed because the extension sent too many events before its hello. A late hello on that connection could leave a newly opened tab missing from omp's tab list. The relay now ignores all later messages from that connection.

## [18.18.2] - 2026-11-08

### Added

- The browser extension now requests Chrome’s downloads permission so relay tabs can report where downloads were saved to omp.

## [18.18.1] - 2026-11-08

### Changed

- The extension now requests `scripting` and access to all sites (Chrome lists "Read and change all your data on all websites"); it uses them only to empty another extension's frames in a tab omp is driving, when Chrome refuses it the debugger there ([#16908](https://github.com/can1357/oh-my-pi/pull/16908) by [@will-bogusz](https://github.com/will-bogusz))

### Fixed

- Fixed a password manager's inline autofill menu locking omp out of a tab it drives: the extension empties and hides such frames in that tab and retries the attach or command Chrome refused ([#16908](https://github.com/can1357/oh-my-pi/pull/16908) by [@will-bogusz](https://github.com/will-bogusz))

## [18.13.3] - 2026-10-28

### Changed

- Updated Bun engine requirement to ≥1.4.4

## [18.13.0] - 2026-10-26

### Added

- The extension reports the omp version that installed it, and reloads itself when the relay updates its files after an omp upgrade ([#15105](https://github.com/can1357/oh-my-pi/pull/15105) by [@will-bogusz](https://github.com/will-bogusz))

## [18.12.2] - 2026-10-18

### Fixed

- Fixed a relay tab close failing when Chrome refuses it for a moment (a tab being dragged); the extension retries it ([#16119](https://github.com/can1357/oh-my-pi/pull/16119) by [@will-bogusz](https://github.com/will-bogusz))
- Fixed tabs created for a relay request whose connection dropped mid-create staying open, and answers to such requests going to a later connection ([#16119](https://github.com/can1357/oh-my-pi/pull/16119))
- Fixed the relay resolving an old tab id to a different tab after a browser restart; the extension now reports each browser run ([#16119](https://github.com/can1357/oh-my-pi/pull/16119))

## [18.8.8] - 2026-10-10

### Fixed

- Fixed tabs a relay client asks to open in the background being created as the selected tab ([#15109](https://github.com/can1357/oh-my-pi/pull/15109) by [@will-bogusz](https://github.com/will-bogusz))

## [18.6.3] - 2026-10-06

### Fixed

- Fixed the extension reporting tabs that DevTools or another debugger extension is inspecting as its own attachments, which made the relay skip attaching to them ([#14224](https://github.com/can1357/oh-my-pi/pull/14224) by [@will-bogusz](https://github.com/will-bogusz))

## [18.5.1] - 2026-10-03

### Fixed

- Fixed tab adoption stalling when Chrome discards background tabs.

## [18.3.1] - 2026-09-25

### Fixed

- Fixed browser relay support when multiple browser instances, such as Chrome and Edge, are connected simultaneously, ensuring tabs and relay requests remain associated with the correct browser while preserving single-browser compatibility for extensions without an instance identifier.

## [18.0.7] - 2026-08-26

### Changed

- Clarified the scope of the two browser relay opt-in paths: per-call `app.relay: true` enables relay access for an individual call, while the `browser.relay` setting enables it by default across projects in a profile.

## [17.2.5] - 2026-08-03

### Added

- Initial release of the Chrome MV3 extension, enabling the omp browser tool to attach to and drive existing browser tabs via chrome.debugger.
- Added automatic, robust tab management that groups active agent-driven tabs into a dedicated per-window "omp" tab group and ensures clean dissolution upon disconnect.
