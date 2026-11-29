# Immich Windows Companion

Local, zero-dependency Node.js 22+ web UI that runs natively on Windows alongside stock Immich (in Docker Desktop / WSL 2).

## What It Provides

- **Fast Native Windows Indexing**: Recursively indexes photos and videos across `My Pictures`, scattered PC folders, and external USB backup drives into a local SQLite cache (`node:sqlite`), hashing only new or modified files (`SHA-256`).
- **Exact Duplicate Finder & Safe Soft-Delete**: Detects 100% byte-identical copies with configurable folder priority (e.g., prefer keeping files inside `My Pictures`), visual previews, one-click soft-delete to a structured **Quarantine** folder (or Windows Recycle Bin), and one-click batch/file **Restore**.
- **Immich ML Visual Duplicates Bridge**: Pulls near-duplicate groups from stock Immich (`/api/duplicates`), maps Docker container paths back to Windows paths, and lets you soft-delete on Windows while keeping Immich mounts read-only (`:ro`).
- **External Backup Validation**: Verifies by content hash (`SHA-256`) that every PC photo/video exists recursively on your external backup drive (even if moved or renamed), highlights missing files, summarizes backup-only historical files, exports CSV/JSON reports, and can copy missing files to the external drive with checksum verification.

## Requirements

- **Node.js 22.13+** (no `npm install` or C++ build tools needed)
- **Docker Desktop on Windows (WSL 2)** for stock Immich (optional — indexing, exact deduplication, and backup validation work even before Immich is started)

## Quick Start on Windows

### 1. Start Stock Immich (Indexing, Faces, Map, OCR, Search & Browse)

1. Copy `example.windows.env` to `.env` in this folder and set your paths (`MY_PICTURES_LOCATION`, `EXTRA_PHOTOS_LOCATION`, `UPLOAD_LOCATION`, and `DB_PASSWORD`).
2. Start Immich:
   ```powershell
   docker compose -f docker-compose.windows.yml up -d
   ```
3. Open `http://localhost:2283`, create your admin account, and add External Libraries under **Administration → External Libraries** using the container paths `/mnt/media/my-pictures` and `/mnt/media/extra-photos`.
4. Under **Account Settings → API Keys**, create an API key (needed for automatic library rescans and ML visual duplicates).

### 2. Start the Windows Companion Web UI

Double-click `start-companion.cmd`, or run:

```powershell
node ./src/index.mjs --open
```

This opens `http://127.0.0.1:3005` in your browser (bound strictly to localhost).

### 3. Configure & Run

1. Go to **Settings**:
   - Add your PC media folders (`C:\Users\<you>\Pictures`, plus any other scattered folders).
   - Put `C:\Users\<you>\Pictures` first under **Preferred Folders to Keep**.
   - Add your external backup drive root (e.g., `E:\PhotoBackup`).
   - Optionally paste your Immich URL (`http://localhost:2283`), API key, and container-to-Windows path mappings (e.g., `/mnt/media/my-pictures => C:\Users\<you>\Pictures`).
2. Click **Scan All** on the Overview page.
3. Review **Exact Duplicates**, **Visual Duplicates**, and **Backup Validation**.

## Running Tests

```bash
node --test ./test/*.test.mjs
```
