/**
 * The isolated rows (what a process keeps of finished isolated subagents, from a clean and from a dirty parent
 * checkout) of finished-subagent-heap-rows.ts. The rows run from four files so that each stays well under the test
 * harness's 1,200 s for one file.
 */
import { defineFinishedSubagentHeapRows } from "./finished-subagent-heap-rows";

defineFinishedSubagentHeapRows(["isolated"]);
