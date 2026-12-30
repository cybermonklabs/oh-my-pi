/**
 * The conversation row (what the process keeps of a finished subagent's conversation once it parked) and the live row
 * (what the parent keeps of its tool text while it is still live) of finished-subagent-heap-rows.ts. The rows run from
 * four files so that each stays well under the test harness's 1,200 s for one file.
 */
import { defineFinishedSubagentHeapRows } from "./finished-subagent-heap-rows";

defineFinishedSubagentHeapRows(["conversation", "live"]);
