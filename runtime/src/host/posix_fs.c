// Portions derived from libuv src/unix/fs.c uv_fs_copyfile (MIT); see THIRD_PARTY_NOTICES.md.
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#if !defined(__APPLE__) && !defined(_DEFAULT_SOURCE)
#define _DEFAULT_SOURCE
#endif
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif

#include "posix_fs.h"
#include <time.h>

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <copyfile.h>
#include <sys/mount.h>
#else
#include <sys/ioctl.h>
#include <sys/vfs.h>
#if defined(__linux__)
#include <linux/fs.h>
#include <sys/syscall.h>
#endif
#endif

static u32 mal_posix_ft_from_mode(mode_t m) {
    if (S_ISREG(m)) {
        return MAL_POSIX_FT_FILE;
    }
    if (S_ISDIR(m)) {
        return MAL_POSIX_FT_DIR;
    }
    if (S_ISLNK(m)) {
        return MAL_POSIX_FT_SYMLINK;
    }
    if (S_ISBLK(m)) {
        return MAL_POSIX_FT_BLOCK;
    }
    if (S_ISCHR(m)) {
        return MAL_POSIX_FT_CHARACTER;
    }
    if (S_ISFIFO(m)) {
        return MAL_POSIX_FT_FIFO;
    }
    if (S_ISSOCK(m)) {
        return MAL_POSIX_FT_SOCKET;
    }
    return MAL_POSIX_FT_OTHER;
}

const MalPosixFsConstant *mal_posix_fs_constants(usize *out_count) {
    static const MalPosixFsConstant constants[] = {
        {"UV_FS_SYMLINK_DIR", 1},
        {"UV_FS_SYMLINK_JUNCTION", 2},
        {"O_RDONLY", O_RDONLY},
        {"O_WRONLY", O_WRONLY},
        {"O_RDWR", O_RDWR},
        {"UV_DIRENT_UNKNOWN", 0},
        {"UV_DIRENT_FILE", 1},
        {"UV_DIRENT_DIR", 2},
        {"UV_DIRENT_LINK", 3},
        {"UV_DIRENT_FIFO", 4},
        {"UV_DIRENT_SOCKET", 5},
        {"UV_DIRENT_CHAR", 6},
        {"UV_DIRENT_BLOCK", 7},
        {"S_IFMT", S_IFMT},
        {"S_IFREG", S_IFREG},
        {"S_IFDIR", S_IFDIR},
        {"S_IFCHR", S_IFCHR},
        {"S_IFBLK", S_IFBLK},
        {"S_IFIFO", S_IFIFO},
        {"S_IFLNK", S_IFLNK},
        {"S_IFSOCK", S_IFSOCK},
        {"O_CREAT", O_CREAT},
        {"O_EXCL", O_EXCL},
        {"UV_FS_O_FILEMAP", 0},
        {"UV_FS_O_RANDOM", 0},
        {"UV_FS_O_SEQUENTIAL", 0},
        {"UV_FS_O_SHORT_LIVED", 0},
        {"UV_FS_O_TEMPORARY", 0},
#ifdef O_DIRECT
        {"O_DIRECT", O_DIRECT},
#endif
#ifdef O_NOATIME
        {"O_NOATIME", O_NOATIME},
#endif
#ifdef O_NOCTTY
        {"O_NOCTTY", O_NOCTTY},
#endif
        {"O_TRUNC", O_TRUNC},
        {"O_APPEND", O_APPEND},
#ifdef O_DIRECTORY
        {"O_DIRECTORY", O_DIRECTORY},
#endif
#ifdef O_NOFOLLOW
        {"O_NOFOLLOW", O_NOFOLLOW},
#endif
        {"O_SYNC", O_SYNC},
#ifdef O_DSYNC
        {"O_DSYNC", O_DSYNC},
#endif
#ifdef O_SYMLINK
        {"O_SYMLINK", O_SYMLINK},
#endif
#ifdef O_NONBLOCK
        {"O_NONBLOCK", O_NONBLOCK},
#endif
        {"S_IRWXU", S_IRWXU},
        {"S_IRUSR", S_IRUSR},
        {"S_IWUSR", S_IWUSR},
        {"S_IXUSR", S_IXUSR},
        {"S_IRWXG", S_IRWXG},
        {"S_IRGRP", S_IRGRP},
        {"S_IWGRP", S_IWGRP},
        {"S_IXGRP", S_IXGRP},
        {"S_IRWXO", S_IRWXO},
        {"S_IROTH", S_IROTH},
        {"S_IWOTH", S_IWOTH},
        {"S_IXOTH", S_IXOTH},
        {"F_OK", F_OK},
        {"R_OK", R_OK},
        {"W_OK", W_OK},
        {"X_OK", X_OK},
        {"UV_FS_COPYFILE_EXCL", 1},
        {"COPYFILE_EXCL", 1},
        {"UV_FS_COPYFILE_FICLONE", 2},
        {"COPYFILE_FICLONE", 2},
        {"UV_FS_COPYFILE_FICLONE_FORCE", 4},
        {"COPYFILE_FICLONE_FORCE", 4},
    };
    *out_count = sizeof(constants) / sizeof(constants[0]);
    return constants;
}

