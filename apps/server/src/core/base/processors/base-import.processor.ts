import { Logger, OnModuleDestroy } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import { BaseImportService } from '../services/base-import.service';

@Processor(QueueName.BASE_IMPORT_QUEUE)
export class BaseImportProcessor extends WorkerHost implements OnModuleDestroy {
  private readonly logger = new Logger(BaseImportProcessor.name);

  constructor(private readonly importService: BaseImportService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name !== QueueJob.BASE_CSV_IMPORT) return;
    await this.importService.process(job.data.fileTaskId);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job) {
    this.logger.error(
      `Base import ${job.data?.fileTaskId ?? ''} failed: ${job.failedReason}`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
    }
  }
}
