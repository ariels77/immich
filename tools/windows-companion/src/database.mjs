import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class CompanionDatabase {
  constructor(dbPath) {
    this.dbPath = path.resolve(dbPath);
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_files (
        scope TEXT NOT NULL,
        path TEXT NOT NULL,
        root_path TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        ext TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        birthtime_ms INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        last_seen_scan_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, path)
      );

      CREATE INDEX IF NOT EXISTS idx_indexed_files_scope_sha256
        ON indexed_files (scope, sha256);

      CREATE INDEX IF NOT EXISTS idx_indexed_files_scope_root
        ON indexed_files (scope, root_path);

      CREATE INDEX IF NOT EXISTS idx_indexed_files_sha256
        ON indexed_files (sha256);

      CREATE TABLE IF NOT EXISTS soft_deletes (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        original_path TEXT NOT NULL,
        quarantine_path TEXT,
        sha256 TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL,
        reason TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        restored_at TEXT,
        purged_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_soft_deletes_batch
        ON soft_deletes (batch_id);

      CREATE INDEX IF NOT EXISTS idx_soft_deletes_active
        ON soft_deletes (restored_at, purged_at);

      CREATE TABLE IF NOT EXISTS scan_history (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        roots_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        total_files INTEGER NOT NULL DEFAULT 0,
        hashed_files INTEGER NOT NULL DEFAULT 0,
        reused_files INTEGER NOT NULL DEFAULT 0,
        removed_files INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  getFileByPath(scope, filePath) {
    return this.db
      .prepare(
        'SELECT path, scope, root_path, relative_path, file_name, ext, media_type, size, mtime_ms, birthtime_ms, sha256, last_seen_scan_id, updated_at FROM indexed_files WHERE scope = ? AND path = ?',
      )
      .get(scope, filePath);
  }

  upsertFile(record) {
    this.db
      .prepare(
        `INSERT INTO indexed_files (
          scope, path, root_path, relative_path, file_name, ext, media_type,
          size, mtime_ms, birthtime_ms, sha256, last_seen_scan_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, path) DO UPDATE SET
          root_path = excluded.root_path,
          relative_path = excluded.relative_path,
          file_name = excluded.file_name,
          ext = excluded.ext,
          media_type = excluded.media_type,
          size = excluded.size,
          mtime_ms = excluded.mtime_ms,
          birthtime_ms = excluded.birthtime_ms,
          sha256 = excluded.sha256,
          last_seen_scan_id = excluded.last_seen_scan_id,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.scope,
        record.path,
        record.rootPath,
        record.relativePath,
        record.fileName,
        record.ext,
        record.mediaType,
        record.size,
        record.mtimeMs,
        record.birthtimeMs,
        record.sha256,
        record.scanId,
        record.updatedAt,
      );
  }

  touchFileScan(scope, filePath, scanId, rootPath, relativePath) {
    this.db
      .prepare(
        `UPDATE indexed_files
         SET last_seen_scan_id = ?, root_path = ?, relative_path = ?
         WHERE scope = ? AND path = ?`,
      )
      .run(scanId, rootPath, relativePath, scope, filePath);
  }

  deleteUnseenForRoot(scope, rootPath, scanId) {
    const result = this.db
      .prepare('DELETE FROM indexed_files WHERE scope = ? AND root_path = ? AND last_seen_scan_id != ?')
      .run(scope, rootPath, scanId);
    return Number(result.changes ?? 0);
  }

  deleteScopeFilesNotInRoots(scope, activeRoots) {
    if (activeRoots.length === 0) {
      const result = this.db.prepare('DELETE FROM indexed_files WHERE scope = ?').run(scope);
      return Number(result.changes ?? 0);
    }
    const placeholders = activeRoots.map(() => '?').join(', ');
    const result = this.db
      .prepare(`DELETE FROM indexed_files WHERE scope = ? AND root_path NOT IN (${placeholders})`)
      .run(scope, ...activeRoots);
    return Number(result.changes ?? 0);
  }

  beginTransaction() {
    this.db.exec('BEGIN IMMEDIATE');
  }

  commitTransaction() {
    this.db.exec('COMMIT');
  }

  rollbackTransaction() {
    this.db.exec('ROLLBACK');
  }

  deleteFileByPath(scope, filePath) {
    const result = this.db.prepare('DELETE FROM indexed_files WHERE scope = ? AND path = ?').run(scope, filePath);
    return Number(result.changes ?? 0);
  }

  getFilesByScope(scope) {
    return this.db
      .prepare(
        `SELECT path, scope, root_path AS rootPath, relative_path AS relativePath,
                file_name AS fileName, ext, media_type AS mediaType,
                size, mtime_ms AS mtimeMs, birthtime_ms AS birthtimeMs,
                sha256, updated_at AS updatedAt
         FROM indexed_files
         WHERE scope = ?
         ORDER BY path ASC`,
      )
      .all(scope);
  }

  getDuplicateGroupsByScope(scope) {
    const rows = this.db
      .prepare(
        `SELECT path, scope, root_path AS rootPath, relative_path AS relativePath,
                file_name AS fileName, ext, media_type AS mediaType,
                size, mtime_ms AS mtimeMs, birthtime_ms AS birthtimeMs,
                sha256, updated_at AS updatedAt
         FROM indexed_files
         WHERE scope = ?
           AND sha256 IN (
             SELECT sha256
             FROM indexed_files
             WHERE scope = ?
             GROUP BY sha256
             HAVING COUNT(*) > 1
           )
         ORDER BY size DESC, sha256 ASC, path ASC`,
      )
      .all(scope, scope);

    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.sha256)) {
        groups.set(row.sha256, []);
      }
      groups.get(row.sha256).push(row);
    }
    return groups;
  }

  getScopeStats(scope) {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS totalFiles,
          COALESCE(SUM(size), 0) AS totalBytes,
          SUM(CASE WHEN media_type = 'image' THEN 1 ELSE 0 END) AS imageCount,
          SUM(CASE WHEN media_type = 'video' THEN 1 ELSE 0 END) AS videoCount,
          COUNT(DISTINCT sha256) AS uniqueHashes
        FROM indexed_files
        WHERE scope = ?`,
      )
      .get(scope);
    return {
      totalFiles: Number(row.totalFiles ?? 0),
      totalBytes: Number(row.totalBytes ?? 0),
      imageCount: Number(row.imageCount ?? 0),
      videoCount: Number(row.videoCount ?? 0),
      uniqueHashes: Number(row.uniqueHashes ?? 0),
    };
  }

  insertSoftDelete(entry) {
    this.db
      .prepare(
        `INSERT INTO soft_deletes (
          id, batch_id, original_path, quarantine_path, sha256, size, mode, reason, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.batchId,
        entry.originalPath,
        entry.quarantinePath ?? null,
        entry.sha256 ?? null,
        entry.size ?? 0,
        entry.mode,
        entry.reason,
        entry.deletedAt,
      );
  }

  getSoftDeleteById(id) {
    return this.db
      .prepare(
        `SELECT id, batch_id AS batchId, original_path AS originalPath,
                quarantine_path AS quarantinePath, sha256, size, mode, reason,
                deleted_at AS deletedAt, restored_at AS restoredAt, purged_at AS purgedAt
         FROM soft_deletes
         WHERE id = ?`,
      )
      .get(id);
  }

  listSoftDeletes({ includeHistory = false } = {}) {
    const whereClause = includeHistory ? '' : 'WHERE restored_at IS NULL AND purged_at IS NULL';
    return this.db
      .prepare(
        `SELECT id, batch_id AS batchId, original_path AS originalPath,
                quarantine_path AS quarantinePath, sha256, size, mode, reason,
                deleted_at AS deletedAt, restored_at AS restoredAt, purged_at AS purgedAt
         FROM soft_deletes
         ${whereClause}
         ORDER BY deleted_at DESC`,
      )
      .all();
  }

  markSoftDeleteRestored(id, timestamp) {
    this.db.prepare('UPDATE soft_deletes SET restored_at = ? WHERE id = ?').run(timestamp, id);
  }

  markSoftDeletePurged(id, timestamp) {
    this.db.prepare('UPDATE soft_deletes SET purged_at = ? WHERE id = ?').run(timestamp, id);
  }

  insertScanRecord(record) {
    this.db
      .prepare(
        `INSERT INTO scan_history (
          id, scope, roots_json, started_at, finished_at, total_files,
          hashed_files, reused_files, removed_files, error_count, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.scope,
        JSON.stringify(record.roots),
        record.startedAt,
        record.finishedAt ?? null,
        record.totalFiles ?? 0,
        record.hashedFiles ?? 0,
        record.reusedFiles ?? 0,
        record.removedFiles ?? 0,
        record.errorCount ?? 0,
        record.status,
      );
  }

  updateScanRecord(record) {
    this.db
      .prepare(
        `UPDATE scan_history
         SET finished_at = ?, total_files = ?, hashed_files = ?,
             reused_files = ?, removed_files = ?, error_count = ?, status = ?
         WHERE id = ?`,
      )
      .run(
        record.finishedAt ?? null,
        record.totalFiles ?? 0,
        record.hashedFiles ?? 0,
        record.reusedFiles ?? 0,
        record.removedFiles ?? 0,
        record.errorCount ?? 0,
        record.status,
        record.id,
      );
  }

  getLatestScans(limit = 10) {
    return this.db
      .prepare(
        `SELECT id, scope, roots_json AS rootsJson, started_at AS startedAt,
                finished_at AS finishedAt, total_files AS totalFiles,
                hashed_files AS hashedFiles, reused_files AS reusedFiles,
                removed_files AS removedFiles, error_count AS errorCount, status
         FROM scan_history
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(limit)
      .map((row) => ({
        ...row,
        roots: JSON.parse(row.rootsJson),
      }));
  }
}
