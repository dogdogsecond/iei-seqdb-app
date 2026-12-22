# IEI-SeqDB — Data-Separated Demo (Mount Edition)

Public de-identified, read-only IEI-SeqDB interface with **code/image and data separated**.

- **This repository and the Docker image contain NO database (`iei.sqlite`).**
- Data is supplied separately through a mounted folder (SciLifeLab Serve persistent volume),
  e.g. `project-vol/iei.sqlite` mounted at `/data` → read by the app as `/data/iei.sqlite`.
- If no database is mounted, the app still starts and shows an **empty shell** (0 records + a clear banner).
- Replace `iei.sqlite` in the mounted volume and refresh the page to update data — no image rebuild needed.

> Only publicly available, non-personal and non-sensitive data may be mounted. Do **not** upload
> personal data, patient-related data, user data, or any other sensitive data to this app or to
> SciLifeLab Serve persistent volumes. (The demo/test dataset is synthetic.)

**Links**: GitHub `https://github.com/dogdogsecond/iei-seqdb-app` · Docker Hub `docker.io/752900326/iei-seqdb-app:v20261222-mount1`

## Repository contents

```text
Dockerfile                 nginx:1.27-alpine, UID 1000 appuser, port 8080, creates /data
nginx.conf                 serves /app/web; /iei.sqlite → /data/iei.sqlite with empty.sqlite fallback
start-script.sh            starts nginx in foreground
app.js / index.html / styles.css / review-center.* / sql-wasm.* / sql.js-LICENSE
empty.sqlite               schema-only SQLite (all business tables 0 rows) used as empty-shell fallback
README.md
```

No `iei.sqlite` is included.

## Run locally

### 1) Empty shell (no data)

```bash
docker buildx build --platform linux/amd64 --load -t iei-seqdb-mount:local .
docker run --rm -p 127.0.0.1:8090:8080 iei-seqdb-mount:local
# open http://127.0.0.1:8090/  → stats 0/0/0 + "Database not loaded" banner
```

### 2) With a mounted SQLite file

Put `iei.sqlite` in a host folder, then mount it as `/data` (read-only):

```bash
# e.g. data_dir/iei.sqlite
# Git Bash on Windows: prefix with MSYS_NO_PATHCONV=1 so "/tmp" is not rewritten
MSYS_NO_PATHCONV=1 docker run --rm --read-only --tmpfs /tmp \
  -v "C:/path/to/data_dir:/data:ro" \
  -p 127.0.0.1:8091:8080 iei-seqdb-mount:local
# open http://127.0.0.1:8091/
```

Container path: `/data/iei.sqlite` (must be readable by UID 1000 `appuser`; `chmod 644`).
The app fetches `/iei.sqlite`; nginx serves it from `/data/iei.sqlite`:

- present and valid → `200`, `X-IEI-DB: loaded`
- missing → `200`, `X-IEI-DB: empty` (serves `empty.sqlite` schema-only fallback)
- unreadable/invalid/0-byte/schema mismatch → visible boot error (bad file) or empty-shell (missing)

The file must use schema version 4 (`schema_version=4`, as produced by the r4 builder).

### 3) Update data without rebuilding

Replace `data_dir/iei.sqlite` on the host, then reload the page (no-store headers, no browser cache).
`/data` and `/data/*` are blocked (`404`); only `/iei.sqlite` exposes the single database file.
`/empty.sqlite` is also reachable (schema + meta only, zero business rows).

## Deploy on SciLifeLab Serve

Official Serve constraints: Docker image only; port in 3000–9999; UID 1000; public code and data;
no sensitive/personal data; no user registration/user databases; app returns to its default state;
each version needs a unique image tag (a tag cannot be re-fetched after deployment); the image must
stay publicly available.

1. Project → **Settings → Storage**: add a mount path, e.g. **`/data`** (default project storage is
   1 GB; can be auto-extended up to 5 GB; more on request).
2. Project → **Manage Files** → **Activate** → **Open File Manager** (management link stays active
   for 24 h; files remain stored) → open `project-vol` → upload `iei.sqlite` to the root of
   `project-vol/` (so it becomes `project-vol/iei.sqlite`).
3. Create app → **Custom App** (not Shiny/Streamlit/Gradio/Dash templates):
   - **Image**: `docker.io/752900326/iei-seqdb-app:v20261222-mount1`
   - **Port**: `8080`
   - **Storage**: select the `/data` mount path
   - permission: try **Link** first, then switch to **Public** (apps must eventually be public)
4. Open the app. If `iei.sqlite` is missing in the volume, the app shows the empty-shell banner;
   upload it and reload.

Updating data later: replace `project-vol/iei.sqlite` in File Manager and reload the page.
No image rebuild or link change is needed for data updates.

If the database file is replaced while being uploaded, wait for the upload to finish before reloading;
the app may briefly show a boot error for an incomplete/invalid file.

## Container notes

- `linux/amd64`, nginx static server
- non-root `appuser` UID/GID 1000
- `WORKDIR /app`, `/app/web`, `/data` mount point
- port `8080` (within Serve allowed range 3000–9999)
- read-only interface: no accounts, no user database, no IndexedDB persistence
  (only a UI preference key, `iei-mask`, is kept in localStorage)

## Credits

Built with [sql.js](https://github.com/sql-js/sql.js) (see `sql.js-LICENSE`).
