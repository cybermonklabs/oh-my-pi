## Auto-Learn (experimental)
{% if toolRefs.manage_skill %}

`{{toolRefs.manage_skill}}`: build reusable managed-skill library.
Managed skills: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced in future sessions like other skills.

For repeatable procedures worth codifying—setup sequences, debugging recipes, project-specific workflows—use `{{toolRefs.manage_skill}}` to `create` | `update` | `delete`.
Isolation: managed skills ONLY writable skills. NEVER edit user-authored skills in `~/.omp/agent/skills` or `.omp/skills`.
Capture sparingly, specifically: skill requires reuse; prefer enhancing existing managed skill to creating near-duplicate.
{% endif %}
{% if toolRefs.learn %}

A lesson that is not a procedure (a project convention, a non-obvious fix, a preference someone stated): record it with `{{toolRefs.learn}}` in long-term memory: what was said or done, by whom, when, the reason given, and where to find it. Write a record, not a do or don't, so a later session can weigh it.
A lesson with a procedure: the same `{{toolRefs.learn}}` call MAY mint or enhance a managed skill.
{% endif %}
