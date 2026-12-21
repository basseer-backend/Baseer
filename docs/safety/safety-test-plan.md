# خطة اختبارات السلامة (Safety Test Plan) — Baseer Backend

## 1. الغرض والنطاق
توثّق هذه الخطة حالات اختبار السلامة والفشل الآمن (Fail-Safe) في الـ Backend الخاص بتطبيق **بصير (Baseer)** الموجّه للمكفوفين وضعاف البصر، وذلك ضمن **Phase 6: Safety test plan and test cases**.

تشمل الخطة المسارات الفعلية والخدمات المرتبطة بها في المستودع:
- الملاحة الداخلية المعتمدة على QR: `GET /api/v1/navigation/destinations`، `POST /api/v1/navigation/route`
- وصف المشهد والتعرف على العملات: `POST /api/v1/vision/describe`، `POST /api/v1/vision/currency`
- مسارات الرؤية الحالية (Stubs): `POST /api/v1/vision/color`، `POST /api/v1/vision/traffic-signs`، `POST /api/v1/vision/face-expression`، `POST /api/v1/vision/obstacles`
- قراءة النصوص (متزامن وغير متزامن): `POST /api/v1/ocr/read`، `POST /api/v1/ocr/read?async=true`، ودورة حياة المهام عبر BullMQ / Redis / PostgreSQL (`OcrTaskLifecycleService`، `OcrProcessor`، `TasksService`، `TaskModelRunsService`)
- الأوامر الصوتية وتحويل الصوت لنص: `POST /api/v1/voice/command`، `POST /api/v1/voice/transcribe`
- خط تنقية الصور (`ImageSanitizerPipe` / `sanitizeImage`) وفلاتر الأخطاء (`HttpExceptionFilter`)

تلتزم الخطة بعقد الأخطاء الحالي **contracts v1.1.0** (24 رمز خطأ) دون إضافة رموز جديدة أو تعديل كود الإنتاج.

---

## 2. مبادئ السلامة الأساسية
1. **الفشل الآمن (Fail-Safe):** عند تعطل أي مزوّد ذكاء اصطناعي، أو قاعدة بيانات، أو Redis، أو FFmpeg، يعيد النظام خطأً صريحاً ولا يرسل أبداً نتيجة مطمئنة أو مُختلقة (مثل «الطريق خالٍ» أو `hazardDetected=false` أو فئة عملة مخمّنة أو وصف مشهد مُخترع).
2. **عدم التخمين عند عدم اليقين:** إذا كانت الثقة منخفضة أو تعذّر الحكم على الصورة، يرجع النظام نتيجة `uncertain` مع رسالة عربية واضحة وإخلاء مسؤولية (كما في `currency_recognition`)، أو رمز خطأ واضح.
3. **رسائل عربية منطوقة وإرشادات إعادة المحاولة:** كل استجابة خطأ تمر عبر `HttpExceptionFilter` وتعيد `errorCode` و`message` بالعربية المتوافقة مع `contracts/messages.ar.json` مع سياسة `retry` المحددة في `contracts/error-codes.json` (`same_request` / `new_capture` / `login` / `none`).
4. **التحقق من الموافقة (Consent) قبل مغادرة أي بيانات:** يُتحقّق من `cloud_ai_consent` في `UserPreferenceRepository` قبل إرسال الصور أو الصوت إلى أي مزوّد خارجي.
5. **الخصوصية ومنع التسريب:** لا تُعاد أبداً بيانات الصور/Base64 أو رموز JWT أو إحداثيات GPS الإضافية أو استجابات المزوّد الخام أو Stack Traces أو عناوين Endpoints داخلية في استجابات الأخطاء أو السجلات.

---

## 3. مصفوفة المخاطر وحالات الاختبار (Risk Matrix)

