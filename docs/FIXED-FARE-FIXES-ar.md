# ملاحظات الإصلاح: الأجرة الثابتة (Taxipic)

هذا الملف يوثّق التعديلات اللي انعملت فوق حزمة `taxipic-fare-fixed-offer` بعد مقارنتها
بالمستودع العام. كل التعديلات محلية فقط: ما في دفع، ولا نشر، ولا تغيير على قاعدة بيانات.

## القاعدة المالية المعتمدة (مصدر واحد للأجرة)

1. الحريف يكتب الأجرة بنفسه في `#offered-fare` (بين `min` و`max` اللي يجيبهم
   `POST /api/rides/estimate` من `server/fare.ts`).
2. `POST /api/rides/request` يستقبل `offeredFarePi` ويخزّنه في `offered_fare_pi` و`fare_pi`.
3. الكابتن يشوف نفس المبلغ في `/api/driver/offers`، و`/accept` لازم يبعت
   `acceptedFarePi` مساوي حرفياً، وإلا `server/fare.ts` يرفض.
4. عند القبول فقط يتعبّى `agreed_fare_pi` + `agreed_at`.
5. الدفع يصير بعد `COMPLETED` فقط، وبالمبلغ المتفق عليه من صف الرحلة
   (`payments.mts` يقرأ، ما بياخد مبلغ من المتصفح)، والـ`intent` idempotent: نفس المبلغ
   = نفس السجل، مبلغ مختلف = السجل القديم يتلغى وينفتح جديد.
6. ما في escrow على Pi: الإلغاء بعد الدفع = استرجاع يدوي (`REFUND_DUE`).

## اللي انصلح في هذه النسخة

- `.env.example`: كان ناقص كلياً (اختبارين كانوا يفشلوا بسببه). صار يوثّق
  `VITE_GOOGLE_MAPS_API_KEY`, `NETLIFY_DB_URL`, `RESEND_API_KEY`, `PI_API_KEY`,
  `PI_NETWORK`, `RIDE_PAYMENT_TIMING`.
- `ride.js`: كان يسأل `/api/rides/estimate` وياخد سعر جاهز، ويبعت طلب بلا `offeredFarePi`.
  صار يقرأ حدود الأجرة فقط، يبعت مبلغ الحريف، ويعرض المتفق عليه، وزر الدفع يظهر فقط
  على رحلة `COMPLETED` وفيها رصيد. رسائل 401 / 404 / 500 منفصلة وما في نجاح وهمي.
- `index.html`: انضاف حقل الأجرة `#offered-fare`، تلميح `#fare-hint`، وزر `#pay-ride-btn`
  جوا `#ride-panel`.
- `public/driver.html`: صفحة السائق كانت بلا عروض أبداً. صار فيها قسم `#offers-card`
  يجيب `/api/driver/offers` كل ٥ ثواني، يعرض الأجرة والمسافة والمدة، ويبعت
  `acceptedFarePi` عند الموافقة، و`decline` عند التجاهل، مع حالات فاضية صادقة.
- `netlify/functions/rides.mts`: `distanceKm`/`durationMin` رجعوا محسوبين عبر
  `routeMetrics` (كانوا صفر). ومنع رحلتين متزامنتين صار ذرّي: فهرس فريد
  `rides_one_open_per_rider_idx` + التقاط `23505` وإرجاع 409 مع الرحلة المفتوحة.
- `netlify/database/migrations/20261212120000_ride_fixed_fare.sql`: صار محروس —
  `IF NOT EXISTS` لكل عمود، تعبئة `agreed_fare_pi` بس للصفوف الفاضية، إلغاء المدفوعات
  المفتوحة المكررة قبل الفهرس الفريد، والفهارس تُنشأ داخل `DO` مع `RAISE WARNING`
  بدل ما تفشل الترحيل. المدفوعات المكتملة المكررة تُبلَّغ ولا تُحذف (تاريخ مالي).
- `tests/driver-profile.test.mjs`: تأكيدات النطاق صارت تطابق الكود الحقيقي
  (`loadVehicle(user.id)` / `loadStatus(user.id)`) بدل اسم دالة غير موجود.

## الفحص

- `node --test tests/*.test.mjs` → 59 اختبار، 59 ناجح، 0 فاشل.
- `npx tsc --noEmit` → 0.
- `npx vite build` → نجح.
- ترحيل قاعدة البيانات: ما انجرّب على Postgres حقيقي (ما في قاعدة تجريبية متاحة هنا).

## اللي باقي خارج الكود

- صلاحية كتابة على GitHub (الـpush بيفشل: `could not read Username`).
- مشروع Postgres تجريبي لتشغيل الترحيل فعلياً.
- مفاتيح Pi Testnet الحقيقية عند إعداد البيئة، وحدود الأجرة 0.01–100 Pi قرار منتج.
