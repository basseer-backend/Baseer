import { ConfigService } from '@nestjs/config';
import { once } from 'node:events';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppController } from '../../app.controller';
import { AppErrorCode } from '../../common/constants/error-codes';
import { HttpOcrClient } from '../ocr/http-ocr.client';
import { OcrService } from '../ocr/ocr.service';
import { HttpCurrencyProvider } from '../vision/http-currency.provider';
import { HttpSceneProvider } from '../vision/http-scene.provider';
import { HttpAiVoiceAgentClient } from '../voice/clients/http-ai-agent.client';
import { HttpSpeechClient } from '../voice/clients/http-speech.client';

function makeConfig(values: Record<string, string>): ConfigService {
  return {
    get: <T = string>(key: string): T | undefined =>
      values[key] as unknown as T | undefined,
  } as unknown as ConfigService;
}

describe('Blind-Assistant-AI HTTP Adapters (Loopback Contract)', () => {
  let baseUrl: string;
  let mode: 'ok' | 'bad_photo' | 'not_sure' | 'ocr_blurry' | 'no_speech' | 'currency_low' = 'ok';
  let lastPath = '';
  let lastContentType = '';

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    lastPath = req.url ?? '';
    lastContentType = req.headers['content-type'] ?? '';

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks);

    res.setHeader('Content-Type', 'application/json');

    if (lastPath === '/api/v1/audio/transcribe') {
      if (mode === 'no_speech') {
        res.statusCode = 422;
        res.end(
          JSON.stringify({
            success: false,
            statusCode: 422,
            errorCode: 'ERR_NO_SPEECH_DETECTED',
            message: 'No speech detected',
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          transcript: 'اقرأ الورقة دي',
          language: 'ar',
          confidence: 0.91,
          model: 'faster-whisper-large-v3-turbo',
          modelVersion: '1.0.0',
          latencyMs: 120,
        }),
      );
      return;
    }

    if (lastPath === '/api/v1/intent/classify') {
      const body = JSON.parse(rawBody.toString('utf8'));
      res.end(
        JSON.stringify({
          intent: 'READ_DOCUMENT',
          confidence: 0.94,
          entities: {},
          requiresClarification: false,
          suggestedResponse: 'حاضر، سأقرأ المستند.',
          isSupported: true,
          echoText: body.text,
        }),
      );
      return;
    }

    if (lastPath === '/v1/infer/ocr') {
      if (mode === 'ocr_blurry') {
        res.statusCode = 422;
        res.end(
          JSON.stringify({
            success: false,
            statusCode: 422,
            errorCode: 'ERR_IMAGE_BLURRY',
            message: 'Blurry image',
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          success: true,
          statusCode: 200,
          modelName: 'ocr-qwen',
          modelVersion: '1.0.0',
          processingTimeMs: 250,
          data: {
            detectedLanguage: 'ar',
            extractedText: 'فاتورة كهرباء',
            arabicSimplifiedText: 'فاتورة كهرباء بقيمة 150 جنيه',
            confidence: 0.95,
            blocks: [{ blockType: 'paragraph', text: 'فاتورة كهرباء' }],
          },
        }),
      );
      return;
    }

    if (lastPath === '/v1/infer/scene_description') {
      const status =
        mode === 'bad_photo'
          ? 'bad_photo'
          : mode === 'not_sure'
            ? 'not_sure'
            : 'ok';
      res.end(
        JSON.stringify({
          success: true,
          statusCode: 200,
          modelName: 'scene-vlm',
          modelVersion: '1.0.0',
          processingTimeMs: 310,
          data: {
            description: 'أمامك مكتب وعليه لابتوب.',
            detectedObjects: ['desk', 'laptop'],
            confidence: 0.89,
            status,
          },
        }),
      );
      return;
    }

    if (lastPath === '/health') {
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'ai-inference',
          version: '0.1.0',
          features: ['ocr', 'scene_description', 'currency_recognition'],
        }),
      );
      return;
    }

    if (lastPath === '/v1/infer/currency_recognition') {
      if (mode === 'currency_low') {
        res.statusCode = 422;
        res.end(
          JSON.stringify({
            success: false,
            statusCode: 422,
            errorCode: 'ERR_LOW_CONFIDENCE',
            message: 'Low confidence',
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          success: true,
          statusCode: 200,
          modelName: 'currency-egp',
          modelVersion: '0.1.0',
          processingTimeMs: 95,
          data: {
            denomination: 100,
            currency: 'EGP',
            spokenAnnouncement: 'مئة جنيه مصري',
            condition: 'New Banknote',
            confidence: 0.92,
          },
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ success: false, errorCode: 'ERR_NOT_FOUND' }));
  });

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });

  beforeEach(() => {
    mode = 'ok';
    lastPath = '';
    lastContentType = '';
  });

  it('calls POST /api/v1/audio/transcribe with multipart audio via AI_SERVICE_URL', async () => {
    const client = new HttpSpeechClient(makeConfig({ AI_SERVICE_URL: baseUrl }));
    expect(client.isConfigured).toBe(true);

    const result = await client.transcribe({
      audioBuffer: Buffer.from('OggS-dummy-audio'),
      mimeType: 'audio/ogg; codecs=opus',
      language: 'ar-EG',
      durationSeconds: 2.1,
      correlationId: 'corr-123',
    });

    expect(lastPath).toBe('/api/v1/audio/transcribe');
    expect(lastContentType).toContain('multipart/form-data');
    expect(result).toEqual({
      transcript: 'اقرأ الورقة دي',
      detectedLanguage: 'ar',
      confidence: 0.91,
      durationSeconds: 2.1,
    });
  });

  it('maps ERR_NO_SPEECH_DETECTED from /api/v1/audio/transcribe', async () => {
    mode = 'no_speech';
    const client = new HttpSpeechClient(makeConfig({ AI_SERVICE_URL: baseUrl }));

    await expect(
      client.transcribe({
        audioBuffer: Buffer.from('OggS-silence'),
        mimeType: 'audio/ogg',
      }),
    ).rejects.toMatchObject({
      errorCode: AppErrorCode.NO_SPEECH_DETECTED,
    });
  });

  it('calls POST /api/v1/intent/classify via unified AI_SERVICE_URL fallback', async () => {
    const client = new HttpAiVoiceAgentClient(makeConfig({ AI_SERVICE_URL: baseUrl }));
    const res = await client.classifyIntent('اقرأ الورقة دي', 'ar-EG', 'corr-456');

    expect(lastPath).toBe('/api/v1/intent/classify');
    expect(res.intent).toBe('READ_DOCUMENT');
    expect(res.isSupported).toBe(true);
  });

  it('calls POST /v1/infer/ocr via OcrService + HttpOcrClient', async () => {
    const ocrClient = new HttpOcrClient(makeConfig({ AI_SERVICE_URL: baseUrl }));
    const service = new OcrService(ocrClient);

    expect(service.usesHttpClient).toBe(true);
    const result = await service.processImage('base64-image-payload');

    expect(lastPath).toBe('/v1/infer/ocr');
    expect(result).toEqual({
      detectedLanguage: 'ar',
      extractedText: 'فاتورة كهرباء',
      arabicSimplifiedText: 'فاتورة كهرباء بقيمة 150 جنيه',
      confidence: 0.95,
    });
  });

  it('maps ERR_IMAGE_BLURRY from /v1/infer/ocr', async () => {
    mode = 'ocr_blurry';
    const ocrClient = new HttpOcrClient(makeConfig({ AI_SERVICE_URL: baseUrl }));

    await expect(ocrClient.processImage('blurry')).rejects.toMatchObject({
      errorCode: AppErrorCode.IMAGE_BLURRY,
      retryable: false,
    });
  });

  it('calls POST /v1/infer/scene_description and maps status outcomes', async () => {
    const provider = new HttpSceneProvider(makeConfig({ AI_SERVICE_URL: baseUrl }));
    expect(provider.isConfigured).toBe(true);

    const okResult = await provider.describe('base64-image', 'ar-EG');
    expect(lastPath).toBe('/v1/infer/scene_description');
    expect(okResult).toMatchObject({
      description: 'أمامك مكتب وعليه لابتوب.',
      detectedObjects: ['desk', 'laptop'],
      confidence: 0.89,
    });

    mode = 'bad_photo';
    await expect(provider.describe('base64-image', 'ar-EG')).rejects.toMatchObject({
      errorCode: AppErrorCode.IMAGE_BLURRY,
    });

    mode = 'not_sure';
    await expect(provider.describe('base64-image', 'ar-EG')).rejects.toMatchObject({
      errorCode: AppErrorCode.LOW_CONFIDENCE,
    });
  });

  it('calls POST /v1/infer/currency_recognition and normalizes candidate and low confidence', async () => {
    const provider = new HttpCurrencyProvider(makeConfig({ AI_SERVICE_URL: baseUrl }));
    expect(provider.isConfigured).toBe(true);
    expect(provider.minimumConfidence).toBe(0.6);

    const candidate = await provider.predict('base64-banknote');
    expect(lastPath).toBe('/v1/infer/currency_recognition');
    expect(candidate).toEqual({
      kind: 'candidate',
      currency: 'EGP',
      denomination: 100,
      confidence: 0.92,
      condition: 'New Banknote',
    });

    mode = 'currency_low';
    const uncertain = await provider.predict('base64-banknote');
    expect(uncertain).toEqual({ kind: 'uncertain' });
  });

  it('reports AI service health via GET /health/ai', async () => {
    const unconfiguredCtrl = new AppController(makeConfig({}));
    await expect(unconfiguredCtrl.getAiHealth()).resolves.toEqual({
      status: 'unconfigured',
      urlConfigured: false,
    });

    const okCtrl = new AppController(makeConfig({ AI_SERVICE_URL: baseUrl }));
    await expect(okCtrl.getAiHealth()).resolves.toEqual({
      status: 'ok',
      urlConfigured: true,
      service: 'ai-inference',
      version: '0.1.0',
      features: ['ocr', 'scene_description', 'currency_recognition'],
    });

    const unreachableCtrl = new AppController(
      makeConfig({ AI_SERVICE_URL: 'http://127.0.0.1:1' }),
    );
    await expect(unreachableCtrl.getAiHealth()).resolves.toEqual({
      status: 'unreachable',
      urlConfigured: true,
    });
  });
});
