/**
 * A host whose session loader did not check the title's type sends the title an older session file's header holds
 * (a number, an object, null) as the header's title and as the state's session name. The web guest keeps no such
 * title, and its header bar shows the one it has.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { HostFrame, SessionHeader, SessionState } from "@oh-my-pi/pi-wire";
import { renderToStaticMarkup } from "react-dom/server";
import { HeaderBar } from "../src/components/shell/HeaderBar";
import type { GuestClient } from "../src/lib/client";
import { COLLAB_PROTO } from "../src/lib/link";
import { guestClient, TIMESTAMP } from "./helpers/Ucollabweb1";

const clients: GuestClient[] = [];
afterEach(() => {
	for (const client of clients.splice(0)) client.close();
});

const TITLES: readonly { label: string; title: unknown }[] = [
	{ label: "a number", title: 42 },
	{ label: "an object", title: { text: "host title" } },
	{ label: "null", title: null },
	{ label: "a string", title: "host title" },
];

function rejection(err: unknown): string {
	return `rejected: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
}

/** What the guest keeps and shows: its header's title and source, its state's name, and the header bar's title. */
function kept(client: GuestClient) {
	const { header, state } = client.getSnapshot();
	const record = (header ?? {}) as Record<string, unknown>;
	let shown: string;
	try {
		const html = renderToStaticMarkup(
			<HeaderBar
				header={header}
				state={state}
				phase="live"
				readOnly={false}
				subCount={0}
				railOpen={false}
				onToggleRail={() => {}}
				onLeave={() => {}}
			/>,
		);
		shown = /<span class="sh-title"[^>]*>([^<]*)<\/span>/.exec(html)?.[1] ?? "no title element";
	} catch (err) {
		shown = rejection(err);
	}
	return {
		title: "title" in record ? record.title : "none",
		titleSource: "titleSource" in record ? record.titleSource : "none",
		sessionName: state && "sessionName" in state ? state.sessionName : "none",
		shown,
	};
}

describe("a web guest of a host that sends a title that is no string", () => {
	for (const { label, title } of TITLES) {
		const isString = typeof title === "string";
		it(`keeps and shows ${isString ? "a string title" : `no title for ${label}`} from the welcome and a state frame`, () => {
			const client = guestClient();
			clients.push(client);
			const state = {
				isStreaming: false,
				queuedMessageCount: 0,
				cwd: "/work",
				participants: [],
				sessionName: title,
			};
			const header = { type: "session", id: "s1", timestamp: TIMESTAMP, cwd: "/work", title, titleSource: "user" };
			const welcome = {
				t: "welcome",
				proto: COLLAB_PROTO,
				state: state as unknown as SessionState,
				agents: [],
				entryCount: 0,
				header: header as unknown as SessionHeader,
			} satisfies HostFrame;
			client.applyFrameForTest(welcome);
			const afterWelcome = kept(client);
			client.applyFrameForTest({
				t: "state",
				state: { ...state, queuedMessageCount: 1 } as unknown as SessionState,
			});
			const afterState = kept(client);

			const expected = isString
				? { title, titleSource: "user", sessionName: title, shown: title }
				: { title: "none", titleSource: "none", sessionName: "none", shown: "session" };
			expect({ afterWelcome, afterState }).toEqual({ afterWelcome: expected, afterState: expected });
		});
	}
});
