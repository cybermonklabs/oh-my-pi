Still running:
{% for job in jobs %}- `proc://{{job.id}}` — {{job.label}}{% if job.pid %} (pid {{job.pid}}){% endif %}; {{job.deadlineText}}{% if job.streams %}; output: `proc://{{job.id}}/streams`{% endif %}
{% endfor %}{% if interactive %}Killed at session end unless registered.{% elif holds %}Holds the run open until it ends; its result arrives as a follow-up.{% else %}Won't hold your final answer open.{% endif %}
