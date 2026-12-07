import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeComparePath } from './config.mjs';
import { hasCopyLikeName } from './duplicates.mjs';

export class CompanionDatabase {
  constructor(dbPath) {
    this.dbPath = path.resolve(dbPath);
    this.closed = false;
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
    this.prepareStatements();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_files (
        scope TEXT NOT NULL,
        path_key TEXT NOT NULL,
        path TEXT NOT NULL,
        dir_key TEXT NOT NULL DEFAULT '',
        path_lower TEXT NOT NULL DEFAULT '',
        has_copy_name INTEGER NOT NULL DEFAULT 0,
        root_key TEXT NOT NULL,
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
        PRIMARY KEY (scope, path_key)
      );

      DROP INDEX IF EXISTS idx_indexed_files_scope_sha256;

      CREATE INDEX IF NOT EXISTS idx_indexed_files_scope_sha256_size
        ON indexed_files (scope, sha256, size, media_type);

      CREATE INDEX IF NOT EXISTS idx_indexed_files_scope_root_key
        ON indexed_files (scope, root_key);

      CREATE TABLE IF NOT EXISTS soft_deletes (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        original_path TEXT NOT NULL,
        quarantine_path TEXT,
        sha256 TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'source',
        reason TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        restored_at TEXT,
        purged_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_soft_deletes_batch
        ON soft_deletes (batch_id);

      CREATE INDEX IF NOT EXISTS idx_soft_deletes_active
        ON soft_deletes (restored_at, purged_at, mode);

      CREATE TABLE IF NOT EXISTS mirror_deletions (
        id TEXT PRIMARY KEY,
        soft_delete_id TEXT UNIQUE,
        source_path TEXT NOT NULL,
        source_path_key TEXT NOT NULL,
        source_root_path TEXT NOT NULL DEFAULT '',
        relative_path TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        backup_path TEXT,
        backup_soft_delete_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_mirror_deletions_status_sha
        ON mirror_deletions (status, sha256);

      CREATE INDEX IF NOT EXISTS idx_mirror_deletions_backup_sd
        ON mirror_deletions (backup_soft_delete_id);

      CREATE TABLE IF NOT EXISTS scan_history (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        requested_scope TEXT NOT NULL DEFAULT '',
        roots_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        discovered_files INTEGER NOT NULL DEFAULT 0,
        total_files INTEGER NOT NULL DEFAULT 0,
        hashed_files INTEGER NOT NULL DEFAULT 0,
        reused_files INTEGER NOT NULL DEFAULT 0,
        removed_files INTEGER NOT NULL DEFAULT 0,
        processed_bytes INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        errors_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_scan_history_scope
        ON scan_history (scope);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        source_path TEXT,
        destination_path TEXT,
        sha256 TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT,
        mode TEXT,
        reason TEXT,
        error_message TEXT,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp
        ON audit_logs (timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_audit_logs_action_ts
        ON audit_logs (action, timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_audit_logs_batch
        ON audit_logs (batch_id);
    `);

    const indexedColumns = this.db.prepare('PRAGMA table_info(indexed_files)').all();
    const indexedColNames = new Set(indexedColumns.map((col) => col.name));
    const missingDirKey = !indexedColNames.has('dir_key');
    const missingPathLower = !indexedColNames.has('path_lower');
    const missingHasCopyName = !indexedColNames.has('has_copy_name');
    const needsIndexedBackfill =
      missingDirKey ||
      missingPathLower ||
      missingHasCopyName ||
      Boolean(
        this.db
          .prepare("SELECT 1 FROM indexed_files WHERE dir_key = '' OR path_lower = '' OR has_copy_name NOT IN (0, 1) LIMIT 1")
          .get(),
      );
    if (needsIndexedBackfill) {
      this.runInTransaction(() => {
        if (missingDirKey) {
          this.db.exec("ALTER TABLE indexed_files ADD COLUMN dir_key TEXT NOT NULL DEFAULT ''");
        }
        if (missingPathLower) {
          this.db.exec("ALTER TABLE indexed_files ADD COLUMN path_lower TEXT NOT NULL DEFAULT ''");
        }
        if (missingHasCopyName) {
          this.db.exec('ALTER TABLE indexed_files ADD COLUMN has_copy_name INTEGER NOT NULL DEFAULT -1');
        }
        const missingRows = this.db
          .prepare(
            "SELECT scope, path_key, path, file_name FROM indexed_files WHERE dir_key = '' OR path_lower = '' OR has_copy_name NOT IN (0, 1)",
          )
          .all();
        if (missingRows.length > 0) {
          const updateStmt = this.db.prepare(
            'UPDATE indexed_files SET dir_key = ?, path_lower = ?, has_copy_name = ? WHERE scope = ? AND path_key = ?',
          );
          for (const row of missingRows) {
            updateStmt.run(
              normalizeComparePath(path.dirname(row.path)),
              row.path.toLowerCase(),
              hasCopyLikeName(row.file_name) ? 1 : 0,
              row.scope,
              row.path_key,
            );
          }
        }
      });
    }

    this.db.exec('CREATE INDEX IF NOT EXISTS idx_indexed_files_scope_dir_key ON indexed_files (scope, dir_key);');

    const softDeleteColumns = this.db.prepare('PRAGMA table_info(soft_deletes)').all();
    const softDeleteColNames = new Set(softDeleteColumns.map((col) => col.name));
    if (!softDeleteColNames.has('scope')) {
      this.db.exec("ALTER TABLE soft_deletes ADD COLUMN scope TEXT NOT NULL DEFAULT 'source'");
    }

    const legacyMirrorRows = this.db
      .prepare(
        `SELECT sd.id, sd.original_path, sd.sha256, sd.size, sd.deleted_at
         FROM soft_deletes sd
         WHERE sd.scope = 'source'
           AND sd.restored_at IS NULL
           AND sd.sha256 IS NOT NULL
           AND sd.sha256 != ''
           AND NOT EXISTS (
             SELECT 1 FROM mirror_deletions md WHERE md.soft_delete_id = sd.id
           )`,
      )
      .all();
    if (legacyMirrorRows.length > 0) {
      this.runInTransaction(() => {
        const insertLegacyMirror = this.db.prepare(
          `INSERT OR IGNORE INTO mirror_deletions (
            id, soft_delete_id, source_path, source_path_key, source_root_path, relative_path,
            sha256, size, status, created_at
          ) VALUES (?, ?, ?, ?, '', '', ?, ?, 'pending', ?)`,
        );
        for (const row of legacyMirrorRows) {
          insertLegacyMirror.run(
            `mirror-${row.id}`,
            row.id,
            row.original_path,
            normalizeComparePath(row.original_path),
            row.sha256,
            Number(row.size ?? 0),
            row.deleted_at,
          );
        }
      });
    }

    const scanColumns = this.db.prepare('PRAGMA table_info(scan_history)').all();
    const scanColNames = new Set(scanColumns.map((col) => col.name));
    if (!scanColNames.has('errors_json')) {
      this.db.exec("ALTER TABLE scan_history ADD COLUMN errors_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!scanColNames.has('discovered_files')) {
      this.db.exec('ALTER TABLE scan_history ADD COLUMN discovered_files INTEGER NOT NULL DEFAULT 0');
    }
    if (!scanColNames.has('processed_bytes')) {
      this.db.exec('ALTER TABLE scan_history ADD COLUMN processed_bytes INTEGER NOT NULL DEFAULT 0');
    }
    if (!scanColNames.has('total_bytes')) {
      this.db.exec('ALTER TABLE scan_history ADD COLUMN total_bytes INTEGER NOT NULL DEFAULT 0');
    }
    if (!scanColNames.has('requested_scope')) {
      this.db.exec("ALTER TABLE scan_history ADD COLUMN requested_scope TEXT NOT NULL DEFAULT ''");
    }
  }

  prepareStatements() {
    this.stmts = {
      getFileByPath: this.db.prepare(
        `SELECT path, scope, root_path, relative_path, file_name, ext, media_type,
                size, mtime_ms, birthtime_ms, sha256, last_seen_scan_id, updated_at
         FROM indexed_files
         WHERE scope = ? AND path_key = ?`,
      ),
      upsertFile: this.db.prepare(
        `INSERT INTO indexed_files (
          scope, path_key, path, dir_key, path_lower, has_copy_name, root_key, root_path, relative_path, file_name, ext, media_type,
          size, mtime_ms, birthtime_ms, sha256, last_seen_scan_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, path_key) DO UPDATE SET
          path = excluded.path,
          dir_key = excluded.dir_key,
          path_lower = excluded.path_lower,
          has_copy_name = excluded.has_copy_name,
          root_key = excluded.root_key,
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
      ),
      touchFileScan: this.db.prepare(
        `UPDATE indexed_files
         SET last_seen_scan_id = ?, path = ?, dir_key = ?, path_lower = ?, file_name = ?, has_copy_name = ?,
             root_key = ?, root_path = ?, relative_path = ?
         WHERE scope = ? AND path_key = ?`,
      ),
      deleteUnseenForRoot: this.db.prepare(
        'DELETE FROM indexed_files WHERE scope = ? AND root_key = ? AND last_seen_scan_id != ?',
      ),
      deleteAllForScope: this.db.prepare('DELETE FROM indexed_files WHERE scope = ?'),
      deleteFileByPath: this.db.prepare('DELETE FROM indexed_files WHERE scope = ? AND path_key = ?'),
      getFilesByScope: this.db.prepare(
        `SELECT path, scope, root_path AS rootPath, relative_path AS relativePath,
                file_name AS fileName, ext, media_type AS mediaType,
                size, mtime_ms AS mtimeMs, birthtime_ms AS birthtimeMs,
                sha256, updated_at AS updatedAt
         FROM indexed_files
         WHERE scope = ?
         ORDER BY path ASC`,
      ),
      getFilesForFolderAnalysis: this.db.prepare(
        `SELECT path, path_key AS pathKey, dir_key AS dirKey, root_path AS rootPath,
                file_name AS fileName, media_type AS mediaType, size, sha256
         FROM indexed_files
         WHERE scope = ?`,
      ),
      hasHashInScope: this.db.prepare('SELECT 1 AS found FROM indexed_files WHERE scope = ? AND sha256 = ? LIMIT 1'),
      getDuplicateGroupsByScope: this.db.prepare(
        `SELECT path, path_key AS pathKey, dir_key AS dirKey, scope, root_path AS rootPath, relative_path AS relativePath,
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
      ),
      getExactDuplicateSummary: this.db.prepare(
        `SELECT
          COUNT(*) AS totalGroups,
          COALESCE(SUM(extra_count), 0) AS totalExtraCopies,
          COALESCE(SUM(reclaimable_bytes), 0) AS totalReclaimableBytes
         FROM (
           SELECT
             COUNT(*) - 1 AS extra_count,
             MAX(size) * (COUNT(*) - 1) AS reclaimable_bytes
           FROM indexed_files
           WHERE scope = ?
           GROUP BY sha256
           HAVING COUNT(*) > 1
         )`,
      ),
      getScopeStats: this.db.prepare(
        `SELECT
          COUNT(*) AS totalFiles,
          COALESCE(SUM(size), 0) AS totalBytes,
          COALESCE(SUM(CASE WHEN media_type = 'image' THEN 1 ELSE 0 END), 0) AS imageCount,
          COALESCE(SUM(CASE WHEN media_type = 'video' THEN 1 ELSE 0 END), 0) AS videoCount,
          COUNT(DISTINCT sha256) AS uniqueHashes
        FROM indexed_files
        WHERE scope = ?`,
      ),
      getMissingBackupCount: this.db.prepare(
        `SELECT COUNT(*) AS missingCount
         FROM indexed_files s
         WHERE s.scope = 'source'
           AND NOT EXISTS (
             SELECT 1 FROM indexed_files b
             WHERE b.scope = 'backup' AND b.sha256 = s.sha256
           )`,
      ),
      countFilesByScope: this.db.prepare(
        'SELECT COUNT(*) AS count FROM indexed_files WHERE scope = ?',
      ),
      countHashInScope: this.db.prepare(
        'SELECT COUNT(*) AS count FROM indexed_files WHERE scope = ? AND sha256 = ?',
      ),
      insertSoftDelete: this.db.prepare(
        `INSERT INTO soft_deletes (
          id, batch_id, original_path, quarantine_path, sha256, size, mode, scope, reason, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getSoftDeleteById: this.db.prepare(
        `SELECT id, batch_id AS batchId, original_path AS originalPath,
                quarantine_path AS quarantinePath, sha256, size, mode, scope, reason,
                deleted_at AS deletedAt, restored_at AS restoredAt, purged_at AS purgedAt
         FROM soft_deletes
         WHERE id = ?`,
      ),
      listSoftDeletesActive: this.db.prepare(
        `SELECT id, batch_id AS batchId, original_path AS originalPath,
                quarantine_path AS quarantinePath, sha256, size, mode, scope, reason,
                deleted_at AS deletedAt, restored_at AS restoredAt, purged_at AS purgedAt
         FROM soft_deletes
         WHERE restored_at IS NULL AND purged_at IS NULL
         ORDER BY deleted_at DESC`,
      ),
      listSoftDeletesAll: this.db.prepare(
        `SELECT id, batch_id AS batchId, original_path AS originalPath,
                quarantine_path AS quarantinePath, sha256, size, mode, scope, reason,
                deleted_at AS deletedAt, restored_at AS restoredAt, purged_at AS purgedAt
         FROM soft_deletes
         ORDER BY deleted_at DESC`,
      ),
      getActiveQuarantineStats: this.db.prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN mode = 'quarantine' THEN 1 ELSE 0 END), 0) AS activeCount,
          COALESCE(SUM(CASE WHEN mode = 'quarantine' THEN size ELSE 0 END), 0) AS activeBytes,
          COALESCE(SUM(CASE WHEN mode = 'recycle-bin' THEN 1 ELSE 0 END), 0) AS recycleBinCount
         FROM soft_deletes
         WHERE restored_at IS NULL AND purged_at IS NULL`,
      ),
      markSoftDeleteRestored: this.db.prepare('UPDATE soft_deletes SET restored_at = ? WHERE id = ?'),
      markSoftDeletePurged: this.db.prepare('UPDATE soft_deletes SET purged_at = ? WHERE id = ?'),
      insertMirrorDeletion: this.db.prepare(
        `INSERT OR IGNORE INTO mirror_deletions (
          id, soft_delete_id, source_path, source_path_key, source_root_path, relative_path,
          sha256, size, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ),
      getMirrorDeletionById: this.db.prepare(
        `SELECT id, soft_delete_id AS softDeleteId, source_path AS sourcePath,
                source_path_key AS sourcePathKey, source_root_path AS sourceRootPath,
                relative_path AS relativePath, sha256, size, status,
                created_at AS createdAt, resolved_at AS resolvedAt,
                backup_path AS backupPath, backup_soft_delete_id AS backupSoftDeleteId
         FROM mirror_deletions
         WHERE id = ?`,
      ),
      listMirrorDeletionsByStatus: this.db.prepare(
        `SELECT id, soft_delete_id AS softDeleteId, source_path AS sourcePath,
                source_path_key AS sourcePathKey, source_root_path AS sourceRootPath,
                relative_path AS relativePath, sha256, size, status,
                created_at AS createdAt, resolved_at AS resolvedAt,
                backup_path AS backupPath, backup_soft_delete_id AS backupSoftDeleteId
         FROM mirror_deletions
         WHERE status = ?
         ORDER BY created_at ASC, source_path ASC, id ASC`,
      ),
      listMirrorDeletionsAll: this.db.prepare(
        `SELECT id, soft_delete_id AS softDeleteId, source_path AS sourcePath,
                source_path_key AS sourcePathKey, source_root_path AS sourceRootPath,
                relative_path AS relativePath, sha256, size, status,
                created_at AS createdAt, resolved_at AS resolvedAt,
                backup_path AS backupPath, backup_soft_delete_id AS backupSoftDeleteId
         FROM mirror_deletions
         ORDER BY created_at DESC, id DESC`,
      ),
      getPendingMirrorDeletionCount: this.db.prepare(
        "SELECT COUNT(*) AS count FROM mirror_deletions WHERE status = 'pending'",
      ),
      markMirrorDeletionApplied: this.db.prepare(
        `UPDATE mirror_deletions
         SET status = 'applied', resolved_at = ?, backup_path = ?, backup_soft_delete_id = ?
         WHERE id = ? AND status = 'pending'`,
      ),
      cancelMirrorDeletionBySoftDeleteId: this.db.prepare(
        `UPDATE mirror_deletions
         SET status = 'cancelled', resolved_at = ?
         WHERE soft_delete_id = ? AND status = 'pending'`,
      ),
      reopenMirrorDeletionByBackupSoftDeleteId: this.db.prepare(
        `UPDATE mirror_deletions
         SET status = CASE
               WHEN EXISTS (
                 SELECT 1 FROM soft_deletes sd
                 WHERE sd.id = mirror_deletions.soft_delete_id AND sd.restored_at IS NOT NULL
               ) THEN 'cancelled'
               ELSE 'pending'
             END,
             resolved_at = CASE
               WHEN EXISTS (
                 SELECT 1 FROM soft_deletes sd
                 WHERE sd.id = mirror_deletions.soft_delete_id AND sd.restored_at IS NOT NULL
               ) THEN ?
               ELSE NULL
             END,
             backup_path = NULL,
             backup_soft_delete_id = NULL
         WHERE backup_soft_delete_id = ? AND status = 'applied'`,
      ),
      insertScanRecord: this.db.prepare(
        `INSERT INTO scan_history (
          id, scope, requested_scope, roots_json, started_at, finished_at, discovered_files, total_files,
          hashed_files, reused_files, removed_files, processed_bytes, total_bytes,
          error_count, errors_json, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      updateScanProgress: this.db.prepare(
        `UPDATE scan_history
         SET discovered_files = ?, total_files = ?, hashed_files = ?,
             reused_files = ?, removed_files = ?, processed_bytes = ?, total_bytes = ?,
             error_count = ?
         WHERE id = ? AND status = 'running'`,
      ),
      updateScanRecord: this.db.prepare(
        `UPDATE scan_history
         SET finished_at = ?, discovered_files = ?, total_files = ?, hashed_files = ?,
             reused_files = ?, removed_files = ?, processed_bytes = ?, total_bytes = ?,
             error_count = ?, errors_json = ?, status = ?
         WHERE id = ?`,
      ),
      markInterruptedScans: this.db.prepare(
        `UPDATE scan_history
         SET status = 'interrupted', finished_at = COALESCE(finished_at, ?)
         WHERE status = 'running'`,
      ),
      getLatestScans: this.db.prepare(
        `SELECT id, scope, requested_scope AS requestedScope, roots_json AS rootsJson, started_at AS startedAt,
                finished_at AS finishedAt, discovered_files AS discoveredFiles,
                total_files AS totalFiles, hashed_files AS hashedFiles,
                reused_files AS reusedFiles, removed_files AS removedFiles,
                processed_bytes AS processedBytes, total_bytes AS totalBytes,
                error_count AS errorCount, errors_json AS errorsJson, status
         FROM scan_history
         ORDER BY rowid DESC
         LIMIT ?`,
      ),
      getLatestScanByScope: this.db.prepare(
        `SELECT rowid AS rowId, id, scope, requested_scope AS requestedScope, roots_json AS rootsJson, started_at AS startedAt,
                finished_at AS finishedAt, discovered_files AS discoveredFiles,
                total_files AS totalFiles, hashed_files AS hashedFiles,
                reused_files AS reusedFiles, removed_files AS removedFiles,
                processed_bytes AS processedBytes, total_bytes AS totalBytes,
                error_count AS errorCount, errors_json AS errorsJson, status
         FROM scan_history
         WHERE scope = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      ),
      insertAuditLog: this.db.prepare(
        `INSERT INTO audit_logs (
          id, timestamp, action, status, source_path, destination_path,
          sha256, size, batch_id, mode, reason, error_message, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      getAuditLogSummary: this.db.prepare(
        `SELECT
          COUNT(*) AS totalCount,
          COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS successCount,
          COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS errorCount,
          COALESCE(SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END), 0) AS skippedCount,
          COALESCE(SUM(CASE WHEN action = 'soft_delete' AND status = 'success' THEN 1 ELSE 0 END), 0) AS softDeleteCount,
          COALESCE(SUM(CASE WHEN action = 'restore' AND status = 'success' THEN 1 ELSE 0 END), 0) AS restoreCount,
          COALESCE(SUM(CASE WHEN action = 'purge' AND status = 'success' THEN 1 ELSE 0 END), 0) AS purgeCount,
          COALESCE(SUM(CASE WHEN action = 'backup_copy' AND status = 'success' THEN 1 ELSE 0 END), 0) AS backupCopyCount,
          COALESCE(SUM(CASE WHEN action = 'backup_mirror_delete' AND status = 'success' THEN 1 ELSE 0 END), 0) AS backupMirrorDeleteCount
         FROM audit_logs`,
      ),
    };
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  runInTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }

  getFileByPath(scope, filePath) {
    return this.stmts.getFileByPath.get(scope, normalizeComparePath(filePath));
  }

  upsertFile(record) {
    this.stmts.upsertFile.run(
      record.scope,
      normalizeComparePath(record.path),
      record.path,
      normalizeComparePath(path.dirname(record.path)),
      record.path.toLowerCase(),
      hasCopyLikeName(record.fileName) ? 1 : 0,
      normalizeComparePath(record.rootPath),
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
    const fileName = path.basename(filePath);
    this.stmts.touchFileScan.run(
      scanId,
      filePath,
      normalizeComparePath(path.dirname(filePath)),
      filePath.toLowerCase(),
      fileName,
      hasCopyLikeName(fileName) ? 1 : 0,
      normalizeComparePath(rootPath),
      rootPath,
      relativePath,
      scope,
      normalizeComparePath(filePath),
    );
  }

  deleteUnseenForRoot(scope, rootPath, scanId) {
    const result = this.stmts.deleteUnseenForRoot.run(scope, normalizeComparePath(rootPath), scanId);
    return Number(result.changes ?? 0);
  }

  deleteScopeFilesNotInRoots(scope, activeRoots) {
    if (activeRoots.length === 0) {
      const result = this.stmts.deleteAllForScope.run(scope);
      return Number(result.changes ?? 0);
    }
    const normalizedKeys = activeRoots.map((root) => normalizeComparePath(root));
    const placeholders = normalizedKeys.map(() => '?').join(', ');
    const result = this.db
      .prepare(`DELETE FROM indexed_files WHERE scope = ? AND root_key NOT IN (${placeholders})`)
      .run(scope, ...normalizedKeys);
    return Number(result.changes ?? 0);
  }

  deleteFileByPath(scope, filePath) {
    const result = this.stmts.deleteFileByPath.run(scope, normalizeComparePath(filePath));
    return Number(result.changes ?? 0);
  }

  hasHashInScope(scope, sha256) {
    return Boolean(this.stmts.hasHashInScope.get(scope, sha256));
  }

  getFilesByScope(scope) {
    return this.stmts.getFilesByScope.all(scope);
  }

  getFilesForFolderAnalysis(scope = 'source') {
    return this.stmts.getFilesForFolderAnalysis.all(scope);
  }

  getDuplicateGroupsByScope(scope) {
    const rows = this.stmts.getDuplicateGroupsByScope.all(scope, scope);
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.sha256)) {
        groups.set(row.sha256, []);
      }
      groups.get(row.sha256).push(row);
    }
    return groups;
  }

  getExactDuplicateSummary(scope = 'source') {
    const row = this.stmts.getExactDuplicateSummary.get(scope);
    return {
      totalGroups: Number(row?.totalGroups ?? 0),
      totalExtraCopies: Number(row?.totalExtraCopies ?? 0),
      totalReclaimableBytes: Number(row?.totalReclaimableBytes ?? 0),
    };
  }

  getFilesByScopeAndHashes(scope, hashes) {
    const groups = new Map();
    if (!Array.isArray(hashes) || hashes.length === 0) {
      return groups;
    }
    const chunkSize = 500;
    for (let i = 0; i < hashes.length; i += chunkSize) {
      const chunk = hashes.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT path, path_key AS pathKey, dir_key AS dirKey, scope, root_path AS rootPath, relative_path AS relativePath,
                  file_name AS fileName, ext, media_type AS mediaType,
                  size, mtime_ms AS mtimeMs, birthtime_ms AS birthtimeMs,
                  sha256, updated_at AS updatedAt
           FROM indexed_files
           WHERE scope = ?
             AND sha256 IN (${placeholders})
           ORDER BY path ASC`,
        )
        .all(scope, ...chunk);
      for (const row of rows) {
        if (!groups.has(row.sha256)) {
          groups.set(row.sha256, []);
        }
        groups.get(row.sha256).push(row);
      }
    }
    return groups;
  }

  buildExactDuplicateFilter(
    scope = 'source',
    {
      mediaType = 'all',
      search = '',
      preferredPrefixes = [],
      onlyWithPreferred = false,
      onlyCrossFolder = false,
      onlySameFolderCopyNames = false,
    } = {},
  ) {
    const whereClauses = ['scope = ?'];
    const whereParams = [scope];
    if (onlySameFolderCopyNames) {
      whereClauses.push(
        `sha256 IN (
          SELECT sha256
          FROM indexed_files
          WHERE scope = ?
          GROUP BY sha256, dir_key
          HAVING MIN(has_copy_name) = 0 AND MAX(has_copy_name) = 1
        )`,
      );
      whereParams.push(scope);
    }

    const havingClauses = ['COUNT(*) > 1'];
    const havingParams = [];

    if (mediaType === 'image' || mediaType === 'video') {
      havingClauses.push('SUM(CASE WHEN media_type = ? THEN 1 ELSE 0 END) > 0');
      havingParams.push(mediaType);
    }

    const normalizedSearch = String(search || '').trim().toLowerCase();
    if (normalizedSearch) {
      const escaped = normalizedSearch.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
      havingClauses.push(
        "MAX(CASE WHEN path_lower LIKE ? ESCAPE '\\' OR sha256 LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END) = 1",
      );
      havingParams.push(`%${escaped}%`, `${escaped}%`);
    }

    if (onlyWithPreferred && preferredPrefixes.length > 0) {
      const prefChecks = [];
      for (const pref of preferredPrefixes) {
        prefChecks.push('(path_key = ? OR substr(path_key, 1, length(?)) = ?)');
        havingParams.push(pref.normalized, pref.withSep, pref.withSep);
      }
      havingClauses.push(`MAX(CASE WHEN ${prefChecks.join(' OR ')} THEN 1 ELSE 0 END) = 1`);
    }

    if (onlyCrossFolder) {
      havingClauses.push('COUNT(DISTINCT dir_key) > 1');
    }

    return {
      whereSql: whereClauses.join(' AND '),
      havingSql: havingClauses.join(' AND '),
      params: [...whereParams, ...havingParams],
    };
  }

  queryExactDuplicatePage(
    scope = 'source',
    {
      mediaType = 'all',
      search = '',
      preferredPrefixes = [],
      onlyWithPreferred = false,
      onlyCrossFolder = false,
      onlySameFolderCopyNames = false,
      limit = 50,
      offset = 0,
    } = {},
  ) {
    if (onlyWithPreferred && preferredPrefixes.length === 0) {
      return {
        filteredGroups: 0,
        filteredExtraCopies: 0,
        filteredReclaimableBytes: 0,
        pageHashes: [],
      };
    }

    const { whereSql, havingSql, params } = this.buildExactDuplicateFilter(scope, {
      mediaType,
      search,
      preferredPrefixes,
      onlyWithPreferred,
      onlyCrossFolder,
      onlySameFolderCopyNames,
    });

    if (limit > 0) {
      const pageRows = this.db
        .prepare(
          `WITH matched AS (
             SELECT
               sha256,
               COUNT(*) - 1 AS extra_count,
               MAX(size) * (COUNT(*) - 1) AS reclaimable_bytes
             FROM indexed_files
             WHERE ${whereSql}
             GROUP BY sha256
             HAVING ${havingSql}
           )
           SELECT
             sha256,
             COUNT(*) OVER () AS filteredGroups,
             SUM(extra_count) OVER () AS filteredExtraCopies,
             SUM(reclaimable_bytes) OVER () AS filteredReclaimableBytes
           FROM matched
           ORDER BY reclaimable_bytes DESC, extra_count DESC, sha256 ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset);

      if (pageRows.length > 0) {
        return {
          filteredGroups: Number(pageRows[0].filteredGroups ?? 0),
          filteredExtraCopies: Number(pageRows[0].filteredExtraCopies ?? 0),
          filteredReclaimableBytes: Number(pageRows[0].filteredReclaimableBytes ?? 0),
          pageHashes: pageRows.map((row) => row.sha256),
        };
      }
      if (offset === 0) {
        return {
          filteredGroups: 0,
          filteredExtraCopies: 0,
          filteredReclaimableBytes: 0,
          pageHashes: [],
        };
      }
    }

    const summaryRow = this.db
      .prepare(
        `SELECT
          COUNT(*) AS totalGroups,
          COALESCE(SUM(extra_count), 0) AS totalExtraCopies,
          COALESCE(SUM(reclaimable_bytes), 0) AS totalReclaimableBytes
         FROM (
           SELECT
             COUNT(*) - 1 AS extra_count,
             MAX(size) * (COUNT(*) - 1) AS reclaimable_bytes
           FROM indexed_files
           WHERE ${whereSql}
           GROUP BY sha256
           HAVING ${havingSql}
         )`,
      )
      .get(...params);

    return {
      filteredGroups: Number(summaryRow?.totalGroups ?? 0),
      filteredExtraCopies: Number(summaryRow?.totalExtraCopies ?? 0),
      filteredReclaimableBytes: Number(summaryRow?.totalReclaimableBytes ?? 0),
      pageHashes: [],
    };
  }

  queryMatchingExactDuplicateHashes(
    scope = 'source',
    {
      mediaType = 'all',
      search = '',
      preferredPrefixes = [],
      onlyWithPreferred = false,
      onlyCrossFolder = false,
      onlySameFolderCopyNames = false,
    } = {},
  ) {
    if (onlyWithPreferred && preferredPrefixes.length === 0) {
      return [];
    }
    const { whereSql, havingSql, params } = this.buildExactDuplicateFilter(scope, {
      mediaType,
      search,
      preferredPrefixes,
      onlyWithPreferred,
      onlyCrossFolder,
      onlySameFolderCopyNames,
    });
    const rows = this.db
      .prepare(
        `SELECT
           sha256,
           COUNT(*) - 1 AS extra_count,
           MAX(size) * (COUNT(*) - 1) AS reclaimable_bytes
         FROM indexed_files
         WHERE ${whereSql}
         GROUP BY sha256
         HAVING ${havingSql}
         ORDER BY reclaimable_bytes DESC, extra_count DESC, sha256 ASC`,
      )
      .all(...params);
    return rows.map((row) => row.sha256);
  }

  getMissingBackupCount() {
    const row = this.stmts.getMissingBackupCount.get();
    return Number(row?.missingCount ?? 0);
  }

  countFilesByScope(scope) {
    const row = this.stmts.countFilesByScope.get(scope);
    return Number(row?.count ?? 0);
  }

  getHashCountsByScopeAndHashes(scope, hashes) {
    const counts = new Map();
    if (!Array.isArray(hashes) || hashes.length === 0) {
      return counts;
    }
    const chunkSize = 500;
    for (let i = 0; i < hashes.length; i += chunkSize) {
      const chunk = hashes.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT sha256, COUNT(*) AS count
           FROM indexed_files
           WHERE scope = ?
             AND sha256 IN (${placeholders})
           GROUP BY sha256`,
        )
        .all(scope, ...chunk);
      for (const row of rows) {
        counts.set(row.sha256, Number(row.count ?? 0));
      }
    }
    return counts;
  }

  countHashInScope(scope, sha256) {
    const row = this.stmts.countHashInScope.get(scope, sha256);
    return Number(row?.count ?? 0);
  }

  getScopeStats(scope) {
    const row = this.stmts.getScopeStats.get(scope);
    return {
      totalFiles: Number(row.totalFiles ?? 0),
      totalBytes: Number(row.totalBytes ?? 0),
      imageCount: Number(row.imageCount ?? 0),
      videoCount: Number(row.videoCount ?? 0),
      uniqueHashes: Number(row.uniqueHashes ?? 0),
    };
  }

  insertSoftDelete(entry) {
    this.stmts.insertSoftDelete.run(
      entry.id,
      entry.batchId,
      entry.originalPath,
      entry.quarantinePath ?? null,
      entry.sha256 ?? null,
      entry.size ?? 0,
      entry.mode,
      entry.scope === 'backup' ? 'backup' : 'source',
      entry.reason,
      entry.deletedAt,
    );
  }

  getSoftDeleteById(id) {
    return this.stmts.getSoftDeleteById.get(id);
  }

  listSoftDeletes({ includeHistory = false } = {}) {
    return includeHistory ? this.stmts.listSoftDeletesAll.all() : this.stmts.listSoftDeletesActive.all();
  }

  getActiveQuarantineStats() {
    const row = this.stmts.getActiveQuarantineStats.get();
    return {
      activeCount: Number(row?.activeCount ?? 0),
      activeBytes: Number(row?.activeBytes ?? 0),
      recycleBinCount: Number(row?.recycleBinCount ?? 0),
    };
  }

  markSoftDeleteRestored(id, timestamp) {
    this.stmts.markSoftDeleteRestored.run(timestamp, id);
  }

  markSoftDeletePurged(id, timestamp) {
    this.stmts.markSoftDeletePurged.run(timestamp, id);
  }

  insertMirrorDeletion(entry) {
    this.stmts.insertMirrorDeletion.run(
      entry.id,
      entry.softDeleteId ?? null,
      entry.sourcePath,
      normalizeComparePath(entry.sourcePath),
      entry.sourceRootPath ?? '',
      entry.relativePath ?? '',
      entry.sha256,
      Number(entry.size ?? 0),
      entry.createdAt,
    );
  }

  getMirrorDeletionById(id) {
    return this.stmts.getMirrorDeletionById.get(id) ?? null;
  }

  listMirrorDeletions({ status = 'pending' } = {}) {
    const rows = status === 'all' ? this.stmts.listMirrorDeletionsAll.all() : this.stmts.listMirrorDeletionsByStatus.all(status);
    return rows.map((row) => ({
      ...row,
      size: Number(row.size ?? 0),
    }));
  }

  getPendingMirrorDeletionCount() {
    const row = this.stmts.getPendingMirrorDeletionCount.get();
    return Number(row?.count ?? 0);
  }

  markMirrorDeletionApplied(id, { resolvedAt, backupPath, backupSoftDeleteId }) {
    const result = this.stmts.markMirrorDeletionApplied.run(resolvedAt, backupPath, backupSoftDeleteId, id);
    return Number(result.changes ?? 0);
  }

  cancelMirrorDeletionBySoftDeleteId(softDeleteId, resolvedAt) {
    const result = this.stmts.cancelMirrorDeletionBySoftDeleteId.run(resolvedAt, softDeleteId);
    return Number(result.changes ?? 0);
  }

  reopenMirrorDeletionByBackupSoftDeleteId(backupSoftDeleteId, resolvedAt = new Date().toISOString()) {
    const result = this.stmts.reopenMirrorDeletionByBackupSoftDeleteId.run(resolvedAt, backupSoftDeleteId);
    return Number(result.changes ?? 0);
  }

  dismissMirrorDeletions(ids, resolvedAt = new Date().toISOString()) {
    const cleanIds = [...new Set((ids || []).filter((id) => typeof id === 'string' && id.length > 0))];
    if (cleanIds.length === 0) {
      return 0;
    }
    let changed = 0;
    const chunkSize = 400;
    this.runInTransaction(() => {
      for (let i = 0; i < cleanIds.length; i += chunkSize) {
        const chunk = cleanIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const res = this.db
          .prepare(
            `UPDATE mirror_deletions
             SET status = 'dismissed', resolved_at = ?
             WHERE status = 'pending' AND id IN (${placeholders})`,
          )
          .run(resolvedAt, ...chunk);
        changed += Number(res.changes ?? 0);
      }
    });
    return changed;
  }

  mapScanRow(row) {
    if (!row) {
      return null;
    }
    return {
      ...row,
      requestedScope: row.requestedScope || row.scope,
      discoveredFiles: Number(row.discoveredFiles ?? 0),
      totalFiles: Number(row.totalFiles ?? 0),
      hashedFiles: Number(row.hashedFiles ?? 0),
      reusedFiles: Number(row.reusedFiles ?? 0),
      removedFiles: Number(row.removedFiles ?? 0),
      processedBytes: Number(row.processedBytes ?? 0),
      totalBytes: Number(row.totalBytes ?? 0),
      errorCount: Number(row.errorCount ?? 0),
      roots: JSON.parse(row.rootsJson),
      errors: JSON.parse(row.errorsJson || '[]'),
    };
  }

  insertScanRecord(record) {
    this.stmts.insertScanRecord.run(
      record.id,
      record.scope,
      record.requestedScope || record.scope,
      JSON.stringify(record.roots),
      record.startedAt,
      record.finishedAt ?? null,
      record.discoveredFiles ?? 0,
      record.totalFiles ?? 0,
      record.hashedFiles ?? 0,
      record.reusedFiles ?? 0,
      record.removedFiles ?? 0,
      record.processedBytes ?? 0,
      record.totalBytes ?? 0,
      record.errorCount ?? 0,
      JSON.stringify(record.errors ?? []),
      record.status,
    );
  }

  updateScanProgress(record) {
    this.stmts.updateScanProgress.run(
      record.discoveredFiles ?? 0,
      record.totalFiles ?? 0,
      record.hashedFiles ?? 0,
      record.reusedFiles ?? 0,
      record.removedFiles ?? 0,
      record.processedBytes ?? 0,
      record.totalBytes ?? 0,
      record.errorCount ?? 0,
      record.id,
    );
  }

  updateScanRecord(record) {
    this.stmts.updateScanRecord.run(
      record.finishedAt ?? null,
      record.discoveredFiles ?? 0,
      record.totalFiles ?? 0,
      record.hashedFiles ?? 0,
      record.reusedFiles ?? 0,
      record.removedFiles ?? 0,
      record.processedBytes ?? 0,
      record.totalBytes ?? 0,
      record.errorCount ?? 0,
      JSON.stringify(record.errors ?? []),
      record.status,
      record.id,
    );
  }

  markInterruptedScans(timestamp = new Date().toISOString()) {
    const result = this.stmts.markInterruptedScans.run(timestamp);
    return Number(result.changes || 0);
  }

  getLatestScans(limit = 10) {
    return this.stmts.getLatestScans.all(limit).map((row) => this.mapScanRow(row));
  }

  getLatestScanByScope(scope) {
    return this.mapScanRow(this.stmts.getLatestScanByScope.get(scope));
  }

  getResumableScanSummary(eligibleScopes = ['source', 'backup']) {
    const incompleteStatuses = new Set(['cancelled', 'interrupted', 'failed', 'unavailable']);
    const latestByScope = new Map();
    const incomplete = [];
    for (const scope of eligibleScopes) {
      const raw = this.stmts.getLatestScanByScope.get(scope);
      const latest = this.mapScanRow(raw);
      if (latest) {
        const entry = { ...latest, rowId: Number(raw.rowId || 0) };
        latestByScope.set(scope, entry);
        if (incompleteStatuses.has(entry.status)) {
          incomplete.push(entry);
        }
      }
    }
    if (incomplete.length === 0) {
      return null;
    }

    const scopeSet = new Set(incomplete.map((item) => item.scope));
    const incompleteSource = incomplete.find((item) => item.scope === 'source');
    if (
      incompleteSource &&
      incompleteSource.requestedScope === 'all' &&
      eligibleScopes.includes('backup') &&
      !scopeSet.has('backup')
    ) {
      const latestBackup = latestByScope.get('backup');
      if (!latestBackup || latestBackup.rowId < incompleteSource.rowId) {
        scopeSet.add('backup');
      }
    }

    const scopes = ['source', 'backup'].filter((s) => scopeSet.has(s));
    const totalFiles = incomplete.reduce((sum, item) => sum + item.totalFiles, 0);
    const discoveredFiles = incomplete.reduce((sum, item) => sum + item.discoveredFiles, 0);
    const hashedFiles = incomplete.reduce((sum, item) => sum + item.hashedFiles, 0);
    const reusedFiles = incomplete.reduce((sum, item) => sum + item.reusedFiles, 0);
    const processedBytes = incomplete.reduce((sum, item) => sum + item.processedBytes, 0);
    const totalBytes = incomplete.reduce((sum, item) => sum + item.totalBytes, 0);
    const sortedByLatest = [...incomplete].sort((a, b) => b.rowId - a.rowId);
    return {
      scope: scopes.length > 1 ? 'all' : scopes[0],
      scopes,
      status: sortedByLatest[0].status,
      indexedSoFar: totalFiles,
      discoveredFiles,
      hashedFiles,
      reusedFiles,
      processedBytes,
      totalBytes,
      startedAt: sortedByLatest[0].startedAt,
      finishedAt: sortedByLatest[0].finishedAt,
    };
  }

  insertAuditLog(entry) {
    this.stmts.insertAuditLog.run(
      entry.id,
      entry.timestamp,
      entry.action,
      entry.status,
      entry.sourcePath ?? null,
      entry.destinationPath ?? null,
      entry.sha256 ?? null,
      entry.size ?? 0,
      entry.batchId ?? null,
      entry.mode ?? null,
      entry.reason ?? null,
      entry.errorMessage ?? null,
      entry.metadata ? JSON.stringify(entry.metadata) : null,
    );
  }

  listAuditLogs({ action = '', status = '', search = '', limit = 100, offset = 0 } = {}) {
    const conditions = [];
    const params = [];

    if (action && action !== 'all') {
      conditions.push('action = ?');
      params.push(action);
    }
    if (status && status !== 'all') {
      conditions.push('status = ?');
      params.push(status);
    }
    if (search && search.trim()) {
      const escaped = search.trim().toLowerCase().replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
      const pattern = `%${escaped}%`;
      conditions.push(
        "(LOWER(COALESCE(source_path, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(destination_path, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(reason, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(sha256, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(batch_id, '')) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = this.db.prepare(`SELECT COUNT(*) AS total FROM audit_logs ${whereClause}`).get(...params);
    const rows = this.db
      .prepare(
        `SELECT id, timestamp, action, status, source_path AS sourcePath,
                destination_path AS destinationPath, sha256, size,
                batch_id AS batchId, mode, reason, error_message AS errorMessage,
                metadata_json AS metadataJson
         FROM audit_logs
         ${whereClause}
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    return {
      totalCount: Number(countRow?.total ?? 0),
      entries: rows.map(({ metadataJson, ...row }) => ({
        ...row,
        size: Number(row.size ?? 0),
        metadata: metadataJson ? JSON.parse(metadataJson) : null,
      })),
    };
  }

  getAuditLogSummary() {
    const row = this.stmts.getAuditLogSummary.get();
    return {
      totalCount: Number(row?.totalCount ?? 0),
      successCount: Number(row?.successCount ?? 0),
      errorCount: Number(row?.errorCount ?? 0),
      skippedCount: Number(row?.skippedCount ?? 0),
      softDeleteCount: Number(row?.softDeleteCount ?? 0),
      restoreCount: Number(row?.restoreCount ?? 0),
      purgeCount: Number(row?.purgeCount ?? 0),
      backupCopyCount: Number(row?.backupCopyCount ?? 0),
      backupMirrorDeleteCount: Number(row?.backupMirrorDeleteCount ?? 0),
    };
  }
}
