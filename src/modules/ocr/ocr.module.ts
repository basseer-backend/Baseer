import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { OcrService } from './ocr.service';
import { OcrController } from './ocr.controller';
import { OcrProcessor } from './processors/ocr.processor';
import { OcrTempStorageService } from './services/ocr-temp-storage.service';
import { OcrTaskLifecycleService } from './services/ocr-task-lifecycle.service';
import { OCR_QUEUE_NAME } from './ocr.constants';
import { TasksModule } from '../tasks/tasks.module';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

@Module({
  imports: [
    BullModule.registerQueue({
      name: OCR_QUEUE_NAME,
      forceDisconnectOnShutdown: true,
      defaultJobOptions: {
        removeOnComplete: { age: 7200, count: 1000 },
        removeOnFail: { age: 7200, count: 1000 },
      },
    }),
    TasksModule,
  ],
  controllers: [OcrController],
  providers: [
    OcrService,
    OcrTempStorageService,
    OcrTaskLifecycleService,
    OcrProcessor,
    JwtAuthGuard,
  ],
  exports: [OcrService, OcrTempStorageService],
})
export class OcrModule {}
