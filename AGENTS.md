# Aturan Wajib Bekerja di Repo Ini

Hanya yang tidak bisa dicek mesin. Aturan layout, ukuran file, link skill, dan kontrak tool
sudah jadi test — lihat "Penegakan" di bawah, jangan tulis ulang sebagai prosa.

## Wajib

1. **Sumber kebenaran.** Docs lokal `node_modules/@earendil-works/pi-coding-agent/docs`,
   [pi.dev](https://pi.dev), GitHub `earendil-works/pi`, dan untuk Vite+
   `https://viteplus.dev/llms-full.txt` sebelum `vp create`/`migrate`. Jangan mengarang API;
   mekanisme di luar official way hanya dengan permintaan eksplisit user.
2. **Sederhanakan, jangan ubah perilaku.** Hilangkan abstraksi prematur dan kode defensif
   berlebih; klaim performa wajib diukur dengan `.script/bench-extensions.mjs`. Detail dan
   approval gate ada di `agent/prompts/simplify-changes.md`.
3. **Reuse dulu.** API pi, `agent/extensions/shared/`, atau extension yang ada — sebelum
   mekanisme baru. Jangan buat `node_modules` sendiri. Perubahan extension wajib dicek ke
   `agent/skills/`, `agent/prompts/`, dan file ini.
4. **Config extension** tinggal di `agent/ext-config/` lewat `extConfigPath()`; root `agent/`
   milik pi. Data runtime extension tetap di direktori extension itu.
5. **Git.** Tidak ada operasi git apa pun (commit, branch, reset, push) tanpa permintaan atau
   izin eksplisit user.

## Penegakan

| Cek | Menegakkan |
| --- | --- |
| `.script/test/rules/budgets.test.mjs` | satu entry per extension, budget `.ts`/baris/byte, `.js` hanya asset halaman, frontmatter & ukuran skill, path di file ini |
| `.script/test/rules/cross-extension.test.mjs` | import lintas extension hanya `import type` |
| `.script/test/skills/links.test.mjs` | setiap link relatif di `SKILL.md` resolve |
| `.script/test/tools/` | kontrak tool: `outputSchema`, field diagnostik, knob pembatas dinamai di guideline, guard param |
| `.script/dev-scope.mjs` | extension `.disabled` keluar dari lint/typecheck (satu sumber untuk `tsconfig` + `vite.config.ts`) |
| `.script/test/` (sisanya) | perilaku per extension |

`npm run check` = typecheck + lint + format + test. Angka budget di ratchet: nilainya boleh turun,
tidak boleh naik — kalau perlu naik, itu keputusan user.
