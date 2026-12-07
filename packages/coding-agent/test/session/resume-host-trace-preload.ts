/** Source-only counterpart of the dedicated compiled proof build; not used by the real-plugin child. */
import { createResumeHostTracePlugin } from "./resume-host-trace-plugin";

Bun.plugin(createResumeHostTracePlugin());
