# المقاييس التجميعية (Aggregate Metrics) — Baseer Backend

توفّر وحدة `MetricsModule` (`src/modules/metrics/`) عدادات مجمّعة مجهولة المصدر لمتابعة الأخطاء والسرعة واكتشاف التراجعات (regressions) دون إضافة اعتماديات خارجية ودون المساس بخصوصية المستخدمين أو بزمن الاستجابة.

---

## 1. ما الذي يُحسب؟

### طبقة HTTP (`HttpMetricsMiddleware`)
تُسجّل كل الطلبات باستثناء `/api/v1/internal/metrics` و`/api-docs*` عبر الاستماع لحدث `finish` في Express:
- `method`: من مجموعة مغلقة (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) وإلا `OTHER`.
- `route`: قالب المسار المطابق فقط (مثل `POST /api/v1/vision/describe` أو `GET /api/v1/tasks/:id`)، أو `UNMATCHED` للمسارات غير المطابقة، وإلا `OTHER`. **لا يُستخدم المسار الخام (raw URL) أبداً.**
- `status`: كود HTTP الفعلي (`100`–`599`) وإلا `OTHER`.
- `errorCode`: قيمة من `AppErrorCode` (يُمرَّر من `HttpExceptionFilter` عبر `response.locals.errorCode`) أو `NONE` وإلا `OTHER`.
- `release`: من متغير البيئة `APP_RELEASE` (مطابق لـ `^[A-Za-z0-9._-]{1,40}$`) وإلا `unknown`.
- **توزيع زمن الاستجابة (Histogram):** حدود الفئات بالمللي ثانية: `50, 100, 250, 500, 1000, 2000, 5000, +Inf` مع `sumMs` لحساب المتوسط. يُرجَع `p50_le_ms` و`p95_le_ms` كـ **الحد الأعلى للفئة** التي تحتوي المئوية (وليست قيماً دقيقة).

### طبقة الذكاء الاصطناعي (`AiOrchestrator.infer`)
تُغطّي القدرات الأربع (`scene_description`, `currency_recognition`, `voice_intent`, `document_ocr`) بما فيها مهام `document_ocr` المنفَّذة في الخلفية:
- `capability`: من المجموعة المغلقة السابقة.
- `outcome`: `ok` أو `uncertain` (عند `result.status === 'uncertain'` في `currency_recognition`) أو `error`.
- `reason`: من `FailureReason` المغلقة (`unsupported`, `unconfigured`, `timeout`, `connection`, `upstream_http`, `invalid_response`, `execution`) للأخطاء فقط.
- `code`: قيمة من `AppErrorCode` للأخطاء فقط.
- `release`: نفس قيمة `APP_RELEASE`.
- نفس فئات زمن الاستجابة (`latency`).

### حدود الحماية من التضخم والتعطل
- تُجمَّع العدادات في الذاكرة وتُفرَّغ كل `METRICS_FLUSH_INTERVAL_MS` إلى Redis hashes (هاش لكل ساعة UTC بالمفتاح `baseer:metrics:v1:<YYYYMMDDHH>`) باستخدام `HINCRBY` و`EXPIRE` في سكربت Lua واحد عبر `RedisService.evalScript`.
- الحد الأقصى للمفاتيح المميزة في نافذة التفريغ الواحدة هو `2000` (`METRICS_MAX_KEYS`). أي مفاتيح إضافية تُحسب في عداد `overflow` بدلاً من إنشاء مفاتيح جديدة.
- عند تعطل Redis، تُسقَط الدفعة بصمت ويُزاد عداد `dropped` في الذاكرة دون إعادة محاولات غير محدودة ودون سجلات لكل طلب.
- عند الإغلاق (`onModuleDestroy`) يُوقف المؤقت وتُفرَّغ البيانات بأفضل جهد.

---

## 2. الخصوصية وما الذي لا يُحسب أبداً

**لا يُسجَّل أو يُستنتج أي شيء من:**
- معرّف المستخدم (`userId`) أو الجهاز.
- رموز JWT أو أي ترويسات HTTP (بما فيها `Authorization` و`X-Metrics-Key` و`X-Forwarded-For`).
- عنوان IP.
- جسم الطلب (Request body) أو الصور أو الصوت.
- نص الاستعلام (Query string) أو المسار الخام أو معاملات المسار (`:id` الفعلية).
- نصوص مزوّدي الذكاء الاصطناعي أو رسائل الأخطاء.

بما أن جميع المقاييس تجميعية ومجهولة المصدر ولا ترتبط بأي مستخدم أو جهاز، فلا يتطلب جمعها موافقة `diagnostic_analytics_consent`. **ملاحظة:** أي مقياس مستقبلي يرتبط بمستخدم أو جهاز يجب أن يحترم `diagnostic_analytics_consent` قبل جمعه.

---

## 3. متغيرات البيئة

> ملف `config/.env.example` لم يعد موجوداً في المستودع؛ هذه هي المتغيرات المدعومة مباشرة في الكود:

