import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  OcrTempStorageService,
  DEFAULT_TEMP_FILE_MAX_AGE_MS,
} from './ocr-temp-storage.service';

describe('OcrTempStorageService', () => {
  let service: OcrTempStorageService;
  const createdFiles: string[] = [];

  beforeEach(() => {
    service = new OcrTempStorageService();
    service.onModuleInit();
  });

  afterEach(async () => {
    for (const f of createdFiles) {
      if (fs.existsSync(f)) {
        try {
          await fs.promises.unlink(f);
        } catch {}
      }
    }
    createdFiles.length = 0;
  });

  it('should be defined and initialize storage directory', () => {
    expect(service).toBeDefined();
    const dir = service.getStorageDir();
    expect(dir).toBeDefined();
    expect(fs.existsSync(dir)).toBe(true);
  });

  describe('validatePathSafety', () => {
    it('accepts safe paths located strictly inside the storage directory', () => {
      const dir = service.getStorageDir();
      const safePath = path.join(dir, 'ocr_test_123.bin');
      expect(service.validatePathSafety(safePath)).toBe(path.resolve(safePath));
    });

    it('rejects path traversal attempts pointing outside the storage directory', () => {
      const dir = service.getStorageDir();
      const maliciousPath = path.join(dir, '..', '..', 'evil.txt');
      expect(() => service.validatePathSafety(maliciousPath)).toThrowError(
        /Security violation: path ".*" is outside allowed storage directory/i,
      );
    });

    it('rejects completely arbitrary external filesystem paths', () => {
      const externalPath =
        process.platform === 'win32'
          ? 'C:\\Windows\\System32\\calc.exe'
          : '/etc/passwd';
      expect(() => service.validatePathSafety(externalPath)).toThrowError(
        /Security violation: path ".*" is outside allowed storage directory/i,
      );
    });
  });

  describe('saveTempImage and readTempImage', () => {
    it('saves image base64 payload to disk and reads it back accurately', async () => {
      const taskId = 'test-task-123';
      const samplePayload = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA';

      const savedPath = await service.saveTempImage(taskId, samplePayload);
      createdFiles.push(savedPath);

      expect(fs.existsSync(savedPath)).toBe(true);
      expect(savedPath).toContain('ocr_test-task-123_');
      expect(savedPath.endsWith('.bin')).toBe(true);

      const readBack = await service.readTempImage(savedPath);
      expect(readBack).toBe(samplePayload);
    });

    it('generates distinct filenames for consecutive saves of the same task ID', async () => {
      const taskId = 'task-dup';
      const path1 = await service.saveTempImage(taskId, 'payload1');
      const path2 = await service.saveTempImage(taskId, 'payload2');
      createdFiles.push(path1, path2);

      expect(path1).not.toBe(path2);
    });
  });

  describe('deleteTempImage', () => {
    it('deletes an existing temporary file successfully', async () => {
      const savedPath = await service.saveTempImage('task-del', 'payload');
      expect(await service.exists(savedPath)).toBe(true);

      const deleted = await service.deleteTempImage(savedPath);
      expect(deleted).toBe(true);
      expect(await service.exists(savedPath)).toBe(false);
    });

    it('returns false idempotently when attempting to delete a non-existent file', async () => {
      const dir = service.getStorageDir();
      const fakePath = path.join(dir, 'ocr_non_existent.bin');
      const deleted = await service.deleteTempImage(fakePath);
      expect(deleted).toBe(false);
    });
  });

  describe('cleanupStaleFiles', () => {
    it('deletes stale abandoned files older than maxAgeMs and preserves newer files', async () => {
      const stalePath = await service.saveTempImage('task-stale', 'stale-data');
      const freshPath = await service.saveTempImage('task-fresh', 'fresh-data');
      createdFiles.push(stalePath, freshPath);

      // Artificially age the stale file by setting mtime to 30 minutes in the past
      const thirtyMinutesAgo = (Date.now() - 30 * 60 * 1000) / 1000;
      await fs.promises.utimes(stalePath, thirtyMinutesAgo, thirtyMinutesAgo);

      const deletedCount = await service.cleanupStaleFiles(
        DEFAULT_TEMP_FILE_MAX_AGE_MS,
      );

      expect(deletedCount).toBeGreaterThanOrEqual(1);
      expect(await service.exists(stalePath)).toBe(false);
      expect(await service.exists(freshPath)).toBe(true);
    });

    it('preserves stale files when canDeleteFile predicate returns false', async () => {
      const protectedPath = await service.saveTempImage(
        'task-protected',
        'protected-data',
      );
      createdFiles.push(protectedPath);

      const thirtyMinutesAgo = (Date.now() - 30 * 60 * 1000) / 1000;
      await fs.promises.utimes(
        protectedPath,
        thirtyMinutesAgo,
        thirtyMinutesAgo,
      );

      const deletedCount = await service.cleanupStaleFiles(
        DEFAULT_TEMP_FILE_MAX_AGE_MS,
        async (fileName) => !fileName.includes('task-protected'),
      );

      expect(deletedCount).toBe(0);
      expect(await service.exists(protectedPath)).toBe(true);
    });

    it('extracts taskId from generated filenames accurately', () => {
      expect(
        service.extractTaskIdFromFilename(
          'ocr_123e4567-e89b-12d3-a456-426614174000_abcd-ef01.bin',
        ),
      ).toBe('123e4567-e89b-12d3-a456-426614174000');
      expect(service.extractTaskIdFromFilename('invalid.txt')).toBeNull();
    });
  });

  describe('findTempImageForTask and deleteTempFilesForTask', () => {
    it('finds and deletes all temporary files matching a taskId', async () => {
      const taskId = 'task-cleanup-match';
      const filePath = await service.saveTempImage(taskId, 'sample-payload');
      createdFiles.push(filePath);

      const found = await service.findTempImageForTask(taskId);
      expect(found).toBe(filePath);

      const deleted = await service.deleteTempFilesForTask(taskId);
      expect(deleted).toBe(1);
      expect(await service.exists(filePath)).toBe(false);
      expect(await service.findTempImageForTask(taskId)).toBeNull();
    });
  });
});
