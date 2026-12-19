// Subagent worker for the snapshot-message read control: as snapshot-message-worker.ts, with a planted
// configuration read right after the init message's arrival.
import "./observer.cjs";
import "./first-message-read";
import "../../../src/thread/subagent-worker-entry";
