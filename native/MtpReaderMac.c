/*
 * Read-only macOS MTP bridge for Apex Telemetry.
 * Mirrors the native/WpdReader.cs and native/MtpReader.c CLI contract:
 *   MtpReader devices
 *   MtpReader list <deviceId>
 *   MtpReader read <deviceId> <entryId>
 *
 * No remote create, write, rename, move, or delete operations are implemented.
 * macOS has no system MTP stack, so libmtp is loaded at runtime via dlopen:
 * first the copy bundled next to this executable (lib/libmtp.9.dylib, built by
 * scripts/build-libmtp-mac.js), then Homebrew and MacPorts installations.
 * The helper has no compile-time dependency on libmtp and degrades to [] when
 * no library is available.
 */

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

#ifdef APEX_HAVE_LIBMTP_HEADERS
#include <stddef.h>
#include <libmtp.h>
#endif

#define MAX_FOLDER_OBJECTS 100000

static const char *ERR_STORAGE_UNAVAILABLE =
    "Phone storage is unavailable. Unlock the phone and select File transfer.";
static const char *ERR_PTP_MODE =
    "The phone is using Photo transfer (PTP), which exposes only photos. On the phone choose USB mode File transfer / Android Auto, keep it unlocked, and wait for Internal storage to appear. Then run Sync again.";
static const char *ERR_DEVICE_BUSY =
    "The phone is in use by another app. Quit Android File Transfer, OpenMTP, Image Capture and Photos, reconnect the phone, and run Sync again.";

static FILE *g_out = NULL;
static FILE *g_err = NULL;

/*
 * Keep stdout reserved exclusively for JSON / binary payload bytes and stderr for
 * a single diagnostic that the app can localize. libmtp and libusb print their own
 * logs to both streams, so FD 1 and FD 2 are pointed at /dev/null for the libraries.
 * Set APEX_MTP_DEBUG=1 to keep library logs on stderr.
 */
static void redirect_library_output(void) {
    int null_fd = open("/dev/null", O_WRONLY);
    int saved_out = dup(STDOUT_FILENO);
    if (saved_out >= 0 && null_fd >= 0) {
        g_out = fdopen(saved_out, "wb");
        if (g_out) dup2(null_fd, STDOUT_FILENO);
        else close(saved_out);
    } else if (saved_out >= 0) {
        close(saved_out);
    }
    if (!g_out) g_out = stdout;

    const char *debug = getenv("APEX_MTP_DEBUG");
    if (!(debug && strcmp(debug, "1") == 0)) {
        int saved_err = dup(STDERR_FILENO);
        if (saved_err >= 0 && null_fd >= 0) {
            g_err = fdopen(saved_err, "w");
            if (g_err) dup2(null_fd, STDERR_FILENO);
            else close(saved_err);
        } else if (saved_err >= 0) {
            close(saved_err);
        }
    }
    if (!g_err) g_err = stderr;
    if (null_fd >= 0) close(null_fd);
}

static void fail_message(const char *message) {
    fputs(message, g_err);
    fflush(g_err);
}

static char *xstrdup(const char *value) {
    char *copy = strdup(value ? value : "");
    if (!copy) abort();
    return copy;
}

static char *xprintf(const char *format, ...) {
    char *out = NULL;
    va_list args;
    va_start(args, format);
    int rc = vasprintf(&out, format, args);
    va_end(args);
    if (rc < 0 || !out) abort();
    return out;
}

typedef struct {
    char *id;
    char *name;
    int64_t size;
} Entry;

typedef struct {
    Entry *items;
    size_t len;
    size_t cap;
} EntryList;

static void entries_push(EntryList *list, char *id, char *name, int64_t size) {
    if (list->len == list->cap) {
        size_t next = list->cap ? list->cap * 2 : 16;
        Entry *grown = realloc(list->items, next * sizeof(Entry));
        if (!grown) abort();
        list->items = grown;
        list->cap = next;
    }
    list->items[list->len++] = (Entry){ .id = id, .name = name, .size = size };
}

