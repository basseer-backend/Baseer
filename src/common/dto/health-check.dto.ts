import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class HealthCheckDto {
  @ApiProperty({
    example: 'ok',
    description: 'System health status',
  })
  status: string;

  @ApiProperty({
    example: 'Baseer API is healthy and operational',
    description: 'Status description message',
  })
  message: string;
}

export class AiHealthCheckDto {
  @ApiProperty({
    example: 'ok',
    enum: ['ok', 'unconfigured', 'unreachable'],
    description: 'AI inference service connectivity status',
  })
  status: 'ok' | 'unconfigured' | 'unreachable';

  @ApiProperty({
    example: true,
    description: 'Whether AI_SERVICE_URL or AI_HEALTH_URL is configured',
  })
  urlConfigured: boolean;

  @ApiPropertyOptional({ example: 'ai-inference' })
  service?: string;

  @ApiPropertyOptional({ example: '0.1.0' })
  version?: string;

  @ApiPropertyOptional({ type: [String], example: ['ocr', 'scene_description'] })
  features?: string[];
}
