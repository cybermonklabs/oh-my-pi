// Worker entry of the link-closed parse control on a CLI-host route: the observer first, then a TOML parse
// armed to run after the transport closed, then the CLI entry, which dispatches this worker's selector.
import "./observer.cjs";
import "./planted-close-parse";
import "../../../src/cli";