static void entries_free(EntryList *list) {
    for (size_t i = 0; i < list->len; i++) {
        free(list->items[i].id);
        free(list->items[i].name);
    }
    free(list->items);
    list->items = NULL;
    list->len = list->cap = 0;
}

static void json_write_escaped(FILE *out, const char *str) {
    fputc('"', out);
    if (str) {
        for (const unsigned char *p = (const unsigned char *)str; *p; p++) {
            unsigned char c = *p;
            switch (c) {
                case '"': fputs("\\\"", out); break;
                case '\\': fputs("\\\\", out); break;
                case '\b': fputs("\\b", out); break;
                case '\f': fputs("\\f", out); break;
                case '\n': fputs("\\n", out); break;
                case '\r': fputs("\\r", out); break;
                case '\t': fputs("\\t", out); break;
                default:
                    if (c < 0x20) fprintf(out, "\\u%04x", c);
                    else fputc(c, out);
                    break;
            }
        }
    }
    fputc('"', out);
}

static void print_entries_json(const EntryList *entries) {
    fputc('[', g_out);
    for (size_t i = 0; i < entries->len; i++) {
        const Entry *e = &entries->items[i];
        if (i > 0) fputc(',', g_out);
        fputs("{\"id\":", g_out);
        json_write_escaped(g_out, e->id);
        fputs(",\"name\":", g_out);
        json_write_escaped(g_out, e->name);
        fprintf(g_out, ",\"size\":%lld}", (long long)e->size);
    }
    fputc(']', g_out);
    fflush(g_out);
}

static int write_all_stdout(const void *buf, size_t len) {
    const unsigned char *p = (const unsigned char *)buf;
    size_t remaining = len;
    while (remaining > 0) {
        size_t written = fwrite(p, 1, remaining, g_out);
        if (written > 0) {
            p += written;
            remaining -= written;
        } else if (ferror(g_out)) {
            if (errno == EINTR) {
                clearerr(g_out);
                continue;
            }
            return -1;
        }
    }
    return 0;
}

/* ---------------- Runtime libmtp binding ---------------- */

typedef struct {
    char *vendor;
    uint16_t vendor_id;
    char *product;
    uint16_t product_id;
    uint32_t device_flags;
} MtpDeviceEntry;

typedef struct {
    MtpDeviceEntry device_entry;
    uint32_t bus_location;
    uint8_t devnum;
} MtpRawDevice;

typedef struct MtpErrorStruct {
    int errornumber;
    char *error_text;
    struct MtpErrorStruct *next;
} MtpError;

typedef struct MtpDeviceStorageStruct {
    uint32_t id;
    uint16_t StorageType;
    uint16_t FilesystemType;
    uint16_t AccessCapability;
    uint64_t MaxCapacity;
    uint64_t FreeSpaceInBytes;
    uint64_t FreeSpaceInObjects;
    char *StorageDescription;
    char *VolumeIdentifier;
    struct MtpDeviceStorageStruct *next;
    struct MtpDeviceStorageStruct *prev;
} MtpDeviceStorage;

typedef struct {
    uint8_t object_bitsize;
    void *params;
    void *usbinfo;
    MtpDeviceStorage *storage;
    MtpError *errorstack;
} MtpDevice;

typedef struct MtpFileStruct {
    uint32_t item_id;
    uint32_t parent_id;
    uint32_t storage_id;
    char *filename;
    uint64_t filesize;
    time_t modificationdate;
    int filetype;
    struct MtpFileStruct *next;
} MtpFile;

_Static_assert(sizeof(void *) == 8, "The macOS MTP helper targets 64-bit x86_64 and arm64 only");
_Static_assert(sizeof(MtpRawDevice) == 40, "Unexpected MtpRawDevice size");
_Static_assert(sizeof(MtpFile) == 56, "Unexpected MtpFile size");

