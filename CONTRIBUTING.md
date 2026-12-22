# Panduan Kontribusi & Rilis

## Persyaratan Lokal
- **Node.js ≥ 18** (tidak perlu `npm install` karena proyek *zero-dependency*).
- Untuk build installer:
  - **macOS `.dmg`:** jalankan di macOS (`pkgbuild`, `productbuild`, `osacompile`, `hdiutil` bawaan OS).
  - **Linux `.deb` & `.run`:** cukup **Python 3** (berjalan di macOS, Linux, maupun Windows).
  - **Windows `.exe`:** pasang **NSIS 3** (`brew install makensis` di macOS atau `apt install nsis` di Linux) atau **Inno Setup 6** di Windows (`install\windows\build-exe.bat`).

## Alur Perubahan Kode
1. Buat perubahan di `src/` atau `install/`.
2. Tambahkan atau perbarui test di `tests/agent.test.js`.
3. Pastikan seluruh pengecekan lulus sebelum commit:
   ```bash
   npm test
   bash -n install/macos/install.sh install/macos/uninstall.sh install/macos/build-dmg.sh
   bash -n install/linux/install.sh install/linux/uninstall.sh
   ```
4. Pastikan **tidak ada secret, private key, data pelanggan, serial printer, atau binary vendor** yang ikut ter-stage (`git status`).

## Alur Rilis Installer (GitHub Releases)
1. Naikkan versi di:
   - `package.json`
   - `install/macos/build-dmg.sh` (`VERSION`)
   - `install/linux/build-linux.py` (`VERSION`)
   - `install/windows/SonarRayAllInOne.nsi` (`APP_VERSION`)
   - `install/windows/SonarRayAllInOne.iss` (`AppVersion`)
2. Build ulang installer:
   ```bash
   npm run build:mac
   npm run build:linux
   npm run build:win   # hanya bila folder vendor ada di parent directory
   ```
3. Hitung checksum SHA-256 dan unggah file dari `dist/` sebagai **GitHub Release Assets** (jangan commit `dist/` ke git).
   ```bash
   shasum -a 256 dist/*
   ```

## Aturan Keamanan
- Jangan commit file `.env`, `config.json` lokal, `certs/`, `*.key`, `*.crt`, `logs/`, `queue/`, maupun `dist/`.
- Jika menemukan bug di produksi terkait kompatibilitas `DSTP2x`, dokumentasikan exact request/response di `README.md` dan tambahkan test regresi di `tests/agent.test.js`.
