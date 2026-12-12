<system-notice id="settings">
{% if released %}
Settings changed after a settings notice above, and the change it described is no longer held: the system prompt and tool definitions above follow the current settings. This lists only what that notice said that no longer holds; anything else it said still holds.
{% else %}
Settings changed after the system prompt and tool definitions above were written. The change is held: they stay as written until the prompt is rebuilt with it, at the first request made at {{rebuildBy}} or later, or sooner if the cached prompt expires first. This lists only what changed; any setting not named here is unaffected.
{% endif %}
{% for change in changes %}
- `{{change.id}}`: {% if change.secret %}changed (value withheld){% else %}`{{change.previous}}` → `{{change.next}}`{% endif %}
{% endfor %}
{% if releasedChanges %}
These settings changed after a settings notice above, and the change it described is no longer held: the system prompt and tool definitions above follow their current values.
{% for change in releasedChanges %}
- `{{change.id}}`: {% if change.secret %}changed (value withheld){% else %}`{{change.previous}}` → `{{change.next}}`{% endif %}
{% endfor %}
{% endif %}
{% if disabledTools %}
{% if released %}These tools are unavailable because of that change. Calls to them are refused: {% else %}Disabled by this change; they stay listed until the rebuild, and calls to them are refused from now on: {% endif %}{% for tool in disabledTools sep ", " %}`{{tool}}`{% endfor %}
{% endif %}
{% if unlistedDisabledTools %}
Disabled by this change; calls to them are refused from now on: {% for tool in unlistedDisabledTools sep ", " %}`{{tool}}`{% endfor %}
{% endif %}
{% if reenabledTools %}
No longer disabled; calls to them run again from now on: {% for tool in reenabledTools sep ", " %}`{{tool}}`{% endfor %}
{% endif %}
{% if enabledTools %}
{% if released %}Enabled by that change; available now: {% else %}Enabled by this change; available after the rebuild: {% endif %}{% for tool in enabledTools sep ", " %}`{{tool}}`{% endfor %}
{% endif %}
{% if noLongerEnabledTools %}
{% if released %}No longer enabled; not available: {% else %}No longer enabled; not available after the rebuild: {% endif %}{% for tool in noLongerEnabledTools sep ", " %}`{{tool}}`{% endfor %}
{% endif %}
</system-notice>
