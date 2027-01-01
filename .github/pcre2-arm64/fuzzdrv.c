/* fuzzdrv: run PCRE2 cases from stdin, at every start offset, and print the
 * results, so that two builds of the library can be compared and a sanitizer
 * build can be checked for faults.
 *
 * usage: fuzzdrv MODES < cases
 *   MODES  letters: i = interpreter (pcre2_match, no JIT), j = JIT, d = DFA,
 *          all three with the case's options as given; and omp's routing
 *          (the wrapper checks the whole subject for valid UTF-8 once):
 *          J = valid subject: compiled with the case's options minus
 *              PCRE2_MATCH_INVALID_UTF, JIT-compiled, matched with
 *              PCRE2_NO_UTF_CHECK; only offsets at a character start (the
 *              wrapper moves an offset inside a character to the next start)
 *          I = valid subject: the same code, PCRE2_NO_JIT | PCRE2_NO_UTF_CHECK,
 *              same offsets as J (macOS, OMP_PCRE2_JIT=0)
 *          V = invalid subject: compiled with the case's options plus
 *              PCRE2_UTF | PCRE2_MATCH_INVALID_UTF, never JIT-compiled,
 *              interpreter, no PCRE2_NO_UTF_CHECK, offsets as FUZZ_OFFSETS
 *          J and I print nothing for an invalid subject, V nothing for a valid one.
 * case line (space separated, hex fields):
 *   OPTS EXTRA NEWLINE PATTERN_HEX SUBJECT_HEX
 *   NEWLINE: lf cr crlf any anycrlf nul
 * env:
 *   FUZZ_FORK=1      run each case in a child; a child that dies or exits
 *                    non-zero prints "FAULT <case> signal <n> pid <pid>" or
 *                    "FAULT <case> exit <n> pid <pid>" (ASAN/UBSan exit 1;
 *                    with ASAN_OPTIONS=log_path=P the report is in P.<pid>)
 *   FUZZ_ALARM=s     in fork mode, a child still running after s seconds
 *                    (default 20) gets SIGALRM, so a hang is "signal 14"
 *   FUZZ_CATCH=1     in fork mode, the child catches SIGSEGV, SIGBUS, SIGILL,
 *                    SIGFPE, SIGTRAP, SIGABRT and SIGSYS (on an alternate
 *                    stack) and exits with 128 + the signal, which the parent
 *                    prints as "signal <n>". A process that dies of one of
 *                    these signals starts a crash reporter on macOS
 *                    (ReportCrash) and may on Linux (core_pattern), which
 *                    slows a run with many faults; an exit does not. Leave it
 *                    unset for sanitizer builds.
 *   FUZZ_OFFSETS=all every byte offset (default); =chars only offsets that
 *                    are not UTF-8 continuation bytes
 * Subject placement:
 *   interpreter and DFA: an exact-size heap copy (ASAN sees 1-byte over- and
 *     under-reads). With FUZZ_PAD=1 (plain builds), the copy sits between
 *     16 bytes of 0x20 on each side instead, so a build that reads outside
 *     the subject reads the same bytes every time. With FUZZ_GUARD=1, the
 *     routed I and V paths instead place the subject right after a PROT_NONE
 *     page, so a read before the subject faults in any build (the bytes after
 *     it, up to the next page, are zero).
 *   JIT: twice, once ending at a PROT_NONE page and once starting right after
 *     one (the JIT's reads are not instrumented by ASAN).
 * Output: "#N" per case (N = 0-based line number of the case in the input;
 * lines that do not parse are skipped but counted), then "c<rc>" on a compile
 * error, else one line per mode and offset:
 * "<mode><placement> <offset> <rc> <ovector pairs>".
 * With J, I or V in MODES: "u1" (valid subject) or "u0" after "#N"; "@J", "@I"
 * or "@V" (flushed) before each routed path runs, so a FAULT after it belongs
 * to that path; "C<J|V> <rc>" on a compile error of the routed code; "J! nojit"
 * if the JIT compile fails. Result lines: "Je"/"Js" (as j), "I-", "V-".
 */
#define PCRE2_CODE_UNIT_WIDTH 8
#include <pcre2.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>

static long pagesz;

static int unhex(const char *h, unsigned char **out, size_t *len) {
  size_t n = strlen(h);
  if (n == 1 && h[0] == '-') n = 0;   /* "-" is the empty string */
  if (n % 2) return -1;
  unsigned char *b = malloc(n / 2 + 1);
  for (size_t i = 0; i < n / 2; i++) {
    unsigned int v;
    if (sscanf(h + 2 * i, "%2x", &v) != 1) { free(b); return -1; }
    b[i] = (unsigned char)v;
  }
  *out = b; *len = n / 2;
  return 0;
}

