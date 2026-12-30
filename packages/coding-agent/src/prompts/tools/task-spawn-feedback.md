{{#if mixed}}Spawned {{count}} background agent{{#unless singular}}s{{/unless}}.{{queuedSummary}}{{scheduleFailureSummary}}{{else}}{{#if singleCall}}Spawned agent `{{agentId}}` (job `{{jobId}}`){{#if queued}}, queued: {{slotWait}}{{/if}}.{{else}}Spawned {{count}} background agent{{#unless singular}}s{{/unless}} using {{agentLabel}}.{{queuedSummary}}{{scheduleFailureSummary}}{{/if}}{{/if}}
{{#if showListing}}{{#each started}}- `{{agentId}}` (job `{{jobId}}`){{#if queued}}, queued for a subagent slot{{/if}}
{{/each}}{{/if}}
