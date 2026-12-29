You were resumed from your saved session, and no live kernel defines these custom tools any more. They stay in your tool list, but a call to any of them answers that the tool is unavailable:
{% for tool in tools %}
- `{{tool}}`
{% endfor %}
Do your task without them. If you cannot, say which tool you need in your answer.
