# تۆماری گفتوگۆ و گۆڕانکارییەکان (2026-12-05)

- **پڕۆژە:** `C:\Users\Nazha\.gemini\antigravity-ide\scratch\Car_register`
- **گیت هاب:** `https://github.com/nazhadqq-ctrl/Car_register.git`
- **Conversation ID:** `2b32a517-7c77-4a64-b559-e41afa486f1a`

---

## گۆڕانکارییە جێبەجێکراوەکان

1. **فۆرمی هەڵە و دووبارە (`modalDuplicates` - `public/index.html`):**
   - زیادکردنی مەسج بۆکسی **بەڵێ / نەخێر** (`showYesNoMessageBox`) لە کاتی کلیککردن لەسەر هەر ڕیزێکی DataGridView (`dataGridView3`).
   - ناردنی داواکاری سڕینەوە (`DELETE /api/register/:id`) بۆ سڕینەوەی تۆمارەکە لە خشتەی `T1` و نوێکردنەوەی خشتەکە ڕاستەوخۆ.

2. **فۆرمی تۆمارکردن — بەڕادی هاتووچۆ (`dfE` و `dfF` - `public/index.html`):**
   - گۆڕینی فلتەری `initSingleBaradCombobox` بۆ تەنها `startsWith` تا تەنها ئەو ناوانە بهێنێتەوە کە سەرەتایان بە پیتی نووسراو دەست پێدەکات.

3. **پێرمیشنی نوێی `CC` (`public/index.html` و `server.js`):**
   - لە `applyPermissionsUI()` بۆ یوزەری `CC` تەنها ئەم ٥ فۆرمە پیشان دەدرێن:
     1. دانانی نیشانەی حجز (`hijz_add`)
     2. تۆمارکردن (`registration`)
     3. هەڵەکان و دووبارە (`duplicates`)
     4. کارمەند و بەشەکان (`staff`)
     5. ئاماری گشتی (`stats`)
   - ڕێگەپێدانی یوزەری `CC` لە `DELETE /api/register/:id` لە `server.js` بۆ سڕینەوەی تۆمارەکانی `T1`.

4. **فۆرمی کارمەند و بەشەکان (`modalStaff` - `public/index.html` و `server.js`):**
   - زیادکردنی کۆمبۆ بۆکسی ناوی کارمەند (`#staffUserSelect`) لە `Tbl_User`.
   - زیادکردنی کۆمبۆ بۆکسی شوێنی کارکردن (`#staffPlaceSelect`) بە ٢٥ شوێنە دیاریکراوەکەوە.
   - زیادکردنی بەتنی نوێکردنەوە (`#btnUpdateStaffPlace`) و ئەندپۆینتی `POST /api/staff/update-place` بۆ ئەپدەیتکردنی `Place_` لە `Tbl_User`.
   - پیشاندانی DataGridView بە ستوونەکانی `#`، `ناو`، و `شوێنی کار`.

---

## کۆمیت و ڤێرژنەکان
- **`44a5d39`** — `v2.0.1` (Build 201)
- **`f3a5d94`** — ڕێگەپێدانی سڕینەوەی `T1` بۆ یوزەری `CC`
- **`44e178a`** — `v2.0.2` (Build 202)
