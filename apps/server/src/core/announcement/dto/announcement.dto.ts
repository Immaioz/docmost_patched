import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';

export const ANNOUNCEMENT_TYPES = [
  'info',
  'success',
  'warning',
  'critical',
  'neutral',
];

export const ANNOUNCEMENT_COLORS = [
  'blue',
  'green',
  'yellow',
  'red',
  'purple',
  'gray',
  'black',
];

export const ANNOUNCEMENT_AUDIENCES = ['members', 'everyone'];

export class ListAnnouncementsDto extends PaginationOptions {
  @IsOptional()
  @IsIn(['active', 'archived', 'all'])
  status?: 'active' | 'archived' | 'all' = 'active';
}

export class AnnouncementIdDto {
  @IsString()
  @IsNotEmpty()
  announcementId: string;
}

export class CreateAnnouncementDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  title: string;

  @IsIn(ANNOUNCEMENT_TYPES)
  type: string;

  @IsIn(ANNOUNCEMENT_COLORS)
  color: string;

  @IsObject()
  content: Record<string, unknown>;

  @IsBoolean()
  isDismissible: boolean;

  @IsOptional()
  @IsIn(ANNOUNCEMENT_AUDIENCES)
  audience?: string;

  @IsOptional()
  @IsDateString()
  startsAt?: string | null;

  @IsOptional()
  @IsDateString()
  endsAt?: string | null;

  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}

export class UpdateAnnouncementDto extends CreateAnnouncementDto {
  @IsString()
  @IsNotEmpty()
  announcementId: string;
}
