#!/usr/bin/env python3
"""Checks every row of a control manifest at a worktree's HEAD, one row at a time.

Usage: check-manifest.py <worktree> <manifest> [test-side row regex]

For each row: the test file exists; the patch applies, applies, reverse-checks and comes back off, leaving the worktree
clean; it changes only files under src/ (a row whose name matches the optional regex is test-side by design and may
also change test files); and, with the patch applied, it references no symbol the head lacks:
  - import: each value name a changed file imports from a relative module only after the patch must be exported by
    that module (export function/const/let/var/class/enum, export { ... }, export * from);
  - removed import: each value name the patch drops from a file's imports must not be used there any more;
  - call: each name an added line calls (`name(`, not `.name(`/`#name(`) must appear elsewhere in the patched file or
    be a global.
Prints one BAD line per failing row, then ok=<n> bad=<n>.
"""
import os
import re
import subprocess
import sys

WT, MANIFEST = sys.argv[1], sys.argv[2]
TEST_SIDE = re.compile(sys.argv[3]) if len(sys.argv) > 3 else None
PKG = os.path.join(WT, "packages/coding-agent")

GLOBALS = set(
    """Promise Error Object Array String Number Boolean JSON Math Date Map Set WeakMap WeakSet WeakRef Symbol Reflect
    Proxy setTimeout clearTimeout setImmediate clearImmediate setInterval clearInterval queueMicrotask structuredClone
    console process Buffer require parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent BigInt
    RegExp TypeError RangeError SyntaxError AggregateError DOMException AbortController AbortSignal URL URLSearchParams
    fetch Bun globalThis TextEncoder TextDecoder Response Request Headers Uint8Array ArrayBuffer DataView
    Int8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array
    BigUint64Array SharedArrayBuffer Atomics WebAssembly Intl
    if for while switch catch function return typeof await new super this import yield delete in of instanceof void
    async case throw else do with""".split()
)

EXPORT_DECL = re.compile(
    r"^export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?"
    r"(?:function\*?|const|let|var|class|enum)\s+([A-Za-z_$][\w$]*)",
    re.M,
)
EXPORT_LIST = re.compile(r"^export\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*[\"']([^\"']+)[\"'])?", re.M)
EXPORT_STAR = re.compile(r"^export\s+\*\s+(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s*[\"']([^\"']+)[\"']", re.M)
IMPORT = re.compile(r"^import\s+(type\s+)?([^;]*?)\s+from\s*[\"']([^\"']+)[\"']", re.M | re.S)


def git(*args):
    return subprocess.run(["git", "-C", WT, *args], capture_output=True, text=True)


def resolve(from_file, spec):
    if not spec.startswith("."):
        return None
    base = os.path.normpath(os.path.join(os.path.dirname(from_file), spec))
    for cand in (base + ".ts", base + ".tsx", os.path.join(base, "index.ts"), base):
        if os.path.isfile(cand) and cand.endswith((".ts", ".tsx")):
            return cand
    return None


_exports_cache = {}


def exports_of(path, seen=None):
    if path in _exports_cache:
        return _exports_cache[path]
    seen = seen or set()
    if path in seen:
        return set()
    seen.add(path)
    text = open(path, encoding="utf-8").read()
    names = set(EXPORT_DECL.findall(text))
    for is_type, body, _src in EXPORT_LIST.findall(text):
        if is_type:
            continue
        for item in body.split(","):
            item = item.strip()
            if not item or item.startswith("type "):
                continue
            names.add(item.split(" as ")[-1].strip())
    for ns, src in EXPORT_STAR.findall(text):
        if ns:
            names.add(ns)
            continue
        target = resolve(path, src)
        if target:
            names |= exports_of(target, seen)
    _exports_cache[path] = names
    return names


def value_imports(path, relative_only=True):
    """{(imported name, local name, module spec)} of value names imported (from relative modules by default)."""
    out = set()
    text = open(path, encoding="utf-8").read()
    for is_type, clause, spec in IMPORT.findall(text):
        if is_type or (relative_only and not spec.startswith(".")):
            continue
        m = re.search(r"\{([^}]*)\}", clause)
        if not m:
            continue
        for item in m.group(1).split(","):
            item = item.strip()
            if not item or item.startswith("type "):
                continue
            out.add((item.split(" as ")[0].strip(), item.split(" as ")[-1].strip(), spec))
    return out


