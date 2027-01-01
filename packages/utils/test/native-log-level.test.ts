import { describe, expect, test } from "bun:test";
import * as utils from "../src/index";

// Through the barrel's namespace: where the export does not exist this reads undefined, and the
// file still loads.
const nativeLogLevel = utils.nativeLogLevel as typeof utils.nativeLogLevel | undefined;

describe("nativeLogLevel", () => {
	test("forwards warn and above unless OMP_LOG_LEVEL asks for info or only errors", () => {
		expect(
			[undefined, "", "warn", "WARN", "bogus", "error", " Error ", "info", "debug", "DEBUG"].map(value =>
				nativeLogLevel?.(value),
			),
		).toEqual(["warn", "warn", "warn", "warn", "warn", "error", "error", "info", "info", "info"]);
	});
});
