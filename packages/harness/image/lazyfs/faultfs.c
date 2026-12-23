/*
 * faultfs: the fault layer of the disk tier of the harness. It is a passthrough FUSE file system above the mount of
 * LazyFS. It applies the disk kinds of rigor-chaos that LazyFS cannot apply: fsync-error, full and slow.
 *
 * Usage: faultfs <lower folder> <mount> [FUSE options]
 *
 * The layer reads one command on each line of the FIFO /run/faultfs/commands.fifo. It writes "ok <command>" or
 * "error <command>" to /run/faultfs/acks for each command, and one line to /run/faultfs/hits for each operation that a
 * fault changed.
 *
 *   fsync-error             The next fsync gives EIO. The layer does not send it to LazyFS. It also writes back the old
 *                           bytes of each write to the file after its last good fsync, as Linux drops the dirty pages
 *                           after a failed writeback. Thus a retry of the fsync passes, but the writes are lost.
 *   fsync-error keep-dirty  The next fsync gives EIO, and the layer keeps the writes. A later good fsync makes them durable.
 *   full                    Each write from now on gives ENOSPC.
 *   slow <ms>               Each write and each fsync from now on waits <ms> ms first.
 *
 * To write back the old bytes, the layer keeps them for each write until the next good fsync of the file. A subject that
 * writes much data with no fsync thus uses that much memory. The subjects of the disk tier are small.
 */
#define FUSE_USE_VERSION 31
#define _GNU_SOURCE
#include <fuse.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

#define COMMANDS "/run/faultfs/commands.fifo"
#define ACKS "/run/faultfs/acks"
#define HITS "/run/faultfs/hits"

/* The lower folder: the mount of LazyFS. */
static int root = -1;

/* The faults. The lock also keeps each write and its old bytes together. */
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static int fsync_error = 0;
static int keep_dirty = 0;
static int full = 0;
static long slow_ms = 0;

/* The old bytes of one write. */
struct change {
  off_t off;
  size_t len;
  char *old;
  struct change *next;
};

/* The writes to one file after its last good fsync, the newest first, and the size of the file at that fsync. */
struct undo {
  dev_t dev;
  ino_t ino;
  off_t size;
  struct change *changes;
  struct undo *next;
};
static struct undo *undos = NULL;

static const char *rel(const char *path) { return path[1] == '\0' ? "." : path + 1; }

static void hit(const char *op, const char *what, const char *path) {
  FILE *file = fopen(HITS, "a");
  if (file == NULL) return;
  fprintf(file, "%s %s %s\n", op, what, path);
  fclose(file);
}

static void pause_ms(long ms) {
  struct timespec ts = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&ts, &ts) == -1 && errno == EINTR) {
  }
}

static long slow_now(void) {
  pthread_mutex_lock(&lock);
  long ms = slow_ms;
  pthread_mutex_unlock(&lock);
  return ms;
}

/* This function gives the undo list of a file, and makes it at the first write after a good fsync. Call it with the lock. */
static struct undo *undo_of(int fd, struct stat *st) {
  if (fstat(fd, st) == -1) return NULL;
  for (struct undo *u = undos; u != NULL; u = u->next)
    if (u->dev == st->st_dev && u->ino == st->st_ino) return u;
  struct undo *u = calloc(1, sizeof *u);
  if (u == NULL) return NULL;
  u->dev = st->st_dev;
  u->ino = st->st_ino;
  u->size = st->st_size;
  u->next = undos;
  undos = u;
  return u;
}

/* This function keeps the old bytes of the range [off, off + len) of a file before a change. Call it with the lock. */
static int keep_old(int fd, off_t off, size_t len) {
  struct stat st;
  struct undo *u = undo_of(fd, &st);
  if (u == NULL) return -ENOMEM;
  size_t have = off >= st.st_size ? 0 : (size_t)(st.st_size - off) < len ? (size_t)(st.st_size - off) : len;
  if (have == 0) return 0;
  struct change *c = calloc(1, sizeof *c);
  char *old = malloc(have);
  if (c == NULL || old == NULL) {
    free(c);
    free(old);
    return -ENOMEM;
  }
  ssize_t got = pread(fd, old, have, off);
  if (got < 0) {
    free(c);
    free(old);
    return -errno;
  }
  c->off = off;
  c->len = (size_t)got;
  c->old = old;
  c->next = u->changes;
  u->changes = c;
  return 0;
}

