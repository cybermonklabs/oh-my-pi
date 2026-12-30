/**
 * The extension rows (the extension modules a process keeps of finished subagents, shared and isolated) of
 * finished-subagent-heap-rows.ts. The rows run from four files so that each stays well under the test harness's
 * 1,200 s for one file.
 */
import { defineFinishedSubagentHeapRows } from "./finished-subagent-heap-rows";

defineFinishedSubagentHeapRows(["extensions"]);
