import { ApiProperty } from '@nestjs/swagger';

export enum EgyptianBanknote {
  FIVE = 5,
  TEN = 10,
  TWENTY = 20,
  FIFTY = 50,
  ONE_HUNDRED = 100,
  TWO_HUNDRED = 200,
}

export class CurrencyResultDto {
  @ApiProperty({ enum: ['recognized', 'uncertain'] })
  status: 'recognized' | 'uncertain';

  @ApiProperty({ description: 'Localized authenticity limitation, also included in spokenAnnouncement.' })
  disclaimer: string;

  @ApiProperty({
    enum: [5, 10, 20, 50, 100, 200, null], type: Number, nullable: true,
    example: 50,
    description:
      'Banknote numerical denomination value (5, 10, 20, 50, 100, 200)',
  })
  denomination: number | null;

  @ApiProperty({
    type: String, nullable: true, example: 'EGP',
    description: 'Currency ISO code',
  })
  currency: string | null;

  @ApiProperty({
    example: 'خمسون جنيهاً مصرياً',
    description: 'Localized spoken announcement including the authenticity disclaimer',
  })
  spokenAnnouncement: string;

  @ApiProperty({
    type: String, nullable: true, example: 'New Banknote',
    description: 'Physical condition or banknote series note',
  })
  condition: string | null;

  @ApiProperty({
    type: Number, nullable: true, example: 0.98,
    minimum: 0,
    maximum: 1,
    description: 'Classification confidence score (0 to 1)',
  })
  confidence: number | null;
}
