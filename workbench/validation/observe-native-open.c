/* Observe Linux execution notifications for exactly two installed files in a test guest. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <fcntl.h>
#include <unistd.h>
#include <poll.h>
#include <time.h>
#include <limits.h>
#include <sys/fanotify.h>

int main(int argc, char **argv) {
    if (argc != 4) return 2;
    FILE *out = fopen(argv[1], "w");
    if (!out) { perror("open event log"); return 1; }
    int fan = fanotify_init(FAN_CLASS_NOTIF | FAN_CLOEXEC, O_RDONLY | O_CLOEXEC);
    if (fan < 0) { perror("fanotify_init"); return 1; }
    for (int i = 2; i < argc; ++i) {
        if (fanotify_mark(fan, FAN_MARK_ADD, FAN_OPEN_EXEC, AT_FDCWD, argv[i]) < 0) {
            perror("fanotify_mark"); return 1;
        }
    }
    struct pollfd watched = {.fd = fan, .events = POLLIN};
    time_t until = time(NULL) + 1200;
    while (time(NULL) < until) {
        if (poll(&watched, 1, 1000) < 1) continue;
        struct fanotify_event_metadata event;
        if (read(fan, &event, sizeof(event)) != sizeof(event) || event.fd < 0) continue;
        char ref[64], path[PATH_MAX];
        snprintf(ref, sizeof(ref), "/proc/self/fd/%d", event.fd);
        ssize_t n = readlink(ref, path, sizeof(path)-1);
        if (n > 0 && (event.mask & FAN_OPEN_EXEC)) {
            path[n] = '\0';
            fprintf(out, "%ld\t%d\t%s\n", (long)time(NULL), event.pid, path);
            fflush(out);
        }
        close(event.fd);
    }
    fclose(out);
    return 0;
}
