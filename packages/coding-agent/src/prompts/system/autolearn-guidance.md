## Auto-Learn (experimental)
{% if toolRefs.manage_skill %}

`{{toolRefs.manage_skill}}`: build reusable managed-skill library.
Managed skills: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced in future sessions like other skills.

For repeatable procedures worth codifying—setup sequences, debugging recipes, project-specific workflows—use `{{toolRefs.manage_skill}}` to `create` | `update` | `delete`.
Isolation: managed skills ONLY writable skills. NEVER edit user-authored skills in `~/.omp/agent/skills` or `.omp/skills`.
Capture sparingly, specifically: skill requires reuse; prefer enhancing existing managed skill to creating near-duplicate.
{% endif %}
{% if toolRefs.learn %}

Durable fact—not procedure—(project convention, non-obvious fix, user preference): record with `{{toolRefs.learn}}` → long-term memory.
Fact and procedure: same `{{toolRefs.learn}}` call MAY mint or enhance a managed skill.
{% endif %}
