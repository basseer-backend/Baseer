import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  UsePipes,
  Query,
  Headers,
  Res,
  Optional,
  Logger,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
  ApiHeader,
} from '@nestjs/swagger';
import { Response } from 'express';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { isUUID } from 'class-validator';
import * as crypto from 'crypto';
import { ImageInputDto } from '../../common/dto/image-input.dto';
import { OcrResultDto } from './dto/ocr-result.dto';
import {
  ApiOkEnvelope,
  ApiAcceptedEnvelope,
  ApiErrorExamples,
} from '../../common/decorators/swagger.decorator';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import { AppErrorCode } from '../../common/constants/error-codes';
import { requireDemoResults } from '../../common/helpers/demo-results.helper';
import { AppException } from '../../common/exceptions/app.exception';
import { validateImageInput } from '../../common/helpers/image-validation.helper';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ImageSanitizerPipe } from '../../common/pipes/image-sanitizer.pipe';
import { TaskStatus } from '../tasks/enums/task-status.enum';
import { TasksService } from '../tasks/tasks.service';
import { TaskResponseDto } from '../tasks/dto/task-response.dto';
import {
  DEFAULT_OCR_BACKOFF_DELAY_MS,
  DEFAULT_OCR_JOB_ATTEMPTS,
  OCR_JOB_NAME,
  OCR_QUEUE_NAME,
  OcrJobData,
} from './ocr.constants';
import { OcrService } from './ocr.service';
import { OcrTempStorageService } from './services/ocr-temp-storage.service';

@ApiTags('OCR & Documents')
@ApiBearerAuth('JWT')
@UseGuards(JwtAuthGuard)
@Controller('ocr')
export class OcrController {
  private readonly logger = new Logger(OcrController.name);

  constructor(
    @Optional() private readonly ocrService: OcrService = new OcrService(),
    @Optional() private readonly ocrTempStorage?: OcrTempStorageService,
    @Optional() private readonly tasksService?: TasksService,
    @Optional()
    @InjectQueue(OCR_QUEUE_NAME)
    private readonly ocrQueue?: Queue<OcrJobData>,
  ) {}

