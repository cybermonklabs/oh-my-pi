// An omp extension: as soon as the first run of the main session has ended, a message from outside starts the next one,
// LT_SECOND milliseconds later. Messages between sessions come in the same way.
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const delay = process.env.LT_SECOND;
	let sent = false;
	pi.on("agent_end", () => {
		if (sent || !delay) return;
		sent = true;
		setTimeout(() => void pi.sendUserMessage("SECOND-RUN"), Number(delay));
	});
}
