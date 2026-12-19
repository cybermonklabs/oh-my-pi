import { describe, expect, it } from "bun:test";
import { clickElement, hoverElement } from "@oh-my-pi/pi-coding-agent/tools/browser/interactions";
import { createCdpRecordingSource } from "@oh-my-pi/pi-coding-agent/tools/browser/recording";
import { whileDrawing } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import type { ElementHandle, Page } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";

/** A JPEG holding only the start-of-frame segment that states its size: what the recording reads of a frame. */
function jpeg(width: number, height: number): string {
	const bytes = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3];
	return Buffer.from([...bytes, ...new Array(12).fill(0)]).toString("base64");
}

type Listener = (event: unknown) => void;

/**
 * One Chrome debugger attachment of a relay tab, which every session of the tab shares: a `Page.startScreencast`
 * replaces the cast, a `Page.stopScreencast` ends it for every session, a detach leaves it running, and the tab's
 * frames reach every session. Commands run one after another, as Chrome runs them. `hold` makes a command wait for
 * the test, or for ever (`"forever"`: no answer, and no later command runs); `refuse` makes it fail.
 */
class RelayAttachment {
	cast: { session: number; width: number } | null = null;
	readonly log: string[] = [];
	readonly sessions = new Set<FakeSession>();
	#queue: Promise<unknown> = Promise.resolve();
	#nextId = 1;
	hold: (method: string, session: number, params?: { maxWidth?: number }) => Promise<void> | "forever" | undefined =
		() => undefined;
	refuse: (method: string, session: number, params?: { maxWidth?: number }) => boolean = () => false;
	onStop = (): void => {};
	createFails = (_attempt: number): boolean => false;
	/** Runs before each session opens; `createFails` decides once it resolves. */
	beforeOpen = (_attempt: number): Promise<void> => Promise.resolve();
	#creates = 0;

	run<T>(step: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(step);
		this.#queue = next.catch(() => undefined);
		return next;
	}

	async open(): Promise<FakeSession> {
		const attempt = ++this.#creates;
		await this.beforeOpen(attempt);
		if (this.createFails(attempt)) throw new Error("Target closed");
		const session = new FakeSession(this, this.#nextId++);
		this.sessions.add(session);
		return session;
	}

	frame(width: number): void {
		for (const session of this.sessions) {
			session.emit("Page.screencastFrame", { data: jpeg(width, width), sessionId: 1, metadata: { timestamp: 1 } });
		}
	}

	/** Resolves once every command sent so far has run. */
	async idle(): Promise<void> {
		for (let turn = 0; turn < 20; turn++) {
			await this.#queue;
			await Bun.sleep(1);
		}
	}
}

class FakeSession {
	readonly #listeners = new Map<string, Set<Listener>>();
	constructor(
		readonly attachment: RelayAttachment,
		readonly id: number,
	) {}

	on(event: string, listener: Listener): void {
		const set = this.#listeners.get(event) ?? new Set();
		set.add(listener);
		this.#listeners.set(event, set);
	}

	off(event: string, listener: Listener): void {
		this.#listeners.get(event)?.delete(listener);
	}

