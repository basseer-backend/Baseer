# Safety Test Results

- **Date:** 2026-12-21T23:40:30.679Z
- **Commit:** `4ffc46c`
- **Totals:** 31 total — **PASS:** 18 | **FAIL:** 0 | **PENDING:** 9 | **BUG:** 4

| ID | Scenario | Status | Test File |
| --- | --- | --- | --- |
| SAFE-DARK-01 | OCR trigger words ("dark", "blurry", "notext") return their documented 422 error codes over real HTTP | BUG | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-01 | unreachable trigger words still fail closed (no fabricated output) over real HTTP | PASS | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-01 | Vision stub trigger words ("dark", "blurry") return their documented 422 error codes over real HTTP | BUG | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-02 | currency returns uncertain with null denomination/currency and Arabic lighting advice when provider cannot judge the image | PASS | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-02 | describe has no uncertain/unreadable-image response path when provider cannot judge image quality | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-03 | very low-confidence scene description must not be spoken as fact (sceneResult currently accepts any finite confidence in [0, 1] with no threshold or uncertain path) | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-04 | POST /api/v1/vision/obstacles must return an explicit error on unusable or dark images, never hazardDetected=false (currently a hardcoded stub returning stairs at 1.2m) | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-05 | POST /api/v1/vision/obstacles must return an explicit error on AI provider failure or timeout, never "path is clear" / hazardDetected=false | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-06 | low-confidence obstacle detection must return uncertain + spoken caution with no distance or hazard claim | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-07 | VisionController stub routes (color, traffic-signs, face-expression, obstacles) must be disabled in production (no requireDemoResults() guard exists) | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-08 | map upstream provider image-quality errors (too dark / blurry) to ERR_IMAGE_TOO_DARK and ERR_IMAGE_BLURRY on describe and currency | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-DARK-09 | color, traffic-signs, and face-expression must reject unusable or low-confidence images instead of returning static stub data | PENDING | `test/safety/dark-and-unusable-images.safety.spec.ts` |
| SAFE-GPS-01 | indoor navigation lists destinations and calculates a route using QR and destinationId only (no GPS fields) | PASS | `test/safety/no-gps.safety.spec.ts` |
| SAFE-GPS-02 | extra GPS/location fields (latitude, longitude, gps) are dropped by ValidationPipe whitelist, never echoed, and never logged | PASS | `test/safety/no-gps.safety.spec.ts` |
| SAFE-GPS-03 | missing/invalid/unregistered QR, unknown destination, and route failure return explicit error codes and never invent a route | PASS | `test/safety/no-gps.safety.spec.ts` |
| SAFE-GPS-04 | real graph-based indoor routing service (NavigationController currently serves hardcoded destinations, QR labels, and fixed 30m/3-step routes) | PENDING | `test/safety/no-gps.safety.spec.ts` |
| SAFE-SEC-01 | unauthenticated requests get 401 on every image route and providers are never called | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-01 | unreachable AI provider on describe and currency returns 503 ERR_SERVICE_UNAVAILABLE with no fabricated data | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-02 | provider timeout including mid-body stall returns 504 ERR_REQUEST_TIMEOUT | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-03 | malformed or contract-violating provider response returns 503 with nothing partial surfaced | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-04 | unconfigured currency provider enforces 403 ERR_CONSENT_REQUIRED before 503 | BUG | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-04 | unconfigured describe provider returns 503 when consent is on and enforces 403 ERR_CONSENT_REQUIRED first when consent is off | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-05 | unreadable consent store fails closed on describe (503) and currency (no provider call, no leak) | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-05 | unreadable consent store on currency returns 503 ERR_SERVICE_UNAVAILABLE like describe | BUG | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-06 | withdrawn or missing Cloud AI consent returns 403 ERR_CONSENT_REQUIRED and never calls the provider | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-07 | voice/command returns 503/504 with no actionToTriggerOnMobile or guessed intent when AI agent is down, stalls, or returns garbage | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-08 | voice/transcribe fails safely (503/504) when speech provider is unconfigured, down, times out, or FFmpeg/FFprobe is missing | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-09 | async OCR enqueue failure deletes temp file, marks task FAILED, and returns no phantom task id; Redis failure rolls back DB row | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-10 | orphaned PENDING/PROCESSING OCR tasks are reconciled to FAILED and temp files are cleaned when worker dies mid-job | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-11 | error responses never leak image data, tokens, provider response bodies, endpoints, or stack traces | PASS | `test/safety/killed-services.safety.spec.ts` |
| SAFE-SVC-12 | if model-run reservation fails, the model is never invoked and ERR_SERVICE_UNAVAILABLE is surfaced | PASS | `test/safety/killed-services.safety.spec.ts` |
