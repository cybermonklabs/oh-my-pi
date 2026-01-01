// A received message's flag is copied onto its delivery, not set anew.
export function delivery(msg: Message): Delivery {
	return { from: msg.from, ...(msg.wakeRelay ? { wakeRelay: true } : {}) };
}