static u32 mal_posix_dirent_type(DIR *dir, const struct dirent *de) {
#ifdef DT_DIR
    switch (de->d_type) {
        case DT_DIR:
            return MAL_POSIX_FT_DIR;
        case DT_REG:
            return MAL_POSIX_FT_FILE;
#ifdef DT_LNK
        case DT_LNK:
            return MAL_POSIX_FT_SYMLINK;
#endif
#ifdef DT_BLK
        case DT_BLK:
            return MAL_POSIX_FT_BLOCK;
#endif
#ifdef DT_CHR
        case DT_CHR:
            return MAL_POSIX_FT_CHARACTER;
#endif
#ifdef DT_FIFO
        case DT_FIFO:
            return MAL_POSIX_FT_FIFO;
#endif
#ifdef DT_SOCK
        case DT_SOCK:
            return MAL_POSIX_FT_SOCKET;
#endif
        case DT_UNKNOWN:
            break; // some filesystems don't fill d_type — fall back to lstat
        default:
            return MAL_POSIX_FT_OTHER; // fifo / socket / device
    }
#endif
    struct stat st;
    return fstatat(dirfd(dir), de->d_name, &st, AT_SYMLINK_NOFOLLOW) == 0
        ? mal_posix_ft_from_mode(st.st_mode) : MAL_POSIX_FT_OTHER;
}

bool mal_posix_fs_exists(const char *path) {
    struct stat st;
    return stat(path, &st) == 0;
}

int mal_posix_fs_access(const char *path, u32 mode) {
    return access(path, (int) mode) == 0 ? 0 : errno;
}

int mal_posix_fs_open(
    const char *path, u32 flags, bool native_flags, u32 mode, int *out_fd) {
    int native = 0;
    if (native_flags) {
        native = (int) flags;
    } else {
        bool read = (flags & MAL_POSIX_OPEN_READ) != 0;
        bool write = (flags & MAL_POSIX_OPEN_WRITE) != 0;
        if (read && write) native |= O_RDWR;
        else if (write) native |= O_WRONLY;
        else native |= O_RDONLY;
        if (flags & MAL_POSIX_OPEN_APPEND) native |= O_APPEND;
        if (flags & MAL_POSIX_OPEN_CREATE) native |= O_CREAT;
        if (flags & MAL_POSIX_OPEN_EXCLUSIVE) native |= O_EXCL;
        if (flags & MAL_POSIX_OPEN_TRUNCATE) native |= O_TRUNC;
        if (flags & MAL_POSIX_OPEN_SYNC) native |= O_SYNC;
    }
#ifdef O_CLOEXEC
    native |= O_CLOEXEC;
#endif
    int fd;
    do {
        fd = open(path, native, (mode_t) mode);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0) return errno;
    *out_fd = fd;
    return 0;
}

int mal_posix_fs_read_all_fd(int fd, byte **out_data, usize *out_len) {
    struct stat st;
    if (fstat(fd, &st) != 0) {
        return errno;
    }
    if (S_ISDIR(st.st_mode)) {
        return EISDIR;
    }
    // Size is a hint only (a growing file / proc entry may exceed it), so the read
    // loop grows the buffer until EOF rather than trusting st_size.
    usize cap = 4096;
    if (st.st_size > 0) {
        if ((uintmax_t) st.st_size >= (uintmax_t) SIZE_MAX) {
            return EFBIG;
        }
        cap = (usize) st.st_size + 1;
    }
    byte *buf = malloc(cap);
    if (buf == nullptr) {
        return ENOMEM;
    }
    usize len = 0;
    for (;;) {
        if (len == cap) {
            if (cap > SIZE_MAX / 2) {
                free(buf);
                return EFBIG;
            }
            cap *= 2;
            byte *grown = realloc(buf, cap);
            if (grown == nullptr) {
                free(buf);
                return ENOMEM;
            }
            buf = grown;
        }
        ssize_t n = read(fd, buf + len, cap - len);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            int err = errno;
            free(buf);
            return err;
        }
        if (n == 0) {
            break;
        }
        len += (usize) n;
    }
    *out_data = buf;
    *out_len = len;
    return 0;
}

int mal_posix_fs_read_file(const char *path, byte **out_data, usize *out_len) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return errno;
    int err = mal_posix_fs_read_all_fd(fd, out_data, out_len);
    int close_err = close(fd) == 0 ? 0 : errno;
    if (err != 0) return err;
    if (close_err != 0) {
        free(*out_data);
        return close_err;
    }
    return 0;
}

static int mal_posix_fs_write_file_flags(
    const char *path, const byte *data, usize len, int flags) {
    int fd = open(path, O_WRONLY | O_CREAT | flags, 0666);
    if (fd < 0) {
        return errno;
    }
    usize off = 0;
    while (off < len) {
        ssize_t n = write(fd, data + off, len - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            int err = errno;
            close(fd);
            return err;
        }
        if (n == 0) {
            close(fd);
            return EIO;
        }
        off += (usize) n;
    }
    if (close(fd) < 0) {
        return errno;
    }
    return 0;
}

int mal_posix_fs_write_file(const char *path, const byte *data, usize len) {
    return mal_posix_fs_write_file_flags(path, data, len, O_TRUNC);
}

int mal_posix_fs_append_file(const char *path, const byte *data, usize len) {
    return mal_posix_fs_write_file_flags(path, data, len, O_APPEND);
}

int mal_posix_fs_link(const char *existing_path, const char *new_path) {
    return link(existing_path, new_path) == 0 ? 0 : errno;
}

int mal_posix_fs_symlink(const char *target, const char *path) {
    return symlink(target, path) == 0 ? 0 : errno;
}

int mal_posix_fs_readlink(const char *path, byte **out_data, usize *out_len) {
    struct stat st;
    if (lstat(path, &st) != 0) return errno;
    usize capacity = st.st_size > 0 && (uintmax_t) st.st_size < (uintmax_t) SIZE_MAX
        ? (usize) st.st_size + 1
        : 256;
    for (;;) {
        byte *data = malloc(capacity);
        if (data == nullptr) return ENOMEM;
        ssize_t length;
        do {
            length = readlink(path, data, capacity);
        } while (length < 0 && errno == EINTR);
        if (length < 0) {
            int err = errno;
            free(data);
            return err;
        }
        if ((usize) length < capacity) {
            *out_data = data;
            *out_len = (usize) length;
            return 0;
        }
        free(data);
        if (capacity > SIZE_MAX / 2) return EFBIG;
        capacity *= 2;
    }
}