#ifdef APEX_HAVE_LIBMTP_HEADERS
/* When built next to the bundled libmtp headers, prove the mirrored layouts match. */
_Static_assert(sizeof(MtpRawDevice) == sizeof(LIBMTP_raw_device_t), "LIBMTP_raw_device_t layout changed");
_Static_assert(offsetof(MtpRawDevice, devnum) == offsetof(LIBMTP_raw_device_t, devnum), "LIBMTP_raw_device_t layout changed");
_Static_assert(sizeof(MtpFile) == sizeof(LIBMTP_file_t), "LIBMTP_file_t layout changed");
_Static_assert(offsetof(MtpFile, filetype) == offsetof(LIBMTP_file_t, filetype), "LIBMTP_file_t layout changed");
_Static_assert(offsetof(MtpFile, next) == offsetof(LIBMTP_file_t, next), "LIBMTP_file_t layout changed");
_Static_assert(sizeof(MtpDeviceStorage) == sizeof(LIBMTP_devicestorage_t), "LIBMTP_devicestorage_t layout changed");
_Static_assert(offsetof(MtpDeviceStorage, next) == offsetof(LIBMTP_devicestorage_t, next), "LIBMTP_devicestorage_t layout changed");
_Static_assert(offsetof(MtpDevice, storage) == offsetof(LIBMTP_mtpdevice_t, storage), "LIBMTP_mtpdevice_t layout changed");
_Static_assert(LIBMTP_FILETYPE_FOLDER == 0, "LIBMTP_FILETYPE_FOLDER changed");
#endif

#define MTP_PARENT_ROOT 0xFFFFFFFFU
#define MTP_FILETYPE_FOLDER 0

typedef uint16_t (*MtpDataPutFunc)(void *params, void *priv, uint32_t sendlen,
                                   unsigned char *data, uint32_t *putlen);

typedef struct {
    void *handle;
    void (*init)(void);
    int (*detect_raw_devices)(MtpRawDevice **, int *);
    MtpDevice *(*open_raw_device_uncached)(MtpRawDevice *);
    void (*release_device)(MtpDevice *);
    int (*get_storage)(MtpDevice *, int);
    char *(*get_friendlyname)(MtpDevice *);
    char *(*get_modelname)(MtpDevice *);
    char *(*get_serialnumber)(MtpDevice *);
    MtpFile *(*get_files_and_folders)(MtpDevice *, uint32_t, uint32_t);
    void (*destroy_file_t)(MtpFile *);
    int (*get_file_to_handler)(MtpDevice *, uint32_t, MtpDataPutFunc, void *, void *, void *);
    void (*clear_errorstack)(MtpDevice *);
} LibMtpApi;

static const char *const LIBMTP_CANDIDATES[] = {
    "@executable_path/lib/libmtp.9.dylib",
    "/opt/homebrew/lib/libmtp.9.dylib",
    "/usr/local/lib/libmtp.9.dylib",
    "/opt/local/lib/libmtp.9.dylib",
    NULL
};

static int load_libmtp(LibMtpApi *api) {
    memset(api, 0, sizeof(*api));
    for (int i = 0; LIBMTP_CANDIDATES[i] && !api->handle; i++) {
        api->handle = dlopen(LIBMTP_CANDIDATES[i], RTLD_LAZY | RTLD_LOCAL);
    }
    if (!api->handle) return 0;

    api->init = dlsym(api->handle, "LIBMTP_Init");
    api->detect_raw_devices = dlsym(api->handle, "LIBMTP_Detect_Raw_Devices");
    api->open_raw_device_uncached = dlsym(api->handle, "LIBMTP_Open_Raw_Device_Uncached");
    api->release_device = dlsym(api->handle, "LIBMTP_Release_Device");
    api->get_storage = dlsym(api->handle, "LIBMTP_Get_Storage");
    api->get_friendlyname = dlsym(api->handle, "LIBMTP_Get_Friendlyname");
    api->get_modelname = dlsym(api->handle, "LIBMTP_Get_Modelname");
    api->get_serialnumber = dlsym(api->handle, "LIBMTP_Get_Serialnumber");
    api->get_files_and_folders = dlsym(api->handle, "LIBMTP_Get_Files_And_Folders");
    api->destroy_file_t = dlsym(api->handle, "LIBMTP_destroy_file_t");
    api->get_file_to_handler = dlsym(api->handle, "LIBMTP_Get_File_To_Handler");
    api->clear_errorstack = dlsym(api->handle, "LIBMTP_Clear_Errorstack");

    if (!api->init || !api->detect_raw_devices || !api->open_raw_device_uncached ||
        !api->release_device || !api->get_storage || !api->get_files_and_folders ||
        !api->destroy_file_t || !api->get_file_to_handler) {
        dlclose(api->handle);
        api->handle = NULL;
        return 0;
    }
    api->init();
    return 1;
}

