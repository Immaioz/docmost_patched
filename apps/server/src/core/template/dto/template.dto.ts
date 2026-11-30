import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';

const emptyToUndefined = ({ value }: { value: unknown }) =>
  value === '' ? undefined : value;

export class ListTemplatesDto extends PaginationOptions {
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  spaceId?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  currentSpaceId?: string;
}

export class TemplateIdDto {
  @IsString()
  @IsUUID()
  templateId: string;
}

export class CreateTemplateDto {
  @IsString()
  @MaxLength(300)
  title: string;

  @IsOptional()
  @IsUUID()
  spaceId?: string;
}

export class UpdateTemplateDto extends TemplateIdDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  icon?: string | null;

  @IsOptional()
  @IsObject()
  content?: Record<string, unknown>;

  @IsOptional()
  @IsUUID()
  spaceId?: string | null;
}

export class ApplyTemplateDto extends TemplateIdDto {
  @IsOptional()
  @IsDateString()
  templateUpdatedAt?: string;

  @IsUUID()
  pageId: string;

  @IsOptional()
  @IsObject()
  variableValues?: Record<string, string>;
}

export class UseTemplateDto extends TemplateIdDto {
  @IsOptional()
  @IsDateString()
  templateUpdatedAt?: string;

  @IsUUID()
  spaceId: string;

  @IsOptional()
  @IsUUID()
  parentPageId?: string;

  @IsOptional()
  @IsObject()
  variableValues?: Record<string, string>;
}