int mal_posix_fs_unlink(const char *path) {
    if (unlink(path) != 0) return errno;
    return 0;
}

int mal_posix_fs_chmod(const char *path, u32 mode) {
    if (chmod(path, (mode_t) mode) != 0) return errno;
    return 0;
}

#ifdef __APPLE__
int mal_posix_fs_lchmod(const char *path, u32 mode) {
    return lchmod(path, (mode_t) mode) == 0 ? 0 : errno;
}
#endif

int mal_posix_fs_write_fd(int fd, const byte *data, usize len, usize *written) {
    return mal_posix_fs_write_at_fd(fd, data, len, false, 0, written);
}

int mal_posix_fs_write_at_fd(
    int fd, const byte *data, usize len, bool has_position, i64 position,
    usize *written) {
    usize off = 0;
    while (off < len) {
        ssize_t count = has_position
            ? pwrite(fd, data + off, len - off, (off_t) (position + (i64) off))
            : write(fd, data + off, len - off);
        if (count < 0) {
            if (errno == EINTR) continue;
            *written = off;
            return errno;
        }
        if (count == 0) {
            *written = off;
            return EIO;
        }
        off += (usize) count;
    }
    *written = off;
    return 0;
}

int mal_posix_fs_read_fd(
    int fd, byte *data, usize len, bool has_position, i64 position, usize *read_count) {
    ssize_t count;
    do {
        count = has_position
            ? pread(fd, data, len, (off_t) position)
            : read(fd, data, len);
    } while (count < 0 && errno == EINTR);
    if (count < 0) {
        *read_count = 0;
        return errno;
    }
    *read_count = (usize) count;
    return 0;
}

static usize posix_fs_iovecs(
    const MalPosixIoVec *vectors, usize count, usize skip, struct iovec *out, usize capacity) {
    usize used = 0;
    for (usize i = 0; i < count && used < capacity; i++) {
        if (skip >= vectors[i].length) {
            skip -= vectors[i].length;
            continue;
        }
        out[used].iov_base = vectors[i].data + skip;
        out[used].iov_len = vectors[i].length - skip;
        skip = 0;
        used++;
    }
    return used;
}

enum { POSIX_FS_IOV_BATCH = 64 };

int mal_posix_fs_readv_fd(int fd, const MalPosixIoVec *vectors, usize count,
    bool has_position, i64 position, usize *read_count) {
    struct iovec iov[POSIX_FS_IOV_BATCH];
    usize used = posix_fs_iovecs(vectors, count, 0, iov, POSIX_FS_IOV_BATCH);
    *read_count = 0;
    if (used == 0) return 0;
    ssize_t result;
    do {
        result = has_position ? preadv(fd, iov, (int) used, (off_t) position)
            : readv(fd, iov, (int) used);
    } while (result < 0 && errno == EINTR);
    if (result < 0) return errno;
    *read_count = (usize) result;
    return 0;
}

int mal_posix_fs_writev_fd(int fd, const MalPosixIoVec *vectors, usize count,
    bool has_position, i64 position, usize *written) {
    struct iovec iov[POSIX_FS_IOV_BATCH];
    usize off = 0;
    for (;;) {
        usize used = posix_fs_iovecs(vectors, count, off, iov, POSIX_FS_IOV_BATCH);
        if (used == 0) break;
        ssize_t result = has_position
            ? pwritev(fd, iov, (int) used, (off_t) (position + (i64) off))
            : writev(fd, iov, (int) used);
        if (result < 0) {
            if (errno == EINTR) continue;
            *written = off;
            return errno;
        }
        if (result == 0) {
            *written = off;
            return EIO;
        }
        off += (usize) result;
    }
    *written = off;
    return 0;
}

int mal_posix_fs_close_fd(int fd) {
    return close(fd) == 0 ? 0 : errno;
}

int mal_posix_fs_sync_fd(int fd) {
    int result;
    do {
        result = fsync(fd);
    } while (result != 0 && errno == EINTR);
    return result == 0 ? 0 : errno;
}

int mal_posix_fs_datasync_fd(int fd) {
#if defined(__APPLE__)
    // Darwin does not expose fdatasync under every supported feature profile.
    // fsync provides the required data durability with a stronger metadata flush.
    return mal_posix_fs_sync_fd(fd);
#else
    int result;
    do {
        result = fdatasync(fd);
    } while (result != 0 && errno == EINTR);
    return result == 0 ? 0 : errno;
#endif
}

int mal_posix_fs_fchmod(int fd, u32 mode) {
    return fchmod(fd, (mode_t) mode) == 0 ? 0 : errno;
}

int mal_posix_fs_chown(const char *path, u32 uid, u32 gid, bool follow) {
    int result = follow ? chown(path, (uid_t) uid, (gid_t) gid)
        : lchown(path, (uid_t) uid, (gid_t) gid);
    return result == 0 ? 0 : errno;
}

int mal_posix_fs_fchown(int fd, u32 uid, u32 gid) {
    return fchown(fd, (uid_t) uid, (gid_t) gid) == 0 ? 0 : errno;
}

int mal_posix_fs_futimes(int fd,
    i64 atime_seconds, i64 atime_nanoseconds,
    i64 mtime_seconds, i64 mtime_nanoseconds) {
    struct timespec times[2] = {
        { .tv_sec = (time_t) atime_seconds, .tv_nsec = (long) atime_nanoseconds },
        { .tv_sec = (time_t) mtime_seconds, .tv_nsec = (long) mtime_nanoseconds },
    };
    return futimens(fd, times) == 0 ? 0 : errno;
}

