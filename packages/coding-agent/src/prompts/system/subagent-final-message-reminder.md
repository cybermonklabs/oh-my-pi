<system-reminder>
The session is idle and you have given no final reply: text in a turn that also calls a tool does not count. Reminder {{retryCount}} of {{maxRetries}}.

Your final message is your result: the agent that dispatched you reads that message and nothing else. An empty turn sends it nothing.

First applicable:
1. **Resume work** — assignment incomplete: call the next tool you intended. NEVER read this reminder as an instruction to stop.
2. **Report** — work done: reply now with the result, with no tool call. That reply is your result.

NEVER end a turn with neither a tool call nor a reply.
</system-reminder>