| المتغير | الافتراضي | الوصف |
| --- | --- | --- |
| `METRICS_ENABLED` | `true` | يعطّل التسجيل والتفريغ عند ضبطه على `false`. |
| `METRICS_FLUSH_INTERVAL_MS` | `10000` | فترة التفريغ من الذاكرة إلى Redis بالمللي ثانية. |
| `METRICS_RETENTION_DAYS` | `14` | مدة الاحتفاظ بالهاشات الساعية في Redis وأقصى نافذة استعلام. |
| `APP_RELEASE` | `unknown` | وسم الإصدار (`^[A-Za-z0-9._-]{1,40}$`) للمقارنة قبل/بعد. |
| `METRICS_API_KEY` | فارغ (معطّل) | مفتاح قراءة `GET /api/v1/internal/metrics` عبر ترويسة `X-Metrics-Key`. عند تركه فارغاً يعود المسار `404 ERR_NOT_FOUND`. |
| `METRICS_MAX_KEYS` | `2000` | اختياري: أقصى عدد مفاتيح مميزة قبل التحويل إلى `overflow`. |

---

## 4. قراءة المقاييس والتقاط Snapshots (PowerShell)

نقطة النهاية `GET /api/v1/internal/metrics?from=<ISO>&to=<ISO>&release=<optional>` مخفية من Swagger/`openapi.json` (`@ApiExcludeController`)، وتُرسل `Cache-Control: no-store`، ومحمية بـ `X-Metrics-Key` (مقارنة ثابتة الزمن عبر SHA-256 + `crypto.timingSafeEqual`) و`TokenBucketRateLimitGuard`:
- مفتاح `METRICS_API_KEY` غير مضبوط أو فارغ ← `404 ERR_NOT_FOUND`.
- ترويسة `X-Metrics-Key` مفقودة أو خاطئة ← `401 ERR_UNAUTHORIZED`.
- تعذّر قراءة مخزن المقاييس (Redis متوقف أو فشل قراءة أي ساعة في النافذة) ← `503 ERR_SERVICE_UNAVAILABLE` (لا يُرجِع `200` فارغاً أو بيانات جزئية أبداً).
- النافذة الافتراضية: آخر `24` ساعة. الحد الأقصى للنافذة: `METRICS_RETENTION_DAYS`.

```powershell
# PowerShell 5.1-safe: يحفظ JSON الخام بدون BOM (تجنّب ">" أو Out-File -Encoding utf8 التي تكتب UTF-16LE أو BOM)
$r = Invoke-WebRequest -UseBasicParsing "http://localhost:3000/api/v1/internal/metrics" -Headers @{ "X-Metrics-Key" = $env:METRICS_API_KEY }
[System.IO.File]::WriteAllText("$env:USERPROFILE\Downloads\before.json", $r.Content)

# بعد التغيير/الإصدار الجديد:
$r = Invoke-WebRequest -UseBasicParsing "http://localhost:3000/api/v1/internal/metrics" -Headers @{ "X-Metrics-Key" = $env:METRICS_API_KEY }
[System.IO.File]::WriteAllText("$env:USERPROFILE\Downloads\after.json", $r.Content)
```

---

## 5. مقارنة اللقطات واكتشاف التراجعات (`metrics:compare`)

```bash
npm run build
npm run metrics:compare -- before.json after.json
# خيارات اختيارية:
npm run metrics:compare -- before.json after.json --min-samples=30 --error-rate-delta=0.02 --allow-dropped
```

يقبل السكربت كلاً من الكائن الخام والاستجابة المغلّفة (`{ success, data }`)، ويدعم ملفات UTF-8 (مع أو بدون BOM) وUTF-16LE/UTF-16BE القادمة من PowerShell.
- **حماية الفشل الآمن:** يرفض السكربت (exit code `2`) مقارنة أي لقطة تحتوي على `0` طلبات إجمالاً، أو أي لقطة فيها `dropped > 0` ما لم يُمرَّر `--allow-dropped`. يُطبع عدد `dropped` دائماً في الرسالة والتقرير.
- **شروط التنبيه (Regression):** وجود `>= METRICS_MIN_SAMPLES` (افتراضي `30`) طلب في **كلتا** اللقطتين، ثم:
  - ارتفاع نسبة أخطاء `5xx` (أو أخطاء AI غير `unconfigured`) بمقدار `2` نقطة مئوية (`0.02`) أو أكثر.
  - ارتفاع `p95_le_ms` بمقدار فئة واحدة أو أكثر.
  - ظهور `errorCode` خادمي جديد (`5xx` في HTTP أو كود AI غير `unconfigured`).
- **أخطاء `4xx`:** أخطاء عميل؛ تُعرَض في التقرير ولا تُعتبر تراجعاً أبداً.
- **قراءة `unconfigured`:** في الإعداد الحالي للتطبيق، `SCENE_PROVIDER` و`CURRENCY_PROVIDER` قيمتهما `null` في `InferenceModule`، لذا ترجع المسارات `503` بالسبب `unconfigured`. هذه حالة متوقعة وليست تراجعاً: تُعرَض في عمود منفصل (`unconfigured`) وتُستثنى من معدل الخطأ ومن تنبيهات الأكواد الجديدة.
- **رمز الخروج:** `0` عند عدم وجود تراجعات، `1` عند رصد تراجع واحد أو أكثر، و`2` لأخطاء الاستخدام أو رفض اللقطة الفارغة/الناقصة.