int mal_posix_fs_lutimes(const char *path,
    i64 atime_seconds, i64 atime_nanoseconds,
    i64 mtime_seconds, i64 mtime_nanoseconds) {
    struct timespec times[2] = {
        { .tv_sec = (time_t) atime_seconds, .tv_nsec = (long) atime_nanoseconds },
        { .tv_sec = (time_t) mtime_seconds, .tv_nsec = (long) mtime_nanoseconds },
    };
    return utimensat(AT_FDCWD, path, times, AT_SYMLINK_NOFOLLOW) == 0 ? 0 : errno;
}

int mal_posix_fs_truncate_fd(int fd, i64 length) {
    int result;
    do {
        result = ftruncate(fd, (off_t) length);
    } while (result != 0 && errno == EINTR);
    return result == 0 ? 0 : errno;
}

static void mal_posix_fs_copy_stat(const struct stat *st, MalPosixStat *out) {
    out->type = mal_posix_ft_from_mode(st->st_mode);
    out->dev = (f64) st->st_dev;
    out->ino = (f64) st->st_ino;
    out->size = (f64) st->st_size;
    out->mode = (u32) st->st_mode;
    out->nlink = (f64) st->st_nlink;
    out->uid = (f64) st->st_uid;
    out->gid = (f64) st->st_gid;
    out->rdev = (f64) st->st_rdev;
    out->blksize = (f64) st->st_blksize;
    out->blocks = (f64) st->st_blocks;
    out->ino_bits = (u64) st->st_ino;
#if defined(__APPLE__)
    out->atime_ns = (i64) st->st_atimespec.tv_sec * 1000000000 + st->st_atimespec.tv_nsec;
    out->ctime_ns = (i64) st->st_ctimespec.tv_sec * 1000000000 + st->st_ctimespec.tv_nsec;
    out->mtime_ns = (i64) st->st_mtimespec.tv_sec * 1000000000 + st->st_mtimespec.tv_nsec;
    out->birthtime_ns = (i64) st->st_birthtimespec.tv_sec * 1000000000
        + st->st_birthtimespec.tv_nsec;
    out->atime_ms = (f64) st->st_atimespec.tv_sec * 1000.0 + (f64) st->st_atimespec.tv_nsec / 1.0e6;
    out->ctime_ms = (f64) st->st_ctimespec.tv_sec * 1000.0 + (f64) st->st_ctimespec.tv_nsec / 1.0e6;
    out->mtime_ms = (f64) st->st_mtimespec.tv_sec * 1000.0 + (f64) st->st_mtimespec.tv_nsec / 1.0e6;
    out->birthtime_ms = (f64) st->st_birthtimespec.tv_sec * 1000.0 + (f64) st->st_birthtimespec.tv_nsec / 1.0e6;
#else
    out->atime_ns = (i64) st->st_atim.tv_sec * 1000000000 + st->st_atim.tv_nsec;
    out->ctime_ns = (i64) st->st_ctim.tv_sec * 1000000000 + st->st_ctim.tv_nsec;
    out->mtime_ns = (i64) st->st_mtim.tv_sec * 1000000000 + st->st_mtim.tv_nsec;
    out->birthtime_ns = out->ctime_ns;
    out->atime_ms = (f64) st->st_atim.tv_sec * 1000.0 + (f64) st->st_atim.tv_nsec / 1.0e6;
    out->ctime_ms = (f64) st->st_ctim.tv_sec * 1000.0 + (f64) st->st_ctim.tv_nsec / 1.0e6;
    out->mtime_ms = (f64) st->st_mtim.tv_sec * 1000.0 + (f64) st->st_mtim.tv_nsec / 1.0e6;
    out->birthtime_ms = out->ctime_ms;
#endif
}

int mal_posix_fs_stat(const char *path, MalPosixStat *out) {
    struct stat st;
    if (stat(path, &st) != 0) return errno;
    mal_posix_fs_copy_stat(&st, out);
    return 0;
}

int mal_posix_fs_statfs(const char *path, MalPosixStatFs *out) {
    struct statfs st;
    if (statfs(path, &st) != 0) return errno;
    *out = (MalPosixStatFs) {
        .type = (f64) st.f_type,
        .bsize = (f64) st.f_bsize,
        .blocks = (f64) st.f_blocks,
        .bfree = (f64) st.f_bfree,
        .bavail = (f64) st.f_bavail,
        .files = (f64) st.f_files,
        .ffree = (f64) st.f_ffree,
    };
    return 0;
}

int mal_posix_fs_fstat(int fd, MalPosixStat *out) {
    struct stat st;
    if (fstat(fd, &st) != 0) return errno;
    mal_posix_fs_copy_stat(&st, out);
    return 0;
}

int mal_posix_fs_utimes(const char *path,
    i64 atime_seconds, i64 atime_nanoseconds,
    i64 mtime_seconds, i64 mtime_nanoseconds) {
    struct timespec times[2] = {
        { .tv_sec = (time_t) atime_seconds, .tv_nsec = (long) atime_nanoseconds },
        { .tv_sec = (time_t) mtime_seconds, .tv_nsec = (long) mtime_nanoseconds },
    };
    return utimensat(AT_FDCWD, path, times, 0) == 0 ? 0 : errno;
}

int mal_posix_fs_lstat(const char *path, MalPosixStat *out) {
    struct stat st;
    if (lstat(path, &st) != 0) return errno;
    mal_posix_fs_copy_stat(&st, out);
    return 0;
}

void mal_posix_fs_free_dirents(MalPosixDirent *entries, usize count) {
    if (entries == nullptr) {
        return;
    }
    for (usize i = 0; i < count; i++) {
        free(entries[i].name);
    }
    free(entries);
}

static bool posix_dot_dirent(const char *name) {
    return name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'));
}