/* This function removes the undo list of a file, and gives it to the caller. Call it with the lock. */
static struct undo *take_undo(int fd) {
  struct stat st;
  if (fstat(fd, &st) == -1) return NULL;
  for (struct undo **p = &undos; *p != NULL; p = &(*p)->next) {
    if ((*p)->dev == st.st_dev && (*p)->ino == st.st_ino) {
      struct undo *u = *p;
      *p = u->next;
      return u;
    }
  }
  return NULL;
}

static void free_undo(struct undo *u) {
  if (u == NULL) return;
  for (struct change *c = u->changes; c != NULL;) {
    struct change *next = c->next;
    free(c->old);
    free(c);
    c = next;
  }
  free(u);
}

/* This function writes back the old bytes, the newest write first, and sets the size of the file at its last good fsync. */
static void write_back(int fd, struct undo *u) {
  if (u == NULL) return;
  for (struct change *c = u->changes; c != NULL; c = c->next)
    if (pwrite(fd, c->old, c->len, c->off) == -1) perror("faultfs: write back");
  if (ftruncate(fd, u->size) == -1) perror("faultfs: truncate back");
}

static void *ff_init(struct fuse_conn_info *conn, struct fuse_config *cfg) {
  cfg->use_ino = 1;
  cfg->entry_timeout = 0;
  cfg->attr_timeout = 0;
  cfg->negative_timeout = 0;
  cfg->kernel_cache = 0;
  /* An open with O_TRUNC then comes as a truncate, and the layer keeps the old bytes. */
  conn->want &= ~FUSE_CAP_ATOMIC_O_TRUNC;
  return NULL;
}

static int ff_getattr(const char *path, struct stat *st, struct fuse_file_info *fi) {
  int r = fi != NULL ? fstat((int)fi->fh, st) : fstatat(root, rel(path), st, AT_SYMLINK_NOFOLLOW);
  return r == -1 ? -errno : 0;
}

static int ff_access(const char *path, int mask) { return faccessat(root, rel(path), mask, 0) == -1 ? -errno : 0; }

static int ff_readlink(const char *path, char *buf, size_t size) {
  ssize_t n = readlinkat(root, rel(path), buf, size - 1);
  if (n == -1) return -errno;
  buf[n] = '\0';
  return 0;
}

static int ff_readdir(const char *path, void *buf, fuse_fill_dir_t filler, off_t off, struct fuse_file_info *fi,
                      enum fuse_readdir_flags flags) {
  (void)off;
  (void)fi;
  (void)flags;
  int fd = openat(root, rel(path), O_RDONLY | O_DIRECTORY);
  if (fd == -1) return -errno;
  DIR *dir = fdopendir(fd);
  if (dir == NULL) {
    int e = errno;
    close(fd);
    return -e;
  }
  struct dirent *de;
  while ((de = readdir(dir)) != NULL) {
    struct stat st;
    memset(&st, 0, sizeof st);
    st.st_ino = de->d_ino;
    st.st_mode = (mode_t)de->d_type << 12;
    if (filler(buf, de->d_name, &st, 0, 0) != 0) break;
  }
  closedir(dir);
  return 0;
}

static int ff_mknod(const char *path, mode_t mode, dev_t rdev) {
  int r = S_ISFIFO(mode) ? mkfifoat(root, rel(path), mode) : mknodat(root, rel(path), mode, rdev);
  return r == -1 ? -errno : 0;
}

static int ff_mkdir(const char *path, mode_t mode) { return mkdirat(root, rel(path), mode) == -1 ? -errno : 0; }
static int ff_unlink(const char *path) { return unlinkat(root, rel(path), 0) == -1 ? -errno : 0; }
static int ff_rmdir(const char *path) { return unlinkat(root, rel(path), AT_REMOVEDIR) == -1 ? -errno : 0; }
static int ff_symlink(const char *from, const char *to) { return symlinkat(from, root, rel(to)) == -1 ? -errno : 0; }

