// Worker entry of the link-closed read control on a CLI-host route: the observer first, then a configuration
// read armed to run after the transport closed, then the CLI entry, which dispatches this worker's selector.
import "./observer.cjs";
import "./planted-close-read";
import "../../../src/cli";
