/*
 * Read-only Linux MTP / GVFS bridge for Apex Telemetry.
 * Mirrors native/WpdReader.cs CLI contract:
 *   MtpReader devices
 *   MtpReader list <deviceId>
 *   MtpReader read <deviceId> <entryId>
 *
 * No remote create, write, rename, move, or delete operations are implemented.
 * Primary transport uses GIO/GVFS (coexisting cleanly with desktop file managers
 * such as Cinnamon/Nemo, GNOME/Nautilus, MATE/Caja, XFCE/Thunar).
 * When GVFS exposes no MTP/PTP devices (e.g., KDE or minimal WMs without GVFS),
 * falls back to libmtp.so.9 loaded dynamically at runtime via dlopen.
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <gio/gio.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_FOLDER_OBJECTS 100000
#define READ_CHUNK_SIZE 65536
#define MOUNT_TIMEOUT_SEC 20

static const char *ERR_STORAGE_UNAVAILABLE =
    "Phone storage is unavailable. Unlock the phone and select File transfer.";
static const char *ERR_PTP_MODE =
    "The phone is using Photo transfer (PTP), which exposes only photos. On the phone choose USB mode File transfer / Android Auto, keep it unlocked, and wait for Internal storage to appear. Then run Sync again.";

static FILE *g_out = NULL;
static int g_null_fd = -1;

/* Keep stdout reserved exclusively for JSON / binary payload bytes. */
static void redirect_library_stdout(void) {
    int saved = dup(STDOUT_FILENO);
    if (saved < 0) {
        g_out = stdout;
        return;
    }
    g_null_fd = open("/dev/null", O_WRONLY);
    if (g_null_fd >= 0) {
        dup2(g_null_fd, STDOUT_FILENO);
    } else {
        dup2(STDERR_FILENO, STDOUT_FILENO);
    }
    g_out = fdopen(saved, "wb");
    if (!g_out) {
        dup2(saved, STDOUT_FILENO);
        close(saved);
        g_out = stdout;
    }
}

typedef struct {
    char *id;
    char *name;
    int64_t size;
    gboolean is_dir;
} Entry;

