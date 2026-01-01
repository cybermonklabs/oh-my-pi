/*
 * Preloaded (LD_PRELOAD) by test/task/native-trim-return.test.ts into the child it starts
 * (test/fixtures/native-trim-child.ts): a malloc_trim that, on the natives addon's trim thread
 * (`pi-heap-trim`) only, appends "entered" to the file OMP_TRIM_PROBE_MARKER names when the call
 * starts and "returned" when glibc's own malloc_trim has returned. With OMP_TRIM_PROBE_DELAY set it
 * sleeps 25 s between the two, so a reading taken in that time is of a trim call that has not
 * returned. Every other thread's call goes straight to glibc. Linux with glibc only.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void mark(const char *path, const char *text) {
	int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
	if (fd < 0) _exit(122);
	if (write(fd, text, strlen(text)) != (ssize_t)strlen(text)) _exit(123);
	close(fd);
}

int malloc_trim(size_t pad) {
	int (*real_trim)(size_t) = (int (*)(size_t))dlsym(RTLD_NEXT, "malloc_trim");
	if (real_trim == NULL) _exit(124);
	char thread[16] = {0};
	if (pthread_getname_np(pthread_self(), thread, sizeof(thread)) != 0 || strcmp(thread, "pi-heap-trim") != 0) {
		return real_trim(pad);
	}
	const char *marker = getenv("OMP_TRIM_PROBE_MARKER");
	if (marker == NULL) return real_trim(pad);
	mark(marker, "entered\n");
	if (getenv("OMP_TRIM_PROBE_DELAY") != NULL) {
		struct timespec remaining = {25, 0};
		while (nanosleep(&remaining, &remaining) != 0 && errno == EINTR) {
		}
	}
	const int result = real_trim(pad);
	mark(marker, "returned\n");
	return result;
}
