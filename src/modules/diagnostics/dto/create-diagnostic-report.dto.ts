import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNotEmptyObject,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class CreateDiagnosticReportDto {
  @ApiProperty({
    description: 'Client application version that generated the diagnostic report.',
    example: '1.4.2',
    maxLength: 32,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  appVersion: string;

  @ApiPropertyOptional({
    description: 'Optional client platform identifier (e.g. android, ios).',
    example: 'android',
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  platform?: string;

  @ApiProperty({
    description: 'Privacy-safe diagnostic payload (no raw images, audio, or PII).',
    type: 'object',
    additionalProperties: true,
    example: {
      deviceModel: 'Pixel 7',
      osVersion: 'Android 14',
      events: [{ type: 'inference_timeout', capability: 'ocr', count: 1 }],
    },
  })
  @IsObject()
  @IsNotEmptyObject()
  report: Record<string, unknown>;
}