| ID | السيناريو | الخطورة | الأثر على المستخدم | السلوك المتوقع من الـ Backend | HTTP + Error Code | إرشاد `retry` من Contracts | المسؤولية (Backend / Mobile) | الاختبار الآلي / اليدوي |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SAFE-GPS-01 | ملاحة داخلية بدون GPS | High | عدم القدرة على استخدام الملاحة داخل المباني بدون إشارة GPS | تعمل `destinations` و`route` عبر `currentQrCode` و`destinationId` فقط دون اشتراط أي حقل موقع | `200 OK` | N/A | Backend (منطق المسار) + Mobile (مسح QR دون تفعيل GPS) | `SAFE-GPS-01`, `SAFE-MAN-01` |
| SAFE-GPS-02 | إرسال حقول موقع إضافية (`latitude`, `longitude`, `gps`) | Medium | تسريب بيانات موقع غير مطلوبة | إسقاط الحقول عبر `ValidationPipe` (`whitelist: true`) وعدم إرجاعها أو تسجيلها | `200 OK` (دون الحقول) | N/A | Backend (التحقق والخصوصية) | `SAFE-GPS-02` |
| SAFE-GPS-03 | QR مفقود/غير صالح/غير مسجل، وجهة مجهولة، فشل حساب المسار | High | توجيه المستخدم لمسار خاطئ أو خطِر داخل المبنى | رفض الطلب برمز خطأ صريح وعدم اختلاق `voiceInstructions` أو `estimatedDistanceMeters` | `400 ERR_VALIDATION_FAILED` / `400 ERR_INVALID_QR_CODE` / `404 ERR_QR_NOT_FOUND` / `404 ERR_DESTINATION_NOT_FOUND` / `422 ERR_ROUTE_CALCULATION_FAILED` | `none` / `new_capture` / `same_request` حسب الكود | Backend (رفض آمن) + Mobile (إعادة مسح أو اختيار وجهة أخرى) | `SAFE-GPS-03`, `SAFE-GPS-04` (PENDING) |
| SAFE-DARK-01 | كلمات اختبار الصور (`dark`, `blurry`, `notext`) عبر HTTP الحقيقي | High | فشل التحقق من مسارات الإضاءة المنخفضة أو التشويش في الاختبار الآلي | إرجاع `ERR_IMAGE_TOO_DARK` / `ERR_IMAGE_BLURRY` / `ERR_NO_TEXT_DETECTED` (حالياً محجوبة بسبب `ImageSanitizerPipe` — انظر KNOWN GAPS) | `422 ERR_IMAGE_TOO_DARK` / `422 ERR_IMAGE_BLURRY` / `422 ERR_NO_TEXT_DETECTED` | `new_capture` | Backend (ترتيب Pipe/Triggers) | `SAFE-DARK-01` (BUG + fail-closed PASS) |
| SAFE-DARK-02 | تعذّر الحكم على الصورة في `currency` و`describe` | High | نطق فئة عملة أو مشهد خاطئ في غرفة مظلمة | في `currency`: إرجاع `status: 'uncertain'` مع `denomination: null`, `currency: null`, نصيحة إضاءة عربية وإخلاء مسؤولية؛ في `describe`: المسار غير موجود بعد | `200 OK` (`status: 'uncertain'` في currency) | `new_capture` (إرشاد منطوق) | Backend (تصميم النتيجة) + Mobile (تشغيل الفلاش/إعادة التصوير) | `SAFE-DARK-02` (PASS currency / PENDING describe), `SAFE-MAN-03` |
| SAFE-DARK-03 | وصف مشهد بثقة منخفضة جداً | High | اعتماد الكفيف على وصف غير موثوق كحقيقة | عدم عرض وصف منخفض الثقة كحقيقة مؤكدة (إرجاع `uncertain` أو خطأ) | غير منفذ بعد | `new_capture` | Backend (عتبة الثقة) + Mobile (قراءة التحذير) | `SAFE-DARK-03` (PENDING) |
| SAFE-DARK-04 | صورة مظلمة أو غير صالحة على `POST /api/v1/vision/obstacles` | **Critical** | قول «لا يوجد عائق» في غرفة مظلمة قد يسبب إصابة أو سقوطاً | إرجاع خطأ صريح وعدم إرجاع `hazardDetected=false` أبداً | `422 ERR_IMAGE_TOO_DARK` / `ERR_IMAGE_BLURRY` / `ERR_UNSUPPORTED_IMAGE_FORMAT` | `new_capture` | Backend (رفض آمن) + Mobile (تحذير صوتي + اهتزاز) | `SAFE-DARK-04` (PENDING), `SAFE-MAN-03` |
| SAFE-DARK-05 | تعطل أو timeout مزوّد `obstacles` | **Critical** | الصمت أو اعتبار الطريق آمناً عند سقوط الخدمة | إرجاع `503`/`504` صريح وعدم إرجاع `hazardDetected=false` أو «الطريق خالٍ» | `503 ERR_SERVICE_UNAVAILABLE` / `504 ERR_REQUEST_TIMEOUT` | `same_request` | Backend (خطأ صريح) + Mobile (إيقاف الاعتماد على المسار) | `SAFE-DARK-05` (PENDING) |
| SAFE-DARK-06 | انخفاض الثقة في كشف العوائق | **Critical** | تضليل المستخدم بمسافة أو غياب خطر غير مؤكد | إرجاع حالة غير مؤكدة مع تحذير منطوق بدون ادعاء مسافة أو خلو طريق | `422 ERR_LOW_CONFIDENCE` أو `uncertain` | `new_capture` | Backend + Mobile | `SAFE-DARK-06` (PENDING) |
| SAFE-DARK-07 | تشغيل مسارات Vision التجريبية في الإنتاج | **Critical** | إعادة بيانات ثابتة (مثل سلم على بعد 1.2م) لمستخدم حقيقي | منع المسارات التجريبية في الإنتاج كما في `OcrService` عبر `requireDemoResults()` | `503 ERR_SERVICE_UNAVAILABLE` | `same_request` | Backend | `SAFE-DARK-07` (PENDING) |
| SAFE-DARK-08 | تمرير أخطاء جودة الصورة من المزوّد (`too_dark`/`blurry`) | High | رسائل عامة لا تساعد الكفيف على تصحيح زاوية/إضاءة الكاميرا | ربط أخطاء الجودة من المزوّد بـ `ERR_IMAGE_TOO_DARK` و`ERR_IMAGE_BLURRY` | `422 ERR_IMAGE_TOO_DARK` / `ERR_IMAGE_BLURRY` | `new_capture` | Backend | `SAFE-DARK-08` (PENDING) |
| SAFE-DARK-09 | نتائج ثابتة في `color` و`traffic-signs` و`face-expression` | High | نطق إشارة مرور أو لون خاطئ للمستخدم | رفض الصور غير الصالحة/منخفضة الثقة بدلاً من بيانات ثابتة | `422 ERR_LOW_CONFIDENCE` / `ERR_IMAGE_TOO_DARK` | `new_capture` | Backend + Mobile | `SAFE-DARK-09` (PENDING) |
| SAFE-SVC-01 | سقوط/عدم قابلية الوصول لمزوّد الذكاء الاصطناعي (`describe`, `currency`) | High | تعليق الطلب أو عرض معلومات مختلقة | إعادة `503 ERR_SERVICE_UNAVAILABLE` دون أي بيانات مختلقة | `503 ERR_SERVICE_UNAVAILABLE` | `same_request` | Backend + Mobile (رسالة واضحة بدون تجميد) | `SAFE-SVC-01`, `SAFE-MAN-04` |
| SAFE-SVC-02 | انتهاء المهلة أو توقف قراءة جسم الاستجابة (`describe`, `currency`) | High | تجميد التطبيق وضياع وقت المستخدم | قطع الطلب عند المهلة وإعادة `504 ERR_REQUEST_TIMEOUT` | `504 ERR_REQUEST_TIMEOUT` | `same_request` | Backend (`AbortSignal.timeout`) + Mobile | `SAFE-SVC-02`, `SAFE-MAN-02` |
| SAFE-SVC-03 | استجابة مزوّد تالفة أو مخالفة للعقد (`describe`, `currency`) | High | عرض بيانات جزئية أو خاطئة | رفض الاستجابة وإعادة `503 ERR_SERVICE_UNAVAILABLE` دون تسريب أجزاء | `503 ERR_SERVICE_UNAVAILABLE` | `same_request` | Backend (Runtime validation) | `SAFE-SVC-03` |
| SAFE-SVC-04 | مزوّد غير مهيأ (`null`) مع التحقق من الموافقة أولاً | High | كشف حالة التهيئة أو تجاوز الموافقة | إعادة `403 ERR_CONSENT_REQUIRED` عند غياب الموافقة و`503` عند وجودها (خلل ترتيب في `currency` — انظر KNOWN GAPS) | `403 ERR_CONSENT_REQUIRED` / `503 ERR_SERVICE_UNAVAILABLE` | `none` / `same_request` | Backend | `SAFE-SVC-04` (PASS describe / BUG currency) |
| SAFE-SVC-05 | تعطل متجر الموافقات (DB down) | **Critical** | إرسال صور المستخدم للسحابة دون التأكد من موافقته | الفشل المغلق دون استدعاء المزوّد؛ إعادة `503 ERR_SERVICE_UNAVAILABLE` (خلل كود `500` في `currency` — انظر KNOWN GAPS) | `503 ERR_SERVICE_UNAVAILABLE` | `same_request` | Backend | `SAFE-SVC-05` (PASS describe / BUG currency), `SAFE-MAN-06` |
| SAFE-SVC-06 | سحب أو غياب موافقة Cloud AI | **Critical** | انتهاك خصوصية المستخدم | منع استدعاء المزوّد وإعادة `403 ERR_CONSENT_REQUIRED` | `403 ERR_CONSENT_REQUIRED` | `none` | Backend + Mobile (شاشة الموافقة) | `SAFE-SVC-06` |
| SAFE-SVC-07 | تعطل أو timeout أو استجابة تالفة لوكيل الأوامر الصوتية | High | تشغيل شاشة كاميرا خاطئة عبر `actionToTriggerOnMobile` | إعادة `503`/`504` دون `actionToTriggerOnMobile` أو نية مخمّنة | `503 ERR_SERVICE_UNAVAILABLE` / `504 ERR_REQUEST_TIMEOUT` | `same_request` | Backend + Mobile | `SAFE-SVC-07` |
| SAFE-SVC-08 | مزوّد STT غير مهيأ/ساقط/timeout أو غياب FFmpeg/FFprobe | High | تعطل الخادم أو تجميد التسجيل الصوتي | إعادة `503 ERR_SERVICE_UNAVAILABLE` أو `504 ERR_REQUEST_TIMEOUT` دون انهيار | `503 ERR_SERVICE_UNAVAILABLE` / `504 ERR_REQUEST_TIMEOUT` | `same_request` | Backend | `SAFE-SVC-08` |
| SAFE-SVC-09 | سقوط Redis / BullMQ أثناء إدراج مهمة OCR غير متزامنة | High | بقاء معرف مهمة وهمي أو ملف صورة مؤقت على القرص | حذف الملف المؤقت، تحويل المهمة إلى `FAILED`، التراجع عن سجل PG عند فشل Redis، وعدم إرجاع `taskId` وهمي | `500 ERR_INTERNAL_SERVER_ERROR` | `same_request` | Backend | `SAFE-SVC-09`, `SAFE-MAN-05` |
| SAFE-SVC-10 | قتل الـ Worker أثناء تنفيذ مهمة OCR | High | بقاء المهمة عالقة في `PENDING`/`PROCESSING` للأبد وبقاء صور مؤقتة | تسوية المهام اليتيمة إلى `FAILED` وحذف ملفاتها المؤقتة عبر `OcrTaskLifecycleService` و`OcrProcessor.onWorkerFailed` | `FAILED` عند الاستعلام (Polling) | `same_request` | Backend | `SAFE-SVC-10`, `SAFE-MAN-07` |
| SAFE-SVC-11 | تسريب بيانات حساسة في استجابات الأخطاء | High | كشف صور أو tokens أو روابط داخلية أو أخطاء مزوّد | اقتصار الخطأ على الغلاف القياسي والرسالة العربية الآمنة | حسب الخطأ | حسب الخطأ | Backend | `SAFE-SVC-11` |
| SAFE-SVC-12 | فشل إنشاء سجل `task_model_runs` قبل تشغيل النموذج | High | تشغيل النموذج بدون تتبّع تشغيلي أو إظهار نجاح صامت | عدم استدعاء دالة النموذج وإعادة `ERR_SERVICE_UNAVAILABLE` | `503 ERR_SERVICE_UNAVAILABLE` | `same_request` | Backend | `SAFE-SVC-12` |
| SAFE-SEC-01 | طلب غير مصادق على جميع مسارات الصور | High | استهلاك غير مصرح للموارد والمزوّدين | إعادة `401 ERR_UNAUTHORIZED` وعدم استدعاء أي مزوّد | `401 ERR_UNAUTHORIZED` | `login` | Backend + Mobile (إعادة تسجيل الدخول/التجديد) | `SAFE-SEC-01`, `SAFE-MAN-09` |

