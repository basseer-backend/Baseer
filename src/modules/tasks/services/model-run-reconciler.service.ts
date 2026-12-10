import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { TaskExecutionRepository } from '../../../database/repositories/task-execution.repository';
import { RedisTaskStoreService } from './redis-task-store.service';
import { parseRunEnd, TaskModelRunsService } from './task-model-runs.service';

@Injectable()
export class ModelRunReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ModelRunReconciler.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(
    private readonly store: RedisTaskStoreService,
    private readonly runs: TaskModelRunsService,
    private readonly tasks: TaskExecutionRepository,
  ) {}

  onApplicationBootstrap() {
    const schedule = () => {
      this.active ??= this.reconcile().catch(() => {
        this.logger.warn('Model run reconciliation temporarily unavailable.');
      }).finally(() => { this.active = undefined; });
    };
    this.timer = setInterval(schedule, 15000);
    this.timer.unref();
    schedule();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.active;
  }

  // Only the accepted receipt identifies the winner. An old PENDING
  // reservation (or legacy PROCESSING row) without a receipt remains unknown
  // until normal task retention deletes it; never replay a provider from here.
  async reconcile() {
    const results = await Promise.allSettled([this.reconcileRunEnds(), this.reconcileWinners()]);
    if (results.some(result => result.status === 'rejected')) {
      throw new Error('Model run receipt scan failed.');
    }
  }

  async reconcileRunEnds() {
    let cursor = '0';
    do {
      const [next, entries] = await this.store.scanRunEnds(cursor);
      cursor = next;
      for (let i = 0; i < entries.length; i += 2) {
        const raw = entries[i + 1];
        try {
          const end = parseRunEnd(raw, entries[i]);
          await this.runs.applyRunEnd(end);
          await this.store.acknowledgeRunEnd(end.runId, raw);
        } catch {
          this.logger.warn('Model run end reconciliation pending.');
        }
      }
    } while (cursor !== '0');
  }

  async reconcileWinners() {
    let cursor = '0';
    do {
      const [next, entries] = await this.store.scanWinnerReceipts(cursor);
      cursor = next;
      for (let i = 0; i < entries.length; i += 2) {
        const taskId = entries[i];
        const receipt = entries[i + 1];
        try {
          const { runId, acceptedAt } = JSON.parse(receipt);
          if (!runId || !Number.isFinite(Date.parse(acceptedAt))) throw new Error('Invalid receipt');
          if (await this.tasks.count({ where: { id: taskId } })) {
            await this.runs.markFinalAnswer(taskId, runId, new Date(acceptedAt));
          }
          // A deleted task has already cascaded its records.
          await this.store.acknowledgeWinner(taskId, receipt);
        } catch {
          this.logger.warn('Accepted model run reconciliation pending.');
        }
      }
    } while (cursor !== '0');
  }
}
