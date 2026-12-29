<task-result id="{{id}}" agent="{{agentName}}" status="{{status}}" duration="{{duration}}"{{#if missingYield}} missing-yield="{{missingYield}}"{{/if}}>
{{#if truncated}}{{#if meta}}<meta lines="{{meta.lineCount}}" size="{{meta.charSize}}" />{{/if}}{{/if}}
{{#if modelFallback}}
<model served="{{modelFallback.served}}"{{#if modelFallback.requested}} requested="{{modelFallback.requested}}"{{/if}} fallback="true" />
{{/if}}
{{#if abortReason}}
<abort-reason>{{abortReason}}{{#if resumeUncertain}} — the agent is parked; `write agent://{{id}}` revives it from its transcript if it still can.{{else}}{{#if resumable}} — the agent is still live with its full context; message it via `write agent://{{id}}` to resume instead of redoing the work.{{/if}}{{/if}}</abort-reason>
{{else}}
{{#if budgetCrossed}}
<budget-notice requests="{{budgetRequests}}" budget="{{budgetLimit}}">This run crossed its soft request budget{{#if resumeUncertain}} and is parked: `write agent://{{id}}` revives it from its transcript if it still can.{{else}}{{#if resumable}} and is still resumable: message it via `write agent://{{id}}` to continue in the same session with its full context and no request budget on that turn.{{else}} before yielding.{{/if}}{{/if}}</budget-notice>
{{/if}}
{{#if endedEmpty}}
<no-final-message>This run gave no final message, so it returned nothing.{{#if resumeUncertain}} The agent is parked: `write agent://{{id}}` revives it from its transcript if it still can, and the work must be dispatched again if it cannot.{{else}}{{#if resumable}} The agent is still live with its full context: message it via `write agent://{{id}}` to resume, rather than dispatching the work again.{{else}} The agent is not resumable, so the work must be dispatched again.{{/if}}{{/if}}</no-final-message>
{{/if}}
{{/if}}
{{#if error}}
<error>{{error}}</error>
{{/if}}
{{#if retryFailure}}
<retry-failure kind="{{retryFailure.kind}}"{{#if retryFailure.resetAt}} reset-at="{{retryFailure.resetAt}}"{{/if}} />
{{/if}}
{{#if truncated}}
<preview full-output="agent://{{id}}">
{{preview}}
</preview>
{{else}}
<output>
{{preview}}
</output>
{{/if}}
{{#if mergeSummary}}
<merge-summary>
{{mergeSummary}}
</merge-summary>
{{/if}}
</task-result>
