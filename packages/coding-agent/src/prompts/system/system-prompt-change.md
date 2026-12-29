<system-notice id="system-prompt-change">
The following sections of your system prompt changed. Sections not listed here remain in effect.
{% for change in changes %}

Section: `{{ change.name }}`{% if change.occurrence %} (occurrence {{ change.occurrence }}){% endif %}
{% if change.removed %}
This section was removed. Disregard its earlier text.
{% else %}
Use this text in place of the earlier section of the same name, if any:

{{ change.text }}
{% endif %}
{% endfor %}
</system-notice>
