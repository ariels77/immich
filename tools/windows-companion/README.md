# Immich Windows Companion

Local, zero-dependency Node.js 22+ web UI that runs natively on Windows alongside stock Immich (in Docker Desktop / WSL 2).

## What It Provides

- **Fast Native Windows Indexing with Live Progress & Resume**: Recursively indexes photos and videos across `My Pictures`, scattered PC folders, and external USB backup drives into a local SQLite cache (`node:sqlite`), hashing only new or modified files (`SHA-256`). Shows live progress (percentage bar, files/bytes, throughput, ETA, active file) and periodically checkpoints completed hashes so cancelled or interrupted scans can be resumed in one click without re-hashing cached files.
- **Exact Duplicate Finder & Safe Soft-Delete**: Detects 100% byte-identical copies with configurable folder priority (e.g., prefer keeping files inside `My Pictures`), visual previews, confirmation-guarded soft-delete to a structured **Quarantine** folder (or Windows Recycle Bin), and one-click batch/file **Restore**.
- **Immich ML Visual Duplicates Bridge**: Pulls near-duplicate groups from stock Immich (`/api/duplicates`), maps Docker container paths back to Windows paths, displays favorites/camera metadata, and lets you soft-delete on Windows while keeping Immich mounts read-only (`:ro`).
- **External Backup Validation & Remembered Mirror-Delete**: Verifies by content hash (`SHA-256`) that every PC photo/video exists recursively on your external backup drive (even if moved or renamed), highlights missing files, summarizes backup-only historical files, exports CSV/JSON reports, and copies missing files in the background with SHA-256 checksum verification and cancellation. Automatically remembers PC duplicate deletions (including backfilling existing SQLite quarantine history) so you can mirror-delete matching backup copies into same-drive `.immich-companion-quarantine` (auto-excluded from scans, 1-click Undo Batch) while strictly protecting the last remaining copy on Backup.
- **Persistent Image Change Audit Log**: Records every file mutation (`soft_delete`, `backup_mirror_delete`, `restore`, `purge`, `backup_copy`)—both successes and failures—with timestamp, source/destination paths, size, SHA-256, mode, and reason into SQLite and an append-only `audit.log.jsonl` file in the data directory, viewable and exportable (CSV/JSON/JSONL) from the **Audit Log** tab.

## Requirements

- **Node.js 22.13+** (no `npm install` or C++ build tools needed)
- **Docker Desktop on Windows (WSL 2)** for stock Immich (optional — indexing, exact deduplication, backup validation, and audit logging work even before Immich is started)

## Quick Start on Windows

### 1. Start Stock Immich (Indexing, Faces, Map, OCR, Search & Browse)

1. Copy `example.windows.env` to `.env` in this folder and set your paths using forward slashes (`/`), e.g., `MY_PICTURES_LOCATION=C:/Users/YourName/Pictures`, `UPLOAD_LOCATION`, and `DB_PASSWORD` (`EXTRA_PHOTOS_LOCATION` is optional).
2. Start Immich:
   ```powershell
   docker compose -f docker-compose.windows.yml up -d
   ```
3. Open `http://localhost:2283`, create your admin account, and add External Libraries under **Administration → External Libraries** using the container paths `/mnt/media/my-pictures` (and `/mnt/media/extra-photos` if configured).
4. Wait for Immich's **Smart Search** and **Duplicate Detection** background jobs to finish before browsing ML Visual Duplicates.
5. Under **Account Settings → API Keys**, create an API key with the following permissions:
   - `library.read`
   - `library.scan`
   - `duplicate.read`
   - `asset.view`

### 2. Start the Windows Companion Web UI

Double-click `start-companion.cmd`, or run:

```powershell
node ./src/index.mjs --open
```

This opens `http://127.0.0.1:3005` in your browser (bound strictly to localhost). If port `3005` is already used by another app, pass `--port 3006`.

### 3. Configure & Run

1. Go to **Settings**:
   - Add your PC media folders using the **Browse Folders…** multi-folder pop-up picker or by pasting standard Windows paths (e.g., `C:\Users\<you>\Pictures` — pasted Explorer quotes are stripped automatically).
   - Put `C:\Users\<you>\Pictures` first under **Preferred Folders to Keep** (or select via **Browse Folders…**).
   - Add your external backup drive root (e.g., `E:\PhotoBackup`) via **Browse Folders…** or manually.
   - Optionally enter your Immich URL (`http://localhost:2283`), API key (stored locally with `0600` permissions and never returned back in plaintext), and container-to-Windows path mappings (e.g., `/mnt/media/my-pictures => C:\Users\<you>\Pictures`), then click **Test Connection**.
2. Click **Scan All** on the Overview page.
3. Review **Exact Duplicates**, **Visual Duplicates**, **Backup Validation**, **Soft-Deleted**, and **Audit Log**.

## Running Tests

```bash
node --test ./test/*.test.mjs
```