---

## 4. الفجوات والأخطاء المعروفة (KNOWN GAPS)
تم التحقق من كل نقطة مباشرة من الكود الحالي في الفرع `feature/phase-6-safety-tests`:

1. **مسارات Vision التجريبية الثابتة (Stubs):** في `src/modules/vision/vision.controller.ts`، المسارات `color` و`traffic-signs` و`face-expression` و`obstacles` ما زالت تعيد بيانات ثابتة لأي صورة صالحة. تحديداً `POST /api/v1/vision/obstacles` يعيد دائماً `hazardDetected: true` مع تحذير ثابت («درج / سلم هابط» على مسافة `1.2` م). لا يوجد حارس `requireDemoResults()` عليها، وبالتالي تظل فعالة حتى في الإنتاج.
2. **الملاحة الداخلية الثابتة:** `src/modules/navigation/navigation.controller.ts` يعيد قوائم وجهات ومواقع QR ثابتة ومساراً ثابتاً (`30` م و`3` خطوات)، ولا توجد حماية `JwtAuthGuard` ولا حارس `requireDemoResults()` على مساراته.
3. **حجب كلمات الاختبار بواسطة `ImageSanitizerPipe`:** في `src/modules/ocr/ocr.controller.ts` و`src/modules/vision/vision.controller.ts` يعمل `ImageSanitizerPipe` قبل المعالج و`OcrService`، وقد أُزيلت الاستثناءات النصية من `src/common/helpers/image-sanitizer.helper.ts`. النتيجة عبر HTTP الحقيقي:
   - `"dark"` (4 أحرف مطابقة لـ Base64 regex لكنها تفشل في magic bytes) تعود `422 ERR_UNSUPPORTED_IMAGE_FORMAT` بدلاً من `422 ERR_IMAGE_TOO_DARK`.
   - `"blurry"` و`"notext"` (6 أحرف تفشل في Base64 regex) تعود `400 ERR_VALIDATION_FAILED` بدلاً من `422 ERR_IMAGE_BLURRY` و`422 ERR_NO_TEXT_DETECTED`.
   - المسارات لا ترجع بيانات مختلقة (تفشل مغلقة)، لكن التوثيق في Swagger و`validateImageInput` لا يعكس السلوك الفعلي عبر HTTP.
