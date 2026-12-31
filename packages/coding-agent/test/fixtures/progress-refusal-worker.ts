// Subagent worker entry for subagent-progress-refusal.test.ts: the shipped entry, after the hook that plants
// values the worker link refuses into yield data (see progress-refusal-hook.ts).
// The shipped entry's first import, kept first so the hook's imports log to main as well.
import "../../src/thread/worker-log-install";
import "./progress-refusal-hook";
import "../../src/thread/subagent-worker-entry";
