import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { Public } from '../../common/decorators/public.decorator';
import type { User, Workspace } from '@docmost/db/types/entity.types';
import { AnnouncementService } from './announcement.service';
import {
  AnnouncementIdDto,
  CreateAnnouncementDto,
  ListAnnouncementsDto,
  UpdateAnnouncementDto,
} from './dto/announcement.dto';

@UseGuards(JwtAuthGuard)
@Controller('announcements')
export class AnnouncementController {
  constructor(private readonly announcementService: AnnouncementService) {}

  @HttpCode(HttpStatus.OK)
  @Post('/')
  list(@Body() dto: ListAnnouncementsDto, @AuthUser() user: User, @AuthWorkspace() workspace: Workspace) {
    return this.announcementService.list(dto, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('visible')
  visible(@AuthWorkspace() workspace: Workspace) {
    return this.announcementService.visible(workspace, false);
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('public')
  publicVisible(@AuthWorkspace() workspace: Workspace) {
    return this.announcementService.visible(workspace, true);
  }

  @HttpCode(HttpStatus.OK)
  @Post('create')
  create(
    @Body() dto: CreateAnnouncementDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.announcementService.create(dto, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('update')
  update(
    @Body() dto: UpdateAnnouncementDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.announcementService.update(dto, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('archive')
  archive(
    @Body() dto: AnnouncementIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.announcementService.archive(
      dto.announcementId,
      user,
      workspace,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('unarchive')
  unarchive(
    @Body() dto: AnnouncementIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.announcementService.unarchive(
      dto.announcementId,
      user,
      workspace,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('delete')
  remove(
    @Body() dto: AnnouncementIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.announcementService.remove(
      dto.announcementId,
      user,
      workspace,
    );
  }
}
