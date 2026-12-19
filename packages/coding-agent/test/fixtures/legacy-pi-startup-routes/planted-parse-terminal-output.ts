// Worker entry of a planted control on the direct terminal-output route: the observer first, then an eager TOML
// parse, then the module the client loads directly when no worker host is declared.
import "./observer.cjs";
import "./planted-eager-parse";
import "../../../src/launch/terminal-output-worker";
