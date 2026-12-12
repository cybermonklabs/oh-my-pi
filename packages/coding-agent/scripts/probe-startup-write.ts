#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { runBinaryProof } from "../test/fixtures/startup-write/binary-run";
import { disposableDsnFile, runStartupProof } from "../test/fixtures/startup-write/run";

try {
	const { values } = parseArgs({
		args: Bun.argv.slice(2),
		strict: true,
		allowPositionals: false,
		options: {
			"source-root": { type: "string" },
			binary: { type: "string" },
			"binary-source-root": { type: "string" },
			"binary-revision": { type: "string" },
			storage: { type: "string", default: "file" },
			"dsn-file": { type: "string" },
			case: { type: "string", default: "all" },
			"hold-ms": { type: "string", default: "31000" },
			out: { type: "string" },
			interface: { type: "string", default: "startup" },
		},
	});
	if (Boolean(values["source-root"]) === Boolean(values.binary))
		throw new Error("Supply exactly one of --source-root or --binary");
	if (Boolean(values["binary-source-root"]) !== Boolean(values["binary-revision"]))
		throw new Error("--binary-source-root and --binary-revision must be supplied together");
	if (!values.binary && (values["binary-source-root"] || values["binary-revision"]))
		throw new Error("--binary-source-root and --binary-revision are valid only with --binary");
	if (!values.out) throw new Error("--out must name a new or empty evidence directory");
	if (values.interface !== "legacy" && values.interface !== "startup")
		throw new Error("--interface must be legacy or startup");
	if (values.storage !== "file" && values.storage !== "postgres")
		throw new Error("--storage must be file or postgres");
	if (values.storage === "postgres" && !values["dsn-file"])
		throw new Error("--storage postgres requires --dsn-file for a disposable database");
	if (values["dsn-file"] && values.storage !== "postgres")
		throw new Error("--dsn-file is valid only with --storage postgres");
	if (values["dsn-file"]) await disposableDsnFile(values["dsn-file"]);
	const holdMs = Number(values["hold-ms"]);
	if (!Number.isSafeInteger(holdMs) || holdMs <= 0) throw new Error("--hold-ms must be a positive integer");
	if ((values.case === "all" || values.case === "S02" || values.case === "P01") && holdMs <= 30_000)
		throw new Error("S02/P01 require --hold-ms greater than 30000 with real time and a live event loop");
	const options = {
		binarySourceRoot: values["binary-source-root"],
		binaryRevision: values["binary-revision"],
		out: values.out,
		holdMs,
		interface: values.interface,
		row: values.case!,
		storage: values.storage,
		dsnFile: values["dsn-file"],
		invocation: Bun.argv,
	} as const;
	const result = values.binary
		? await runBinaryProof({ ...options, binary: values.binary })
		: await runStartupProof({ ...options, sourceRoot: values["source-root"]! });
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	// 1 means an observed ordering violation, 2 means an invalid/incomplete
	// experiment. A missing new API or failed startup can never be the red proof.
	process.exitCode = result.exitCode;
} catch (error) {
	process.stderr.write(`${errorMessage(error)}\n`);
	process.exitCode = 2;
}
