import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { User } from '@docmost/db/types/entity.types';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { UserThrottlerGuard } from '../../integrations/throttle/user-throttler.guard';
import {
  ALL_NAMED_THROTTLERS_SKIPPED,
  BASE_FORM_INFO_THROTTLER,
  BASE_FORM_SUBMIT_THROTTLER,
} from '../../integrations/throttle/throttler-names';
import { BaseFormService } from './services/base-form.service';
import {
  FormKeyDto,
  FormShareDto,
  SubmitFormPreviewDto,
  SubmitPublicFormDto,
  UpdateFormShareDto,
} from './dto/base-form.dto';

function optionalUser(req: any): User | null {
  return req?.user?.user ?? null;
}

@UseGuards(JwtAuthGuard)
@Controller('bases/forms')
export class BaseFormShareController {
  constructor(private readonly baseFormService: BaseFormService) {}

  @HttpCode(HttpStatus.OK)
  @Post('share')
  getShare(@Body() dto: FormShareDto, @AuthUser() user: User) {
    return this.baseFormService.getShare(dto, user);
  }

  @HttpCode(HttpStatus.OK)
  @Post('share/update')
  updateShare(@Body() dto: UpdateFormShareDto, @AuthUser() user: User) {
    return this.baseFormService.updateShare(dto, user);
  }

  @HttpCode(HttpStatus.OK)
  @Post('submit')
  submitPreview(@Body() dto: SubmitFormPreviewDto, @AuthUser() user: User) {
    return this.baseFormService.submitPreview(dto, user);
  }
}

@UseGuards(OptionalJwtAuthGuard, UserThrottlerGuard)
@Controller('bases/forms')
export class PublicFormController {
  constructor(private readonly baseFormService: BaseFormService) {}

  @SkipThrottle({
    ...ALL_NAMED_THROTTLERS_SKIPPED,
    [BASE_FORM_INFO_THROTTLER]: false,
  })
  @Throttle({ [BASE_FORM_INFO_THROTTLER]: { limit: 120, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('public/info')
  info(@Body() dto: FormKeyDto, @Req() req: any) {
    return this.baseFormService.getPublicInfo(dto, optionalUser(req));
  }

  @SkipThrottle({
    ...ALL_NAMED_THROTTLERS_SKIPPED,
    [BASE_FORM_SUBMIT_THROTTLER]: false,
  })
  @Throttle({ [BASE_FORM_SUBMIT_THROTTLER]: { limit: 30, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('public/submit')
  submit(@Body() dto: SubmitPublicFormDto, @Req() req: any) {
    return this.baseFormService.submitPublic(dto, optionalUser(req));
  }
}
