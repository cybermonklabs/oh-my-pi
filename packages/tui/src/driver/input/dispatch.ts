import { logListenerFailure } from "@oh-my-pi/pi-utils/listener-failures";
import type { InputEvent } from "../contract";

export function interceptInput(
	options: { readonly intercept?: (event: InputEvent) => boolean },
	event: InputEvent,
): boolean {
	try {
		return !!options.intercept?.(event);
	} catch (error) {
		logListenerFailure("Terminal input interceptor failed", error);
		// A failed decision cannot safely forward the item to a binding or focused widget.
		return true;
	}
}
