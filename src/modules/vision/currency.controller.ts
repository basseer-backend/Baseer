import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards, UsePipes } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppErrorCode } from '../../common/constants/error-codes';
import { CurrentUserId } from '../../common/decorators/current-user.decorator';
import { ApiErrorExamples, ApiOkEnvelope } from '../../common/decorators/swagger.decorator';
import { ImageInputDto } from '../../common/dto/image-input.dto';
import { AppException } from '../../common/exceptions/app.exception';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ImageSanitizerPipe } from '../../common/pipes/image-sanitizer.pipe';
import { UserPreferenceRepository } from '../../database/repositories/user-preference.repository';
import { UserRepository } from '../../database/repositories/user.repository';
import { AiOrchestrator } from '../inference/ai-orchestrator';
import { CurrencyResultDto } from './dto/currency-result.dto';

@ApiTags('Computer Vision')
@ApiBearerAuth('JWT')
@UseGuards(JwtAuthGuard)
@UsePipes(ImageSanitizerPipe)
@Controller('vision')
export class CurrencyController {
  constructor(
    private readonly inference: AiOrchestrator,
    private readonly users: UserRepository,
    private readonly preferences: UserPreferenceRepository,
  ) {}

  @Post('currency')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'VisionController_recognizeCurrency', summary: 'Recognize Egyptian currency banknotes',
    description: 'Returns recognized or uncertain. Both include a localized authenticity disclaimer.' })
  @ApiOkEnvelope(CurrencyResultDto)
  @ApiErrorExamples(AppErrorCode.UNAUTHORIZED, AppErrorCode.CONSENT_REQUIRED, AppErrorCode.UNSUPPORTED_IMAGE_FORMAT,
    AppErrorCode.VALIDATION_FAILED, AppErrorCode.FILE_TOO_LARGE, AppErrorCode.REQUEST_TIMEOUT, AppErrorCode.SERVICE_UNAVAILABLE)
  async recognizeCurrency(@Body() body: ImageInputDto, @CurrentUserId() userId: string): Promise<CurrencyResultDto> {
    const [user, preferences] = await Promise.all([
      this.users.findOne({ where: { id: userId }, select: { preferredLanguage: true } }),
      this.preferences.findByUserId(userId),
    ]).catch(() => {
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
    });
    if (!user) throw new AppException(AppErrorCode.UNAUTHORIZED);
    const result = await this.inference.infer({ capability: 'currency_recognition', input: {
      imageBase64: body.imageBase64, language: user.preferredLanguage === 'en-US' ? 'en-US' : 'ar-EG',
      cloudAiConsent: preferences?.cloudAiConsent === true,
    } });
    if (!result.ok) throw new AppException(result.code);
    return result.result;
  }
}