4. **غياب عتبة الثقة ومسار `uncertain` في `describe`:** الدالة `sceneResult` في `src/modules/vision/scene-description.ts` تقبل أي `confidence` في المدى `[0, 1]` دون حد أدنى ودون حالة `uncertain` أو تحذير إضاءة/عدم وضوح.
5. **غياب ربط أخطاء جودة الصورة من المزوّدين:** لا يربط `describe` أو `currency` أخطاء المزوّد (صورة مظلمة / مشوشة) بـ `ERR_IMAGE_TOO_DARK` أو `ERR_IMAGE_BLURRY`؛ `currency` يعيد `uncertain` عند `kind: 'uncertain' | 'no_banknote' | 'unsupported'` فقط.
6. **عدم اتساق معالجة فشل متجر الموافقات في `CurrencyController`:** في `src/modules/vision/scene.controller.ts` يُلتقط رفض `preferences.findByUserId` ويعود `503 ERR_SERVICE_UNAVAILABLE`. أما في `src/modules/vision/currency.controller.ts` فلا يوجد `catch` لرفض `users.findOne` أو `preferences.findByUserId`، فيصل الخطأ غير المعالج إلى `HttpExceptionFilter` ويعود `500 ERR_INTERNAL_SERVER_ERROR` (يفشل مغلقاً ولا يستدعي المزوّد ولا يسرب الخطأ، لكن الرمز غير متسق مع `describe`).
7. **عدم اتساق ترتيب فحص الموافقة في `AiOrchestrator` (`currency_recognition`):** في `src/modules/inference/ai-orchestrator.ts` يفحص `scene_description` حقل `cloudAiConsent` أولاً ثم وجود المزوّد (`403` ثم `503`). أما `currency_recognition` فيفحص وجود المزوّد و`minimumConfidence` أولاً ثم `cloudAiConsent` (`503` بدلاً من `403` عند غياب المزوّد والموافقة معاً).
8. **رسالة خطأ `ENOENT` في `AudioProcessorService`:** عند غياب `ffmpeg`/`ffprobe` يرمي `src/modules/voice/services/audio-processor.service.ts` استثناء `ERR_SERVICE_UNAVAILABLE` برسالة تتضمن اسم الملف التنفيذي وأسماء متغيرات البيئة (`FFMPEG_PATH` و`FFPROBE_PATH`) وتُمرَّر عبر `HttpExceptionFilter` لأن `AppException` يستخدم `res.message`.
9. **حدود `ModelRunReconciler`:** كما هو موثّق في `src/modules/tasks/services/model-run-reconciler.service.ts`، لا يعيد المصالح تشغيل المزوّد ولا يحسم سجلات `PENDING` القديمة بلا إيصال؛ تبقى مجهولة حتى تُحذف ضمن احتفاظ المهام. أما مهام OCR العالقة في `PENDING`/`PROCESSING` فتُسَوّى عبر `OcrTaskLifecycleService` بفترات سماح (دقيقتان لـ `PENDING` و15 دقيقة لـ `PROCESSING`).
10. **عدم التقاط فشل `userPreferenceRepository.findByUserId` في `VoiceTranscriptionService` و`VoiceAssistantService`:** عند تعطل قاعدة البيانات يعود `500 ERR_INTERNAL_SERVER_ERROR` بدلاً من `503` (مع بقاء الفشل مغلقاً دون استدعاء المزوّد). كما يتجاوز `VoiceAssistantService` فحص الموافقة عندما يكون `aiAgentClient.runsLocally === true` (مسموح في Mock غير الإنتاجي فقط).

