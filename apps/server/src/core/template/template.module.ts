import { Module } from '@nestjs/common';
import { TemplateController } from './template.controller';
import { TemplateService } from './services/template.service';
import { TemplateAccessService } from './services/template-access.service';
import { PageModule } from '../page/page.module';
import { AttachmentModule } from '../attachment/attachment.module';

@Module({
  imports: [PageModule, AttachmentModule],
  controllers: [TemplateController],
  providers: [TemplateService, TemplateAccessService],
  exports: [TemplateAccessService],
})
export class TemplateModule {}