static void unload_libmtp(LibMtpApi *api) {
    if (api->handle) dlclose(api->handle);
    api->handle = NULL;
}

static void free_mtp_file_list(const LibMtpApi *api, MtpFile *list) {
    while (list) {
        MtpFile *next = list->next;
        api->destroy_file_t(list);
        list = next;
    }
}

static char *format_label(const MtpRawDevice *raw, const char *friendly, const char *model) {
    if (friendly && *friendly) return xstrdup(friendly);
    if (model && *model) return xstrdup(model);
    if (raw->device_entry.vendor && raw->device_entry.product) {
        return xprintf("%s %s", raw->device_entry.vendor, raw->device_entry.product);
    }
    if (raw->device_entry.product) return xstrdup(raw->device_entry.product);
    return xstrdup("Portable device");
}

static char *busdev_id(const MtpRawDevice *raw) {
    return xprintf("libmtp:busdev:%u:%u", raw->bus_location, (unsigned)raw->devnum);
}

static void list_devices(EntryList *out) {
    LibMtpApi api;
    if (!load_libmtp(&api)) return;

    MtpRawDevice *raws = NULL;
    int count = 0;
    if (api.detect_raw_devices(&raws, &count) != 0 || count <= 0 || !raws) {
        free(raws);
        unload_libmtp(&api);
        return;
    }

    for (int i = 0; i < count; i++) {
        char *friendly = NULL;
        char *model = NULL;
        char *serial = NULL;
        MtpDevice *dev = api.open_raw_device_uncached(&raws[i]);
        if (dev) {
            if (api.get_friendlyname) friendly = api.get_friendlyname(dev);
            if (api.get_modelname) model = api.get_modelname(dev);
            if (api.get_serialnumber) serial = api.get_serialnumber(dev);
            api.release_device(dev);
        }
        /* A device claimed by another app is still listed so `list` can explain the conflict. */
        char *id = (serial && *serial) ? xprintf("libmtp:serial:%s", serial) : busdev_id(&raws[i]);
        entries_push(out, id, format_label(&raws[i], friendly, model), 0);
        free(friendly);
        free(model);
        free(serial);
    }

    free(raws);
    unload_libmtp(&api);
}

static MtpDevice *open_by_id(const LibMtpApi *api, const char *device_id, int *busy) {
    *busy = 0;
    MtpRawDevice *raws = NULL;
    int count = 0;
    if (api->detect_raw_devices(&raws, &count) != 0 || count <= 0 || !raws) {
        free(raws);
        return NULL;
    }

    MtpDevice *matched = NULL;
    if (strncmp(device_id, "libmtp:busdev:", 14) == 0) {
        unsigned bus = 0, devnum = 0;
        char trailing = 0;
        if (sscanf(device_id + 14, "%u:%u%c", &bus, &devnum, &trailing) == 2) {
            for (int i = 0; i < count; i++) {
                if (raws[i].bus_location == bus && raws[i].devnum == devnum) {
                    matched = api->open_raw_device_uncached(&raws[i]);
                    if (!matched) *busy = 1;
                    break;
                }
            }
        }
    } else if (strncmp(device_id, "libmtp:serial:", 14) == 0) {
        const char *target_serial = device_id + 14;
        for (int i = 0; i < count && !matched; i++) {
            MtpDevice *dev = api->open_raw_device_uncached(&raws[i]);
            if (!dev) {
                *busy = 1;
                continue;
            }
            char *serial = api->get_serialnumber ? api->get_serialnumber(dev) : NULL;
            if (serial && strcmp(serial, target_serial) == 0) matched = dev;
            else api->release_device(dev);
            free(serial);
        }
    }

    free(raws);
    if (matched) *busy = 0;
    return matched;
}