static void entry_clear(gpointer data) {
    Entry *e = (Entry *)data;
    g_free(e->id);
    g_free(e->name);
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

static void print_entries_json(const GArray *entries) {
    fputc('[', g_out);
    for (guint i = 0; i < entries->len; i++) {
        const Entry *e = &g_array_index(entries, Entry, i);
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

static gboolean is_mtp_or_ptp_uri(const char *uri) {
    if (!uri) return FALSE;
    return g_ascii_strncasecmp(uri, "mtp://", 6) == 0 ||
           g_ascii_strncasecmp(uri, "gphoto2://", 10) == 0;
}

static gboolean is_ptp_uri(const char *uri) {
    return uri && g_ascii_strncasecmp(uri, "gphoto2://", 10) == 0;
}

static char *normalize_uri(const char *uri) {
    if (!uri) return g_strdup("");
    size_t len = strlen(uri);
    while (len > 0 && uri[len - 1] == '/') {
        /* Keep scheme:// alone if path was empty */
        if (len >= 3 && uri[len - 2] == '/' && uri[len - 3] == ':') break;
        len--;
    }
    return g_strndup(uri, len);
}

static gboolean uri_matches(const char *a, const char *b) {
    char *na = normalize_uri(a);
    char *nb = normalize_uri(b);
    gboolean eq = g_strcmp0(na, nb) == 0;
    g_free(na);
    g_free(nb);
    return eq;
}

static gboolean has_dot_dot_segment(const char *uri) {
    if (!uri) return TRUE;
    if (strstr(uri, "/../") || g_str_has_suffix(uri, "/..") || strchr(uri, '\\')) return TRUE;
    char *unescaped = g_uri_unescape_string(uri, NULL);
    gboolean bad = !unescaped || strstr(unescaped, "/../") || g_str_has_suffix(unescaped, "/..") || strchr(unescaped, '\\');
    g_free(unescaped);
    return bad;
}

static gboolean uri_belongs_to_device(const char *entry_uri, const char *device_uri) {
    if (!entry_uri || !device_uri) return FALSE;
    if (has_dot_dot_segment(entry_uri)) return FALSE;
    char *ne = normalize_uri(entry_uri);
    char *nd = normalize_uri(device_uri);
    size_t dlen = strlen(nd);
    gboolean ok = dlen > 0 && g_str_has_prefix(ne, nd) && (ne[dlen] == '\0' || ne[dlen] == '/');
    g_free(ne);
    g_free(nd);
    return ok;
}

/* ---------------- Tier 1: GIO / GVFS ---------------- */

static void pump_main_context(void) {
    GMainContext *ctx = g_main_context_default();
    for (int i = 0; i < 16 && g_main_context_pending(ctx); i++) {
        g_main_context_iteration(ctx, FALSE);
    }
}

typedef struct {
    GMainLoop *loop;
    gboolean done;
    gboolean ok;
    GError *error;
} MountState;

static gboolean on_mount_timeout(gpointer user_data) {
    MountState *st = (MountState *)user_data;
    if (!st->done) {
        st->done = TRUE;
        st->ok = FALSE;
        g_set_error_literal(&st->error, G_IO_ERROR, G_IO_ERROR_TIMED_OUT,
                            "The phone stopped responding. Check the USB connection.");
        g_main_loop_quit(st->loop);
    }
    return G_SOURCE_REMOVE;
}

static void on_volume_mount_cb(GObject *source, GAsyncResult *res, gpointer user_data) {
    MountState *st = (MountState *)user_data;
    if (!st->done) {
        st->done = TRUE;
        st->ok = g_volume_mount_finish(G_VOLUME(source), res, &st->error);
        g_main_loop_quit(st->loop);
    }
}

static void on_file_mount_cb(GObject *source, GAsyncResult *res, gpointer user_data) {
    MountState *st = (MountState *)user_data;
    if (!st->done) {
        st->done = TRUE;
        st->ok = g_file_mount_enclosing_volume_finish(G_FILE(source), res, &st->error);
        g_main_loop_quit(st->loop);
    }
}

static gboolean gvfs_devices(GArray *out) {
    GVolumeMonitor *vm = g_volume_monitor_get();
    if (!vm) return FALSE;
    pump_main_context();

    GHashTable *seen_uris = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, NULL);
    GHashTable *seen_vols = g_hash_table_new(g_direct_hash, g_direct_equal);

    GList *mounts = g_volume_monitor_get_mounts(vm);
    for (GList *l = mounts; l != NULL; l = l->next) {
        GMount *m = G_MOUNT(l->data);
        GFile *root = g_mount_get_root(m);
        if (!root) continue;
        char *uri = g_file_get_uri(root);
        if (is_mtp_or_ptp_uri(uri)) {
            char *norm = normalize_uri(uri);
            if (!g_hash_table_contains(seen_uris, norm)) {
                g_hash_table_add(seen_uris, norm);
                char *name = g_mount_get_name(m);
                Entry e = {
                    .id = g_strdup_printf("gvfs:%s", uri),
                    .name = name && *name ? name : g_strdup("Portable device"),
                    .size = 0,
                    .is_dir = TRUE
                };
                if (!name || !*name) g_free(name);
                g_array_append_val(out, e);
            } else {
                g_free(norm);
            }
            GVolume *vol = g_mount_get_volume(m);
            if (vol) {
                g_hash_table_add(seen_vols, vol);
                g_object_unref(vol);
            }
        }
        g_free(uri);
        g_object_unref(root);
    }
    g_list_free_full(mounts, g_object_unref);

    GList *volumes = g_volume_monitor_get_volumes(vm);
    for (GList *l = volumes; l != NULL; l = l->next) {
        GVolume *v = G_VOLUME(l->data);
        if (g_hash_table_contains(seen_vols, v)) continue;
        GMount *existing = g_volume_get_mount(v);
        if (existing) {
            g_object_unref(existing);
            continue;
        }
        GFile *act = g_volume_get_activation_root(v);
        if (act) {
            char *uri = g_file_get_uri(act);
            if (is_mtp_or_ptp_uri(uri)) {
                char *norm = normalize_uri(uri);
                if (!g_hash_table_contains(seen_uris, norm)) {
                    g_hash_table_add(seen_uris, norm);
                    char *name = g_volume_get_name(v);
                    Entry e = {
                        .id = g_strdup_printf("gvfs:%s", uri),
                        .name = name && *name ? name : g_strdup("Portable device"),
                        .size = 0,
                        .is_dir = TRUE
                    };
                    if (!name || !*name) g_free(name);
                    g_array_append_val(out, e);
                } else {
                    g_free(norm);
                }
            }
            g_free(uri);
            g_object_unref(act);
        }
    }
    g_list_free_full(volumes, g_object_unref);

    g_hash_table_destroy(seen_uris);
    g_hash_table_destroy(seen_vols);
    g_object_unref(vm);
    return out->len > 0;
}

static GFile *gvfs_ensure_mounted(const char *uri, GError **err_out) {
    GVolumeMonitor *vm = g_volume_monitor_get();
    pump_main_context();

    GFile *mounted_root = NULL;
    GList *mounts = g_volume_monitor_get_mounts(vm);
    for (GList *l = mounts; l != NULL && !mounted_root; l = l->next) {
        GMount *m = G_MOUNT(l->data);
        GFile *root = g_mount_get_root(m);
        if (root) {
            char *muri = g_file_get_uri(root);
            if (uri_matches(muri, uri)) {
                mounted_root = g_object_ref(root);
            }
            g_free(muri);
            if (!mounted_root) {
                GVolume *vol = g_mount_get_volume(m);
                if (vol) {
                    GFile *act = g_volume_get_activation_root(vol);
                    if (act) {
                        char *auri = g_file_get_uri(act);
                        if (uri_matches(auri, uri)) {
                            mounted_root = g_object_ref(root);
                        }
                        g_free(auri);
                        g_object_unref(act);
                    }
                    g_object_unref(vol);
                }
            }
            g_object_unref(root);
        }
    }
    g_list_free_full(mounts, g_object_unref);
    if (mounted_root) {
        g_object_unref(vm);
        return mounted_root;
    }

    GVolume *target_vol = NULL;
    GList *volumes = g_volume_monitor_get_volumes(vm);
    for (GList *l = volumes; l != NULL && !target_vol; l = l->next) {
        GVolume *v = G_VOLUME(l->data);
        GFile *act = g_volume_get_activation_root(v);
        if (act) {
            char *vuri = g_file_get_uri(act);
            if (uri_matches(vuri, uri)) {
                target_vol = g_object_ref(v);
            }
            g_free(vuri);
            g_object_unref(act);
        }
    }
    g_list_free_full(volumes, g_object_unref);

    MountState st = {
        .loop = g_main_loop_new(NULL, FALSE),
        .done = FALSE,
        .ok = FALSE,
        .error = NULL
    };
    guint timer = g_timeout_add_seconds(MOUNT_TIMEOUT_SEC, on_mount_timeout, &st);

    if (target_vol) {
        g_volume_mount(target_vol, G_MOUNT_MOUNT_NONE, NULL, NULL, on_volume_mount_cb, &st);
        g_main_loop_run(st.loop);
        g_source_remove(timer);
        if (!st.ok && st.error && !g_error_matches(st.error, G_IO_ERROR, G_IO_ERROR_ALREADY_MOUNTED)) {
            g_propagate_error(err_out, st.error);
            g_main_loop_unref(st.loop);
            g_object_unref(target_vol);
            g_object_unref(vm);
            return NULL;
        }
        g_clear_error(&st.error);
        GMount *m = g_volume_get_mount(target_vol);
        if (m) {
            mounted_root = g_mount_get_root(m);
            g_object_unref(m);
        }
        g_object_unref(target_vol);
    } else {
        GFile *f = g_file_new_for_uri(uri);
        g_file_mount_enclosing_volume(f, G_MOUNT_MOUNT_NONE, NULL, NULL, on_file_mount_cb, &st);
        g_main_loop_run(st.loop);
        g_source_remove(timer);
        if (!st.ok && st.error && !g_error_matches(st.error, G_IO_ERROR, G_IO_ERROR_ALREADY_MOUNTED)) {
            g_propagate_error(err_out, st.error);
            g_main_loop_unref(st.loop);
            g_object_unref(f);
            g_object_unref(vm);
            return NULL;
        }
        g_clear_error(&st.error);
        mounted_root = f;
    }

    g_main_loop_unref(st.loop);
    g_object_unref(vm);
    if (!mounted_root) mounted_root = g_file_new_for_uri(uri);
    return mounted_root;
}

static gboolean gvfs_children(GFile *parent, GArray *out, GError **err_out) {
    GFileEnumerator *en = g_file_enumerate_children(
        parent,
        "standard::name,standard::display-name,standard::type,standard::size",
        G_FILE_QUERY_INFO_NONE,
        NULL,
        err_out
    );
    if (!en) return FALSE;

    GError *err = NULL;
    while (TRUE) {
        GFileInfo *info = g_file_enumerator_next_file(en, NULL, &err);
        if (!info) {
            if (err) {
                g_propagate_error(err_out, err);
                g_object_unref(en);
                return FALSE;
            }
            break;
        }
        GFile *child = g_file_enumerator_get_child(en, info);
        if (child) {
            const char *disp = g_file_info_get_display_name(info);
            const char *raw = g_file_info_get_name(info);
            const char *label = (disp && *disp) ? disp : (raw ? raw : "");
            char *child_uri = g_file_get_uri(child);
            GFileType ftype = g_file_info_get_file_type(info);
            goffset sz = g_file_info_get_size(info);

            Entry e = {
                .id = g_strdup_printf("gvfs:%s", child_uri),
                .name = g_strdup(label),
                .size = (int64_t)(sz > 0 ? sz : 0),
                .is_dir = (ftype == G_FILE_TYPE_DIRECTORY)
            };
            g_array_append_val(out, e);
            g_free(child_uri);
            g_object_unref(child);
        }
        g_object_unref(info);
        if (out->len > MAX_FOLDER_OBJECTS) {
            g_set_error_literal(err_out, G_IO_ERROR, G_IO_ERROR_FAILED,
                                "Too many objects in this folder");
            g_object_unref(en);
            return FALSE;
        }
    }

    g_file_enumerator_close(en, NULL, NULL);
    g_object_unref(en);
    return TRUE;
}

static const Entry *find_child_ci(const GArray *entries, const char *target, gboolean require_dir) {
    for (guint i = 0; i < entries->len; i++) {
        const Entry *e = &g_array_index(entries, Entry, i);
        if (require_dir && !e->is_dir) continue;
        if (g_ascii_strcasecmp(e->name, target) == 0) return e;
    }
    return NULL;
}

static int gvfs_list(const char *uri) {
    if (!is_mtp_or_ptp_uri(uri)) {
        fprintf(stderr, "Unsupported device URI");
        return 1;
    }

    GError *err = NULL;
    GFile *root = gvfs_ensure_mounted(uri, &err);
    if (!root) {
        fprintf(stderr, "%s", err ? err->message : ERR_STORAGE_UNAVAILABLE);
        g_clear_error(&err);
        return 1;
    }

    GArray *storage = g_array_new(FALSE, TRUE, sizeof(Entry));
    g_array_set_clear_func(storage, entry_clear);
    if (!gvfs_children(root, storage, &err)) {
        fprintf(stderr, "%s", err ? err->message : ERR_STORAGE_UNAVAILABLE);
        g_clear_error(&err);
        g_array_unref(storage);
        g_object_unref(root);
        return 1;
    }
    g_object_unref(root);

    if (storage->len == 0) {
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        g_array_unref(storage);
        return 1;
    }

    GArray *files = g_array_new(FALSE, TRUE, sizeof(Entry));
    g_array_set_clear_func(files, entry_clear);
    gboolean found = FALSE;
    gboolean saw_ptp_folders = is_ptp_uri(uri);

    const char *parts[3] = { "Download", "ApexDrive", "Telemetry" };
    for (guint i = 0; i < storage->len; i++) {
        const Entry *s = &g_array_index(storage, Entry, i);
        if (g_ascii_strcasecmp(s->name, "DCIM") == 0 ||
            g_ascii_strcasecmp(s->name, "Pictures") == 0) {
            saw_ptp_folders = TRUE;
        }
        if (!s->is_dir) continue;

        char *cur_uri = g_strdup(s->id + 5); /* strip gvfs: */
        gboolean branch_ok = TRUE;
        for (int depth = 0; depth < 3; depth++) {
            GFile *cur_file = g_file_new_for_uri(cur_uri);
            GArray *children = g_array_new(FALSE, TRUE, sizeof(Entry));
            g_array_set_clear_func(children, entry_clear);
            GError *sub_err = NULL;
            gboolean ok = gvfs_children(cur_file, children, &sub_err);
            g_object_unref(cur_file);

            if (!ok) {
                g_clear_error(&sub_err);
                g_array_unref(children);
                branch_ok = FALSE;
                break;
            }
            if (depth == 0) {
                if (find_child_ci(children, "DCIM", TRUE) ||
                    find_child_ci(children, "Pictures", TRUE)) {
                    saw_ptp_folders = TRUE;
                }
            }
            const Entry *match = find_child_ci(children, parts[depth], TRUE);
            if (!match) {
                g_array_unref(children);
                branch_ok = FALSE;
                break;
            }
            g_free(cur_uri);
            cur_uri = g_strdup(match->id + 5);
            g_array_unref(children);
        }

        if (branch_ok) {
            GFile *tel_dir = g_file_new_for_uri(cur_uri);
            GArray *tel_entries = g_array_new(FALSE, TRUE, sizeof(Entry));
            g_array_set_clear_func(tel_entries, entry_clear);
            if (!gvfs_children(tel_dir, tel_entries, &err)) {
                fprintf(stderr, "%s", err ? err->message : "Unable to read Telemetry folder.");
                g_clear_error(&err);
                g_object_unref(tel_dir);
                g_array_unref(tel_entries);
                g_free(cur_uri);
                g_array_unref(files);
                g_array_unref(storage);
                return 1;
            }
            g_object_unref(tel_dir);
            found = TRUE;
            for (guint j = 0; j < tel_entries->len; j++) {
                const Entry *item = &g_array_index(tel_entries, Entry, j);
                if (item->is_dir) continue;
                Entry copy = {
                    .id = g_strdup(item->id),
                    .name = g_strdup(item->name),
                    .size = item->size,
                    .is_dir = FALSE
                };
                g_array_append_val(files, copy);
            }
            g_array_unref(tel_entries);
        }
        g_free(cur_uri);
    }

    if (!found) {
        if (saw_ptp_folders) {
            fprintf(stderr, "%s", ERR_PTP_MODE);
        } else {
            GString *names = g_string_new("");
            for (guint i = 0; i < storage->len; i++) {
                const Entry *s = &g_array_index(storage, Entry, i);
                if (!s->name || !*s->name) continue;
                if (names->len > 0) g_string_append(names, ", ");
                g_string_append(names, s->name);
            }
            fprintf(stderr,
                    "Download/ApexDrive/Telemetry was not found. Finish a ride and open ApexDrive to publish saved sessions. Visible phone storage: %s",
                    names->str);
            g_string_free(names, TRUE);
        }
        g_array_unref(files);
        g_array_unref(storage);
        return 1;
    }

    print_entries_json(files);
    g_array_unref(files);
    g_array_unref(storage);
    return 0;
}

static int gvfs_read(const char *device_uri, const char *entry_uri) {
    if (!is_mtp_or_ptp_uri(device_uri) || !is_mtp_or_ptp_uri(entry_uri) ||
        has_dot_dot_segment(device_uri) || has_dot_dot_segment(entry_uri)) {
        fprintf(stderr, "Invalid phone object URI.");
        return 1;
    }

    GError *err = NULL;
    GFile *root = gvfs_ensure_mounted(device_uri, &err);
    if (!root) {
        fprintf(stderr, "%s", err ? err->message : ERR_STORAGE_UNAVAILABLE);
        g_clear_error(&err);
        return 1;
    }
    char *mounted_uri = g_file_get_uri(root);
    gboolean valid_scope = uri_belongs_to_device(entry_uri, device_uri) ||
                           uri_belongs_to_device(entry_uri, mounted_uri);
    g_free(mounted_uri);
    g_object_unref(root);
    if (!valid_scope) {
        fprintf(stderr, "Invalid phone object URI.");
        return 1;
    }

    GFile *file = g_file_new_for_uri(entry_uri);
    GFileInputStream *stream = g_file_read(file, NULL, &err);
    g_object_unref(file);
    if (!stream) {
        fprintf(stderr, "%s", err ? err->message : "USB copy interrupted. Check the phone connection.");
        g_clear_error(&err);
        return 1;
    }

    unsigned char buf[READ_CHUNK_SIZE];
    int status = 0;
    while (TRUE) {
        gssize n = g_input_stream_read(G_INPUT_STREAM(stream), buf, sizeof(buf), NULL, &err);
        if (n < 0) {
            fprintf(stderr, "%s", err ? err->message : "USB copy interrupted. Check the phone connection.");
            g_clear_error(&err);
            status = 1;
            break;
        }
        if (n == 0) break;
        if (write_all_stdout(buf, (size_t)n) != 0) {
            fprintf(stderr, "Failed to write USB file stream.");
            status = 1;
            break;
        }
    }

    fflush(g_out);
    g_input_stream_close(G_INPUT_STREAM(stream), NULL, NULL);
    g_object_unref(stream);
    return status;
}

/* ---------------- Tier 2: Optional runtime libmtp.so.9 fallback ---------------- */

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

#if defined(__LP64__) || defined(__x86_64__) || defined(__aarch64__)
_Static_assert(sizeof(MtpRawDevice) == 40, "Unexpected MtpRawDevice size");
_Static_assert(sizeof(MtpFile) == 56, "Unexpected MtpFile size");
#endif

#define MTP_PARENT_ROOT 0xFFFFFFFFU
#define MTP_FILETYPE_FOLDER 0
#define MTP_ERROR_NO_DEVICE_ATTACHED 5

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
    MtpError *(*get_errorstack)(MtpDevice *);
    void (*clear_errorstack)(MtpDevice *);
} LibMtpApi;

static gboolean load_libmtp(LibMtpApi *api) {
    memset(api, 0, sizeof(*api));
    api->handle = dlopen("libmtp.so.9", RTLD_LAZY);
    if (!api->handle) api->handle = dlopen("libmtp.so", RTLD_LAZY);
    if (!api->handle) return FALSE;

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
    api->get_errorstack = dlsym(api->handle, "LIBMTP_Get_Errorstack");
    api->clear_errorstack = dlsym(api->handle, "LIBMTP_Clear_Errorstack");

    if (!api->init || !api->detect_raw_devices || !api->open_raw_device_uncached ||
        !api->release_device || !api->get_storage || !api->get_files_and_folders ||
        !api->destroy_file_t || !api->get_file_to_handler) {
        dlclose(api->handle);
        api->handle = NULL;
        return FALSE;
    }
    api->init();
    return TRUE;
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

static char *format_libmtp_label(const MtpRawDevice *raw, const char *friendly, const char *model) {
    if (friendly && *friendly) return g_strdup(friendly);
    if (model && *model) return g_strdup(model);
    if (raw->device_entry.vendor && raw->device_entry.product) {
        return g_strdup_printf("%s %s", raw->device_entry.vendor, raw->device_entry.product);
    }
    if (raw->device_entry.product) return g_strdup(raw->device_entry.product);
    return g_strdup("Portable device");
}

static void libmtp_devices(GArray *out) {
    LibMtpApi api;
    if (!load_libmtp(&api)) return;

    MtpRawDevice *raws = NULL;
    int count = 0;
    int rc = api.detect_raw_devices(&raws, &count);
    if (rc != 0 || count <= 0 || !raws) {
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

        char *id = (serial && *serial)
            ? g_strdup_printf("libmtp:serial:%s", serial)
            : g_strdup_printf("libmtp:busdev:%u:%u", raws[i].bus_location, (unsigned)raws[i].devnum);
        Entry e = {
            .id = id,
            .name = format_libmtp_label(&raws[i], friendly, model),
            .size = 0,
            .is_dir = TRUE
        };
        g_array_append_val(out, e);
        free(friendly);
        free(model);
        free(serial);
    }

    free(raws);
    unload_libmtp(&api);
}

static MtpDevice *open_libmtp_by_id(const LibMtpApi *api, const char *device_id) {
    MtpRawDevice *raws = NULL;
    int count = 0;
    if (api->detect_raw_devices(&raws, &count) != 0 || count <= 0 || !raws) {
        return NULL;
    }

    MtpDevice *matched = NULL;
    if (g_str_has_prefix(device_id, "libmtp:busdev:")) {
        unsigned bus = 0, devnum = 0;
        if (sscanf(device_id + 14, "%u:%u", &bus, &devnum) == 2) {
            for (int i = 0; i < count; i++) {
                if (raws[i].bus_location == bus && raws[i].devnum == devnum) {
                    matched = api->open_raw_device_uncached(&raws[i]);
                    break;
                }
            }
        }
    } else if (g_str_has_prefix(device_id, "libmtp:serial:")) {
        const char *target_serial = device_id + 14;
        for (int i = 0; i < count; i++) {
            MtpDevice *dev = api->open_raw_device_uncached(&raws[i]);
            if (!dev) continue;
            char *serial = api->get_serialnumber ? api->get_serialnumber(dev) : NULL;
            if (serial && g_strcmp0(serial, target_serial) == 0) {
                free(serial);
                matched = dev;
                break;
            }
            free(serial);
            api->release_device(dev);
        }
    }

    free(raws);
    return matched;
}

static MtpFile *find_mtp_folder_ci(MtpFile *list, const char *name) {
    for (MtpFile *cur = list; cur != NULL; cur = cur->next) {
        if (cur->filetype == MTP_FILETYPE_FOLDER && cur->filename &&
            g_ascii_strcasecmp(cur->filename, name) == 0) {
            return cur;
        }
    }
    return NULL;
}

static int libmtp_list(const char *device_id) {
    LibMtpApi api;
    if (!load_libmtp(&api)) {
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        return 1;
    }

    MtpDevice *dev = open_libmtp_by_id(&api, device_id);
    if (!dev) {
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        unload_libmtp(&api);
        return 1;
    }

    if (api.get_storage(dev, 0) != 0 || !dev->storage) {
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        api.release_device(dev);
        unload_libmtp(&api);
        return 1;
    }

    GArray *files = g_array_new(FALSE, TRUE, sizeof(Entry));
    g_array_set_clear_func(files, entry_clear);
    GString *storage_names = g_string_new("");
    gboolean found = FALSE;
    gboolean saw_ptp_folders = FALSE;
    const char *parts[3] = { "Download", "ApexDrive", "Telemetry" };

    for (MtpDeviceStorage *s = dev->storage; s != NULL; s = s->next) {
        const char *sname = (s->StorageDescription && *s->StorageDescription)
            ? s->StorageDescription
            : (s->VolumeIdentifier && *s->VolumeIdentifier ? s->VolumeIdentifier : "");
        if (*sname) {
            if (storage_names->len > 0) g_string_append(storage_names, ", ");
            g_string_append(storage_names, sname);
        }

        uint32_t parent_id = MTP_PARENT_ROOT;
        gboolean branch_ok = TRUE;
        for (int depth = 0; depth < 3; depth++) {
            MtpFile *list = api.get_files_and_folders(dev, s->id, parent_id);
            if (!list) {
                branch_ok = FALSE;
                break;
            }
            if (depth == 0) {
                if (find_mtp_folder_ci(list, "DCIM") || find_mtp_folder_ci(list, "Pictures")) {
                    saw_ptp_folders = TRUE;
                }
            }
            MtpFile *match = find_mtp_folder_ci(list, parts[depth]);
            if (!match) {
                free_mtp_file_list(&api, list);
                branch_ok = FALSE;
                break;
            }
            parent_id = match->item_id;
            free_mtp_file_list(&api, list);
        }

        if (branch_ok) {
            found = TRUE;
            MtpFile *tel_list = api.get_files_and_folders(dev, s->id, parent_id);
            guint count = 0;
            for (MtpFile *f = tel_list; f != NULL; f = f->next) {
                if (++count > MAX_FOLDER_OBJECTS) {
                    fprintf(stderr, "Too many objects in this folder");
                    free_mtp_file_list(&api, tel_list);
                    g_string_free(storage_names, TRUE);
                    g_array_unref(files);
                    api.release_device(dev);
                    unload_libmtp(&api);
                    return 1;
                }
                if (f->filetype == MTP_FILETYPE_FOLDER || !f->filename) continue;
                Entry e = {
                    .id = g_strdup_printf("libmtp:%u", f->item_id),
                    .name = g_strdup(f->filename),
                    .size = (int64_t)f->filesize,
                    .is_dir = FALSE
                };
                g_array_append_val(files, e);
            }
            free_mtp_file_list(&api, tel_list);
        }
    }

    api.release_device(dev);
    unload_libmtp(&api);

    if (!found) {
        if (saw_ptp_folders) {
            fprintf(stderr, "%s", ERR_PTP_MODE);
        } else {
            fprintf(stderr,
                    "Download/ApexDrive/Telemetry was not found. Finish a ride and open ApexDrive to publish saved sessions. Visible phone storage: %s",
                    storage_names->str);
        }
        g_string_free(storage_names, TRUE);
        g_array_unref(files);
        return 1;
    }

    print_entries_json(files);
    g_string_free(storage_names, TRUE);
    g_array_unref(files);
    return 0;
}

static uint16_t mtp_stream_handler(void *params, void *priv, uint32_t sendlen,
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

static int libmtp_read(const char *device_id, const char *entry_id) {
    if (!g_str_has_prefix(entry_id, "libmtp:")) {
        fprintf(stderr, "Invalid phone object ID.");
        return 1;
    }
    const char *num_str = entry_id + 7;
    if (!*num_str) {
        fprintf(stderr, "Invalid phone object ID.");
        return 1;
    }
    errno = 0;
    char *endp = NULL;
    unsigned long parsed = strtoul(num_str, &endp, 10);
    if (errno != 0 || !endp || *endp != '\0' || parsed > UINT32_MAX) {
        fprintf(stderr, "Invalid phone object ID.");
        return 1;
    }

    LibMtpApi api;
    if (!load_libmtp(&api)) {
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        return 1;
    }

    MtpDevice *dev = open_libmtp_by_id(&api, device_id);
    if (!dev) {
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        unload_libmtp(&api);
        return 1;
    }

    int write_err = 0;
    int rc = api.get_file_to_handler(dev, (uint32_t)parsed, mtp_stream_handler, &write_err, NULL, NULL);
    fflush(g_out);

    if (rc != 0 || write_err) {
        fprintf(stderr, "USB copy interrupted. Check the phone connection.");
        api.release_device(dev);
        unload_libmtp(&api);
        return 1;
    }

    api.release_device(dev);
    unload_libmtp(&api);
    return 0;
}

/* ---------------- CLI Dispatcher ---------------- */

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    redirect_library_stdout();

    if (argc == 2 && strcmp(argv[1], "devices") == 0) {
        GArray *devices = g_array_new(FALSE, TRUE, sizeof(Entry));
        g_array_set_clear_func(devices, entry_clear);
        if (!gvfs_devices(devices)) {
            libmtp_devices(devices);
        }
        print_entries_json(devices);
        g_array_unref(devices);
        return 0;
    }

    if (argc < 3 || (strcmp(argv[1], "list") != 0 && strcmp(argv[1], "read") != 0)) {
        fprintf(stderr, "Expected devices, list or read");
        return 1;
    }

    const char *cmd = argv[1];
    const char *device_id = argv[2];

    if (strcmp(cmd, "list") == 0) {
        if (g_str_has_prefix(device_id, "gvfs:")) {
            return gvfs_list(device_id + 5);
        }
        if (g_str_has_prefix(device_id, "libmtp:")) {
            return libmtp_list(device_id);
        }
        fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
        return 1;
    }

    if (argc != 4) {
        fprintf(stderr, "Missing object ID");
        return 1;
    }
    const char *entry_id = argv[3];

    if (g_str_has_prefix(device_id, "gvfs:")) {
        if (!g_str_has_prefix(entry_id, "gvfs:")) {
            fprintf(stderr, "Invalid phone object URI.");
            return 1;
        }
        return gvfs_read(device_id + 5, entry_id + 5);
    }
    if (g_str_has_prefix(device_id, "libmtp:")) {
        return libmtp_read(device_id, entry_id);
    }

    fprintf(stderr, "%s", ERR_STORAGE_UNAVAILABLE);
    return 1;
}
