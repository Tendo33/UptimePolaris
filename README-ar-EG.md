<div align="center" dir="rtl">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/overview-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/readme/overview-light.svg">
  <img src="assets/readme/overview-light.svg" width="100%" alt="Uptime Polaris">
</picture>

<a href="README.md">English</a> · <a href="README-zh-CN.md">简体中文</a> · <a href="README-zh-TW.md">繁體中文（台灣）</a> · <a href="README-zh-HK.md">繁體中文（香港）</a> · <a href="README-ja-JP.md">日本語</a> · <a href="README-ko-KR.md">한국어</a> · <a href="README-fr-FR.md">Français</a> · <a href="README-pt-BR.md">Português (Brasil)</a> · <a href="README-ru-RU.md">Русский</a> · <strong>العربية</strong>

# Uptime Polaris

منصة متكاملة ذاتية الاستضافة (self-hosted) للمراقبة وصفحة الحالة (status page): فحوصات التوافر (uptime checks)، ووكلاء المضيف (host agents)، ومراقبة نماذج الذكاء الاصطناعي، واشتراكات الحالة العامة في مكان واحد.<br>
تعمل على Cloudflare Workers أو على واجهة خلفية (backend) مكتوبة بـ Go، مع صفحة حالة عامة ولوحة إدارة (admin console)، وبتسع لغات.

<p>
  <a href="https://xinglingqaq.github.io/UptimePolaris/"><img src="https://img.shields.io/badge/Live-Demo-16A34A?style=flat-square&amp;logo=githubpages&amp;logoColor=white" height="20" alt="Live Demo"></a>
  <a href="https://developers.cloudflare.com/workers/"><img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&amp;logo=cloudflare&amp;logoColor=white" height="20" alt="Cloudflare Workers"></a>
  <a href="backends/go/README.md"><img src="https://img.shields.io/badge/Go-Backend-00ADD8?style=flat-square&amp;logo=go&amp;logoColor=white" height="20" alt="Go Backend"></a>
  <a href="frontend/README.md"><img src="https://img.shields.io/badge/React-TypeScript-3178C6?style=flat-square&amp;logo=react&amp;logoColor=white" height="20" alt="React + TypeScript"></a>
  <a href="https://github.com/XingLingQAQ/Polaris-Agent"><img src="https://img.shields.io/badge/Rust-Agent-93450A?style=flat-square&amp;logo=rust&amp;logoColor=white" height="20" alt="Rust Agent"></a>
  <a href="docs/configuration.md"><img src="https://img.shields.io/badge/Storage-D1%20%2F%20SQLite%20%2F%20PostgreSQL-4169E1?style=flat-square&amp;logo=postgresql&amp;logoColor=white" height="20" alt="Storage"></a>
</p>

<p><a href="#عرض-تجريبي-مباشر">عرض تجريبي مباشر</a> · <a href="#الميزات">الميزات</a> · <a href="#خيارات-الواجهة-الخلفية">الواجهات الخلفية</a> · <a href="#النشر-السريع">النشر</a> · <a href="#وكيل-المضيف">الوكيل</a> · <a href="#التوثيق">التوثيق</a></p>

</div>

<div dir="rtl">

## عرض تجريبي مباشر

يعمل العرض التجريبي المباشر بالكامل داخل متصفحك، وتُخزَّن جميع بياناته محليًا في `localStorage`، ما يتيح لك استكشاف المنتج كاملًا دون نشر واجهة خلفية—بدءًا من معالج الإعداد الأولي (`/setup`) وتسجيل دخول المسؤول ولوحة الإدارة، وصولًا إلى صفحة الحالة العامة ومراقبة المضيفين ومراقبة نماذج الذكاء الاصطناعي.

