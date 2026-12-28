Search long-term memory; return raw relevance-ranked matching entries.

Use proactively before questions about past conversations, user preferences, project decisions, or topics where prior context improves accuracy. When in doubt, recall first.
{% if toolRefs.reflect %}

`{{toolRefs.recall | default("recall")}}`: specific facts or entries. `{{toolRefs.reflect}}`: synthesized answer across many memories.
{% endif %}

Results: content preview. Leading or trailing `…`: truncation.{% if toolRefs.memory_edit %} Before any `{{toolRefs.memory_edit}} update`, MUST fetch full row{% if toolRefs.read %}: `{{toolRefs.read}} memory://<id>`{% endif %}.{% endif %}
