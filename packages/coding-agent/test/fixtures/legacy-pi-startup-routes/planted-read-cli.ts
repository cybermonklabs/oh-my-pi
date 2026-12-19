// Worker entry of a planted control on a CLI-host route: the observer first, as the instrumented copy imports
// it, then an eager configuration read, then the CLI entry, which dispatches the selector in this worker's argv.
import "./observer.cjs";
import "./planted-eager-read";
import "../../../src/cli";
