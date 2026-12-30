<system-notice id="settings">
{% if released %}
Settings changed after a settings notice above, and the change it described is no longer held: the system prompt and tool definitions above follow the current settings. This lists only what that notice said that no longer holds; anything else it said still holds.
{% else %}
Settings changed after the system prompt and tool definitions above were written. The change is held: they stay as written until the prompt is rebuilt with it{% if rebuildBy %}, at the first request made at {{rebuildBy}} or later, or sooner if the cached prompt expires first{% endif %}. This lists only what changed; any setting not named here is unaffected.
{% endif %}
{% for change in changes %}
- `{{change.id}}`: {% if change.secret %}changed (value withheld){% else %}`{{change.previous}}` → `{{change.next}}`{% endif %}
{% endfor %}
</system-notice>
