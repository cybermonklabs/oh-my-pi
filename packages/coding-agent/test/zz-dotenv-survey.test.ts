import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

// WIP survey, not for merging: the processes of this Job that read the dotenv files of the run's home.
it("no process read the run's home dotenv files", () => {
	const dir = "/tmp/omp-dotenv-survey";
	const entries = fs.existsSync(dir)
		? fs.readdirSync(dir).map(name => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")))
		: [];
	const hits = entries.filter(entry => entry.home === process.env.HOME);
	for (const entry of hits) console.log(`SURVEY ${JSON.stringify(entry)}`);
	console.log(`SURVEY-COUNT ${hits.length} of ${entries.length}; home ${process.env.HOME}`);
	expect(hits.length).toBe(0);
});
