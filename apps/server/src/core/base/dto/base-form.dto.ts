import {
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class FormShareDto {
  @IsString()
  pageId: string;

  @IsString()
  viewId: string;
}

export class UpdateFormShareDto extends FormShareDto {
  @IsIn(['none', 'workspace', 'public'])
  access: 'none' | 'workspace' | 'public';

  @IsOptional()
  @IsString()
  requestId?: string;
}

export class FormKeyDto {
  @IsString()
  @MaxLength(64)
  key: string;
}

export class SubmitPublicFormDto extends FormKeyDto {
  @IsObject()
  answers: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  timeZone?: string;
}

export class SubmitFormPreviewDto {
  @IsString()
  pageId: string;

  @IsString()
  viewId: string;

  @IsObject()
  answers: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  timeZone?: string;
}
