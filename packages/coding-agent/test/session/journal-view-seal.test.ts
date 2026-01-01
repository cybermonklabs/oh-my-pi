/**
 * A live session's journal ends its writes only through the full session manager. `seal` is not on the session's
 * public view (`SessionJournalView`): `check:types` stops a call of it there (rows in test/oxlint/write-views.types.ts).
 * The view is a type of the same object, so this file reaches `seal` through the full type, as disposal does through
 * `AgentSession.#journal`: after it the live session saves nothing more, which a typed caller of the view can no
 * longer cause. Unsealed, the session saves its next artifact.
 */
import { expect, test } from "bun:test";
import type { SessionManager } from "../../src/session/session-manager";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "journal-view-seal" });

test.each(["unsealed", "sealed through the full journal"] as const)(
	"a live session saves another artifact (%s)",
	async mode => {
		const { live } = rows.session({ model: rows.sol, answer: () => ({ content: ["ok"] }) });
		const journal = live.sessionManager;
		expect(await journal.saveArtifact("prior output", "read")).toBe("0");
		if (mode === "sealed through the full journal") (journal as SessionManager).seal();
		expect(await journal.saveArtifact("next output", "read")).toBe(mode === "unsealed" ? "1" : undefined);
	},
);
