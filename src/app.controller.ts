import { Controller, Get, HttpCode, HttpStatus, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { ApiOkEnvelope } from './common/decorators/swagger.decorator';
import { AiHealthCheckDto, HealthCheckDto } from './common/dto/health-check.dto';
import { resolveAiEndpoint } from './modules/inference/ai-http.helper';

@ApiTags('System & Health')
@Controller('health')
export class AppController {
  constructor(@Optional() private readonly configService?: ConfigService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Health check endpoint to verify server status' })
  @ApiOkEnvelope(HealthCheckDto)
  getHealth(): HealthCheckDto {
    return {
      status: 'ok',
      message: 'Baseer API is healthy and operational',
    };
  }

  @Get('ai')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify connectivity to the Python AI inference service' })
  @ApiOkEnvelope(AiHealthCheckDto)
  async getAiHealth(): Promise<AiHealthCheckDto> {
    const endpoint = this.configService
      ? resolveAiEndpoint(this.configService, 'AI_HEALTH_URL', '/health')
      : undefined;

    if (!endpoint) {
      return { status: 'unconfigured', urlConfigured: false };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        return { status: 'unreachable', urlConfigured: true };
      }
      const data = (await response.json()) as Record<string, unknown>;
      return {
        status: data.status === 'ok' ? 'ok' : 'unreachable',
        urlConfigured: true,
        service: typeof data.service === 'string' ? data.service : undefined,
        version: typeof data.version === 'string' ? data.version : undefined,
        features: Array.isArray(data.features)
          ? data.features.filter((f): f is string => typeof f === 'string')
          : undefined,
      };
    } catch {
      return { status: 'unreachable', urlConfigured: true };
    } finally {
      clearTimeout(timer);
    }
  }
}
