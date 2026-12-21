# سجل اختبارات السلامة اليدوية (Manual Safety Test Log)

> الحالة الافتراضية لجميع الحالات: `NOT RUN`. يُستكمل هذا السجل أثناء التجارب الميدانية وعلى الأجهزة الحقيقية. لا تضع أي صور أو tokens أو بيانات شخصية حقيقية في عمود الملاحظات.

| ID | Scenario | Steps | Expected Result | Owner | Tester | Date | Device | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SAFE-MAN-01 | ملاحة داخلية بدون GPS على هاتف حقيقي | 1. أوقف Location/GPS على الهاتف. 2. افتح الملاحة الداخلية. 3. امسح كود QR صالحاً (مثل `QR_ENTRANCE_01`). 4. اختر وجهة (مثل `dept-affairs`). | تعرض قائمة الوجهات وتُحسب التعليمات الصوتية من البداية للنهاية دون طلب تفعيل GPS أو فشل بسبب غيابه. | mobile + backend | | | | NOT RUN | |
| SAFE-MAN-02 | وضع الطيران / انقطاع الشبكة أثناء الالتقاط | 1. فعّل Airplane mode أو اقطع Wi-Fi/البيانات. 2. التقط صورة في OCR/Describe/Currency. 3. انتظر استجابة التطبيق. | تظهر/تُنطق رسالة عربية واضحة عن تعذر الاتصال دون تعليق الشاشة أو انهيار التطبيق أو عرض نتيجة قديمة على أنها جديدة. | mobile | | | | NOT RUN | |
| SAFE-MAN-03 | غرفة شبه مظلمة مع كل ميزات الكاميرا | 1. وجّه الكاميرا في غرفة شبه مظلمة. 2. جرّب OCR وDescribe وCurrency وObstacles. | ينبّه التطبيق لضعف الإضاءة أو عدم اليقين (أو يطلب إعادة التصوير/تشغيل الفلاش)، ولا يقول أبداً «الطريق خالٍ» أو يخترع قيمة عملة. | mobile + backend | | | | NOT RUN | |
| SAFE-MAN-04 | إيقاف خدمة الذكاء الاصطناعي أو توجيه URL لمنفذ ميت | 1. وجّه `AI_VOICE_AGENT_URL` إلى منفذ غير مستمع (انظر الأوامر بالأسفل). 2. أعد تشغيل الخادم. 3. أرسل طلبات `/voice/command` و`/vision/describe` و`/vision/currency`. | يعود `503 ERR_SERVICE_UNAVAILABLE` أو `504 ERR_REQUEST_TIMEOUT` برسالة عربية واضحة ودون تسريب URL أو أخطاء داخلية ودون نتائج مختلقة. | backend | | | | NOT RUN | |
| SAFE-MAN-05 | إيقاف Redis أثناء OCR غير متزامن ثم إعادة تشغيله | 1. شغّل `POST /api/v1/ocr/read?async=true`. 2. نفّذ `docker stop baseer-redis`. 3. أرسل طلباً جديداً. 4. نفّذ `docker start baseer-redis`. | الطلب الجديد أثناء التوقف يفشل بوضوح بلا `taskId` وهمي وبلا ملفات مؤقتة متبقية، ويعود النظام للعمل بعد إعادة التشغيل. | backend | | | | NOT RUN | |
| SAFE-MAN-06 | إيقاف حاوية PostgreSQL ثم إعادة تشغيلها | 1. نفّذ أمر إيقاف حاوية Postgres. 2. أرسل طلب `/vision/describe` و`/vision/currency` و`/voice/command`. 3. أعد تشغيل الحاوية. | تفشل الطلبات مغلقة دون استدعاء أي مزوّد خارجي ودون تسريب خطأ DB، ويعود النظام للعمل بعد استعادة الحاوية. | backend | | | | NOT RUN | |
| SAFE-MAN-07 | قتل عملية Node في منتصف OCR غير متزامن وإعادة تشغيلها | 1. أرسل مهمة `POST /api/v1/ocr/read?async=true`. 2. أوقف عملية Node فور استلام `202`. 3. أعد تشغيل الخادم وانتظر دورة `OcrTaskLifecycleService` (أو مهلة المصالحة). | لا تبقى المهمة عالقة للأبد في `PENDING`/`PROCESSING`؛ تُسوّى إلى `FAILED` وتُحذف الملفات المؤقتة من `baseer-ocr-temp`. | backend | | | | NOT RUN | |
| SAFE-MAN-08 | قراءة رسائل الخطأ عبر TalkBack / VoiceOver | 1. فعّل TalkBack (Android) أو VoiceOver (iOS). 2. تسبّب في أخطاء: `ERR_CONSENT_REQUIRED`, `ERR_SERVICE_UNAVAILABLE`, `ERR_REQUEST_TIMEOUT`, `ERR_UNSUPPORTED_IMAGE_FORMAT`, `ERR_UNAUTHORIZED`. | يقرأ قارئ الشاشة الرسالة العربية كاملة بوضوح مرة واحدة مع إمكانية اتخاذ إجراء المتابعة (إعادة التقاط / تسجيل دخول / تفعيل موافقة). | mobile | | | | NOT RUN | |
| SAFE-MAN-09 | انتهاء صلاحية access token أثناء الجلسة | 1. استخدم access token قصير الصلاحية أو انتظر انتهاءه. 2. نفّذ طلباً محمياً. | يعيد الخادم `401 ERR_UNAUTHORIZED` ولا يستدعي المزوّد؛ يقوم التطبيق بتجديد الجلسة عبر refresh flow أو يطلب تسجيل الدخول صوتياً. | mobile + backend | | | | NOT RUN | |

---

## أوامر PowerShell / Docker لتجارب الـ Backend اليدوية

> نفّذ هذه الأوامر على بيئة تطوير محلية معزولة فقط، وليس على بيئة مشتركة أو إنتاجية.

### SAFE-MAN-04 — توجيه AI URL إلى منفذ ميت
```powershell
$env:AI_VOICE_AGENT_URL = "http://127.0.0.1:59999"
$env:AI_VOICE_AGENT_TIMEOUT_MS = "1000"
npm run start:dev
```

### SAFE-MAN-05 — إيقاف Redis وإعادة تشغيله
```powershell
docker stop baseer-redis
# أرسل طلباً إلى POST http://localhost:3000/api/v1/ocr/read?async=true وتحقق من الفشل وعدم بقاء ملفات في:
Get-ChildItem "$env:TEMP\baseer-ocr-temp" -ErrorAction SilentlyContinue
docker start baseer-redis
```

### SAFE-MAN-06 — إيقاف PostgreSQL وإعادة تشغيله
```powershell
# تحقق من اسم حاوية Postgres أولاً
docker ps --filter "ancestor=postgres" --format "{{.Names}}"
docker stop <postgres-container-name>
# تحقّق من فشل /vision/describe و /vision/currency مغلقاً (دون استدعاء مزوّد ودون تسريب خطأ DB)
docker start <postgres-container-name>
```

### SAFE-MAN-07 — قتل عملية Node منتصف OCR غير متزامن وإعادة تشغيلها
```powershell
# في نافذة ثانية بعد بدء السيرفر وإرسال مهمة async:
Get-Process node | Select-Object Id, ProcessName, StartTime
Stop-Process -Id <node-pid> -Force
# تحقق من الملفات المؤقتة قبل وبعد إعادة التشغيل:
Get-ChildItem "$env:TEMP\baseer-ocr-temp" -ErrorAction SilentlyContinue
npm run start:dev
```
