import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const DEFAULT_TEMP_FILE_MAX_AGE_MS = 15 * 60 * 1000; // 15 minutes

@Injectable()
export class OcrTempStorageService implements OnModuleInit {
  private readonly logger = new Logger(OcrTempStorageService.name);
  private readonly storageDir: string;

  constructor() {
    this.storageDir = path.resolve(os.tmpdir(), 'baseer-ocr-temp');
  }

  onModuleInit(): void {
    this.ensureDirectoryExists();
  }

  /**
   * Returns the canonical storage directory path.
   */
  getStorageDir(): string {
    return this.storageDir;
  }

  /**
   * Ensures the storage directory exists with restrictive permissions (0700).
   */
  private ensureDirectoryExists(): void {
    try {
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
      } else {
        try {
          fs.chmodSync(this.storageDir, 0o700);
        } catch {
          // Ignore chmod error on non-POSIX filesystems (Windows)
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to initialize OCR temp directory at "${this.storageDir}": ${msg}`,
      );
      throw err;
    }
  }

  /**
   * Validates that the target path resolves strictly inside the configured storage directory.
   * Throws an error if path traversal is detected.
   */
  validatePathSafety(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    const normalizedStorageDir = path.resolve(this.storageDir);

    if (
      !resolved.startsWith(normalizedStorageDir + path.sep) &&
      resolved !== normalizedStorageDir
    ) {
      throw new Error(
        `Security violation: path "${targetPath}" is outside allowed storage directory.`,
      );
    }

    return resolved;
  }

  /**
   * Extracts the sanitized task ID from a generated temp filename (`ocr_<taskId>_<uuid>.bin`).
   */
  extractTaskIdFromFilename(fileName: string): string | null {
    if (!fileName.startsWith('ocr_') || !fileName.endsWith('.bin')) {
      return null;
    }
    const lastUnderscore = fileName.lastIndexOf('_');
    if (lastUnderscore <= 4) {
      return null;
    }
    return fileName.slice(4, lastUnderscore) || null;
  }

  /**
   * Persists an imageBase64 payload temporarily outside Redis and PostgreSQL.
   * Filename is generated using the task ID and a random UUID to avoid collisions.
   * Permissions are set to 0600 (read/write by owner only).
   */
  async saveTempImage(taskId: string, imageBase64: string): Promise<string> {
    this.ensureDirectoryExists();

    const sanitizedTaskId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
    const uniqueSuffix = crypto.randomUUID();
    const fileName = `ocr_${sanitizedTaskId}_${uniqueSuffix}.bin`;
    const targetPath = this.validatePathSafety(
      path.join(this.storageDir, fileName),
    );

    await fs.promises.writeFile(targetPath, imageBase64, {
      encoding: 'utf8',
      mode: 0o600,
    });

    return targetPath;
  }

  /**
   * Reads the temporary image payload from disk.
   */
  async readTempImage(filePath: string): Promise<string> {
    const safePath = this.validatePathSafety(filePath);
    return fs.promises.readFile(safePath, { encoding: 'utf8' });
  }

  /**
   * Idempotently deletes a temporary file.
   * Does not throw if the file has already been deleted or does not exist.
   */
  async deleteTempImage(filePath: string): Promise<boolean> {
    try {
      const safePath = this.validatePathSafety(filePath);
      if (fs.existsSync(safePath)) {
        await fs.promises.unlink(safePath);
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Failed to delete temporary file "${filePath}": ${msg}`,
      );
      return false;
    }
  }

  /**
   * Checks whether a temporary file exists on disk.
   */
  async exists(filePath: string): Promise<boolean> {
    try {
      const safePath = this.validatePathSafety(filePath);
      return fs.existsSync(safePath);
    } catch {
      return false;
    }
  }

  /**
   * Finds an existing temporary image file associated with the given taskId, if any.
   */
  async findTempImageForTask(taskId: string): Promise<string | null> {
    const sanitizedTaskId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!sanitizedTaskId || !fs.existsSync(this.storageDir)) {
      return null;
    }

    const prefix = `ocr_${sanitizedTaskId}_`;
    const files = await fs.promises.readdir(this.storageDir);
    for (const file of files) {
      if (file.startsWith(prefix) && file.endsWith('.bin')) {
        return this.validatePathSafety(path.join(this.storageDir, file));
      }
    }

    return null;
  }

  /**
   * Idempotently deletes all temporary image files associated with the given taskId.
   */
  async deleteTempFilesForTask(taskId: string): Promise<number> {
    const sanitizedTaskId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!sanitizedTaskId || !fs.existsSync(this.storageDir)) {
      return 0;
    }

    let deletedCount = 0;
    const prefix = `ocr_${sanitizedTaskId}_`;
    try {
      const files = await fs.promises.readdir(this.storageDir);
      for (const file of files) {
        if (file.startsWith(prefix) && file.endsWith('.bin')) {
          const fullPath = this.validatePathSafety(
            path.join(this.storageDir, file),
          );
          if (await this.deleteTempImage(fullPath)) {
            deletedCount++;
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Failed cleaning up temporary files for task "${taskId}": ${msg}`,
      );
    }

    return deletedCount;
  }

  /**
   * Sweeps the temporary directory and deletes files older than maxAgeMs ONLY when
   * `canDeleteFile` confirms the file is not referenced by an active/queued/retrying job.
   */
  async cleanupStaleFiles(
    maxAgeMs: number = DEFAULT_TEMP_FILE_MAX_AGE_MS,
    canDeleteFile?: (fileName: string) => Promise<boolean>,
  ): Promise<number> {
    let deletedCount = 0;
    try {
      if (!fs.existsSync(this.storageDir)) {
        return 0;
      }

      const files = await fs.promises.readdir(this.storageDir);
      const now = Date.now();

      for (const file of files) {
        if (!file.startsWith('ocr_')) {
          continue;
        }

        const fullPath = this.validatePathSafety(
          path.join(this.storageDir, file),
        );
        try {
          const stats = await fs.promises.stat(fullPath);
          const ageMs = now - stats.mtimeMs;

          if (ageMs <= maxAgeMs) {
            continue;
          }

          if (canDeleteFile) {
            const safeToDelete = await canDeleteFile(file);
            if (!safeToDelete) {
              continue;
            }
          }

          await fs.promises.unlink(fullPath);
          deletedCount++;
          this.logger.debug(
            `Deleted abandoned temporary OCR file: "${file}" (age: ${Math.round(ageMs / 1000)}s)`,
          );
        } catch {
          // File may have been removed concurrently
          continue;
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Stale OCR files cleanup error: ${msg}`);
    }

    return deletedCount;
  }
}
