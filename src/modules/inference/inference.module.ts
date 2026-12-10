import { SCENE_PROVIDER } from '../vision/scene-description';
import { CURRENCY_PROVIDER } from '../vision/currency-recognition';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OcrService } from '../ocr/ocr.service';
import { TasksModule } from '../tasks/tasks.module';
import { HttpAiVoiceAgentClient } from '../voice/clients/http-ai-agent.client';
import { MockAiVoiceAgentClient } from '../voice/clients/mock-ai-agent.client';
import { AiOrchestrator, VOICE_INTENT_ADAPTER } from './ai-orchestrator';

@Module({
  imports: [TasksModule],
  providers: [{ provide: SCENE_PROVIDER, useValue: null }, { provide: CURRENCY_PROVIDER, useValue: null }, OcrService, AiOrchestrator, {
    provide: VOICE_INTENT_ADAPTER,
    inject: [ConfigService],
    useFactory(config: ConfigService) {
      if (config.get('AI_VOICE_AGENT_MOCK_ENABLED') === 'true' || config.get('USE_MOCK_AI_AGENT') === 'true') {
        return new MockAiVoiceAgentClient(); // constructor enforces production restriction
      }
      return new HttpAiVoiceAgentClient(config);
    },
  }],
  exports: [AiOrchestrator, OcrService],
})
export class InferenceModule {}
