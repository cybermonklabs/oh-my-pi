import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { StreamPaintEncoder } from "@oh-my-pi/pi-coding-agent/stream/paint-encoder";
import { StreamRedactor } from "@oh-my-pi/pi-coding-agent/stream/redactor";

const SIZE = { columns: 40, rows: 2 };

function paint(viewport: string[], history: string[] = []) {
	return { history, viewport, reset: false, alt: false, cursor: null, columns: SIZE.columns, rows: SIZE.rows };
}

describe("StreamPaintEncoder while the consumer is backpressured", () => {
	it("holds the viewport, then resends it redacted with the redactor current at resync", () => {
		const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([/alpha/g], []));
		encoder.push(paint(["prompt", "alpha beta"], ["old alpha line"]));

		// Backpressured: control frames and history only, redacted when drained.
		const held = encoder.drain({ screen: false });
		expect(held).toEqual([{ t: "history", rows: ["old •••••• line"] }]);
		expect(encoder.pending).toBe(true);

		// The secret set grows before the consumer catches up.
		encoder.setRedactor(new StreamRedactor([/alpha/g, /beta/g], []));
		encoder.resync();
		const resumed = encoder.drain();
		expect(resumed).toEqual([{ t: "viewport", rows: ["prompt", "•••••• ••••••"] }]);
		expect(JSON.stringify(resumed)).not.toContain("beta");
		expect(encoder.pending).toBe(false);
	});

	it("resends the last viewport on resync when nothing new was painted", () => {
		const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([], []));
		encoder.push(paint(["one", "two"]));
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["one", "two"] }]);
		encoder.resync();
		expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["one", "two"] }]);
	});

	it("re-redacts cached rows after the broker credential rotates", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stream-bearer-rotation-"));
		const file = path.join(cwd, "broker.json");
		const previous = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
		const old = "oldFixtureBearer12345";
		const current = "newFixtureBearer67890";
		const publish = async (token: string) => {
			await fs.writeFile(`${file}.new`, JSON.stringify({ url: "https://fixture-broker.example", token }), {
				mode: 0o600,
			});
			await fs.rename(`${file}.new`, file);
		};
		try {
			await publish(old);
			process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
			const encoder = new StreamPaintEncoder(SIZE, await StreamRedactor.load(cwd, []));
			encoder.push(paint([`old ${old}`, `new ${current}`]));
			expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["old ••••••", `new ${current}`] }]);

			await publish(current);
			encoder.resync();
			expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["old ••••••", "new ••••••"] }]);
			encoder.push(paint([`old ${old}`, `new ${current}`], [`history ${current}`]));
			expect(encoder.drain()).toEqual([{ t: "history", rows: ["history ••••••"] }]);
		} finally {
			if (previous === undefined) delete process.env.OMP_AUTH_BROKER_TOKEN_FILE;
			else process.env.OMP_AUTH_BROKER_TOKEN_FILE = previous;
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("keeps redacting a bearer seen before rotation after the redaction patterns reload", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stream-bearer-reload-"));
		const file = path.join(cwd, "broker.json");
		const previous = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
		const old = "oldReloadBearer24680";
		const current = "newReloadBearer13579";
		const publish = async (token: string) => {
			await fs.writeFile(`${file}.new`, JSON.stringify({ url: "https://fixture-broker.example", token }), {
				mode: 0o600,
			});
			await fs.rename(`${file}.new`, file);
		};
		const rows = [`old ${old}`, `new ${current} fixture-host-42`];
		try {
			await publish(old);
			process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
			const encoder = new StreamPaintEncoder(SIZE, await StreamRedactor.load(cwd, []));
			encoder.push(paint(rows));
			expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["old ••••••", `new ${current} fixture-host-42`] }]);

			await publish(current);
			// Pattern reloads must not forget broker values that remain in already-painted rows.
			encoder.setRedactor(await StreamRedactor.load(cwd, ["fixture-host-\\d+"]));
			encoder.push(paint(rows));
			encoder.resync();
			expect(encoder.drain()).toEqual([{ t: "viewport", rows: ["old ••••••", "new •••••• ••••••"] }]);
		} finally {
			if (previous === undefined) delete process.env.OMP_AUTH_BROKER_TOKEN_FILE;
			else process.env.OMP_AUTH_BROKER_TOKEN_FILE = previous;
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
});
