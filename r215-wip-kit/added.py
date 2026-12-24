import re, sys, json
added = {}
f = None
for line in open(sys.argv[1]):
    if line.startswith('+++ '):
        f = line[4:].strip()
        f = f[2:] if f.startswith('b/') else f
        continue
    m = re.match(r'^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@', line)
    if m:
        n = int(m.group(1)); continue
    if f is None or line.startswith(('--- ', 'diff ', 'index ')):
        continue
    if line.startswith('+'):
        added.setdefault(f, []).append(n); n += 1
    elif line.startswith(' '):
        n += 1
print(json.dumps(added))
