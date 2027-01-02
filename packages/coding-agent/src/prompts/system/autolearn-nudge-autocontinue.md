Automated capture turn — not a user reply; user has not responded to your previous turn. Do not treat this prompt as their answer, approval to continue, or acceptance of any pending action; only the user can do so.

If your previous turn produced reusable output, capture it now only if it will genuinely help next time: {% if toolRefs.manage_skill %}repeatable procedure → managed skill (`{{toolRefs.manage_skill}}`){% if toolRefs.learn %}; {% endif %}{% endif %}{% if toolRefs.learn %}a lesson that is not a procedure (a project convention, a non-obvious fix, a preference someone stated) → record it with `{{toolRefs.learn}}`: what was said or done, by whom, when, the reason given, and where to find it. Write a record, not a do or don't, so a later session can weigh it{% endif %}. If nothing worth keeping, do nothing.

Then stop. Do not run other tools, resume prior work, answer pending questions, or produce a continuation reply. Yield; wait for the user's next prompt.