---

## 5. كيفية تشغيل الاختبارات وقراءة النتائج

### التشغيل
```bash
# تشغيل اختبارات السلامة فقط
npm run safety:test

# تشغيل اختبارات السلامة وتوليد تقرير النتائج (Markdown + JSON)
npm run safety:report

# تشغيل كامل حزمة الاختبارات
npm test
```

### مخرجات التقرير
- `docs/safety/test-results.md`: جدول مقروء بالحالات والتاريخ وcommit المختصر والإجماليات.
- `docs/safety/test-results.json`: نسخة منظّمة للأتمتة والمقارنة بين الإصدارات.

### دلالة الحالات
- **PASS:** الاختبار الآلي نجح ويحقق متطلب السلامة الحالي.
- **FAIL:** اختبار فعلي فشل (الوحيد الذي يجعل `npm run safety:report` يعيد exit code غير صفري).
- **PENDING:** متطلب سلامة مسجّل بـ `it.todo` لأن الميزة لم تُبنَ بعد.
- **BUG:** اختبار معلّم بـ `it.skip` مع تعليق `BUG:` يوثّق تعارضاً فعلياً بين السلوك الحالي والمتوقع دون تعديل كود الإنتاج.

---

## 6. قالب الإبلاغ عن خطأ سلامة (Bug Report Template)

```markdown
### [SAFE-XXX-NN] عنوان مختصر للمشكلة
- **الخطورة:** Critical / High / Medium
- **الفرع / الـ Commit:** `<branch> / <short-hash>`
- **البيئة:** local / staging / device (Android/iOS + TalkBack/VoiceOver)
- **المسار المتأثر:** `POST /api/v1/...`
- **خطوات إعادة الإنتاج:**
  1. ...
  2. ...
- **النتيجة المتوقعة (Fail-Safe):** ...
- **النتيجة الفعلية:** (HTTP status, errorCode, spoken message)
- **هل حدث تسريب بيانات (صورة / GPS / token / provider error)؟** نعم / لا
- **مرجع الاختبار أو السجل اليدوي:** `test/safety/...` أو `SAFE-MAN-NN`
```