static int open_or_fail(LibMtpApi *api, const char *device_id, MtpDevice **dev) {
    if (strncmp(device_id, "libmtp:", 7) != 0) {
        fail_message(ERR_STORAGE_UNAVAILABLE);
        return 0;
    }
    if (!load_libmtp(api)) {
        fail_message(ERR_STORAGE_UNAVAILABLE);
        return 0;
    }
    int busy = 0;
    *dev = open_by_id(api, device_id, &busy);
    if (!*dev) {
        fail_message(busy ? ERR_DEVICE_BUSY : ERR_STORAGE_UNAVAILABLE);
        unload_libmtp(api);
        return 0;
    }
    return 1;
}

static MtpFile *find_folder_ci(MtpFile *list, const char *name) {
    for (MtpFile *cur = list; cur != NULL; cur = cur->next) {
        if (cur->filetype == MTP_FILETYPE_FOLDER && cur->filename &&
            strcasecmp(cur->filename, name) == 0) {
            return cur;
        }
    }
    return NULL;
}

static int list_telemetry(const char *device_id) {
    LibMtpApi api;
    MtpDevice *dev = NULL;
    if (!open_or_fail(&api, device_id, &dev)) return 1;

    if (api.get_storage(dev, 0) != 0 || !dev->storage) {
        fail_message(ERR_STORAGE_UNAVAILABLE);
        api.release_device(dev);
        unload_libmtp(&api);
        return 1;
    }

    EntryList files = { 0 };
    size_t names_cap = 256, names_len = 0;
    char *storage_names = calloc(names_cap, 1);
    if (!storage_names) abort();
    int found = 0;
    int saw_ptp_folders = 0;
    const char *parts[3] = { "Download", "ApexDrive", "Telemetry" };

    for (MtpDeviceStorage *s = dev->storage; s != NULL; s = s->next) {
        const char *sname = (s->StorageDescription && *s->StorageDescription)
            ? s->StorageDescription
            : (s->VolumeIdentifier && *s->VolumeIdentifier ? s->VolumeIdentifier : "");
        if (*sname) {
            size_t needed = names_len + strlen(sname) + 3;
            if (needed > names_cap) {
                while (needed > names_cap) names_cap *= 2;
                char *grown = realloc(storage_names, names_cap);
                if (!grown) abort();
                storage_names = grown;
            }
            if (names_len > 0) {
                memcpy(storage_names + names_len, ", ", 2);
                names_len += 2;
            }
            memcpy(storage_names + names_len, sname, strlen(sname));
            names_len += strlen(sname);
            storage_names[names_len] = '\0';
        }

        uint32_t parent_id = MTP_PARENT_ROOT;
        int branch_ok = 1;
        for (int depth = 0; depth < 3; depth++) {
            MtpFile *list = api.get_files_and_folders(dev, s->id, parent_id);
            if (!list) {
                if (api.clear_errorstack) api.clear_errorstack(dev);
                branch_ok = 0;
                break;
            }
            if (depth == 0 && (find_folder_ci(list, "DCIM") || find_folder_ci(list, "Pictures"))) {
                saw_ptp_folders = 1;
            }
            MtpFile *match = find_folder_ci(list, parts[depth]);
            if (!match) {
                free_mtp_file_list(&api, list);
                branch_ok = 0;
                break;
            }
            parent_id = match->item_id;
            free_mtp_file_list(&api, list);
        }
        if (!branch_ok) continue;

        found = 1;
        MtpFile *tel_list = api.get_files_and_folders(dev, s->id, parent_id);
        if (!tel_list && api.clear_errorstack) api.clear_errorstack(dev);
        size_t count = 0;
        for (MtpFile *f = tel_list; f != NULL; f = f->next) {
            if (++count > MAX_FOLDER_OBJECTS) {
                fail_message("Too many objects in this folder");
                free_mtp_file_list(&api, tel_list);
                free(storage_names);
                entries_free(&files);
                api.release_device(dev);
                unload_libmtp(&api);
                return 1;
            }
            if (f->filetype == MTP_FILETYPE_FOLDER || !f->filename) continue;
            entries_push(&files, xprintf("libmtp:%u", f->item_id), xstrdup(f->filename), (int64_t)f->filesize);
        }
        free_mtp_file_list(&api, tel_list);
    }

    api.release_device(dev);
    unload_libmtp(&api);

    if (!found) {
        if (saw_ptp_folders) {
            fail_message(ERR_PTP_MODE);
        } else {
            fprintf(g_err,
                    "Download/ApexDrive/Telemetry was not found. Finish a ride and open ApexDrive to publish saved sessions. Visible phone storage: %s",
                    storage_names);
            fflush(g_err);
        }
        free(storage_names);
        entries_free(&files);
        return 1;
    }

    print_entries_json(&files);
    free(storage_names);
    entries_free(&files);
    return 0;
}

