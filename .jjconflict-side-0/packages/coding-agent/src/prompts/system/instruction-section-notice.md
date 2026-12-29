<system-notice id="instruction-section">
Section: {{#if heading}}`{{heading}}`{{#if ordinal}} (occurrence {{ordinal}} of that heading){{/if}}{{else if file}}context file `<file path="{{file}}">`{{else if skills}}`<skills>`{{else if tag}}`{{tag}}`{{else}}the appended instructions' text before their first heading{{/if}}
{{#if removed}}
This section of your system prompt no longer applies; disregard it.
{{else if reverted}}
This section applies as your system prompt gives it; disregard the text an earlier notice gave in its place.
{{else}}
{{#if added}}
The text below is a new section of your system prompt: it has no section of the same heading.
{{else}}
The text below replaces the section of the same heading in your system prompt.
{{/if}}
{{#if skills}}
Matching skill → MUST read `skill://<name>` first.
{{/if}}
{{text}}
{{/if}}
</system-notice>
