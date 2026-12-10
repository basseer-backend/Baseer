import { InferenceModule } from '../inference/inference.module';
import { UsersModule } from '../users/users.module';
import { PreferencesModule } from '../preferences/preferences.module';
import { SceneController } from './scene.controller';
import { CurrencyController } from './currency.controller';
import { Module } from '@nestjs/common';
import { VisionController } from './vision.controller';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

@Module({
  imports: [InferenceModule, UsersModule, PreferencesModule],
  controllers: [VisionController, CurrencyController, SceneController],
  providers: [JwtAuthGuard],
})
export class VisionModule {}
