// Subagent worker for the snapshot-message parse control: as snapshot-message-worker.ts, with a planted TOML
// parse right after the init message's arrival.
import "./observer.cjs";
import "./first-message-parse";
import "../../../src/thread/subagent-worker-entry";
