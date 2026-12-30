<system-notice id="instruction-section">
Section: {% if heading %}`{{ heading }}`{% if ordinal %} (occurrence {{ ordinal }} of that heading){% endif %}{% elif file %}context file `<file path="{{ file }}">`{% elif skills %}`<skills>`{% elif tag %}`{{ tag }}`{% else %}the appended instructions' text before their first heading{% endif %}
{% if removed %}
This section of your system prompt no longer applies; disregard it.
{% elif reverted %}
This section applies as your system prompt gives it; disregard the text an earlier notice gave in its place.
{% else %}
{% if added %}
The text below is a new section of your system prompt: it has no section of the same heading.
{% else %}
The text below replaces the section of the same heading in your system prompt.
{% endif %}
{% if skills %}
Matching skill → MUST read `skill://<name>` first.
{% endif %}
{{ text }}
{% endif %}
</system-notice>
