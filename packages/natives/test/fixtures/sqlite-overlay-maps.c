// Linux/glibc fixture: replace only the device and inode in Bun's executable
// mappings, as seen through Rust std::fs. Keep addresses, offsets, permissions
// and the full pathname from the real proc file, including any deleted suffix.
#define _GNU_SOURCE
#include <assert.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

int open64(const char *path, int flags, ...) {
	int (*real_open)(const char *, int, ...) = dlsym(RTLD_NEXT, "open64");
	assert(real_open);
	if ((flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE) {
		va_list args;
		va_start(args, flags);
		int mode = va_arg(args, int);
		va_end(args);
		return real_open(path, flags, mode);
	}
	int fd = real_open(path, flags);
	if (fd < 0 || strcmp(path, "/proc/self/maps")) return fd;

	char exe[PATH_MAX];
	ssize_t exe_len = readlink("/proc/self/exe", exe, sizeof(exe));
	assert(exe_len > 0 && exe_len < (ssize_t)sizeof(exe));
	FILE *maps = fdopen(fd, "r");
	int rewritten_fd = memfd_create("sqlite-overlay-maps", MFD_CLOEXEC);
	assert(maps && rewritten_fd >= 0);
	FILE *rewritten = fdopen(rewritten_fd, "w");
	assert(rewritten);
	char *line = NULL;
	size_t cap = 0;
	unsigned changed = 0, writable = 0;
	while (getline(&line, &cap, maps) >= 0) {
		int dev = 0, after_ino = 0;
		sscanf(line, "%*s %*s %*s %n%*s %*s%n", &dev, &after_ino);
		const char *name = line + after_ino + strspn(line + after_ino, " ");
		if (after_ino && strcspn(name, "\n") == (size_t)exe_len && !memcmp(name, exe, exe_len)) {
			assert(fprintf(rewritten, "%.*s00:00 18446744073709551615%s", dev, line, line + after_ino) > 0);
			changed++;
			writable += strchr(line, ' ')[2] == 'w';
		} else {
			assert(fputs(line, rewritten) >= 0);
		}
	}
	assert(!ferror(maps) && changed > writable && writable > 0);
	free(line);
	assert(!fclose(maps) && !fflush(rewritten));
	int result = fcntl(rewritten_fd, F_DUPFD_CLOEXEC, 0);
	assert(result >= 0 && !fclose(rewritten) && lseek(result, 0, SEEK_SET) == 0);
	fprintf(stderr, "sqlite-overlay-maps: rewrote %u executable mappings (%u writable)\n", changed, writable);
	return result;
}
