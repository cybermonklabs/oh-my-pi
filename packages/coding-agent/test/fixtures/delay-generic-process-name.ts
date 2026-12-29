// Preload (`bun --preload`) for an omp worker helper started from source. It holds the worker
// dispatcher's own import of `@oh-my-pi/pi-utils/process-name` (the generic `omp` name) until the
// helper has named itself, so the generic name is written after the helper's. That is the order a
// compiled omp binary takes, where the helper's modules load at once (an LSP mux of omp
// 18.18.6-sami.20261226-071350 was named `omp` at its banner in 8 of 8 starts); from source, the
// helper's module graph loads slowly and its own name is written last.
//
// It rewrites that one import in `src/cli.ts` to delayed-process-name.ts. Helpers take
// `setProcessName` from `@oh-my-pi/pi-utils`, which this does not hold.
import * as fs from "node:fs";
import * as path from "node:path";
import { plugin } from "bun";

const SPECIFIER = '"@oh-my-pi/pi-utils/process-name"';
const delayed = JSON.stringify(path.join(import.meta.dir, "delayed-process-name.ts"));

plugin({
	name: "delay-generic-process-name",
	setup(build) {
		build.onLoad({ filter: /[\\/]coding-agent[\\/]src[\\/]cli\.ts$/ }, args => {
			const source = fs.readFileSync(args.path, "utf8");
			if (source.split(SPECIFIER).length !== 2) {
				throw new Error(`${args.path} does not import ${SPECIFIER} exactly once`);
			}
			return { contents: source.replace(SPECIFIER, delayed), loader: "ts" };
		});
	},
});