static int ff_rename(const char *from, const char *to, unsigned int flags) {
  return renameat2(root, rel(from), root, rel(to), flags) == -1 ? -errno : 0;
}

static int ff_link(const char *from, const char *to) { return linkat(root, rel(from), root, rel(to), 0) == -1 ? -errno : 0; }

static int ff_chmod(const char *path, mode_t mode, struct fuse_file_info *fi) {
  int r = fi != NULL ? fchmod((int)fi->fh, mode) : fchmodat(root, rel(path), mode, 0);
  return r == -1 ? -errno : 0;
}

static int ff_chown(const char *path, uid_t uid, gid_t gid, struct fuse_file_info *fi) {
  int r = fi != NULL ? fchown((int)fi->fh, uid, gid) : fchownat(root, rel(path), uid, gid, AT_SYMLINK_NOFOLLOW);
  return r == -1 ? -errno : 0;
}

static int ff_truncate(const char *path, off_t size, struct fuse_file_info *fi) {
  int fd = fi != NULL ? (int)fi->fh : openat(root, rel(path), O_RDWR);
  if (fd == -1) return -errno;
  pthread_mutex_lock(&lock);
  struct stat st;
  int r = fstat(fd, &st) == -1 ? -errno : 0;
  if (r == 0 && size < st.st_size) r = keep_old(fd, size, (size_t)(st.st_size - size));
  else if (r == 0) r = undo_of(fd, &st) == NULL ? -ENOMEM : 0;
  if (r == 0 && ftruncate(fd, size) == -1) r = -errno;
  pthread_mutex_unlock(&lock);
  if (fi == NULL) close(fd);
  return r;
}

static int ff_utimens(const char *path, const struct timespec ts[2], struct fuse_file_info *fi) {
  int r = fi != NULL ? futimens((int)fi->fh, ts) : utimensat(root, rel(path), ts, AT_SYMLINK_NOFOLLOW);
  return r == -1 ? -errno : 0;
}

/*
 * This function opens the lower file to read and write when it can: the layer reads the old bytes before a write, and
 * writes them back after a failed fsync. It does not give O_APPEND to the lower file: a write gets its offset from the
 * size of the file, under the lock.
 */
static int open_lower(const char *path, int flags, mode_t mode) {
  int lower = flags & ~O_APPEND;
  if ((flags & O_ACCMODE) != O_RDWR) {
    int fd = openat(root, rel(path), (lower & ~O_ACCMODE) | O_RDWR, mode);
    if (fd != -1) return fd;
  }
  return openat(root, rel(path), lower, mode);
}

static int ff_create(const char *path, mode_t mode, struct fuse_file_info *fi) {
  int fd = open_lower(path, fi->flags, mode);
  if (fd == -1) return -errno;
  fi->fh = (uint64_t)fd;
  return 0;
}

static int ff_open(const char *path, struct fuse_file_info *fi) {
  int fd = open_lower(path, fi->flags, 0);
  if (fd == -1) return -errno;
  fi->fh = (uint64_t)fd;
  return 0;
}

static int ff_read(const char *path, char *buf, size_t size, off_t off, struct fuse_file_info *fi) {
  (void)path;
  ssize_t n = pread((int)fi->fh, buf, size, off);
  return n == -1 ? -errno : (int)n;
}

static int ff_write(const char *path, const char *buf, size_t size, off_t off, struct fuse_file_info *fi) {
  long ms = slow_now();
  if (ms > 0) {
    hit("write", "slow", path);
    pause_ms(ms);
  }
  int fd = (int)fi->fh;
  pthread_mutex_lock(&lock);
  if (full) {
    pthread_mutex_unlock(&lock);
    hit("write", "ENOSPC", path);
    return -ENOSPC;
  }
  if (fi->flags & O_APPEND) {
    struct stat st;
    if (fstat(fd, &st) == -1) {
      int e = errno;
      pthread_mutex_unlock(&lock);
      return -e;
    }
    off = st.st_size;
  }
  int r = keep_old(fd, off, size);
  ssize_t n = r == 0 ? pwrite(fd, buf, size, off) : -1;
  if (n == -1 && r == 0) r = -errno;
  pthread_mutex_unlock(&lock);
  return r != 0 ? r : (int)n;
}