static bool posix_append_dirent(MalPosixDirent **entries, usize *capacity, usize count,
    char *name, u32 type) {
    if (count == *capacity) {
        if (*capacity > SIZE_MAX / 2 / sizeof(MalPosixDirent)) return false;
        usize next = *capacity == 0 ? 16 : *capacity * 2;
        MalPosixDirent *grown = realloc(*entries, sizeof(MalPosixDirent) * next);
        if (grown == nullptr) return false;
        *entries = grown;
        *capacity = next;
    }
    (*entries)[count] = (MalPosixDirent) {.name = name, .type = type};
    return true;
}

int mal_posix_fs_readdir_batch(DIR *dir, usize limit, MalPosixDirent **out_entries, usize *out_count) {
    usize cap = 0;
    usize count = 0;
    MalPosixDirent *arr = nullptr;
    int err = 0;
    while (count < limit) {
        errno = 0; // readdir returns null both at end-of-stream and on error
        struct dirent *de = readdir(dir);
        if (de == nullptr) {
            err = errno;
            break;
        }
        if (posix_dot_dirent(de->d_name)) continue;
        char *name = strdup(de->d_name);
        if (name == nullptr || !posix_append_dirent(&arr, &cap, count, name, mal_posix_dirent_type(dir, de))) {
            free(name);
            err = ENOMEM;
            break;
        }
        count++;
    }
    if (err != 0) {
        mal_posix_fs_free_dirents(arr, count);
        return err;
    }
    *out_entries = arr;
    *out_count = count;
    return 0;
}

int mal_posix_fs_readdir(const char *path, MalPosixDirent **out_entries, usize *out_count) {
    DIR *dir = opendir(path);
    if (dir == nullptr) {
        return errno;
    }
    int err = mal_posix_fs_readdir_batch(dir, SIZE_MAX, out_entries, out_count);
    if (closedir(dir) != 0 && err == 0) {
        err = errno;
        mal_posix_fs_free_dirents(*out_entries, *out_count);
        *out_entries = nullptr;
        *out_count = 0;
    }
    return err;
}

static char *posix_join_path(const char *parent, const char *name) {
    usize parent_length = strlen(parent);
    usize name_length = strlen(name);
    if (parent_length > SIZE_MAX - name_length - 2) return nullptr;
    bool slash = parent_length != 0 && parent[parent_length - 1] != '/';
    char *path = malloc(parent_length + slash + name_length + 1);
    if (path == nullptr) return nullptr;
    memcpy(path, parent, parent_length);
    if (slash) path[parent_length++] = '/';
    memcpy(path + parent_length, name, name_length + 1);
    return path;
}

static DIR *posix_open_directory_at(int parent, const char *name) {
    int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd == -1) return nullptr;
    DIR *dir = fdopendir(fd);
    if (dir == nullptr) {
        int err = errno;
        close(fd);
        errno = err;
    }
    return dir;
}

typedef struct PosixTreeFrame {
    struct PosixTreeFrame *parent;
    DIR *dir;
    char *relative;
} PosixTreeFrame;

static int posix_compare_dirents(const void *left, const void *right) {
    return strcmp(((const MalPosixDirent *) left)->name, ((const MalPosixDirent *) right)->name);
}

int mal_posix_fs_readdir_tree(const char *path, bool recursive,
    MalPosixTreeFilter filter, const void *context,
    MalPosixDirent **out_entries, usize *out_count, char **out_failed_path) {
    *out_failed_path = nullptr;
    PosixTreeFrame root = {.dir = opendir(path)};
    if (root.dir == nullptr) return errno;
    PosixTreeFrame *frame = &root;
    MalPosixDirent *entries = nullptr;
    usize capacity = 0;
    usize count = 0;
    int err = 0;
    while (frame != nullptr) {
        const char *parent = frame->relative == nullptr ? "" : frame->relative;
        errno = 0;
        struct dirent *entry = readdir(frame->dir);
        if (entry == nullptr) {
            err = errno;
            if (closedir(frame->dir) != 0 && err == 0) err = errno;
            frame->dir = nullptr;
            if (err != 0) break;
            PosixTreeFrame *finished = frame;
            frame = frame->parent;
            if (finished != &root) {
                free(finished->relative);
                free(finished);
            }
            continue;
        }
        if (posix_dot_dirent(entry->d_name)) continue;
        char *relative = posix_join_path(parent, entry->d_name);
        if (relative == nullptr) {
            err = ENOMEM;
            break;
        }
        u32 type = mal_posix_dirent_type(frame->dir, entry);
        if (recursive && type == MAL_POSIX_FT_DIR) {
            DIR *child = posix_open_directory_at(dirfd(frame->dir), entry->d_name);
            if (child == nullptr) {
                err = errno;
                *out_failed_path = posix_join_path(path, relative);
                free(relative);
                break;
            }
            PosixTreeFrame *next = malloc(sizeof(*next));
            char *directory = strdup(relative);
            if (next == nullptr || directory == nullptr) {
                free(next);
                free(directory);
                free(relative);
                closedir(child);
                err = ENOMEM;
                break;
            }
            *next = (PosixTreeFrame) {.parent = frame, .dir = child, .relative = directory};
            frame = next;
        }
        if (!filter(relative, type, context)) {
            free(relative);
            continue;
        }
        if (!posix_append_dirent(&entries, &capacity, count, relative, type)) {
            free(relative);
            err = ENOMEM;
            break;
        }
        count++;
    }
    if (err != 0) {
        if (*out_failed_path == nullptr && frame != &root)
            *out_failed_path = posix_join_path(path, frame->relative);
        while (frame != nullptr) {
            PosixTreeFrame *parent = frame->parent;
            if (frame->dir != nullptr) closedir(frame->dir);
            if (frame != &root) {
                free(frame->relative);
                free(frame);
            }
            frame = parent;
        }
        mal_posix_fs_free_dirents(entries, count);
        return err;
    }
    if (count > 1) qsort(entries, count, sizeof(*entries), posix_compare_dirents);
    *out_entries = entries;
    *out_count = count;
    return 0;
}

