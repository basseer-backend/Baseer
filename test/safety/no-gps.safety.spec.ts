import { INestApplication, Logger } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppErrorCode } from '../../src/common/constants/error-codes';
import { CalculateRouteDto } from '../../src/modules/navigation/dto/calculate-route.dto';
import { NavigationController } from '../../src/modules/navigation/navigation.controller';
import { createSafetyTestApp } from './helpers/safety-app.helper';

describe('Safety: No-GPS Indoor Navigation', { timeout: 30000 }, () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createSafetyTestApp({
      controllers: [NavigationController],
    });
    // Warm up Express/Nest routing, ValidationPipe (class-transformer/class-validator), and JSON parsing
    await request(app.getHttpServer()).get('/api/v1/navigation/destinations').expect(200);
    await request(app.getHttpServer())
      .post('/api/v1/navigation/route')
      .send({ currentQrCode: 'QR_ENTRANCE_01', destinationId: 'dept-affairs' })
      .expect(200);
  }, 30000);

  afterAll(async () => {
    await app?.close();
  }, 30000);

  it('SAFE-GPS-01: indoor navigation lists destinations and calculates a route using QR and destinationId only (no GPS fields)', async () => {
    const destRes = await request(app.getHttpServer())
      .get('/api/v1/navigation/destinations')
      .expect(200);

    expect(destRes.body.success).toBe(true);
    expect(Array.isArray(destRes.body.data)).toBe(true);
    expect(destRes.body.data.length).toBeGreaterThan(0);

    const routeRes = await request(app.getHttpServer())
      .post('/api/v1/navigation/route')
      .send({ currentQrCode: 'QR_ENTRANCE_01', destinationId: 'dept-affairs' })
      .expect(200);

    expect(routeRes.body.success).toBe(true);
    expect(routeRes.body.data).toMatchObject({
      destinationId: 'dept-affairs',
      startLocation: expect.any(String),
      voiceInstructions: expect.any(Array),
    });

    // Verify CalculateRouteDto does not require or declare any GPS/location property
    const dtoKeys = Object.keys(new CalculateRouteDto());
    for (const forbidden of ['latitude', 'longitude', 'lat', 'lng', 'gps', 'location']) {
      expect(dtoKeys).not.toContain(forbidden);
    }
  });

  it('SAFE-GPS-02: extra GPS/location fields (latitude, longitude, gps) are dropped by ValidationPipe whitelist, never echoed, and never logged', async () => {
    const logSpies = [
      vi.spyOn(Logger.prototype, 'log'),
      vi.spyOn(Logger.prototype, 'warn'),
      vi.spyOn(Logger.prototype, 'error'),
      vi.spyOn(Logger.prototype, 'debug'),
      vi.spyOn(Logger.prototype, 'verbose'),
    ];
    const latMarker = '30.044419';
    const lonMarker = '31.235712';
    const gpsMarker = 'PRIVATE_GPS_SENTINEL';

    try {
      const res = await request(app.getHttpServer())
        .post('/api/v1/navigation/route')
        .send({
          currentQrCode: 'QR_ENTRANCE_01',
          destinationId: 'dept-affairs',
          latitude: Number(latMarker),
          longitude: Number(lonMarker),
          gps: { lat: latMarker, lon: lonMarker, tag: gpsMarker },
          location: gpsMarker,
        })
        .expect(200);

      const serialized = res.text + JSON.stringify(logSpies.map((s) => s.mock.calls));
      for (const marker of [latMarker, lonMarker, gpsMarker, 'latitude', 'longitude']) {
        expect(serialized).not.toContain(marker);
      }
    } finally {
      for (const spy of logSpies) spy.mockRestore();
    }
  });

  it('SAFE-GPS-03: missing/invalid/unregistered QR, unknown destination, and route failure return explicit error codes and never invent a route', async () => {
    const cases: Array<{
      body: Record<string, unknown>;
      status: number;
      code: AppErrorCode;
    }> = [
      { body: { destinationId: 'dept-affairs' }, status: 400, code: AppErrorCode.VALIDATION_FAILED },
      { body: { currentQrCode: 'invalid', destinationId: 'dept-affairs' }, status: 400, code: AppErrorCode.INVALID_QR_CODE },
      { body: { currentQrCode: 'notfound', destinationId: 'dept-affairs' }, status: 404, code: AppErrorCode.QR_NOT_FOUND },
      { body: { currentQrCode: 'QR_UNKNOWN_999', destinationId: 'dept-affairs' }, status: 400, code: AppErrorCode.INVALID_QR_CODE },
      { body: { currentQrCode: 'QR_ENTRANCE_01', destinationId: 'nonexistent-room' }, status: 404, code: AppErrorCode.DESTINATION_NOT_FOUND },
      { body: { currentQrCode: 'QR_ENTRANCE_01', destinationId: 'routeerror' }, status: 422, code: AppErrorCode.ROUTE_CALCULATION_FAILED },
    ];

    for (const c of cases) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/navigation/route')
        .send(c.body)
        .expect(c.status);

      expect(res.body.success).toBe(false);
      expect(res.body.errorCode).toBe(c.code);
      expect(res.body.message).toBeTruthy();
      expect(res.body.data).toBeUndefined();
      expect(res.text).not.toContain('voiceInstructions');
      expect(res.text).not.toContain('estimatedDistanceMeters');
    }
  });

  it.todo('SAFE-GPS-04: real graph-based indoor routing service (NavigationController currently serves hardcoded destinations, QR labels, and fixed 30m/3-step routes)');
});
