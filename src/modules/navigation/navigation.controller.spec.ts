import { beforeEach, afterEach, vi } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { NavigationController } from './navigation.controller';
import { AppErrorCode } from '../../common/constants/error-codes';
import { NavigationService } from './navigation.service';

describe('NavigationController', () => {
  beforeEach(() => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  let controller: NavigationController;

  it('fails the demo destination and route endpoints without an explicit flag', () => {
    vi.stubEnv('BASEER_DEMO_RESULTS_ENABLED', undefined);
    const unavailable = expect.objectContaining({ errorCode: AppErrorCode.SERVICE_UNAVAILABLE });
    expect(() => controller.getDestinations()).toThrow(unavailable);
    expect(() => controller.calculateRoute({ currentQrCode: 'QR_ENTRANCE_01', destinationId: 'lab-01' }))
      .toThrow(unavailable);
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [NavigationController],
      providers: [NavigationService],
    }).compile();

    controller = module.get<NavigationController>(NavigationController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
