// A tool call's backgrounder hook starts no job: listed in CALLER_TYPED with why.
export function arm(promotion: ToolCallPromotion | undefined): (() => void) | undefined {
	return promotion?.backgrounder.register(promotion.sessionId, promotion.toolCallId, () => promote(promotion));
}
