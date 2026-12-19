// Subagent worker for the snapshot-message row: the observer first, then the first-message mark, then the
// worker entry, as the text-format fixtures load it. The mark records the fields of the init message that
// SubagentWorker writes, before the entry's parser takes it.
import "./observer.cjs";
import "./first-message-mark";
import "../../../src/thread/subagent-worker-entry";
