import { ApiProperty } from '@nestjs/swagger';

export class DiagnosticReportResponseDto {
  @ApiProperty({
    description: 'Unique identifier of the stored diagnostic report.',
    example: '8f14e45f-ceea-467a-9a3f-1234567890ab',
  })
  id: string;

  @ApiProperty({
    description: 'Generated storage object key for the diagnostic payload.',
    example: 'diagnostics/2026/12/30/8f14e45f-ceea-467a-9a3f-1234567890ab.json',
  })
  objectKey: string;

  @ApiProperty({
    description: 'Client application version.',
    example: '1.4.2',
  })
  appVersion: string;

  @ApiProperty({
    description: 'Serialized payload size in bytes.',
    example: 512,
  })
  sizeBytes: number;

  @ApiProperty({
    description: 'ISO 8601 timestamp when the report was stored.',
    example: '2026-12-30T19:30:00.000Z',
  })
  createdAt: string;

  @ApiProperty({
    description: 'ISO 8601 timestamp when the report expires.',
    example: '2027-01-13T19:30:00.000Z',
  })
  expiresAt: string;
}
