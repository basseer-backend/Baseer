import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { createObserveModule } from '@nestjs/observe';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { RedisModule } from './common/redis/redis.module';
import { AiModelsModule } from './modules/ai-models/ai-models.module';
import { AuthModule } from './modules/auth/auth.module';
import { DeletionModule } from './modules/deletion/deletion.module';
import { DiagnosticsModule } from './modules/diagnostics/diagnostics.module';
import { LocationsModule } from './modules/locations/locations.module';
import { NavigationModule } from './modules/navigation/navigation.module';
import { OcrModule } from './modules/ocr/ocr.module';
import { PreferencesModule } from './modules/preferences/preferences.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { UsersModule } from './modules/users/users.module';
import { VoiceModule } from './modules/voice/voice.module';
import { VisionModule } from './modules/vision/vision.module';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    RedisModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const host = configService.get<string>('REDIS_HOST') || 'localhost';
        const port = parseInt(
          configService.get<string>('REDIS_PORT') || '6379',
          10,
        );
        const db = Number(configService.get<string>('REDIS_DB') ?? 0);
        const password =
          configService.get<string>('REDIS_PASSWORD') || undefined;

        return {
          connection: {
            host,
            port,
            db,
            password: password ? password : undefined,
            maxRetriesPerRequest: null, // Dedicated BullMQ connection option (Rule 2)
            enableReadyCheck: false,
          },
        };
      },
    }),
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com
    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY ?? '',
      appSecret: process.env.OBSERVE_APP_SECRET ?? '',
      runtimeMetrics: !Boolean(process.versions?.['webcontainer']),
      serviceId: 'nest-typescript-starter',
    }),
    AuthModule,
    UsersModule,
    PreferencesModule,
    LocationsModule,
    AiModelsModule,
    TasksModule,
    DeletionModule,
    DiagnosticsModule,
    NavigationModule,
    OcrModule,
    VoiceModule,
    VisionModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
