/*
 * A false wall clock for one process, as a preloaded library (LD_PRELOAD).
 *
 * The library answers the calls of the C library that read the wall clock: clock_gettime, gettimeofday,
 * time and timespec_get. It adds an offset to the time of the kernel. The offset is a signed count of
 * nanoseconds in 8 bytes, little endian, in the file that HARNESS_CLOCK names. The process maps the file one
 * time, thus a write to the file moves the clock of a process that already operates. An offset of 0 is the
 * true clock.
 *
 * The library links with no C library and calls the kernel itself. Thus the same file loads in a process of
 * glibc and of musl. Each read is a system call: the fast read of the vDSO is not there.
 *
 * It does not move: a static program, a program that calls the kernel itself (Go), a monotonic clock, a
 * deadline that the kernel holds on the wall clock (a timerfd, or clock_nanosleep with an absolute time), and the time of a file.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>

#define SECOND 1000000000LL

static long kernel(long number, long a, long b, long c, long d, long e, long f) {
#if defined(__x86_64__)
  long result;
  register long r10 __asm__("r10") = d;
  register long r8 __asm__("r8") = e;
  register long r9 __asm__("r9") = f;
  __asm__ volatile("syscall"
                   : "=a"(result)
                   : "a"(number), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9)
                   : "rcx", "r11", "memory");
  return result;
#elif defined(__aarch64__)
  register long x8 __asm__("x8") = number;
  register long x0 __asm__("x0") = a;
  register long x1 __asm__("x1") = b;
  register long x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d;
  register long x4 __asm__("x4") = e;
  register long x5 __asm__("x5") = f;
  __asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x0;
#else
#error "the false clock has no system call for this architecture"
#endif
}

static const int64_t still = 0;
static const int64_t *shared;

/* Two threads can map the file at the same time. The two maps show the same bytes, thus each one is correct. */
static int64_t offset(void) {
  const int64_t *at = __atomic_load_n(&shared, __ATOMIC_ACQUIRE);
  if (at == NULL) {
    const char *path = getenv("HARNESS_CLOCK");
    at = &still;
    if (path != NULL) {
      long file = kernel(SYS_openat, AT_FDCWD, (long)path, O_RDONLY | O_CLOEXEC, 0, 0, 0);
      if (file >= 0) {
        long map = kernel(SYS_mmap, 0, sizeof(int64_t), PROT_READ, MAP_SHARED, file, 0);
        if (map > 0 || map < -4095) at = (const int64_t *)map;
        kernel(SYS_close, file, 0, 0, 0, 0, 0);
      }
    }
    __atomic_store_n(&shared, at, __ATOMIC_RELEASE);
  }
  return __atomic_load_n(at, __ATOMIC_RELAXED);
}

static int wall(clockid_t clock) {
  return clock == CLOCK_REALTIME || clock == CLOCK_REALTIME_COARSE || clock == CLOCK_REALTIME_ALARM || clock == CLOCK_TAI;
}

static long now(clockid_t clock, struct timespec *out) {
  long result = kernel(SYS_clock_gettime, clock, (long)out, 0, 0, 0, 0);
  if (result != 0 || !wall(clock)) return result;
  int64_t by = offset();
  int64_t seconds = by / SECOND;
  int64_t rest = out->tv_nsec + by % SECOND;
  if (rest < 0) {
    rest += SECOND;
    seconds -= 1;
  } else if (rest >= SECOND) {
    rest -= SECOND;
    seconds += 1;
  }
  out->tv_sec += seconds;
  out->tv_nsec = rest;
  return 0;
}

int clock_gettime(clockid_t clock, struct timespec *out) {
  long result = now(clock, out);
  if (result == 0) return 0;
  errno = (int)-result;
  return -1;
}

int gettimeofday(struct timeval *restrict out, void *restrict zone) {
  (void)zone;
  struct timespec at;
  now(CLOCK_REALTIME, &at);
  out->tv_sec = at.tv_sec;
  out->tv_usec = at.tv_nsec / 1000;
  return 0;
}

time_t time(time_t *out) {
  struct timespec at;
  now(CLOCK_REALTIME, &at);
  if (out != NULL) *out = at.tv_sec;
  return at.tv_sec;
}

int timespec_get(struct timespec *out, int base) {
  if (base != TIME_UTC) return 0;
  now(CLOCK_REALTIME, out);
  return base;
}