static int ff_statfs(const char *path, struct statvfs *st) {
  (void)path;
  return fstatvfs(root, st) == -1 ? -errno : 0;
}

static int ff_release(const char *path, struct fuse_file_info *fi) {
  (void)path;
  close((int)fi->fh);
  return 0;
}

static int ff_fsync(const char *path, int datasync, struct fuse_file_info *fi) {
  long ms = slow_now();
  if (ms > 0) {
    hit("fsync", "slow", path);
    pause_ms(ms);
  }
  int fd = (int)fi->fh;
  pthread_mutex_lock(&lock);
  if (fsync_error) {
    fsync_error = 0;
    if (!keep_dirty) {
      struct undo *u = take_undo(fd);
      write_back(fd, u);
      free_undo(u);
    }
    pthread_mutex_unlock(&lock);
    hit("fsync", "EIO", path);
    return -EIO;
  }
  int r = (datasync ? fdatasync(fd) : fsync(fd)) == -1 ? -errno : 0;
  if (r == 0) free_undo(take_undo(fd));
  pthread_mutex_unlock(&lock);
  return r;
}

/* This function applies one command, and gives 0, or -1 for a command that it does not know. */
static int apply(const char *line) {
  long ms;
  char rest;
  int r = 0;
  pthread_mutex_lock(&lock);
  if (strcmp(line, "fsync-error") == 0) {
    fsync_error = 1;
    keep_dirty = 0;
  } else if (strcmp(line, "fsync-error keep-dirty") == 0) {
    fsync_error = 1;
    keep_dirty = 1;
  } else if (strcmp(line, "full") == 0) {
    full = 1;
  } else if (sscanf(line, "slow %ld%c", &ms, &rest) == 1 && ms >= 1) {
    slow_ms = ms;
  } else {
    r = -1;
  }
  pthread_mutex_unlock(&lock);
  return r;
}

/* The thread of the commands. The open to read and write does not wait for a writer, and it does not see an end. */
static void *commands(void *arg) {
  (void)arg;
  FILE *in = fopen(COMMANDS, "r+");
  if (in == NULL) {
    perror("faultfs: " COMMANDS);
    return NULL;
  }
  char *line = NULL;
  size_t cap = 0;
  ssize_t n;
  while ((n = getline(&line, &cap, in)) != -1) {
    while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = '\0';
    if (n == 0) continue;
    int r = apply(line);
    FILE *acks = fopen(ACKS, "a");
    if (acks != NULL) {
      fprintf(acks, "%s %s\n", r == 0 ? "ok" : "error", line);
      fclose(acks);
    }
  }
  free(line);
  return NULL;
}

static const struct fuse_operations ops = {
    .init = ff_init,
    .getattr = ff_getattr,
    .access = ff_access,
    .readlink = ff_readlink,
    .readdir = ff_readdir,
    .mknod = ff_mknod,
    .mkdir = ff_mkdir,
    .unlink = ff_unlink,
    .rmdir = ff_rmdir,
    .symlink = ff_symlink,
    .rename = ff_rename,
    .link = ff_link,
    .chmod = ff_chmod,
    .chown = ff_chown,
    .truncate = ff_truncate,
    .utimens = ff_utimens,
    .create = ff_create,
    .open = ff_open,
    .read = ff_read,
    .write = ff_write,
    .statfs = ff_statfs,
    .release = ff_release,
    .fsync = ff_fsync,
};

int main(int argc, char *argv[]) {
  if (argc < 3) {
    fprintf(stderr, "Usage: faultfs <lower folder> <mount> [FUSE options]\n");
    return 2;
  }
  root = open(argv[1], O_RDONLY | O_DIRECTORY);
  if (root == -1) {
    perror(argv[1]);
    return 1;
  }
  pthread_t thread;
  if (pthread_create(&thread, NULL, commands, NULL) != 0) {
    fprintf(stderr, "faultfs: the thread of the commands did not start\n");
    return 1;
  }
  pthread_detach(thread);
  argv[1] = argv[0];
  return fuse_main(argc - 1, argv + 1, &ops, NULL);
}