| البند | التفاصيل |
| --- | --- |
| رابط العرض التجريبي | [https://xinglingqaq.github.io/UptimePolaris/](https://xinglingqaq.github.io/UptimePolaris/) |
| مفتاح الإعداد التجريبي | `polaris-demo` (للمسار `/setup`) |
| كلمة المرور التجريبية الافتراضية | `PolarisDemo2026!` |
| عناصر التحكم السريعة | استخدم **Demo console** (لوحة العرض التجريبي) في الزاوية السفلية اليمنى لتخطي الإعداد ببيانات مُعدّة مسبقًا أو لإعادة تعيين الحالة المحلية في أي وقت |

## الميزات

- **فحوصات التوافر والنبضات (heartbeat)**: فحوصات HTTP و TCP ونبضات Push، مع فحوصات اختيارية لشهادة SSL وانتهاء صلاحية النطاق و DNS. كما تفحص الواجهة الخلفية المكتوبة بـ Go بروتوكولات UDP و ICMP و DNS و TLS و WebSocket مباشرةً دون وكيل، ويمكن فحص الخدمات الداخلية عبر وكيل (Agent).
- **المراقبة القائمة على الاشتراكات**: اشترك في حالة المواقع والنماذج العامة التي تنشرها مواقع أخرى وأدمجها في صفحتك. يوفّر [مستودع الاشتراكات (repository) الرسمي](https://github.com/XingLingQAQ/UptimePolaris-Subscriptions) قوالب لـ Uptime Kuma و Polaris و Statuspage و JSON البسيط، كما تُدعم المستودعات الخارجية وواصفات (descriptors) JSON المخصصة.
- **وكيل المضيف**: [polaris-agent](https://github.com/XingLingQAQ/Polaris-Agent) وكيل صغير مكتوب بـ Rust يعمل على Linux و macOS و Windows و Docker. يُبلغ عن استخدام المعالج والذاكرة والقرص والحمل والشبكة، مع تنبيهات عند تجاوز حدود الموارد ومقارنة الأجهزة جنبًا إلى جنب.
- **مراقبة نماذج الذكاء الاصطناعي**: بروتوكولات OpenAI Chat Completions و OpenAI Responses و Anthropic Messages و Gemini، بما في ذلك البوابات والنماذج المحلية. استورد النماذج من قناة، وأرسل معلمات طلب مخصصة، وانشر صفحة خاصة بالنماذج.
- **صفحات عامة وسمات (themes) متعددة**: صفحة المراقبة (`/`) وصفحة الأجهزة (`/servers`) وصفحة نماذج الذكاء الاصطناعي (`/ai`)، يمكن تفعيل كل منها أو تعطيله، وربطه بنطاقه الخاص وتحويله إلى صفحة صيانة خلال فترات الصيانة، كما تدعم السمات عبر حزم خارجية.
- **إشعارات عبر قنوات متعددة**: Telegram و Feishu و Slack و Discord و Webhook و Apprise و ServerChan، تُوجَّه بقواعد شاملة أو باختيار صريح للقناة، مع رسائل بتسع لغات.

## خيارات الواجهة الخلفية

تشترك الواجهتان الخلفيتان في الواجهة الأمامية (frontend) نفسها وفي لوحة الإدارة `/admin`؛ اختر ما يناسب بيئتك.

| | Cloudflare Worker | Go |
| --- | --- | --- |
| بيئة التشغيل | Cloudflare Workers | خادمك الخاص / Docker |
| قاعدة البيانات | D1 أو PostgreSQL | SQLite أو PostgreSQL |
| بروتوكولات الفحص المباشر | HTTP و TCP (و UDP و ICMP عبر وكيل) | HTTP و TCP و UDP و ICMP و DNS و TLS و WebSocket |
| أقصر فاصل زمني | 60 ثانيةً | 5 ثوانٍ |
| المعالجة بدفعات على نطاق واسع | Cloudflare Queue اختياري | مُجدوِل داخل العملية |
| تخزين السمات | R2 (اختياري) | مجلد البيانات المحلي |

المقارنة الكاملة في [خيارات الواجهة الخلفية](docs/backends.md).

## النشر السريع

### Cloudflare Workers

1. أنشئ تفريعًا (fork) من هذا المستودع، ثم استورده في وحدة تحكم Cloudflare عبر **Workers & Pages → Create application → GitHub**، مع استخدام `npm run build` أمرًا للبناء و `npm run deploy` أمرًا للنشر.
2. افتح `/setup` بعد النشر واتبع الفحوصات لإضافة التهيئة المطلوبة ضمن **Settings** في Worker:
   - ربط KV باسم `CONFIG`
   - ربط Analytics Engine باسم `UPTIME`
   - السر `ADMIN_TOKEN` (سلسلة عشوائية طويلة)
   - اختياري: ربط D1 باسم `DB` (يُستخدم PostgreSQL عند غيابه)، وربط R2 باسم `THEMES` (للسمات الخارجية)، وربط Queue باسم `CHECK_QUEUE` (للفحوصات المجمّعة)
3. ارجع إلى `/setup` للتحقق من قاعدة البيانات وإنشاء المسؤول.

يمكنك أيضًا النشر بالزر أدناه، الذي ينشئ مستودعًا مستقلًا بدلًا من تفريع:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XingLingQAQ/UptimePolaris)

النشر اليدوي والنطاقات المخصصة والترحيل إلى PostgreSQL موضحة في [دليل النشر](docs/deployment.md).

### الاستضافة الذاتية باستخدام Go

نزّل الإصدار المناسب لمنصتك من [Releases](https://github.com/XingLingQAQ/UptimePolaris/releases) ثم شغّله:

```sh
chmod +x polaris   # Linux / macOS
./polaris --data-dir ./data
```

```powershell
.\polaris.exe --data-dir .\data
```

يستمع افتراضيًا على `127.0.0.1:8080`. افتح `/setup` واستخدم مفتاح الإعداد من الحقل `setup_key` في سجل بدء التشغيل لإنشاء المسؤول. يمكن أن يبدأ النشر عبر Docker من [`backends/go/compose.yaml`](backends/go/compose.yaml)؛ أما معاملات سطر الأوامر (flags) ومتغيرات البيئة والتحديثات المُدارة ففي [دليل الواجهة الخلفية Go](backends/go/README.md).

## وكيل المضيف

سجّل الدخول إلى `/admin`، وافتح **Agent management** (إدارة الوكلاء) وأضف جهازًا. انسخ أمر التثبيت الخاص بمنصته ونفّذه هناك، ثم أدر الخدمة باستخدام `pa`:

```sh
pa status
pa restart
pa logs -f
pa update
```

التهيئة والأوامر عن بُعد والإزالة موضحة في [دليل الوكيل](docs/agents.md).

## التوثيق

| المستند | المحتويات |
| --- | --- |
| [خيارات الواجهة الخلفية](docs/backends.md) | مقارنة قدرات Worker و Go |
| [النشر](docs/deployment.md) | إعداد Cloudflare والنطاقات والترحيل من D1 إلى PostgreSQL |
| [الواجهة الخلفية Go](backends/go/README.md) | معاملات سطر الأوامر و Docker والتحديثات المُدارة وترحيل البيانات |
| [الاستخدام](docs/usage.md) | تهيئة المراقِبين ونبضات Push والصفحات العامة والصيانة والأمان |
| [الاشتراكات](docs/subscriptions.md) | مستودعات الاشتراكات والواصفات المخصصة والمزامنة |
| [مراقبة الذكاء الاصطناعي](docs/ai-monitoring.md) | بروتوكولات القنوات والاستيراد المجمّع وصفحات النماذج وإدارة المفاتيح |
| [الوكيل](docs/agents.md) | تثبيت الوكيل وإدارته وتهيئته وإزالته |
| [الإشعارات](docs/notifications.md) | القنوات وقواعد التوجيه وسجلات التسليم |
| [Worker Queue](docs/queue.md) | الفحوصات المجمّعة على Workers |
| [السمات](docs/themes.md) | تثبيت السمات الخارجية وتهيئتها وتطويرها |
| [التهيئة](docs/configuration.md) | عمليات الربط (bindings) ومتغيرات البيئة وإعدادات لوحة الإدارة |
| [API](docs/api.md) | نقاط النهاية والمصادقة |
| [العمليات](docs/operations.md) | الترقيات والنسخ الاحتياطي والاستعادة والاحتفاظ بالبيانات |
| [استكشاف الأخطاء وإصلاحها](docs/troubleshooting.md) | تشخيص الأعطال |

## الأصدقاء

[LinuxDo](https://linux.do/)

## الترخيص

يُنشر بموجب [ترخيص MIT](LICENSE).

</div>