static uint32_t nlcode(const char *s) {
  if (!strcmp(s, "cr")) return PCRE2_NEWLINE_CR;
  if (!strcmp(s, "crlf")) return PCRE2_NEWLINE_CRLF;
  if (!strcmp(s, "any")) return PCRE2_NEWLINE_ANY;
  if (!strcmp(s, "anycrlf")) return PCRE2_NEWLINE_ANYCRLF;
  if (!strcmp(s, "nul")) return PCRE2_NEWLINE_NUL;
  return PCRE2_NEWLINE_LF;
}

/* A page-guarded copy: where=0 ends at a guard page, where=1 starts after one. */
static unsigned char *guarded(const unsigned char *s, size_t len, int where,
                              void **map, size_t *maplen) {
  size_t body = ((len + pagesz - 1) / pagesz) * pagesz;
  if (body == 0) body = pagesz;
  *maplen = body + 2 * pagesz;
  unsigned char *m = mmap(NULL, *maplen, PROT_READ | PROT_WRITE,
                          MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (m == MAP_FAILED) { perror("mmap"); exit(2); }
  mprotect(m, pagesz, PROT_NONE);
  mprotect(m + pagesz + body, pagesz, PROT_NONE);
  *map = m;
  unsigned char *p = where == 0 ? m + pagesz + body - len : m + pagesz;
  memcpy(p, s, len);
  return p;
}

/* The subject copy for the routed I and V paths (see "Subject placement"). */
static unsigned char *interp_copy(const unsigned char *subj, size_t len, int pad,
                                  int guard, void **buf, void **map, size_t *maplen) {
  *buf = NULL; *map = NULL;
  if (guard) return guarded(subj, len, 1, map, maplen);
  unsigned char *b, *s;
  if (pad) { b = malloc(len + 32); memset(b, ' ', len + 32); s = b + 16; }
  else { b = malloc(len ? len : 1); s = b; }
  memcpy(s, subj, len);
  *buf = b;
  return s;
}

static void interp_free(void *buf, void *map, size_t maplen) {
  if (map) munmap(map, maplen); else free(buf);
}

static void report(char mode, char place, size_t off, int rc,
                   pcre2_match_data *md) {
  printf("%c%c %zu %d", mode, place, off, rc);
  if (rc > 0 || rc == 0) {
    PCRE2_SIZE *ov = pcre2_get_ovector_pointer(md);
    uint32_t n = pcre2_get_ovector_count(md);
    uint32_t show = rc > 0 ? (uint32_t)rc : n;
    if (show > n) show = n;
    for (uint32_t i = 0; i < show; i++) {
      if (ov[2 * i] == PCRE2_UNSET) printf(" -");
      else printf(" %zu,%zu", (size_t)ov[2 * i], (size_t)ov[2 * i + 1]);
    }
  }
  putchar('\n');
}

static int want_offset(const unsigned char *s, size_t len, size_t off) {
  const char *m = getenv("FUZZ_OFFSETS");
  if (m == NULL || strcmp(m, "chars") != 0) return 1;
  return off == len || (s[off] & 0xc0) != 0x80;
}

/* Strict UTF-8 (RFC 3629): no overlongs, no surrogates, nothing above 0x10ffff. */
static int valid_utf8(const unsigned char *s, size_t len) {
  size_t i = 0;
  while (i < len) {
    unsigned c = s[i];
    size_t n; unsigned lo = 0x80, hi = 0xbf;
    if (c < 0x80) { i++; continue; }
    else if (c >= 0xc2 && c <= 0xdf) n = 1;
    else if (c == 0xe0) { n = 2; lo = 0xa0; }
    else if (c == 0xed) { n = 2; hi = 0x9f; }
    else if (c >= 0xe1 && c <= 0xef) n = 2;
    else if (c == 0xf0) { n = 3; lo = 0x90; }
    else if (c == 0xf4) { n = 3; hi = 0x8f; }
    else if (c >= 0xf1 && c <= 0xf3) n = 3;
    else return 0;
    if (i + n >= len) return 0;          /* truncated: s[i+1..i+n] must exist */
    if (s[i + 1] < lo || s[i + 1] > hi) return 0;
    for (size_t k = 2; k <= n; k++)
      if (s[i + k] < 0x80 || s[i + k] > 0xbf) return 0;
    i += n + 1;
  }
  return 1;
}

static pcre2_code *compile_with(const unsigned char *pat, size_t patlen, uint32_t opts,
                                uint32_t extra, const char *nl, int *err) {
  PCRE2_SIZE erroff;
  pcre2_compile_context *cc = pcre2_compile_context_create(NULL);
  pcre2_set_newline(cc, nlcode(nl));
  if (extra) pcre2_set_compile_extra_options(cc, extra);
  pcre2_code *re = pcre2_compile(pat, patlen, opts | PCRE2_NEVER_BACKSLASH_C,
                                 err, &erroff, cc);
  pcre2_compile_context_free(cc);
  return re;
}

static void mark(const char *m) { printf("%s\n", m); fflush(stdout); }

/* omp's routing: modes J, I (valid subject) and V (invalid subject). */
static void run_routed(const char *modes, uint32_t opts, uint32_t extra, const char *nl,
                       const unsigned char *pat, size_t patlen,
                       const unsigned char *subj, size_t len, pcre2_match_context *mc) {
  int valid = valid_utf8(subj, len);
  int pad = getenv("FUZZ_PAD") && atoi(getenv("FUZZ_PAD"));
  int guard = getenv("FUZZ_GUARD") && atoi(getenv("FUZZ_GUARD"));
  int want_j = strchr(modes, 'J') != NULL, want_i = strchr(modes, 'I') != NULL;
  int want_v = strchr(modes, 'V') != NULL;
  printf("u%d\n", valid);
  if (valid && (want_j || want_i)) {
    int err;
    pcre2_code *re = compile_with(pat, patlen, opts & ~(uint32_t)PCRE2_MATCH_INVALID_UTF,
                                  extra, nl, &err);
    if (re == NULL) { printf("CJ %d\n", err); }
    else {
      pcre2_match_data *md = pcre2_match_data_create_from_pattern(re, NULL);
      if (want_j) {
        mark("@J");
        if (pcre2_jit_compile(re, PCRE2_JIT_COMPLETE) != 0) printf("J! nojit\n");
        else for (int where = 0; where < 2; where++) {
          void *map; size_t maplen;
          unsigned char *s = guarded(subj, len, where, &map, &maplen);
          for (size_t off = 0; off <= len; off++) {
            if (off < len && (subj[off] & 0xc0) == 0x80) continue;
            int rc = pcre2_match(re, s, len, off, PCRE2_NO_UTF_CHECK, md, mc);
            report('J', where ? 's' : 'e', off, rc, md);
            fflush(stdout);
          }
          munmap(map, maplen);
        }
      }
      if (want_i) {
        mark("@I");
        void *buf, *map; size_t maplen = 0;
        unsigned char *s = interp_copy(subj, len, pad, guard, &buf, &map, &maplen);
        for (size_t off = 0; off <= len; off++) {
          if (off < len && (subj[off] & 0xc0) == 0x80) continue;
          int rc = pcre2_match(re, s, len, off, PCRE2_NO_JIT | PCRE2_NO_UTF_CHECK, md, mc);
          report('I', '-', off, rc, md);
          fflush(stdout);
        }
        interp_free(buf, map, maplen);
      }
      pcre2_match_data_free(md);
      pcre2_code_free(re);
    }
  }
  if (!valid && want_v) {
    int err;
    pcre2_code *re = compile_with(pat, patlen, opts | PCRE2_UTF | PCRE2_MATCH_INVALID_UTF,
                                  extra, nl, &err);
    if (re == NULL) { printf("CV %d\n", err); return; }
    pcre2_match_data *md = pcre2_match_data_create_from_pattern(re, NULL);
    mark("@V");
    void *buf, *map; size_t maplen = 0;
    unsigned char *s = interp_copy(subj, len, pad, guard, &buf, &map, &maplen);
    for (size_t off = 0; off <= len; off++) {
      if (!want_offset(subj, len, off)) continue;
      int rc = pcre2_match(re, s, len, off, 0, md, mc);
      report('V', '-', off, rc, md);
      fflush(stdout);
    }
    interp_free(buf, map, maplen);
    pcre2_match_data_free(md);
    pcre2_code_free(re);
  }
}

static void run_given(const char *modes, uint32_t opts, uint32_t extra,
                      const char *nl, const unsigned char *pat, size_t patlen,
                      const unsigned char *subj, size_t len, pcre2_match_context *mc) {
  int err;
  pcre2_code *re = compile_with(pat, patlen, opts, extra, nl, &err);
  if (re == NULL) { printf("c%d\n", err); return; }
  pcre2_match_data *md = pcre2_match_data_create_from_pattern(re, NULL);
  int pad = getenv("FUZZ_PAD") && atoi(getenv("FUZZ_PAD"));

  for (const char *m = modes; *m; m++) {   /* i, j, d: the case's options as given */
    if (*m == 'i' || *m == 'd') {
      unsigned char *buf, *s;
      if (pad) { buf = malloc(len + 32); memset(buf, ' ', len + 32); s = buf + 16; }
      else { buf = malloc(len ? len : 1); s = buf; }
      memcpy(s, subj, len);
      int ws[1000];
      for (size_t off = 0; off <= len; off++) {
        if (!want_offset(subj, len, off)) continue;
        int rc;
        if (*m == 'i')
          rc = pcre2_match(re, s, len, off, PCRE2_NO_JIT, md, mc);
        else
          rc = pcre2_dfa_match(re, s, len, off, 0, md, mc, ws, 1000);
        report(*m, '-', off, rc, md);
        fflush(stdout);
      }
      free(buf);
    } else if (*m == 'j') {
      if (pcre2_jit_compile(re, PCRE2_JIT_COMPLETE) != 0) { printf("j! nojit\n"); continue; }
      for (int where = 0; where < 2; where++) {
        void *map; size_t maplen;
        unsigned char *s = guarded(subj, len, where, &map, &maplen);
        for (size_t off = 0; off <= len; off++) {
          if (!want_offset(subj, len, off)) continue;
          int rc = pcre2_match(re, s, len, off, 0, md, mc);
          report('j', where ? 's' : 'e', off, rc, md);
          fflush(stdout);
        }
        munmap(map, maplen);
      }
    }
  }
  pcre2_match_data_free(md);
  pcre2_code_free(re);
}

static void run_case(long idx, const char *modes, uint32_t opts, uint32_t extra,
                     const char *nl, const unsigned char *pat, size_t patlen,
                     const unsigned char *subj, size_t len) {
  printf("#%ld\n", idx);
  pcre2_match_context *mc = pcre2_match_context_create(NULL);
  pcre2_set_match_limit(mc, 20000);
  pcre2_set_depth_limit(mc, 2000);
  pcre2_set_heap_limit(mc, 4096);
  if (strpbrk(modes, "ijd")) run_given(modes, opts, extra, nl, pat, patlen, subj, len, mc);
  if (strpbrk(modes, "JIV")) run_routed(modes, opts, extra, nl, pat, patlen, subj, len, mc);
  pcre2_match_context_free(mc);
}

static void die_caught(int sig) { _exit(128 + sig); }

static void catch_faults(void) {
  static const int sigs[] = {SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGTRAP, SIGABRT, SIGSYS};
  stack_t ss;
  ss.ss_size = 1 << 18;
  ss.ss_sp = malloc(ss.ss_size);
  ss.ss_flags = 0;
  if (ss.ss_sp) sigaltstack(&ss, NULL);
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = die_caught;
  sa.sa_flags = SA_ONSTACK | SA_RESETHAND;
  sigemptyset(&sa.sa_mask);
  for (size_t i = 0; i < sizeof sigs / sizeof sigs[0]; i++) sigaction(sigs[i], &sa, NULL);
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s MODES < cases\n", argv[0]); return 2; }
  pagesz = sysconf(_SC_PAGESIZE);
  int fork_each = getenv("FUZZ_FORK") && atoi(getenv("FUZZ_FORK"));
  int catch_each = getenv("FUZZ_CATCH") && atoi(getenv("FUZZ_CATCH"));
  unsigned alarm_s = getenv("FUZZ_ALARM") ? (unsigned)atoi(getenv("FUZZ_ALARM")) : 20;
  char line[1 << 16];
  long lineno = -1;
  setvbuf(stdout, NULL, _IOFBF, 1 << 16);
  while (fgets(line, sizeof line, stdin)) {
    long idx = ++lineno;
    char o[32], e[32], nl[16], ph[1 << 14], sh[1 << 14];
    if (sscanf(line, "%31s %31s %15s %16383s %16383s", o, e, nl, ph, sh) != 5) continue;
    unsigned char *pat, *subj; size_t patlen, len;
    if (strcmp(sh, "-") == 0) { subj = malloc(1); len = 0; }
    else if (unhex(sh, &subj, &len)) continue;
    if (unhex(ph, &pat, &patlen)) { free(subj); continue; }
    uint32_t opts = (uint32_t)strtoul(o, NULL, 16);
    uint32_t extra = (uint32_t)strtoul(e, NULL, 16);
    if (fork_each) {
      fflush(stdout);
      pid_t pid = fork();
      if (pid < 0) { perror("fork"); exit(2); }
      if (pid == 0) {
        if (catch_each) catch_faults();
        if (alarm_s) alarm(alarm_s);
        run_case(idx, argv[1], opts, extra, nl, pat, patlen, subj, len);
        fflush(stdout);
        _exit(0);
      }
      int st;
      while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
      if (!(WIFEXITED(st) && WEXITSTATUS(st) == 0)) {
        int sigd = WIFSIGNALED(st), code = sigd ? WTERMSIG(st) : WEXITSTATUS(st);
        if (!sigd && catch_each && code > 128) { sigd = 1; code -= 128; }
        printf("FAULT %ld %s %d pid %ld\n", idx, sigd ? "signal" : "exit", code, (long)pid);
        fflush(stdout);
      }
    } else {
      run_case(idx, argv[1], opts, extra, nl, pat, patlen, subj, len);
    }
    free(pat); free(subj);
  }
  fflush(stdout);
  return 0;
}