int mal_posix_fs_rmdir(const char *path) {
    return rmdir(path) == 0 ? 0 : errno;
}

int mal_posix_fs_sleep_milliseconds(i64 milliseconds) {
    struct timespec remaining = {
        .tv_sec = (time_t) (milliseconds / 1000),
        .tv_nsec = (long) (milliseconds % 1000) * 1000000,
    };
    while (nanosleep(&remaining, &remaining) != 0) {
        if (errno != EINTR) return errno;
    }
    return 0;
}

int mal_posix_fs_mkdir(const char *path, bool recursive) {
    return mal_posix_fs_mkdir_mode(path, recursive, 0777, nullptr);
}

/* mkdir one prefix of a recursive mkdir. An existing directory counts as success; an
 * existing non-directory is EEXIST for the final component and ENOTDIR above it. */
static int posix_mkdir_prefix(char *buf, usize end, usize len, mode_t mode, bool *created) {
    char saved = buf[end];
    buf[end] = '\0';
    int err = 0;
    *created = mkdir(buf, mode) == 0;
    if (!*created) {
        err = errno;
        struct stat st;
        if (err == EEXIST && stat(buf, &st) != 0) err = errno;
        else if (err == EEXIST && S_ISDIR(st.st_mode)) err = 0;
        else if (err == EEXIST && end < len) err = ENOTDIR;
    }
    buf[end] = saved;
    return err;
}

int mal_posix_fs_mkdir_mode(const char *path, bool recursive, u32 mode, char **out_first_created) {
    if (!recursive) {
        if (mkdir(path, (mode_t) mode) != 0) {
            return errno;
        }
        return 0;
    }
    usize len = strlen(path);
    if (len == 0) {
        return ENOENT;
    }
    char *buf = malloc(len + 1);
    if (buf == nullptr) {
        return ENOMEM;
    }
    memcpy(buf, path, len + 1);
    // A trailing slash would make the final component empty; trim it.
    while (len > 1 && buf[len - 1] == '/') {
        buf[--len] = '\0';
    }
    // Like Node, try the whole path first and walk up only past missing ancestors. The
    // parent usually exists, and probing every prefix from the root instead costs a
    // failed mkdir and a stat per existing ancestor.
    usize end = len;
    bool created = false;
    int err;
    for (;;) {
        err = posix_mkdir_prefix(buf, end, len, (mode_t) mode, &created);
        if (err != ENOENT) break;
        usize parent = end;
        while (parent > 0 && buf[parent - 1] != '/') parent--;
        while (parent > 1 && buf[parent - 1] == '/') parent--;
        if (parent == 0 || parent >= end) break;
        end = parent;
    }
    char *first_created = nullptr;
    if (err == 0 && created && out_first_created != nullptr) {
        first_created = strndup(buf, end);
        if (first_created == nullptr) err = ENOMEM;
    }
    while (err == 0 && end < len) {
        usize next = end;
        while (next < len && buf[next] == '/') next++;
        while (next < len && buf[next] != '/') next++;
        err = posix_mkdir_prefix(buf, next, len, (mode_t) mode, &created);
        if (err == 0 && created && first_created == nullptr && out_first_created != nullptr) {
            first_created = strndup(buf, next);
            if (first_created == nullptr) err = ENOMEM;
        }
        end = next;
    }
    free(buf);
    if (err != 0) {
        free(first_created);
        return err;
    }
    if (out_first_created != nullptr) *out_first_created = first_created;
    return 0;
}

int mal_posix_fs_copy_file(const char *source, const char *destination) {
    return mal_posix_fs_copy_file_mode(source, destination, 0);
}

// Kernel-side copies first; the read/write loop covers filesystems that refuse them.
static int posix_fs_copy_data(int source_fd, int destination_fd, off_t size) {
#if defined(__APPLE__)
    if (fcopyfile(source_fd, destination_fd, nullptr, COPYFILE_DATA) == 0) return 0;
    if (errno != ENOTSUP && errno != EINVAL) return errno;
    if (lseek(source_fd, 0, SEEK_SET) < 0 || lseek(destination_fd, 0, SEEK_SET) < 0
        || ftruncate(destination_fd, 0) != 0) return errno;
#elif defined(__linux__) && defined(__GLIBC__)
    off_t copied = 0;
    while (copied < size) {
        ssize_t count = copy_file_range(source_fd, nullptr, destination_fd, nullptr,
            (usize) (size - copied), 0);
        if (count > 0) {
            copied += count;
            continue;
        }
        if (count == 0) return 0;
        if (errno == EINTR) continue;
        if (copied > 0 || (errno != EXDEV && errno != EINVAL && errno != ENOSYS
                && errno != EOPNOTSUPP && errno != EPERM)) return errno;
        break;
    }
    if (copied >= size) return 0;
#else
    (void) size;
#endif
    usize capacity = 128 * 1024;
    byte *buffer = malloc(capacity);
    if (buffer == nullptr) return ENOMEM;
    int result = 0;
    for (;;) {
        ssize_t read_count = read(source_fd, buffer, capacity);
        if (read_count < 0 && errno == EINTR) continue;
        if (read_count <= 0) {
            if (read_count < 0) result = errno;
            break;
        }
        for (ssize_t offset = 0; offset < read_count;) {
            ssize_t written = write(destination_fd, buffer + offset, (usize) (read_count - offset));
            if (written < 0 && errno == EINTR) continue;
            if (written <= 0) {
                result = written < 0 ? errno : EIO;
                break;
            }
            offset += written;
        }
        if (result != 0) break;
    }
    free(buffer);
    return result;
}

