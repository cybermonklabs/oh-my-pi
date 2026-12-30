/**
 * The trim row (the threads isolated subagents start, and the trims of the native heap) of
 * finished-subagent-heap-rows.ts. The rows run from four files so that each stays well under the test harness's
 * 1,200 s for one file.
 */
import { defineFinishedSubagentHeapRows } from "./finished-subagent-heap-rows";

defineFinishedSubagentHeapRows(["trim"]);
