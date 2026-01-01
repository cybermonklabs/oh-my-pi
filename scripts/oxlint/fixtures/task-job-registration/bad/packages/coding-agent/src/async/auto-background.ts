export function arm(promotion: ToolCallPromotion | undefined): (() => void) | undefined {
	return promotion?.backgrounder.register(promotion.sessionId, promotion.toolCallId, () => promote(promotion));
}
