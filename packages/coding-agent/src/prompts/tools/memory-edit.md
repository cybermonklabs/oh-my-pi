Edit Mnemopi long-term memories by id. Only ids returned by {% if toolRefs.recall %}`{{toolRefs.recall}}`{% else %}a recall{% endif %}.

Operations:
- `update`: working memory; replace content and/or importance.
- `forget`: permanently delete working memory.
- `invalidate`: softly supersede working or episodic memory; optional `replacement_id`.

Fact ids — {% if toolRefs.recall %}`{{toolRefs.recall}}` results{% else %}recalled entries{% endif %} marked `[facts]`: read-only.{% if toolRefs.read %} Inspect with `{{toolRefs.read}} memory://<id>`;{% endif %} any edit op → `not_editable`.

Prefer `invalidate` for stale memory whose history may still be useful. Use `forget` only for content requiring hard deletion.

MUST read full memory before `update`. Recall previews clipped: leading or trailing `…` marks truncation. `update` replaces content wholesale → updating a preview deletes its unseen tail. First {% if toolRefs.read %}`{{toolRefs.read}} memory://<id>`{% else %}fetch the full memory{% endif %}; pass merged content in `content`.
