export const OCR_QUEUE_NAME = 'ocr-queue';
export const OCR_JOB_NAME = 'process-ocr-document';
export const DEFAULT_OCR_WORKER_CONCURRENCY = 2;
export const DEFAULT_OCR_JOB_ATTEMPTS = 2;
export const DEFAULT_OCR_BACKOFF_DELAY_MS = 1000;

export interface OcrJobData {
  taskId: string;
  tempFilePath: string;
  userId: string;
  clientTaskId?: string;
}
