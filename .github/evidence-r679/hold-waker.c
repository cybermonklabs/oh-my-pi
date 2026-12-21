/* LD_PRELOAD for two tests of crates/shell/src/shell/tests/session.rs: a machine that gives the test's own thread
 * little time. Each time that thread has woken another one, it is held for HOLD_MS milliseconds before it goes on. A
 * poll that starts a task, or cancels one, wakes a worker of the runtime, so the worker is done before the poll looks.
 *
 * HOLD_THREAD  the thread's name, as the kernel keeps it: the first 15 characters of the test's name
 * HOLD_MS      how long (default 500)
 * HOLD_LOG     gets one line per hold: its number, what came before it, and whether the test's file "ran" was there
 *              when it ended ("no directory yet" until the test has made its temporary directory)
 *
 * The thread is also held after it has made that directory, so that every worker sleeps by then and the next task
 * that the thread starts has to wake one. No other thread and no other call is changed. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/futex.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

typedef long (*syscall_fn)(long, ...);
typedef ssize_t (*write_fn)(int, const void *, size_t);
typedef int (*mkdir_fn)(const char *, mode_t);

static char marker[PATH_MAX];
static int holds;

static int mine(void) {
	const char *want = getenv("HOLD_THREAD");
	char name[17] = "";
	prctl(PR_GET_NAME, name);
	return want && !strcmp(name, want);
}

static void hold(const char *after) {
	const char *ms = getenv("HOLD_MS"), *log = getenv("HOLD_LOG");
	long length = ms ? atol(ms) : 500;
	struct timespec left = {length / 1000, length % 1000 * 1000000}, now;
	int saved = errno, n = ++holds;
	while (nanosleep(&left, &left)) {}
	clock_gettime(CLOCK_MONOTONIC, &now);
	int to = log ? open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644) : -1;
	if (to >= 0) {
		char line[200];
		int size = snprintf(line, sizeof line, "%ld.%03ld hold %d: %ld ms after %s; ran: %s\n", (long)now.tv_sec,
			now.tv_nsec / 1000000, n, length, after,
			!*marker ? "no directory yet" : access(marker, F_OK) ? "not there" : "there");
		if (((write_fn)dlsym(RTLD_NEXT, "write"))(to, line, (size_t)size) < 0) {}
		close(to);
	}
	errno = saved;
}

long syscall(long number, ...) {
	long a[6];
	va_list rest;
	va_start(rest, number);
	for (int i = 0; i < 6; i++) a[i] = va_arg(rest, long);
	va_end(rest);
	long got = ((syscall_fn)dlsym(RTLD_NEXT, "syscall"))(number, a[0], a[1], a[2], a[3], a[4], a[5]);
	if (number == SYS_futex && (a[1] & FUTEX_CMD_MASK) == FUTEX_WAKE && got > 0 && mine()) hold("a futex wake");
	return got;
}

ssize_t write(int fd, const void *buf, size_t n) {
	ssize_t got = ((write_fn)dlsym(RTLD_NEXT, "write"))(fd, buf, n);
	if (n == 8 && got == 8 && mine()) {
		char link[40], what[40] = "";
		snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
		if (readlink(link, what, sizeof what - 1) > 0 && strstr(what, "eventfd")) hold("a wake of the runtime's driver");
	}
	return got;
}

int mkdir(const char *path, mode_t mode) {
	int got = ((mkdir_fn)dlsym(RTLD_NEXT, "mkdir"))(path, mode);
	if (!got && !*marker && mine()) {
		snprintf(marker, sizeof marker, "%s/ran", path);
		hold("the test made its directory");
	}
	return got;
}
