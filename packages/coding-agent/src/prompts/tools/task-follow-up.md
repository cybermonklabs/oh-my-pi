{% if aborted %}
{% if resumable %}
{{agentId}} was stopped but is still resumable{% if budgetCrossed %} (crossed its soft request budget: {{budgetRequests}}/{{budgetLimit}} requests){% endif %} — {% if ircEnabled %}message it via `write agent://{{agentId}}` to resume; {% endif %}{% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% else %}
{{agentId}} was aborted — {% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% endif %}
{% else %}
{% if isolated %}
{{agentId}} ran isolated and cannot be resumed or messaged — transcript at history://{{agentId}}
{% else %}
{% if resumable %}
{{agentId}} is now idle{% if budgetCrossed %} after crossing its soft request budget ({{budgetRequests}}/{{budgetLimit}} requests) and wrapping up on its own{% endif %} — {% if ircEnabled %}message it via `write agent://{{agentId}}` to follow up{% if budgetCrossed %} and continue it in the same session with full context and a fresh per-turn soft request budget{% endif %}; {% endif %}transcript at history://{{agentId}}
{% else %}
{{agentId}} stopped and cannot be messaged — {% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% endif %}
{% endif %}
{% endif %}
