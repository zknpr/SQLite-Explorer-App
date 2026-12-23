/*
 * The native lane's open recorder (native-opened-file-route-lane.mjs), macOS
 * only: loaded into a sidecar with DYLD_INSERT_LIBRARIES, it appends one line
 * per open(2) and openat(2) the process makes, "<call> <flags> <path>", to the
 * file SQLX_OPEN_RECORD names. SQLite's own opens are among them, so the lane
 * can see by which name SQLite's folder flush opens the database's folder.
 * Built by the lane with the system's cc into its scratch folder.
 */
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static int record_fd = -2;
static pthread_mutex_t record_lock = PTHREAD_MUTEX_INITIALIZER;

static void record(const char *call, const char *path, int flags) {
    pthread_mutex_lock(&record_lock);
    if (record_fd == -2) {
        /* The interposer's own calls reach the real open. */
        const char *file = getenv("SQLX_OPEN_RECORD");
        record_fd = file ? open(file, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600) : -1;
    }
    if (record_fd >= 0) {
        char line[4096];
        int n = snprintf(line, sizeof line, "%s %d %s\n", call, flags, path ? path : "(null)");
        if (n > 0) {
            write(record_fd, line, (size_t) n < sizeof line ? (size_t) n : sizeof line - 1);
        }
    }
    pthread_mutex_unlock(&record_lock);
}

static int recorded_open(const char *path, int flags, ...) {
    int mode = 0;
    if (flags & O_CREAT) {
        va_list ap;
        va_start(ap, flags);
        mode = va_arg(ap, int);
        va_end(ap);
    }
    record("open", path, flags);
    return open(path, flags, mode);
}

static int recorded_openat(int fd, const char *path, int flags, ...) {
    int mode = 0;
    if (flags & O_CREAT) {
        va_list ap;
        va_start(ap, flags);
        mode = va_arg(ap, int);
        va_end(ap);
    }
    record("openat", path, flags);
    return openat(fd, path, flags, mode);
}

#define INTERPOSE(replacement, replacee) \
    __attribute__((used)) static struct { const void *replacement; const void *replacee; } interpose_##replacee \
        __attribute__((section("__DATA,__interpose"))) = { (const void *) &replacement, (const void *) &replacee };

INTERPOSE(recorded_open, open)
INTERPOSE(recorded_openat, openat)
