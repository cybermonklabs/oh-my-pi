#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static void *worker(void *exec_thread) {
    FILE *marker = fopen("thread-id", "w");
    if (marker == NULL) _exit(3);
    fprintf(marker, "%ld\n", syscall(SYS_gettid));
    fclose(marker);
    if (exec_thread != NULL) {
        while (access("exec-thread", F_OK) != 0) usleep(1000);
        execl("/bin/sleep", "sleep", "90", (char *)NULL);
        _exit(4);
    }
    while (access("exit-thread", F_OK) != 0) usleep(10000);
    return NULL;
}

int main(int argc, char **argv) {
    char *mode = argc > 1 ? argv[1] : NULL;
    /* Pipe closure lets the test observe settlement independently of output draining. */
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    close(STDERR_FILENO);
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker, mode && strcmp(mode, "exec") == 0 ? mode : NULL) != 0) return 2;
    if (mode && strcmp(mode, "join") == 0) return pthread_join(thread, NULL);
    pthread_exit(NULL);
}
