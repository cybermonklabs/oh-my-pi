// Loaded with LD_PRELOAD by the native PTY rows (fixtures/pty-inherited-fds.ts, competing-writer modes). Once
// armed: pwritev2 on descriptor 2 fails with EOPNOTSUPP, as on a terminal, and each write(2) to descriptor 2 is
// counted; with `fill`, the first one is preceded by a write that fills descriptor 2's pipe, as another writer could
// after poll found room.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

static atomic_int armed;
static atomic_int fill_next;
static atomic_int hits;

void stderr_shim_arm(int fill) {
    atomic_store(&fill_next, fill);
    atomic_store(&armed, 1);
}

int stderr_shim_hits(void) {
    return atomic_load(&hits);
}

ssize_t pwritev2(int fd, const struct iovec *vec, int count, off_t offset, int flags) {
    if (fd == STDERR_FILENO && atomic_load(&armed)) {
        errno = EOPNOTSUPP;
        return -1;
    }
    ssize_t (*real)(int, const struct iovec *, int, off_t, int) = dlsym(RTLD_NEXT, "pwritev2");
    return real(fd, vec, count, offset, flags);
}

ssize_t write(int fd, const void *buf, size_t len) {
    if (fd == STDERR_FILENO && atomic_load(&armed)) {
        atomic_fetch_add(&hits, 1);
        if (atomic_exchange(&fill_next, 0)) {
            int capacity = fcntl(STDERR_FILENO, F_GETPIPE_SZ);
            if (capacity <= 0) _exit(90);
            char *bytes = malloc((size_t)capacity);
            if (!bytes) _exit(91);
            memset(bytes, 'x', (size_t)capacity);
            if (syscall(SYS_write, STDERR_FILENO, bytes, (size_t)capacity) != capacity) _exit(92);
            free(bytes);
        }
    }
    return syscall(SYS_write, fd, buf, len);
}
