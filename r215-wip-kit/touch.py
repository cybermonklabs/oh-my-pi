import re, sys, json
added = json.loads(open(sys.argv[2]).read())
root = sys.argv[3].rstrip('/') + '/'
hits, cur, f, hunk_start = [], None, None, None
blocks = {}
for line in open(sys.argv[1], errors='replace').read().splitlines():
    m = re.match(r'^Diff in (.+?):(\d+):\s*$', line)
    if m:
        p = m.group(1)
        f = p[len(root):] if p.startswith(root) else None
        cur = int(m.group(2)) if f in added else None
        key = (f, cur)
        continue
    if cur is None:
        continue
    c = line[:1]
    if c not in (' ', '-', '+'):
        cur = None
        continue
    blocks.setdefault(key, []).append(line)
    if c in ('-', '+') and cur in added[f]:
        hits.append(key)
    if c in (' ', '-'):
        cur += 1
seen = []
for k in hits:
    if k in seen: continue
    seen.append(k)
    print('== Diff in %s:%d' % k)
    print('\n'.join(blocks[k]))
print('hunks touching added lines:', len(seen))
