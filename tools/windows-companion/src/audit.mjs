import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export const AUDIT_ACTIONS = new Set([
  'soft_delete',
  'restore',
  'purge',
  'backup_copy',
  'backup_mirror_delete',
  'prune_empty_folder',
]);
export const AUDIT_STATUSES = new Set(['success', 'error', 'skipped']);

export class AuditLogger {
  constructor({ db, logFilePath }) {
    this.db = db;
    this.logFilePath = path.resolve(logFilePath);
    this.writeQueue = Promise.resolve();
  }

  async record({
    action,
    status = 'success',
    sourcePath = null,
    destinationPath = null,
    sha256 = null,
    size = 0,
    batchId = null,
    mode = null,
    reason = null,
    errorMessage = null,
    metadata = null,
  }) {
    const entry = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      action: AUDIT_ACTIONS.has(action) ? action : 'unknown',
      status: AUDIT_STATUSES.has(status) ? status : 'success',
      sourcePath: sourcePath ? String(sourcePath) : null,
      destinationPath: destinationPath ? String(destinationPath) : null,
      sha256: sha256 ? String(sha256) : null,
      size: Number.isFinite(Number(size)) ? Number(size) : 0,
      batchId: batchId ? String(batchId) : null,
      mode: mode ? String(mode) : null,
      reason: reason ? String(reason) : null,
      errorMessage: errorMessage ? String(errorMessage) : null,
      metadata: metadata && typeof metadata === 'object' ? metadata : null,
    };

    try {
      this.db.insertAuditLog(entry);
    } catch {}

    const line = JSON.stringify(entry) + '\n';
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.logFilePath), { recursive: true });
        await appendFile(this.logFilePath, line, { encoding: 'utf8', mode: 0o600 });
      })
      .catch(() => {});

    await this.writeQueue;
    return entry;
  }

  list(options = {}) {
    return this.db.listAuditLogs(options);
  }

  getSummary() {
    return this.db.getAuditLogSummary();
  }

  async flush() {
    await this.writeQueue;
  }
}