	emit(event: string, payload: unknown): void {
		for (const listener of this.#listeners.get(event) ?? []) listener(payload);
	}

	send(method: string, params?: { maxWidth?: number }): Promise<unknown> {
		const attachment = this.attachment;
		if (method === "Page.screencastFrameAck") return Promise.resolve({});
		return attachment.run(async () => {
			const held = attachment.hold(method, this.id, params);
			if (held === "forever") await new Promise(() => {});
			else if (held) await held;
			if (attachment.refuse(method, this.id, params)) {
				attachment.log.push(`refused ${method} s${this.id}`);
				throw new Error(`${method} refused`);
			}
			attachment.log.push(`${method === "Page.startScreencast" ? `start:${params?.maxWidth}` : "stop"} s${this.id}`);
			if (method === "Page.startScreencast") attachment.cast = { session: this.id, width: params?.maxWidth ?? 0 };
			if (method === "Page.stopScreencast") {
				attachment.cast = null;
				attachment.onStop();
			}
			return {};
		});
	}

	detach(): Promise<void> {
		this.attachment.log.push(`detach s${this.id}`);
		this.attachment.sessions.delete(this);
		return Promise.resolve();
	}
}

/**
 * A relay page over `attachment` whose main frame draws on every wait (`draws`, false: never), with a mouse that
 * records where each move and press went and where the element's box centre was at that moment.
 */
function relayPage(attachment: RelayAttachment, box: { x: number; y: number; width: number; height: number }) {
	const main = {};
	const centre = () => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
	const input = { draws: true, moves: [] as string[], presses: [] as string[], at: { x: 0, y: 0 } };
	const page = {
		createCDPSession: () => attachment.open(),
		mainFrame: () => ({ client: main }),
		evaluate: () => (input.draws ? Promise.resolve("drew") : new Promise(() => {})),
		mouse: {
			move: async (x: number, y: number) => {
				input.at = { x, y };
				input.moves.push(`${x},${y} centre ${centre().x},${centre().y}`);
			},
			down: async () => {
				input.presses.push(`${input.at.x},${input.at.y} centre ${centre().x},${centre().y}`);
			},
			up: async () => {},
		},
	} as unknown as Page;
	// An element in a cross-site frame: its frame has a session of its own.
	const handle = {
		frame: { client: {}, page: () => page },
		boundingBox: async () => ({ ...box }),
		evaluate: async () => ({ ok: true, x: box.width / 2, y: box.height / 2 }),
		evaluateHandle: async () => ({ evaluate: async () => true, dispose: async () => {} }),
		dispose: async () => {},
	} as unknown as ElementHandle;
	return { page, handle, input };
}

describe("pointer input into a cross-site frame and the page's shared screencast", () => {
	it("presses before the draw cast stops, so a frame that moves as it stops does not take a stale press", async () => {
		const attachment = new RelayAttachment();
		const box = { x: 10, y: 10, width: 10, height: 10 };
		const { handle, input } = relayPage(attachment, box);
		attachment.onStop = () => {
			box.x = 300;
		};
		await clickElement(handle, "click", AbortSignal.timeout(10_000));
		await attachment.idle();
		expect(input.presses).toEqual(["15,15 centre 15,15"]);
		expect(attachment.log).toEqual(["start:1 s1", "stop s1", "detach s1"]);
	});

	it("moves the pointer before the draw cast stops, so a frame that moves as it stops does not take a stale hover", async () => {
		const attachment = new RelayAttachment();
		const box = { x: 10, y: 10, width: 10, height: 10 };
		const { handle, input } = relayPage(attachment, box);
		attachment.onStop = () => {
			box.x = 300;
		};
		await hoverElement(handle, "hover", AbortSignal.timeout(10_000), async () => {});
		expect(input.moves.at(-1)).toBe("15,15 centre 15,15");
	});

	it("hands the draw cast to a recording only once the recording's cast has started, and drops the draw cast's frames", async () => {
		const attachment = new RelayAttachment();
		const { page } = relayPage(attachment, { x: 0, y: 0, width: 10, height: 10 });
		const drawing = Promise.withResolvers<void>();
		const helper = whileDrawing(page, undefined, () => drawing.promise);
		await attachment.idle();
		expect(attachment.cast).toEqual({ session: 1, width: 1 });
		const widths: number[] = [];
		const source = createCdpRecordingSource(page);
		await source.start({
			quality: 50,
			maxWidth: 800,
			maxHeight: 600,
			onFrame: async frame => {
				widths.push(Buffer.from(frame.data).readUInt16BE(9));
			},
		});
		// A frame of the replaced 1×1 cast that Chrome finished after the switch, then one of the recording's.
		attachment.frame(1);
		attachment.frame(800);
		drawing.resolve();
		await helper;
		await attachment.idle();
		expect(widths).toEqual([800]);
		expect(attachment.cast).toEqual({ session: 2, width: 800 });
		expect(attachment.log).toEqual(["start:1 s1", "start:800 s2", "detach s1"]);
		await source.stop();
		await attachment.idle();
		expect(attachment.cast).toBeNull();
	});

	it("stops the draw cast after a recording that could not open its session, when the helper ended first", async () => {
		const attachment = new RelayAttachment();
		const recordingOpens = Promise.withResolvers<void>();
		attachment.beforeOpen = attempt => (attempt === 2 ? recordingOpens.promise : Promise.resolve());
		attachment.createFails = attempt => attempt === 2;
		const { page } = relayPage(attachment, { x: 0, y: 0, width: 10, height: 10 });
		const drawing = Promise.withResolvers<void>();
		const helper = whileDrawing(page, undefined, () => drawing.promise);
		await attachment.idle();
		const source = createCdpRecordingSource(page);
		const starting = source.start({ quality: 50, maxWidth: 800, maxHeight: 600, onFrame: async () => {} });
		// The helper ends while the recording is still opening its session.
		drawing.resolve();
		await helper;
		await attachment.idle();
		recordingOpens.resolve();
		expect(String(await rejectionOf(starting))).toContain("Target closed");
		await source.stop();
		await attachment.idle();
		expect(attachment.cast).toBeNull();
	});

	it("leaves the draw cast running after a recording whose start Chrome refused", async () => {
		const attachment = new RelayAttachment();
		attachment.refuse = (method, _session, params) =>
			method === "Page.startScreencast" && (params?.maxWidth ?? 0) > 1;
		const { page } = relayPage(attachment, { x: 0, y: 0, width: 10, height: 10 });
		const drawing = Promise.withResolvers<void>();
		const helper = whileDrawing(page, undefined, () => drawing.promise);
		await attachment.idle();
		const source = createCdpRecordingSource(page);
		await rejectionOf(source.start({ quality: 50, maxWidth: 800, maxHeight: 600, onFrame: async () => {} }));
		await source.stop();
		await attachment.idle();
		// The helper still draws: its cast must still be the page's.
		expect(attachment.cast).toEqual({ session: 1, width: 1 });
		drawing.resolve();
		await helper;
		await attachment.idle();
		expect(attachment.cast).toBeNull();
	});

	it("gives a drawing helper a cast again after a recording whose start was cut off on its way", async () => {
		const attachment = new RelayAttachment();
		const recordingStart = Promise.withResolvers<void>();
		attachment.hold = (method, _session, params) =>
			method === "Page.startScreencast" && (params?.maxWidth ?? 0) > 1 ? recordingStart.promise : undefined;
		const { page } = relayPage(attachment, { x: 0, y: 0, width: 10, height: 10 });
		const drawing = Promise.withResolvers<void>();
		const helper = whileDrawing(page, undefined, () => drawing.promise);
		await attachment.idle();
		const cancel = new AbortController();
		const source = createCdpRecordingSource(page);
		const starting = source.start(
			{ quality: 50, maxWidth: 800, maxHeight: 600, onFrame: async () => {} },
			cancel.signal,
		);
		await Bun.sleep(10);
		cancel.abort(new Error("cancelled"));
		await rejectionOf(starting);
		recordingStart.resolve();
		await source.stop();
		await attachment.idle();
		expect(attachment.cast).toEqual({ session: 3, width: 1 });
		drawing.resolve();
		await helper;
		await attachment.idle();
		expect(attachment.cast).toBeNull();
	});

	it("clicks without the draw cast when its start gets no answer", async () => {
		const attachment = new RelayAttachment();
		attachment.hold = method => (method === "Page.startScreencast" ? "forever" : undefined);
		const { handle, input } = relayPage(attachment, { x: 10, y: 10, width: 10, height: 10 });
		const startedAt = Date.now();
		await clickElement(handle, "click", AbortSignal.timeout(8_000));
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(input.presses).toEqual(["15,15 centre 15,15"]);
	}, 15_000);

	it("names a page that draws no frame without waiting for a cast stop that gets no answer", async () => {
		const attachment = new RelayAttachment();
		attachment.hold = method => (method === "Page.stopScreencast" ? "forever" : undefined);
		const { page, handle, input } = relayPage(attachment, { x: 10, y: 10, width: 10, height: 10 });
		await whileDrawing(page, undefined, async () => {});
		input.draws = false;
		const startedAt = Date.now();
		const error = await rejectionOf(clickElement(handle, "click", AbortSignal.timeout(8_000)));
		expect(String(error)).toContain("click: the page drew no frame within 1500ms");
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(input.presses).toEqual([]);
	}, 15_000);
});
