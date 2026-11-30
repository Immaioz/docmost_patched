import { Module } from '@nestjs/common';
import { PageModule } from '../page/page.module';
import { ShareModule } from '../share/share.module';
import { BaseController } from './base.controller';
import {
  BaseFormShareController,
  PublicFormController,
} from './base-form.controller';
import { BaseFilterService } from './services/base-filter.service';
import { BasePropertyService } from './services/base-property.service';
import { BaseRowService } from './services/base-row.service';
import { BaseService } from './services/base.service';
import { BaseViewService } from './services/base-view.service';
import { BaseWsService } from './realtime/base-ws.service';
import { BaseImportService } from './services/base-import.service';
import { BaseImportProcessor } from './processors/base-import.processor';
import { BaseFormService } from './services/base-form.service';

@Module({
  imports: [PageModule, ShareModule],
  controllers: [BaseController, BaseFormShareController, PublicFormController],
  providers: [
    BaseService,
    BasePropertyService,
    BaseViewService,
    BaseRowService,
    BaseFilterService,
    BaseWsService,
    BaseImportService,
    BaseImportProcessor,
    BaseFormService,
  ],
  exports: [BaseService, BaseWsService],
})
export class BaseModule {}
