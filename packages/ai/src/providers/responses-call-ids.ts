import { isRecord } from "@oh-my-pi/pi-utils";

/** The keys an output item names its call by. */
interface CallKeys {
	itemId: unknown;
	callId: unknown;
	/** `fc_` and the call id: some hosts name a call so in its argument events. */
	callAlias: unknown;
	outputIndex: unknown;
}

/** Whether the wire stated a key: an output index, or an id that is not blank. */
function isKey(value: unknown): value is string | number {
	return typeof value === "number" || (typeof value === "string" && value !== "");
}

function hasId(keys: CallKeys): boolean {
	return isKey(keys.itemId) || isKey(keys.callId);
}

function differ(own: unknown, named: unknown): boolean {
	return isKey(own) && isKey(named) && own !== named;
}

/**
 * Watches the ids of the tool calls in one Responses stream, to tell whether a call may hold another call's
 * input. A host can give two calls one id, or name a call by the id of one call and the output index of
 * another; routing then still picks a call, and nothing in that call shows that the input is not its own.
 * A call is known here by any object that stands for it.
 */
export class ResponsesCallIds {
	readonly #calls = new Map<object, CallKeys>();
	/** The call that each key belongs to: the first that opened with it or was reached by it. */
	readonly #owners = new Map<string | number, object>();
	#keyless = false;
	#mixed = false;

	/** An output item opened `call`, or ended it. An item that ends a call no item opened starts it. */
	item(call: object, itemId: unknown, callId: unknown, outputIndex: unknown): void {
		const named: CallKeys = {
			itemId,
			callId,
			callAlias: isKey(callId) ? `fc_${callId}` : undefined,
			outputIndex,
		};
		const own = this.#calls.get(call);
		if (!own) this.#calls.set(call, named);
		else if (!hasId(named) && !isKey(outputIndex)) this.#keyless = true;
		else if (
			differ(own.itemId, itemId) ||
			differ(own.callId, callId) ||
			differ(own.outputIndex, outputIndex) ||
			(hasId(own) && hasId(named) && itemId !== own.itemId && callId !== own.callId)
		) {
			this.#mixed = true;
		}
		this.#claim(call, itemId);
		this.#claim(call, callId);
		this.#claim(call, named.callAlias);
		this.#claim(call, outputIndex);
	}

	/** Routing gave `call` an argument event, whose `item_id` can be an item id, a call id or a call's alias. */
	event(call: object | null | undefined, itemId: unknown, outputIndex: unknown): void {
		const own = call && this.#calls.get(call);
		if (!own) return;
		if (!isKey(itemId) && !isKey(outputIndex)) {
			this.#keyless = true;
			return;
		}
		if (itemId === own.itemId && outputIndex === own.outputIndex) return;
		const isOwnId = itemId === own.itemId || itemId === own.callId || itemId === own.callAlias;
		if ((isKey(itemId) && hasId(own) && !isOwnId) || differ(own.outputIndex, outputIndex)) this.#mixed = true;
		this.#claim(call, itemId);
		this.#claim(call, outputIndex);
	}

	/** Whether a call may hold another call's input. `listing` is the `output` of the terminal response. */
	mixed(listing: unknown): boolean {
		// An event without a key reaches a call by its order alone, also before the call it belongs to opens.
		if (this.#mixed || (this.#keyless && this.#calls.size > 1)) return true;
		if (!Array.isArray(listing)) return false;
		return listing.some(entry => isRecord(entry) && this.#listsMixed(entry.id, entry.call_id));
	}

	/** Whether a listed item has one id of a call and, for the other, an id that is not the call's. */
	#listsMixed(itemId: unknown, callId: unknown): boolean {
		for (const own of this.#calls.values()) {
			if (isKey(itemId) && itemId === own.itemId && differ(own.callId, callId)) return true;
			if (isKey(callId) && callId === own.callId && differ(own.itemId, itemId)) return true;
		}
		return false;
	}

	#claim(call: object, key: unknown): void {
		if (!isKey(key)) return;
		const owner = this.#owners.get(key);
		if (owner === undefined) this.#owners.set(key, call);
		else if (owner !== call) this.#mixed = true;
	}
}
