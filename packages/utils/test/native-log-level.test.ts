import { describe, expect, test } from "bun:test";
import { nativeLogLevel } from "../src/native-log";

describe("nativeLogLevel", () => {
	test("forwards warn and above unless OMP_LOG_LEVEL asks for info or only errors", () => {
		expect(
			[undefined, "", "warn", "WARN", "bogus", "error", " Error ", "info", "debug", "DEBUG"].map(value =>
				nativeLogLevel(value),
			),
		).toEqual(["warn", "warn", "warn", "warn", "warn", "error", "error", "info", "info", "info"]);
	});
});
