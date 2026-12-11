<system-notice id="system-prompt-change">
The following sections of your system prompt changed. Sections not listed here remain in effect.
{{#each changes}}

Section: `{{name}}`{{#if occurrence}} (occurrence {{occurrence}}){{/if}}
{{#if removed}}
This section was removed. Disregard its earlier text.
{{else}}
Use this text in place of the earlier section of the same name, if any:

{{text}}
{{/if}}
{{/each}}
</system-notice>
