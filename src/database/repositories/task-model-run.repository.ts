import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { TaskModelRun } from '../entities/task-model-run.entity';
import { DatabaseRepository } from './db.repository';

@Injectable()
export class TaskModelRunRepository extends DatabaseRepository<TaskModelRun> {
  async reserve(data: Pick<TaskModelRun, 'id' | 'taskExecutionId' | 'modelKey' | 'runRole' | 'status' | 'versionLabel' | 'versionSource'>) {
    // INSERT only. Re-entry for the same activation must never overwrite a reservation.
    await this.model.insert(data);
    return { id: data.id };
  }

  constructor(
    @InjectRepository(TaskModelRun)
    protected readonly model: Repository<TaskModelRun>,
  ) {
    super(model);
  }
}
