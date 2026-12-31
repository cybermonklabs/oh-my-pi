<system-notice id="task-agents">
Agents `task` and eval `agent()`/`workpool()` can spawn changed since the `task` description listed them. This lists only what changed; any agent not named here is unaffected.
{% if added %}
Now available:
{% for item in added %}
- `{{ item.name }}`: {{ item.description }}
{% endfor %}
{% endif %}
{% if updated %}
Updated (this description replaces the earlier one):
{% for item in updated %}
- `{{ item.name }}`: {{ item.description }}
{% endfor %}
{% endif %}
{% if removed %}
No longer available; calls fail:
{% for item in removed %}
- `{{ item }}`
{% endfor %}
{% endif %}
</system-notice>