def changed_files(patch):
    files = []
    for line in open(patch, encoding="utf-8", errors="replace"):
        if line.startswith("+++ "):
            p = line[4:].split("\t")[0].strip()
            if p.startswith("b/"):
                p = p[2:]
            files.append(p)
    return files


def added_lines(patch):
    """{changed file: [added line, ...]}"""
    out = {}
    current = None
    for line in open(patch, encoding="utf-8", errors="replace"):
        if line.startswith("+++ "):
            current = line[4:].split("\t")[0].strip()
            if current.startswith("b/"):
                current = current[2:]
            out.setdefault(current, [])
        elif line.startswith("+") and current is not None:
            out[current].append(line[1:])
    return out


def strip_comment(code):
    s = code.strip()
    if s.startswith("//") or s.startswith("*") or s.startswith("/*"):
        return ""
    return re.sub(r"//.*$", "", code)


def symbol_problems(patch, files, pre_imports):
    problems = []
    adds_by_file = {f: [strip_comment(l) for l in lines] for f, lines in added_lines(patch).items()}
    for rel in files:
        path = os.path.join(WT, rel)
        if not path.endswith((".ts", ".tsx")) or not os.path.isfile(path):
            continue
        post = value_imports(path)
        pre = pre_imports.get(rel, set())
        for name, local, spec in post - pre:
            target = resolve(path, spec)
            if target and name not in exports_of(target):
                problems.append(f"import {name} from {spec} not exported")
        text = open(path, encoding="utf-8").read()
        for name, local, spec in pre - post:
            if not any(local == l2 for _, l2, _ in post) and re.search(rf"(?<![\w$.#]){re.escape(local)}\b", text):
                problems.append(f"removed import {local} still used")
        # calls on added lines; a name the file imports is checked by the import rule above, not here
        adds = adds_by_file.get(rel, [])
        imported = {local for _, local, _ in value_imports(path, relative_only=False)}
        declared = {n for a in adds for n in re.findall(r"\b(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)", a)}
        body_wo_adds = text
        for a in adds:
            if a.strip():
                body_wo_adds = body_wo_adds.replace(a, "", 1)
        for a in adds:
            for name in re.findall(r"(?<![\w$.#\\])([A-Za-z_$][\w$]*)\s*\(", a):
                if name in GLOBALS or name in imported or name in declared:
                    continue
                if not re.search(rf"(?<![\w$]){re.escape(name)}\b", body_wo_adds):
                    problems.append(f"call {name}() defined nowhere else in {os.path.basename(rel)}")
    return sorted(set(problems))


def main():
    ok = bad = 0
    names = []
    for raw in open(MANIFEST, encoding="utf-8"):
        line = raw.rstrip("\n")
        if not line or line.startswith("#"):
            continue
        cols = line.split("\t")
        row, patch, test = cols[0], cols[1], cols[2]
        names.append(row)
        msgs = []
        if not os.path.isfile(os.path.join(PKG, test)):
            msgs.append("nofile")
        if not os.path.isfile(patch):
            msgs.append("nopatch")
            bad += 1
            print(f"BAD {row}: {' '.join(msgs)}")
            continue
        files = changed_files(patch)
        if any("/src/" not in f for f in files) and not (TEST_SIDE and TEST_SIDE.fullmatch(row)):
            msgs.append("nonsrc:" + ",".join(f for f in files if "/src/" not in f))
        pre_imports = {
            f: value_imports(os.path.join(WT, f))
            for f in files
            if f.endswith((".ts", ".tsx")) and os.path.isfile(os.path.join(WT, f))
        }
        if git("apply", "--check", patch).returncode:
            msgs.append("checkfail")
        else:
            if git("apply", patch).returncode:
                msgs.append("applyfail")
            else:
                _exports_cache.clear()  # this row's patch may have changed a module's exports
                msgs += symbol_problems(patch, files, pre_imports)
            if git("apply", "-R", "--check", patch).returncode:
                msgs.append("Rcheckfail")
            if git("apply", "-R", patch).returncode:
                msgs.append("Rfail")
        if git("status", "--porcelain", "--untracked-files=no").stdout.strip():
            msgs.append("DIRTY")
            git("checkout", "-q", "--", ".")
        if msgs:
            bad += 1
            print(f"BAD {row}: {'; '.join(msgs)}")
        else:
            ok += 1
    dups = sorted({n for n in names if names.count(n) > 1})
    print(f"rows={len(names)} dups={dups} ok={ok} bad={bad}")


main()