  @Post('read')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Read text from captured image (Prescription, Menu, Sign)',
    description:
      'Extracts text from Base64 image payload. When async=true is specified, enqueues an asynchronous OCR job via BullMQ and returns HTTP 202 Accepted with a task tracking payload. Otherwise processes synchronously and returns HTTP 200 OK. Fake test triggers: pass imageBase64 as "blurry", "dark", "notext", "unsupported", "toolarge", "lowconfidence", or "timeout".',
  })
  @ApiQuery({
    name: 'async',
    required: false,
    type: Boolean,
    description:
      'When true, processes the document asynchronously and returns HTTP 202 with task status.',
  })
  @ApiHeader({
    name: 'X-Client-Task-Id',
    required: false,
    description:
      'Optional client-provided UUID for task idempotency when async=true.',
  })
  @ApiOkEnvelope(OcrResultDto)
  @ApiAcceptedEnvelope(TaskResponseDto)
  @ApiErrorExamples(
    AppErrorCode.UNAUTHORIZED,
    AppErrorCode.IMAGE_BLURRY,
    AppErrorCode.IMAGE_TOO_DARK,
    AppErrorCode.NO_TEXT_DETECTED,
    AppErrorCode.UNSUPPORTED_IMAGE_FORMAT,
    AppErrorCode.LOW_CONFIDENCE,
    AppErrorCode.REQUEST_TIMEOUT,
    AppErrorCode.VALIDATION_FAILED,
    AppErrorCode.FILE_TOO_LARGE,
    AppErrorCode.INTERNAL_SERVER_ERROR,
    AppErrorCode.SERVICE_UNAVAILABLE,
  )
  @UsePipes(ImageSanitizerPipe)
  readDocument(
    @Body() body: ImageInputDto,
    @Query('async') isAsync?: string | boolean,
    @Headers('x-client-task-id') clientTaskIdHeader?: string,
    @CurrentUserId() userId?: string,
    @Res({ passthrough: true }) res?: Response,
  ): OcrResultDto | Promise<TaskResponseDto> {
    if (
      isAsync !== undefined &&
      isAsync !== 'true' &&
      isAsync !== 'false' &&
      isAsync !== true &&
      isAsync !== false
    ) {
      throw new AppException(
        AppErrorCode.VALIDATION_FAILED,
        'Query parameter "async" must be a boolean ("true" or "false").',
      );
    }

    const isAsyncRequested = isAsync === 'true' || isAsync === true;

    // --- Synchronous Path (Default & Contract Fixture Compatible) ---
    // Returns synchronously without Promise to preserve strict contract-validator compatibility
    if (!isAsyncRequested) {
      if (res && typeof res.status === 'function') {
        res.status(HttpStatus.OK);
      }
      return this.ocrService.readDocumentSync(body.imageBase64);
    }

    // --- Asynchronous Path (BullMQ + Redis 7200s Task Lifecycle) ---
    requireDemoResults();
    return this.processAsyncDocument(
      body,
      clientTaskIdHeader,
      userId,
      res,
    );
  }

  private async processAsyncDocument(
    body: ImageInputDto,
    clientTaskIdHeader?: string,
    userId?: string,
    res?: Response,
  ): Promise<TaskResponseDto> {
    if (!userId) {
      throw new AppException(
        AppErrorCode.UNAUTHORIZED,
        'Authentication is required for asynchronous task processing.',
      );
    }

    if (!this.tasksService || !this.ocrQueue || !this.ocrTempStorage) {
      this.logger.error(
        'Asynchronous OCR dependencies are not fully injected into OcrController.',
      );
      throw new AppException(
        AppErrorCode.INTERNAL_SERVER_ERROR,
        'Asynchronous OCR processing is currently unavailable.',
      );
    }

    // 1. Validate image payload and test triggers
    validateImageInput(body.imageBase64, { allowNoTextTrigger: true });

    // 2. Resolve and validate client idempotency identifier (PostgreSQL column is UUID)
    const trimmedClientTaskId = clientTaskIdHeader?.trim();
    if (trimmedClientTaskId && !isUUID(trimmedClientTaskId)) {
      throw new AppException(
        AppErrorCode.VALIDATION_FAILED,
        'X-Client-Task-Id header must be a valid UUID.',
      );
    }
    const clientTaskId = trimmedClientTaskId || crypto.randomUUID();

    // 3. Create or retrieve task (PostgreSQL metadata + Redis authoritative state with 7200s TTL)
    const { task, created } = await this.tasksService.createOrGet(userId, {
      clientTaskId,
      taskType: 'OCR_DOCUMENT',
    });

    // 4. Handle duplicate / idempotent submissions without overwriting active inputs or re-enqueuing
    let existingTempFile: string | null = null;
    if (!created) {
      let authoritativeState = null;
      try {
        authoritativeState = await this.tasksService.getForUser(
          userId,
          task.id,
        );
      } catch {
        authoritativeState = null;
      }

      const currentStatus =
        authoritativeState?.status ?? (task.status as TaskStatus);

      // Never re-enqueue or overwrite files if the task is already PROCESSING, COMPLETED, FAILED, or CANCELLED
      if (currentStatus !== TaskStatus.PENDING) {
        if (res && typeof res.status === 'function') {
          res.status(HttpStatus.ACCEPTED);
        }
        return authoritativeState
          ? TaskResponseDto.fromRedisState(authoritativeState)
          : TaskResponseDto.fromEntity(task);
      }

      const existingJob = await this.ocrQueue.getJob(task.id);
      if (existingJob) {
        this.logger.debug(
          `Idempotent duplicate request for task ${task.id} (clientTaskId: ${clientTaskId}). Returning existing task state.`,
        );
        if (res && typeof res.status === 'function') {
          res.status(HttpStatus.ACCEPTED);
        }
        return authoritativeState
          ? TaskResponseDto.fromRedisState(authoritativeState)
          : TaskResponseDto.fromEntity(task);
      }

      // Crash-recovery path: task is still PENDING but no BullMQ job exists; reuse temp file if present
      existingTempFile = await this.ocrTempStorage.findTempImageForTask(
        task.id,
      );
    }

    // 5. Persist image payload temporarily outside Redis and PostgreSQL (only if not already present)
    let tempFilePath: string;
    if (existingTempFile) {
      tempFilePath = existingTempFile;
    } else {
      try {
        tempFilePath = await this.ocrTempStorage.saveTempImage(
          task.id,
          body.imageBase64,
        );
      } catch (saveErr: any) {
        this.logger.error(
          `Failed to store temporary image for task ${task.id}: ${saveErr?.message}`,
        );
        try {
          await this.tasksService.markFailed(
            task.id,
            AppErrorCode.INTERNAL_SERVER_ERROR,
          );
        } catch (markErr: any) {
          this.logger.warn(
            `Failed to transition task ${task.id} to FAILED after temp storage error: ${markErr?.message}`,
          );
        }
        throw new AppException(
          AppErrorCode.INTERNAL_SERVER_ERROR,
          'Failed to store temporary image payload.',
        );
      }
    }

    // 6. Enqueue BullMQ job containing only minimal metadata and safe file path
    try {
      await this.ocrQueue.add(
        OCR_JOB_NAME,
        {
          taskId: task.id,
          tempFilePath,
          userId,
          clientTaskId,
        },
        {
          jobId: task.id, // Task ID used as deterministic job ID for deduplication
          attempts: DEFAULT_OCR_JOB_ATTEMPTS,
          backoff: {
            type: 'exponential',
            delay: DEFAULT_OCR_BACKOFF_DELAY_MS,
          },
          removeOnComplete: { age: 7200, count: 1000 },
          removeOnFail: { age: 7200, count: 1000 },
        },
      );
    } catch (queueErr: any) {
      this.logger.error(
        `Failed to enqueue BullMQ job for task ${task.id}: ${queueErr?.message}`,
      );

      // Safe rollback: unlink temporary file and transition task to FAILED
      await this.ocrTempStorage.deleteTempImage(tempFilePath);
      try {
        await this.tasksService.markFailed(
          task.id,
          AppErrorCode.INTERNAL_SERVER_ERROR,
        );
      } catch (markErr: any) {
        this.logger.error(
          `Failed to transition task ${task.id} to FAILED after queue error: ${markErr?.message}`,
        );
      }

      throw new AppException(
        AppErrorCode.INTERNAL_SERVER_ERROR,
        'Failed to schedule OCR task for processing.',
      );
    }

    // 7. Return HTTP 202 Accepted with TaskResponseDto
    if (res && typeof res.status === 'function') {
      res.status(HttpStatus.ACCEPTED);
    }

    return TaskResponseDto.fromEntity(task);
  }
}
