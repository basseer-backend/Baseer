import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TaskExecution } from '../../database/entities/task-execution.entity';
import { TaskModelRun } from '../../database/entities/task-model-run.entity';
import { TaskExecutionRepository } from '../../database/repositories/task-execution.repository';
import { TaskModelRunRepository } from '../../database/repositories/task-model-run.repository';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';
import { RedisTaskStoreService } from './services/redis-task-store.service';
import { ModelRunReconciler } from './services/model-run-reconciler.service';
import { TaskModelRunsService } from './services/task-model-runs.service';
import { RedisModule } from '../../common/redis/redis.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([TaskExecution, TaskModelRun]),
    RedisModule,
  ],
  controllers: [TasksController],
  providers: [
    ModelRunReconciler,
    TasksService,
    TaskModelRunsService,
    TaskExecutionRepository,
    TaskModelRunRepository,
    RedisTaskStoreService,
  ],
  exports: [
    TasksService,
    TaskModelRunsService,
    TaskExecutionRepository,
    TaskModelRunRepository,
    RedisTaskStoreService,
  ],
})
export class TasksModule {}
