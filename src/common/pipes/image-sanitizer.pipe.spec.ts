import sharp from 'sharp';
import { AppErrorCode } from '../constants/error-codes';
import { ImageInputDto } from '../dto/image-input.dto';
import { ImageSanitizerPipe } from './image-sanitizer.pipe';

describe('ImageSanitizerPipe', () => {
  let pipe: ImageSanitizerPipe;
  let samplePngBase64: string;

  beforeAll(async () => {
    pipe = new ImageSanitizerPipe();

    const pngBuffer = await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 255, g: 100, b: 50 },
      },
    })
      .png()
      .toBuffer();
    samplePngBase64 = pngBuffer.toString('base64');
  });

  it('should be defined', () => {
    expect(pipe).toBeDefined();
  });

  it('should transform ImageInputDto by sanitizing imageBase64 to canonical JPEG base64', async () => {
    const input: ImageInputDto = {
      imageBase64: samplePngBase64,
    };

    const result = await pipe.transform(input, {
      type: 'body',
      metatype: ImageInputDto,
    });

    expect(result).toBeDefined();
    expect(result.imageBase64).toBeDefined();
    expect(typeof result.imageBase64).toBe('string');
    expect(result.imageBase64.startsWith('data:')).toBe(false);

    // Verify resulting base64 decodes to valid JPEG magic bytes
    const buf = Buffer.from(result.imageBase64, 'base64');
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xd8);
    expect(buf[2]).toBe(0xff);
  });

  it('should return non-object or missing imageBase64 values untouched', async () => {
    expect(
      await pipe.transform(null as unknown as ImageInputDto, {
        type: 'body',
      }),
    ).toBeNull();

    const noImageDto = {} as ImageInputDto;
    expect(
      await pipe.transform(noImageDto, {
        type: 'body',
      }),
    ).toEqual({});
  });

  it('should reject non-image fake trigger strings with ERR_VALIDATION_FAILED', async () => {
    for (const fake of ['blurry', 'unsupported', 'notext', 'valid-image']) {
      await expect(
        pipe.transform(
          { imageBase64: fake },
          { type: 'body', metatype: ImageInputDto },
        ),
      ).rejects.toMatchObject({
        errorCode: AppErrorCode.VALIDATION_FAILED,
      });
    }
  });
});
