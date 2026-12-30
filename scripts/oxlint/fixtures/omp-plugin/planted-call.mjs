// A rule the plugin loader's test plants in a rules directory of its own: it reports each `plantedCall()` call.
export default {
	meta: { type: "problem", docs: { description: "reports each plantedCall() call (loader test)" } },
	create(context) {
		return {
			CallExpression(node) {
				if (node.callee.type === "Identifier" && node.callee.name === "plantedCall") {
					context.report({ node, message: "plantedCall() is the planted rule's finding" });
				}
			},
		};
	},
};
