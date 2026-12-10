# 👁️ Baseer (بصير) - Backend Service

> AI-Powered Smart Assistant for the Visually Impaired  
> نظام المساعد الذكي للمكفوفين وضعاف البصر

---

## 📌 Project Overview
**Baseer** is a graduation project aimed at empowering blind and visually impaired individuals through real-time assistive technology. The backend service provides APIs for:
- **Speech-to-Text & Voice Interaction** (Egyptian Dialect Support)
- **Document Reading & OCR** with image quality checks
- **QR-Based Indoor Navigation**
- **Obstacle & Scene Description** integration

---

## 🛠️ Tech Stack
- **Framework:** [NestJS](https://nestjs.com/) (TypeScript)
- **Runtime:** Node.js (v22+)
- **Architecture:** Modular Architecture (Domain-driven modules)

---

## 📂 Modules Structure
- `src/modules/auth`: User authentication and role management
- `src/modules/users`: Profile and user preferences
- `src/modules/navigation`: QR-based indoor wayfinding and routing
- `src/modules/ocr`: Document reading, text extraction, and preprocessing
- `src/modules/voice`: Voice command parsing and TTS integration
- `src/modules/tasks`: Processing asynchronous AI tasks

---

## 🚀 Getting Started

### 1. Install Dependencies
```bash
npm install
```

### 2. Run the Development Server
```bash
npm run start:dev
```

The API will be available at: `http://localhost:3000`

Configure either a generated `JWT_SECRET` or both `JWT_ACCESS_SECRET` and
`JWT_REFRESH_SECRET`. Each configured key must contain at least 32 bytes.
The server rejects missing, blank, and known placeholder keys at startup.

Sample OCR, obstacle detection, and indoor navigation results are disabled by
default. To try them locally, set `NODE_ENV=development` and
`BASEER_DEMO_RESULTS_ENABLED=true`. The flag only takes effect in development
and tests. Otherwise the relevant endpoints return `ERR_SERVICE_UNAVAILABLE`.

Voice commands sent to the AI agent require cloud AI consent. For privacy-policy
consent, an item with `policyVersion: null` and `updatedAt: null` means that the
user has no recorded decision for the current version. Apply the database
migrations with `npm run migration:run` before starting the updated backend.

### Full-app end-to-end tests

`npm run test:e2e` builds and starts the real backend using loopback test
services, applies the migrations, and uses a temporary directory for generated
OpenAPI and OCR files. Provide a disposable PostgreSQL database named
`baseer_e2e` owned by `baseer_test` and an empty, dedicated Redis database
with an index above zero. The Redis service must support BullMQ.

Set `BASEER_E2E_DB_PORT`, `BASEER_E2E_REDIS_PORT`, and
`BASEER_E2E_REDIS_DB` before running the suite. Set
`BASEER_E2E_DB_PASSWORD` and `BASEER_E2E_REDIS_PASSWORD` if the local
services require passwords. Discard the disposable PostgreSQL database after
the run.

---

## 🎙️ Audio Processing Pipeline (FFmpeg / FFprobe)

The Speech Transcription endpoint (`POST /api/v1/voice/transcribe`) accepts 6 audio formats:
- **WAV** (`audio/wav`)
- **MP3** (`audio/mpeg`)
- **MP4** (`audio/mp4` with audio stream)
- **M4A** (`audio/m4a`)
- **WebM** (`audio/webm` with audio stream)
- **OGG / Ogg Opus** (`audio/ogg`)

### Audio Constraints & Normalization:
- **Maximum File Size:** 5 MB (`VOICE_AUDIO_MAX_BYTES=5242880`)
- **Maximum Duration:** 10 seconds (enforced via FFprobe duration probing)
- **Canonical Output Representation:** All accepted inputs are transcoded to:
  - Codec: **Opus** (`libopus`)
  - Container: **Ogg**
  - Sample Rate: **16,000 Hz** (16 kHz)
  - Channels: **Mono** (multichannel/stereo streams downmixed to 1 channel)

### FFmpeg / FFprobe Runtime Setup:
- **Docker Environments:** The `Dockerfile` automatically installs `ffmpeg` and `ffprobe` in the `base` image via `apt-get install -y --no-install-recommends ffmpeg`.
- **Local Host Execution (Standalone Node.js):**
  - Install FFmpeg on the host or configure executable locations in `.env`:
    ```env
    FFMPEG_PATH=/usr/bin/ffmpeg    # or C:\path\to\ffmpeg.exe
    FFPROBE_PATH=/usr/bin/ffprobe  # or C:\path\to\ffprobe.exe
    AUDIO_PROCESSING_TIMEOUT_MS=8000
    AUDIO_PROCESSING_MAX_CONCURRENT=4
    ```
  - **Graceful Failure:** If FFmpeg/FFprobe binaries are missing when transcription is invoked, the service fails safely returning HTTP 503 (`ERR_SERVICE_UNAVAILABLE`).

---

## 📷 Image Security Pipeline (Sharp)

The Vision and OCR endpoints (`POST /api/v1/ocr/read`, `POST /api/v1/vision/*`) accept Base64-encoded image payloads. To accommodate blind users taking live photos without format confusion, the backend accepts multiple formats and standardizes them before reaching upstream AI models.

### Accepted Input Formats:
Format detection is performed strictly by **magic bytes** (never trusting data-URI prefixes or declared MIME types):
- **JPEG:** `FF D8 FF`
- **PNG:** `89 50 4E 47 0D 0A 1A 0A`
- **WebP:** `RIFF` at bytes 0..3 and `WEBP` at bytes 8..11
- **AVIF:** ISO-BMFF `ftyp` box at bytes 4..7 with major brand `avif` or `avis`

### Canonical Output Representation:
All valid incoming images are normalized to a single canonical standard:
- **Format:** Pure Base64 JPEG (without `data:` prefix)
- **MIME Type:** `image/jpeg`
- **Colourspace:** sRGB
- **Quality:** `IMAGE_JPEG_QUALITY` (default 90)
- **Orientation:** Auto-rotated using EXIF metadata (`.rotate()`)
- **Metadata:** Completely stripped (removes all EXIF, GPS coordinates, IPTC, XMP, and ICC profiles)
- **Transparency:** Flattened onto a solid white background (`#ffffff`) for alpha channels
- **Animated Inputs:** First frame only (`{ page: 0 }` for animated WebP/AVIF)
- *Assumption:* Upstream AI services (OCR, Scene, Currency, Color, Signs, Faces, Obstacles) consume canonical JPEG input images.

### Pipeline Limits & Guardrails:
- **Maximum Decoded Size:** 7 MiB (`IMAGE_MAX_BYTES=7340032`). When Base64-encoded, a 7 MiB image produces ~9.8 MB of payload text, remaining safely below the 10 MB JSON body limit in `src/main.ts`.
  > ⚠️ **Important:** Raising `IMAGE_MAX_BYTES` above ~7.5 MB requires increasing the NestJS JSON body limit (`json({ limit: '10mb' })`) in `src/main.ts`.
- **Maximum Input Pixels:** 50 Megapixels (`IMAGE_MAX_PIXELS=50000000`), covering modern 48/50 MP smartphone sensors while protecting against decompression bomb attacks (DoS).
- **No Server-Side Downscaling:** Resolution is preserved without resizing to ensure optimal OCR extraction accuracy.

### Unsupported Formats:
- **HEIC / HEIF:** Recognised by ISO-BMFF magic bytes (`ftyp` with brands `heic, heix, hevc, hevx, heim, heis, mif1, msf1`), but rejected with `ERR_UNSUPPORTED_IMAGE_FORMAT` because prebuilt Sharp binaries in Node environments do not bundle patent-restricted HEVC (H.265) decoders.
- **GIF, BMP, TIFF, SVG, PDF, XML, Text:** Rejected with `ERR_UNSUPPORTED_IMAGE_FORMAT`.

### Mobile Team Recommendations:
1. Capture photos directly as JPEG on device, or convert HEIC to JPEG locally before Base64 encoding.
2. Downscale camera captures to approximately **2048 px on the long edge** at **quality ~85** before upload. This results in ~0.5 to 1.5 MB Base64 payloads, ensuring fast network transmission and preventing `ERR_FILE_TOO_LARGE` errors.

## AI inference routing

`AiOrchestrator.infer(request, attempt?)` is an internal Nest provider exported by
`InferenceModule`. The trusted caller supplies the capability and typed input.
Task executors also supply the existing task ID and stable activation ID. The
caller enforces authorization and consent before calling the provider, and
commits the returned run ID with the accepted result. The public voice command
remains synchronous and checks cloud AI consent before remote classification.

| Capability | Adapter and availability |
| --- | --- |
| `voice_intent` | `HttpAiVoiceAgentClient` posts JSON containing `text`, `language` and optional `correlationId` to the configured classifier. The backend-side contract is in `ai-agent.interface.ts` and the adapter validates and normalizes the response. `AI_VOICE_AGENT_MOCK_ENABLED=true` selects the existing non-production local mock. |
| `scene_description` | Synchronous `POST /api/v1/vision/describe`. Checks the authenticated user’s stored Cloud AI consent on each request before sending a normalized JPEG. Returns Arabic narration, detected object labels and confidence. The provider is disabled until the Python endpoint, authentication and request/response contract are verified. |
| `currency_recognition` | Synchronous, consent-gated recognition. The production provider is unconfigured pending an upstream contract and calibrated acceptance policy; see the currency contract below. |
| `document_ocr` | The queued worker routes to the existing local demo only when explicitly enabled. Synchronous demo OCR keeps its existing API. A production Python OCR request, response and model identity contract is still needed. |
| Speech transcription and synthesis, vision (objects, obstacles, signs, colour, VQA, expression), navigation | No verified remote inference adapter in this repository. The registry's planned models and Flutter-facing fixtures describe no Python wire contract. Existing demo, local and unavailable endpoint behavior remains in the respective modules. |

Configure `AI_VOICE_AGENT_URL` as an HTTP(S) base URL, `AI_VOICE_AGENT_CLASSIFY_PATH`
(default `intent/classify`), `AI_VOICE_AGENT_TIMEOUT_MS` (default 4000, positive
integer up to 2147483647) and optionally `AI_VOICE_AGENT_API_KEY`. Legacy
`AI_AGENT_URL`, `AI_AGENT_TIMEOUT_MS` and `AI_AGENT_API_KEY` are fallbacks.
A missing URL disables remote classification. Requests cannot specify the
target and redirects are not followed. The deadline includes response-body reads.
Each call performs at most one HTTP attempt.

Success returns `{ ok, result, model, runId }` with the capability-specific result.
The model identifier names the registered adapter. Current contracts supply no
trusted model version, so version and version source are null. Failure returns
`{ ok: false, code, reason, retryable }`; HTTP status and mobile envelopes are
still mapped by the existing public API. Timeout, connection loss, HTTP rejection
and invalid responses have distinct internal reasons. Only the queue schedules retries.

The combined HTTP/PostgreSQL/Redis inference test uses the loopback test service ports
from `BASEER_TEST_POSTGRES_PORT` and `BASEER_TEST_REDIS_PORT`. Set
`BASEER_TEST_INFERENCE_REDIS_DB` to its own dedicated, nonzero logical database
so concurrent BullMQ tests can check their own database starts empty.

## Currency recognition contract

`POST /api/v1/vision/currency` accepts the existing authenticated JSON image upload.
Both successful outcomes use HTTP 200 and include a localized `disclaimer` in
`spokenAnnouncement`. Read the announcement once. Branch on `data.status`
before rendering the currency or denomination; either can be null for an uncertain
result. The user's profile selects ar-EG or en-US. See the recognized and uncertain
examples in `contracts/fixtures/success/`.

The existing EgyptianBanknote contract covers EGP 5, 10, 20, 50, 100 and 200.
The legacy fixture's 0.98 is an example score. It establishes no decision threshold.
A production Python endpoint, request/response examples, score definition and
model-specific approved minimum are still required. Until supplied, the injected
provider is null and requests with a valid image return ERR_SERVICE_UNAVAILABLE.
There is no production URL or threshold to set for this feature yet.

A future adapter must normalize its verified wire contract to a candidate (currency,
denomination, confidence) or an explicit no-banknote, unsupported or uncertain
outcome. A supported candidate is accepted at or above that adapter's approved
minimum. Missing or malformed candidate fields are service errors. Tests use a
loopback HTTP fixture and a test-only minimum of 0.90. No prediction, condition,
denomination or score is invented for an uncertain result.
