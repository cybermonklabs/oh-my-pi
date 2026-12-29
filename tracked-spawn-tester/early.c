/* The nice value a program sees from its first instruction on (INFRA-8609, scratch), static, so it starts at once.
 *   early         prints "<own at start> <child at start> <own after 30 ms> <child after 30 ms>"
 *   early orphan  forks and exits at once; the child prints "<at start> <after 100 ms>" */
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
	int own = getpriority(PRIO_PROCESS, 0);
	int ends[2];
	if (argc > 1 && !strcmp(argv[1], "orphan")) {
		if (fork() == 0) {
			int first = getpriority(PRIO_PROCESS, 0);
			usleep(100000);
			char line[64];
			int n = snprintf(line, sizeof line, "%d %d\n", first, getpriority(PRIO_PROCESS, 0));
			return write(1, line, n) == n ? 0 : 1;
		}
		return 0;
	}
	if (pipe(ends)) return 1;
	if (fork() == 0) {
		int got[2];
		got[0] = getpriority(PRIO_PROCESS, 0);
		usleep(30000);
		got[1] = getpriority(PRIO_PROCESS, 0);
		return write(ends[1], got, sizeof got) == sizeof got ? 0 : 1;
	}
	int got[2] = {-99, -99};
	usleep(30000);
	int later = getpriority(PRIO_PROCESS, 0);
	if (read(ends[0], got, sizeof got) != sizeof got) return 1;
	wait(NULL);
	char line[64];
	int n = snprintf(line, sizeof line, "%d %d %d %d\n", own, got[0], later, got[1]);
	return write(1, line, n) == n ? 0 : 1;
}
