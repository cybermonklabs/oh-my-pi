`{{toolRefs.reflect | default("reflect")}}`: synthesizes a coherent response from relevant long-term memories{% if toolRefs.recall %}; unlike `{{toolRefs.recall}}`, blends them{% endif %}.

Use for open-ended questions spanning many stored facts: "What do you know about this user?", "Summarize project decisions.", "What are my preferences for X?"

`context` optional; focuses synthesis on a specific angle or sub-topic.