static uint16_t stream_handler(void *params, void *priv, uint32_t sendlen,
                               unsigned char *data, uint32_t *putlen) {
    (void)params;
    int *write_err = (int *)priv;
    if (write_all_stdout(data, sendlen) != 0) {
        *write_err = 1;
        *putlen = 0;
        return 1; /* LIBMTP_HANDLER_RETURN_ERROR */
    }
    *putlen = sendlen;
    return 0; /* LIBMTP_HANDLER_RETURN_OK */
}

static int read_object(const char *device_id, const char *entry_id) {
    if (strncmp(entry_id, "libmtp:", 7) != 0 || !entry_id[7] ||
        entry_id[7] < '0' || entry_id[7] > '9') {
        fail_message("Invalid phone object ID.");
        return 1;
    }
    errno = 0;
    char *endp = NULL;
    unsigned long long parsed = strtoull(entry_id + 7, &endp, 10);
    if (errno != 0 || !endp || *endp != '\0' || parsed > UINT32_MAX) {
        fail_message("Invalid phone object ID.");
        return 1;
    }

    LibMtpApi api;
    MtpDevice *dev = NULL;
    if (!open_or_fail(&api, device_id, &dev)) return 1;

    int write_err = 0;
    int rc = api.get_file_to_handler(dev, (uint32_t)parsed, stream_handler, &write_err, NULL, NULL);
    fflush(g_out);
    api.release_device(dev);
    unload_libmtp(&api);

    if (rc != 0 || write_err) {
        fail_message("USB copy interrupted. Check the phone connection.");
        return 1;
    }
    return 0;
}

/* ---------------- CLI Dispatcher ---------------- */

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    redirect_library_output();

    if (argc == 2 && strcmp(argv[1], "devices") == 0) {
        EntryList devices = { 0 };
        list_devices(&devices);
        print_entries_json(&devices);
        entries_free(&devices);
        return 0;
    }

    if (argc < 3 || (strcmp(argv[1], "list") != 0 && strcmp(argv[1], "read") != 0)) {
        fail_message("Expected devices, list or read");
        return 1;
    }

    if (strcmp(argv[1], "list") == 0) return list_telemetry(argv[2]);

    if (argc != 4) {
        fail_message("Missing object ID");
        return 1;
    }
    return read_object(argv[2], argv[3]);
}
