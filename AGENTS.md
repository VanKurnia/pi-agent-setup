# Aturan Wajib Bekerja di Repo Ini

## Main Rule
1. Dilarang berasumsi dan wajib selalu ikuti official docs/website/github dari pi:
   - pelajari dokumentasi lokal di `{User Global Path}\node_modules\@earendil-works\pi-coding-agent\docs`.
   - website resmi [pi.dev](https://pi.dev).
   - GitHub [earendil-works/pi](https://github.com/earendil-works/pi).
2. Sederhanakan implementasi kode tanpa mengubah intended behavior: hilangkan abstraksi prematur, duplikasi, dan kode defensif berlebih agar tetap clean dan maintainable.
3. Jangan pernah mengimplementasikan abstraksi atau mekanisme di luar official way tanpa persetujuan atau permintaan eksplisit dari user.

## Vite+ Docs (sumber utama, wajib diikuti sebelum `vp create`/`migrate`)
- `https://viteplus.dev/llms-full.txt` (dokumen utama untuk agen) dan `https://viteplus.dev/guide`.
- Alur baru: `https://viteplus.dev/guide/create` + `https://viteplus.dev/guide/upgrade` (cek `vp toolchain --global`, Node `^22.18.0 || ^24.11.0 || >=26.0.0`).
- Alur migrasi/upgrade: `https://viteplus.dev/guide/migrate`, `/guide/migrate-rules`, `/guide/vitest-v5`, ditambah upstream `https://vitest.dev/guide/migration/` dan `https://github.com/rolldown/tsdown/releases/tag/v0.23.0`.
- Jalankan CLI target tanpa instal dulu: `npx --package=vite-plus@<ver> vp <cmd>` (preview tambah `--registry=https://registry-bridge.viteplus.dev`).

## Extensions Creations
1. Usahakan pembuatan extension dalam bentuk single file, atau jika terpaksa berupa direktori, batasi di bawah 5 file `.ts`.
2. Dilarang menggunakan file .js dan dilarang membuat duplikat dependency `node_modules` sendiri yang bloated jika sudah tersedia di parent directory.
3. Dilarang mendefinisikan ulang fungsi atau logic yang sudah tersedia di `agent/extensions/shared/` atau bawaan (built-in) official repo pi.
4. Ketika suatu extension di-update, lakukan analisis blast radius ke `agent/skills/` dan `agent/prompts/`, serta pastikan selalu memperbarui referensi terkait yang ikut terdampak.
5. `index.ts` = registrasi saja; target <150 baris. Nol top-level side effect: tanpa fs/spawn/timer/net/alloc besar.
6. Kode yang hanya jalan saat dipanggil → file sendiri + `await import("./x.ts")` di `execute`/`handler`. Wajib jika ≥100 baris atau menarik `node:fs|os|path|child_process`, session projection, spawn, editor/UI.
7. Import statis saat registrasi: boleh `import type`, `Type` typebox, schema params kecil, konstanta kecil. Selebihnya langgar #6.
8. Split per peran: `index.ts` (register) · `tool-body.ts`/`<tool>-tool.ts` (payload) · `settings-ui.ts`/`settings-command.ts` · `config.ts`/`om.ts`/`compaction.ts` (domain I/O). Acuan: `herdr-subagents/index.ts` (26 baris).
9. Import relatif default ke bentuk `.ts` (mis. `from "./x.ts"`); bentuk `.js` hanya bila modul yang sama harus berbagi instance dengan importer ber-shape `.js` (mis. entry test yang mengimpor `.../index.js`). Jangan mencampur dua bentuk untuk modul yang sama — itu mengevaluasi salinan kedua. Bentuk `.js` juga lebih mahal: resolusi ESM-nya gagal dulu sebelum di-fallback ke `.ts` (≈13ms/edge pada mesin ini; ukur ulang bila dipakai sebagai klaim boot).
10. Lintas extension: `import type` saja; runtime lewat `agent/extensions/shared/` atau API global-backed (loader beri instance modul per-extension); jangan import runtime dari ext ter-disable.
11. Gate I/O mahal di call time, bukan boot (contoh `herdrProtocolProblem()` → pesan upgrade, bukan unknown-method). Aksi advisory (toast, pane tail, rename) wajib `try/catch`.
12. Klaim hemat boot tanpa angka = dilarang; ukur dengan `.script/bench-extensions.mjs`.
13. Config JSON extension tinggal di `agent/ext-config/`, diakses via `extConfigPath()` dan writer wajib `ensureExtConfigDir()`; data runtime tetap di direktori extension sendiri, root `agent/` khusus file milik pi.

## Tool Hygiene (kontrak tool → model + codemode)
Melengkapi "Extensions Creations" (struktur file & boot); bagian ini mengatur kontrak tool. Acuan: `extensions.md` (Signaling errors, Structured output, Execution mode, Tool Exposure) dan `codemode.md`.

### Hasil & error
1. Tool yang mengembalikan data wajib punya `outputSchema` + `structuredContent` yang match; `content` tetap diisi untuk model/TUI. Bentuk hasil beragam → satu schema dengan diskriminator `kind`.
2. Cabang error wajib mengembalikan payload yang valid terhadap schema itu dan memuat sebabnya. Error tanpa `structuredContent` direject codemode dan payloadnya hilang.
3. `throw` hanya untuk pelanggaran input/internal yang tidak punya data; kegagalan berdata → `return` dengan `isError: true` + `structuredContent`.
4. `details` hanya untuk render TUI. Apa pun yang mungkin dibranching script (route, indeks, status, `reason`, jumlah) wajib ada di `structuredContent`.

### Exposure & guideline
5. Tool yang butuh user/UI: `exposure: "model-only"` + guard `ctx.hasUI`, tanpa jalur codemode. Tool kecil dan sering dipakai tetap `direct`; `codemode`/`deferred` hanya untuk set besar atau MCP.
6. `promptGuidelines` satu baris per tool: sebut knob yang wajib di-set pemanggil script (`maxRows`, `maxChars`, `page`) dan perilaku khusus (lock, destruktif, jangan di-batch).

### Budget output
7. Tool yang bisa mengembalikan banyak baris/teks wajib punya knob pembatas: default konservatif, clamp eksplisit (mis. 1..1000), diterapkan di `execute` (bukan `renderResult`), total di `structuredContent`, dan keterangan truncation di `content`. Default yang aman untuk TUI bisa melebihi budget codemode (10k token; truncation menyimpan head+tail).
8. Output gambar berupa blok image, bukan base64 di `text()`.

### Cancellation & concurrency
9. Tool dengan I/O jaringan, spawn, atau proses eksternal wajib memakai `signal`; jangan menamai parameter `_signal` untuk tool seperti itu.
10. Tool yang tidak boleh bersamaan (state mutable, spawn, file lock) wajib `executionMode: "sequential"` dan tidak boleh ditawari helper fan-out paralel. Tool ber-lock/destruktif wajib menyatakan konsekuensinya di guideline dan mengembalikan status terstruktur, bukan teks.

### Side effect & verifikasi
11. `annotations` wajib akurat (`readOnlyHint` untuk baca, `destructiveHint`/`idempotentHint` untuk tulis). Tool tulis: validasi → probe → persist, tolak kredensial tak terjangkau.
12. Setiap tool baru wajib diuji lewat codemode pada jalur sukses dan gagal; catat resolve/reject beserta payload-nya.

## Konvensi Detail (rujukan; jangan diduplikasi di sini)
- `.pi/skills/typescript/SKILL.md` — konvensi TypeScript kode extension (tipe, narrowing, parsing di batas, uji); baca sebelum menulis atau mengubah `.ts`.
- `agent/prompts/simplify-changes.md` — penyederhanaan workpackage: higiene komentar, approval gate, validasi; jalankan setiap workpackage selesai.
- `.pi/skills/skill-diet/SKILL.md` — menjaga skill & prompt tetap ringkas dan benar; panggil eksplisit (`disable-model-invocation`) sebelum mengubah skill.
- Skill dan prompt ada di scope user (`agent/skills/`, `agent/prompts/`) atau project (`.pi/skills/`, `.pi/prompts/`); yang project hanya aktif setelah project trust.

## Git Rules
1. Jangan pernah push atau lakukan operasi git apapun kecuali diminta atau atas izin eksplisit dari user.