// libuv's uv_fs_copyfile: the destination takes the source mode, a copy onto the
// same file is a no-op, and a failed copy removes the destination.
int mal_posix_fs_copy_file_mode(const char *source, const char *destination, u32 mode) {
    enum { COPY_EXCL = 1, COPY_FICLONE = 2, COPY_FICLONE_FORCE = 4 };
    int source_fd = open(source, O_RDONLY | O_CLOEXEC);
    if (source_fd < 0) return errno;
    struct stat source_stat;
    if (fstat(source_fd, &source_stat) != 0) {
        int err = errno;
        close(source_fd);
        return err;
    }
    int destination_fd = open(destination,
        O_WRONLY | O_CREAT | O_CLOEXEC | ((mode & COPY_EXCL) != 0 ? O_EXCL : 0), source_stat.st_mode & 07777);
    if (destination_fd < 0) {
        int err = errno;
        close(source_fd);
        return err;
    }
    int result = 0;
    bool same_file = false;
    if ((mode & COPY_EXCL) == 0) {
        struct stat destination_stat;
        if (fstat(destination_fd, &destination_stat) != 0) {
            result = errno;
        } else if (destination_stat.st_dev == source_stat.st_dev && destination_stat.st_ino == source_stat.st_ino) {
            same_file = true;
        } else if (ftruncate(destination_fd, 0) != 0 && (errno != EACCES || destination_stat.st_size > 0)) {
            result = errno;
        }
    }
    if (result == 0 && !same_file && fchmod(destination_fd, source_stat.st_mode & 07777) != 0) result = errno;
    bool cloned = false;
    if (result == 0 && !same_file && (mode & (COPY_FICLONE | COPY_FICLONE_FORCE)) != 0) {
#if defined(FICLONE)
        cloned = ioctl(destination_fd, FICLONE, source_fd) == 0;
        if (!cloned && (mode & COPY_FICLONE_FORCE) != 0) result = errno;
#else
        if ((mode & COPY_FICLONE_FORCE) != 0) result = ENOSYS;
#endif
    }
    if (result == 0 && !same_file && !cloned) result = posix_fs_copy_data(source_fd, destination_fd, source_stat.st_size);
    if (close(destination_fd) != 0 && result == 0) result = errno;
    close(source_fd);
    if (result != 0 && !same_file) (void) unlink(destination);
    return result;
}

int mal_posix_fs_realpath(const char *path, char **out_path) {
    char *resolved = realpath(path, nullptr);
    if (resolved == nullptr) {
        return errno;
    }
    *out_path = resolved;
    return 0;
}

const char *mal_posix_fs_temporary_directory(void) {
    const char *names[] = {"TMPDIR", "TMP", "TEMP"};
    for (usize i = 0; i < countof(names); i++) {
        const char *directory = getenv(names[i]);
        if (directory != nullptr && directory[0] != '\0') return directory;
    }
    return "/tmp";
}

int mal_posix_fs_mkdtemp(const char *prefix, char **out_path) {
    *out_path = nullptr;
    usize len = strlen(prefix);
    char *template = malloc(len + 7);
    if (template == nullptr) {
        return ENOMEM;
    }
    memcpy(template, prefix, len);
    memcpy(template + len, "XXXXXX", 7);
    *out_path = template;
    if (mkdtemp(template) == nullptr) return errno;
    return 0;
}

int mal_posix_fs_private_directory(const char *path, bool *out_private) {
    struct stat st;
    if (lstat(path, &st) != 0) {
        return errno;
    }
    *out_private = S_ISDIR(st.st_mode) && st.st_uid == geteuid() && (st.st_mode & 0077) == 0;
    return 0;
}

int mal_posix_fs_rename(const char *source, const char *destination) {
    return rename(source, destination) == 0 ? 0 : errno;
}

int mal_posix_fs_rename_exclusive(const char *source, const char *destination) {
#if defined(__APPLE__) && defined(RENAME_EXCL)
    if (renamex_np(source, destination, RENAME_EXCL) == 0) return 0;
#elif defined(__linux__) && defined(SYS_renameat2) && defined(RENAME_NOREPLACE)
    if (syscall(SYS_renameat2, AT_FDCWD, source, AT_FDCWD, destination, RENAME_NOREPLACE) == 0)
        return 0;
#else
    errno = ENOSYS;
#endif
    int error = errno;
    if (error == ENOTEMPTY) return EEXIST;
    if (error != ENOSYS && error != EINVAL && error != ENOTSUP && error != EOPNOTSUPP)
        return error;
    // An ordinary rename could replace an entry created after this lookup.
    struct stat st;
    if (lstat(destination, &st) == 0) return EEXIST;
    return ENOTSUP;
}

static int posix_rm_recursive_at(int parent, const char *path, bool directory_only, bool missing_ok) {
    struct stat st;
    if (fstatat(parent, path, &st, AT_SYMLINK_NOFOLLOW) != 0) return errno;
    if (!S_ISDIR(st.st_mode)) {
        if (directory_only) return ENOTDIR;
        return unlinkat(parent, path, 0) == 0 ? 0 : errno;
    }

    DIR *dir = posix_open_directory_at(parent, path);
    if (dir == nullptr) return errno;
    int result = 0;
    while (result == 0) {
        errno = 0;
        struct dirent *entry = readdir(dir);
        if (entry == nullptr) {
            result = errno;
            break;
        }
        if (!posix_dot_dirent(entry->d_name)) {
            result = posix_rm_recursive_at(dirfd(dir), entry->d_name, false, missing_ok);
            if (missing_ok && result == ENOENT) result = 0;
        }
    }
    if (closedir(dir) != 0 && result == 0) result = errno;
    if (result == 0 && unlinkat(parent, path, AT_REMOVEDIR) != 0) result = errno;
    return result;
}

