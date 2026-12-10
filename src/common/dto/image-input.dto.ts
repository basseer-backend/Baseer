import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class ImageInputDto {
  @ApiProperty({
    example: 'data:image/jpeg;base64,/9j/4AAQSkZJRg...',
    description:
      'Base64-encoded JPEG, PNG, WebP or AVIF, optionally prefixed with a Base64 data URI. ' +
      'The sanitizer checks the file signature and decodes the image. ' +
      'The decoded file size limit defaults to 7 MiB (7,340,032 bytes; IMAGE_MAX_BYTES). ' +
      'The width × height limit defaults to 50,000,000 pixels (IMAGE_MAX_PIXELS). ' +
      'The server normalizes the image to sRGB JPEG, strips metadata and flattens transparency onto white.',
  })
  @IsString({ message: 'imageBase64 must be a string' })
  @IsNotEmpty({ message: 'imageBase64 is required and cannot be empty' })
  imageBase64: string;
}
