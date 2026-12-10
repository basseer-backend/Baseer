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
import { AiOrchestrator } from '../inference/ai-orchestrator';
import { SceneDescriptionDto } from './dto/scene-description.dto';

@ApiTags('Computer Vision')
@ApiBearerAuth('JWT')
@UseGuards(JwtAuthGuard)
@UsePipes(ImageSanitizerPipe)
@Controller('vision')
export class SceneController {
  constructor(
    private readonly inference: AiOrchestrator,
    private readonly preferences: UserPreferenceRepository,
  ) {}

  @Post('describe')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'VisionController_describeScene',
    summary: 'Describe objects and general scene in front of user',
    description: 'Returns Arabic narration after checking stored Cloud AI consent. Requires a configured scene provider.' })
  @ApiOkEnvelope(SceneDescriptionDto)
  @ApiErrorExamples(AppErrorCode.UNAUTHORIZED, AppErrorCode.CONSENT_REQUIRED, AppErrorCode.VALIDATION_FAILED,
    AppErrorCode.FILE_TOO_LARGE, AppErrorCode.UNSUPPORTED_IMAGE_FORMAT, AppErrorCode.SERVICE_UNAVAILABLE,
    AppErrorCode.REQUEST_TIMEOUT)
  async describeScene(@Body() body: ImageInputDto, @CurrentUserId() userId: string): Promise<SceneDescriptionDto> {
    const preference = await this.preferences.findByUserId(userId).catch(() => {
      throw new AppException(AppErrorCode.SERVICE_UNAVAILABLE);
    });
    const outcome = await this.inference.infer({ capability: 'scene_description', input: {
      imageBase64: body.imageBase64, cloudAiConsent: preference?.cloudAiConsent === true,
    } });
    if (!outcome.ok) throw new AppException(outcome.code);
    return outcome.result;
  }
}