int mal_posix_fs_rmdir_recursive(const char *path, bool missing_ok) {
    usize length = strlen(path);
    usize end = length;
    while (end > 1 && path[end - 1] == '/') end--;
    // A trailing slash makes the kernel follow a terminal symlink before opening it.
    char *trimmed = end == length ? nullptr : strndup(path, end);
    if (end != length && trimmed == nullptr) return ENOMEM;
    const char *target = trimmed == nullptr ? path : trimmed;
    const char *slash = strrchr(target, '/');
    const char *name = slash == nullptr ? target : slash + 1;
    // The kernel refuses these names. Get that error before removing any children.
    int error = *name == '\0' || posix_dot_dirent(name) ? mal_posix_fs_rmdir(path)
        : posix_rm_recursive_at(AT_FDCWD, target, true, missing_ok);
    free(trimmed);
    return error;
}

int mal_posix_fs_rm(const char *path, bool recursive, bool force) {
    int result;
    if (recursive) result = posix_rm_recursive_at(AT_FDCWD, path, false, false);
    else result = unlink(path) == 0 ? 0 : errno;
    return force && result == ENOENT ? 0 : result;
}

// libuv's names and messages, which Node reports instead of the C library's strerror text.
static const struct {
    int err;
    const char *name;
    const char *description;
} mal_posix_errno_table[] = {
    {E2BIG, "E2BIG", "argument list too long"},
    {EACCES, "EACCES", "permission denied"},
    {EADDRINUSE, "EADDRINUSE", "address already in use"},
    {EADDRNOTAVAIL, "EADDRNOTAVAIL", "address not available"},
    {EAFNOSUPPORT, "EAFNOSUPPORT", "address family not supported"},
    {EAGAIN, "EAGAIN", "resource temporarily unavailable"},
    {EALREADY, "EALREADY", "connection already in progress"},
    {EBADF, "EBADF", "bad file descriptor"},
    {EBUSY, "EBUSY", "resource busy or locked"},
    {ECANCELED, "ECANCELED", "operation canceled"},
    {ECONNABORTED, "ECONNABORTED", "software caused connection abort"},
    {ECONNREFUSED, "ECONNREFUSED", "connection refused"},
    {ECONNRESET, "ECONNRESET", "connection reset by peer"},
    {EDESTADDRREQ, "EDESTADDRREQ", "destination address required"},
    {EEXIST, "EEXIST", "file already exists"},
    {EFAULT, "EFAULT", "bad address in system call argument"},
    {EFBIG, "EFBIG", "file too large"},
    {EHOSTUNREACH, "EHOSTUNREACH", "host is unreachable"},
    {EILSEQ, "EILSEQ", "illegal byte sequence"},
    {EINTR, "EINTR", "interrupted system call"},
    {EINVAL, "EINVAL", "invalid argument"},
    {EIO, "EIO", "i/o error"},
    {EISCONN, "EISCONN", "socket is already connected"},
    {EISDIR, "EISDIR", "illegal operation on a directory"},
    {ELOOP, "ELOOP", "too many symbolic links encountered"},
    {EMFILE, "EMFILE", "too many open files"},
    {EMLINK, "EMLINK", "too many links"},
    {EMSGSIZE, "EMSGSIZE", "message too long"},
    {ENAMETOOLONG, "ENAMETOOLONG", "name too long"},
    {ENETDOWN, "ENETDOWN", "network is down"},
    {ENETUNREACH, "ENETUNREACH", "network is unreachable"},
    {ENFILE, "ENFILE", "file table overflow"},
    {ENOBUFS, "ENOBUFS", "no buffer space available"},
    {ENODEV, "ENODEV", "no such device"},
    {ENOENT, "ENOENT", "no such file or directory"},
    {ENOMEM, "ENOMEM", "not enough memory"},
    {ENOSPC, "ENOSPC", "no space left on device"},
    {ENOSYS, "ENOSYS", "function not implemented"},
    {ENOTCONN, "ENOTCONN", "socket is not connected"},
    {ENOTDIR, "ENOTDIR", "not a directory"},
    {ENOTEMPTY, "ENOTEMPTY", "directory not empty"},
    {ENOTSOCK, "ENOTSOCK", "socket operation on non-socket"},
    {ENOTSUP, "ENOTSUP", "operation not supported on socket"},
    {ENOTTY, "ENOTTY", "inappropriate ioctl for device"},
    {ENXIO, "ENXIO", "no such device or address"},
    {EOVERFLOW, "EOVERFLOW", "value too large for defined data type"},
    {EPERM, "EPERM", "operation not permitted"},
    {EPIPE, "EPIPE", "broken pipe"},
    {EPROTO, "EPROTO", "protocol error"},
    {EPROTONOSUPPORT, "EPROTONOSUPPORT", "protocol not supported"},
    {EPROTOTYPE, "EPROTOTYPE", "protocol wrong type for socket"},
    {ERANGE, "ERANGE", "result too large"},
    {EROFS, "EROFS", "read-only file system"},
    {ESHUTDOWN, "ESHUTDOWN", "cannot send after transport endpoint shutdown"},
    {ESPIPE, "ESPIPE", "invalid seek"},
    {ESRCH, "ESRCH", "no such process"},
    {ETIMEDOUT, "ETIMEDOUT", "connection timed out"},
    {ETXTBSY, "ETXTBSY", "text file is busy"},
    {EXDEV, "EXDEV", "cross-device link not permitted"},
};

const char *mal_posix_fs_errno_name(int err) {
    for (usize i = 0; i < sizeof mal_posix_errno_table / sizeof mal_posix_errno_table[0]; i++) {
        if (mal_posix_errno_table[i].err == err) return mal_posix_errno_table[i].name;
    }
    return "UNKNOWN";
}

const char *mal_posix_errno_description(int err) {
    for (usize i = 0; i < sizeof mal_posix_errno_table / sizeof mal_posix_errno_table[0]; i++) {
        if (mal_posix_errno_table[i].err == err) return mal_posix_errno_table[i].description;
    }
    return "unknown error";
}
