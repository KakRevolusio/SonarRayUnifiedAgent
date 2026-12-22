# SONARAY Unified Print & RFID Agent

Satu agen cetak & RFID lintas platform (**Windows 10/11, macOS, Linux**) tanpa dependensi npm eksternal (*zero-dependency*, cukup **Node.js ≥ 18**). Sistem ini menggantikan langkah instalasi manual printer thermal/RFID **SONARAY SL-3240RZ** (`打印机智能助手`, driver `SND4.inf`, pengaturan `65×45 mm`, dan `run.bat` `DSTP2xWebPrtServer`) dengan layanan otomatis di background, kompatibel penuh dengan website berbasis protokol `DSTP2xWebPrtServer`, dan memiliki **5 skenario fallback otomatis**.

---

## Download Installer (`v1.0.0`)

Semua hasil build tersedia langsung di halaman **[GitHub Releases `v1.0.0`](https://github.com/KakRevolusio/SonarRayUnifiedAgent/releases/tag/v1.0.0)** *(tidak di-commit ke git history agar ukuran repo tetap ringan)*:

| OS | File Installer | Ukuran | Link Download | SHA-256 |
| --- | --- | --- | --- | --- |
| **Windows 10 & 11** | `SonarRayAllInOne-Setup-1.0.0.exe` | 79 MB | [Download `.exe`](https://github.com/KakRevolusio/SonarRayUnifiedAgent/releases/download/v1.0.0/SonarRayAllInOne-Setup-1.0.0.exe) | `c86ae8e4115c5d533103288a1b0997e9e39b3c6ca2c8747391ff59346b0c5e6c` |
| **macOS** *(M1–M4 & Intel)* | `SONARAY-Unified-Agent-1.0.0.dmg` | 1.2 MB | [Download `.dmg`](https://github.com/KakRevolusio/SonarRayUnifiedAgent/releases/download/v1.0.0/SONARAY-Unified-Agent-1.0.0.dmg) | `0e2bf782d4a70431c34941c37393e3ff3b38a06d36c6e03bb5aea0b5096e8e24` |
| **Linux** *(Ubuntu/Debian)* | `SONARAY-Unified-Agent-1.0.0-all.deb` | 30 KB | [Download `.deb`](https://github.com/KakRevolusio/SonarRayUnifiedAgent/releases/download/v1.0.0/SONARAY-Unified-Agent-1.0.0-all.deb) | `b43fbfad5bdebd68cb06aa4b0d8488ed94e5d65791a328fc7bf96c227bd6bfaa` |
| **Linux** *(Universal)* | `SONARAY-Unified-Agent-1.0.0-linux.run` | 43 KB | [Download `.run`](https://github.com/KakRevolusio/SonarRayUnifiedAgent/releases/download/v1.0.0/SONARAY-Unified-Agent-1.0.0-linux.run) | `95a3779f2a1984549eebb151ec19cd3dca44f1769356751270c17838bdf8cb4c` |

> **Catatan:** File `.exe` membundel driver & binary vendor `SONARAY`/`Dascom` (ditujukan untuk distribusi internal tim pada repo private ini).

---

## Arsitektur Sistem

```mermaid
flowchart LR
  Web["Website / Browser (DSTP2x RPC atau REST)"] --> Srv["src/server.js (HTTP 9001 + WS 9002)"]
  Srv --> Router["src/backends/router.js (Circuit Breaker & Fallback)"]
  Router --> PDF["src/pdf.js (PDF -> ZPL ^GFA)"]
  Router --> ZPL["src/zpl.js (65x45mm + RFID PC bits)"]
  Router --> B1["1. vendor-proxy (Windows DSTP2xWebPrtServer :19001)"]
  Router --> B2["2. direct-usb (/dev/usb/lp*, /dev/cu.usb*, CUPS usb://)"]
  Router --> B3["3. raw-tcp (JetDirect :9100)"]
  Router --> B4["4. os-spooler (CUPS lp -o raw / WinSpool RAW)"]
  Router --> B5["5. spool-queue (Offline disk queue/*.json)"]
```

### Struktur Direktori

```text
SonarRayUnifiedAgent/
├── config/
│   └── default.json              # Konfigurasi default (65×45 mm, Portrait, margin 0, port 9001/9002)
├── src/
│   ├── index.js                  # Entry point, CLI (--doctor / --test-print), single-instance guard
│   ├── config.js                 # Loader konfigurasi (default.json + user config.json + env SONARAY_*)
│   ├── logger.js                 # Logger rotasi harian + ring buffer dashboard
│   ├── server.js                 # HTTP/HTTPS server, CORS/PNA, dashboard HTML, auto port fallback
│   ├── wsServer.js               # Server WebSocket RFC 6455 (zero-dependency)
│   ├── tls.js                    # Cek sertifikat expired & auto-generate cert localhost via OpenSSL
│   ├── zpl.js                    # Konversi mm->dots, header ZPL, & RFID ^RFW dengan PC-bit otomatis
│   ├── pdf.js                    # Decode PDF (path/URL/base64) -> raster (sips/pdftoppm/gs) -> ^GFA
│   └── backends/
│       ├── router.js             # Orkestrasi fallback, circuit breaker, & handler RPC web_DSTP2x_*
│       ├── vendorProxy.js        # Backend 1: Proxy ke DSTP2xWebPrtServer.exe (Windows)
│       ├── directUsb.js          # Backend 2: Node USB/Serial & CUPS direct usb:// backend
│       ├── rawTcp.js             # Backend 3: Raw TCP port 9100 (LAN/Wi-Fi)
│       ├── osSpooler.js          # Backend 4: CUPS RAW (auto-register lpadmin) / WinSpool RAW
│       └── spoolQueue.js         # Backend 5: Antrean offline di disk agar job tidak hilang
├── install/
│   ├── windows/                  # install.ps1, uninstall.ps1, SonarRayAllInOne.nsi, .iss, build-exe.bat
│   ├── macos/                    # build-dmg.sh (.dmg + .pkg + LaunchAgent + helper .app), install.sh
│   └── linux/                    # build-linux.py (.deb & .run), install.sh, uninstall.sh
├── tests/
│   └── agent.test.js             # Unit & integration tests (Node built-in test runner)
├── dist/                         # Output build installer (di-ignore Git — upload ke GitHub Releases)
├── .gitignore                    # Mengabaikan binary vendor, dist/, log, sertifikat & private key
├── CONTRIBUTING.md               # Panduan pengembangan, build installer, dan keamanan distribusi
└── package.json                  # Metadata & npm scripts
```

---

## Catatan Teknis Penting (Hasil Pengujian Perangkat Asli)

Hal-hal berikut wajib diketahui developer yang melanjutkan proyek ini:

1. **Format Response `web_DSTP2x_GetPrtStatus` Wajib String:**
   Binary vendor `DSTP2xWebPrtServer.exe` menyerialisasi seluruh status sebagai string (`JsonSetString`), bukan integer. Jika dikirim angka (`1`/`0`), website dengan perbandingan ketat (`=== "1"`) akan menolak mencetak:
   ```json
   {
     "isReady": "1",
     "mainStatusCode": "0",
     "warnCode": "0",
     "errorCode": "0",
     "prtStatusDesc": "Ready"
   }
   ```
2. **Panjang EPC RFID (`PC bits`):**
   Tag UHF Gen2 kosong dari pabrik membawa word PC `0x3000` (96-bit / 24 karakter hex). Jika hanya menulis EPC pendek (mis. 12 karakter hex `A00000041932`) tanpa memperbarui word PC, scanner akan membaca trailing zeros (`A00000041932000000000000`). Fungsi `buildRfidWriteZpl()` di `src/zpl.js` otomatis menulis word PC (`Bank 1, Word 1, 2 byte`) sebelum menulis EPC:
   ```zpl
   ^RFW,H,1,2,1^FD1800^FS
   ^RFW,H,2,6,1^FDA00000041932^FS
   ```
3. **PDF dengan Background Transparan:**
   Banyak generator PDF (mis. `dompdf`) menghasilkan alpha channel transparan. Parser BMP di `src/pdf.js` melakukan compositing ke warna **putih murni** sebelum thresholding ke `^GFA` agar stiker tidak tercetak blok hitam penuh.
4. **CORS & Private Network Access:**
   `src/server.js` mengirim `Access-Control-Allow-Private-Network: true` agar website `https://` di browser modern diizinkan memanggil `http://127.0.0.1:9001`.
5. **macOS USB Printer (`usb://...`):**
   macOS tidak membuat `/dev/cu.usb*` untuk printer USB kelas printer (`bInterfaceClass=7`). `directUsb.js` memanggil `/usr/libexec/cups/backend/usb`, dan `osSpooler.js` otomatis mendaftarkan raw queue `SONARAY_SL_3240RZ` via `lpadmin` memakai path absolut (`/usr/sbin/lpinfo`, `/usr/sbin/lpadmin`, `/usr/bin/lpstat`, `/usr/bin/lp`).
6. **Windows PowerShell 5.1 & Relative Paths:**
   - `config.json` harus ditulis **UTF-8 tanpa BOM** (dan `src/config.js` ikut membuang BOM sebagai pengaman).
   - `DSTP2xWebPrtServer.exe` membaca `ServerCfg.ini` dan file `.img` memakai *relative path*, sehingga wrapper `start-sonaray.cmd` dan `restart-sonaray.cmd` selalu menjalankan `cd /d` sebelum start.

---

## Development & Pengujian

```bash
# Jalankan agent lokal
npm start

# Jalankan seluruh automated test (Node built-in test runner)
npm test

# Cek deteksi printer & status semua backend
npm run doctor

# Uji cetak 1 label test
npm run test-print
```

### Variabel Environment Opsional

| Variable | Fungsi | Default |
| --- | --- | --- |
| `SONARAY_DATA_DIR` | Lokasi folder data (`config.json`, `logs/`, `queue/`) | OS AppData / Application Support / XDG |
| `SONARAY_CONFIG_PATH` | Override path `config.json` | `<dataDir>/config.json` |
| `SONARAY_HOST` | Bind address | `127.0.0.1` |
| `SONARAY_HTTP_PORT` | Port HTTP utama | `9001` |
| `SONARAY_WS_PORT` | Port WebSocket utama | `9002` |
| `SONARAY_PRINTER_IP` | IP printer untuk fallback `raw-tcp` | `""` |
| `SONARAY_PRINTER_PORT` | Port TCP Raw | `9100` |
| `SONARAY_QUIET` | Set `1` untuk menonaktifkan stdout log | `""` |

---

## Referensi API

### 1. Kompatibel `DSTP2xWebPrtServer` (HTTP `POST /` & WebSocket `ws://127.0.0.1:9002/`)
Format envelope JSON:
```json
{ "version": "1.0", "seqNo": "1", "funcName": "web_DSTP2x_GetPrtStatus", "inParams": { "devHdl": "1" } }
```
Handler native utama yang tersedia saat `vendor-proxy` tidak aktif:
- **Perangkat & Status:** `GetLibVersion`, `SetLibLang`, `ApiRtnCodeToMsg`, `EnumDev`, `ConnEnumeratedDev`, `ConnNetworkDev`, `ConnSerialDev`, `DisconnDev`, `GetPrtName`, `GetPrtSN`, `GetPrtFWVer`, `GetPrtStatus`, `TransRecvData`
- **PDF & RFID:** `LoadPdf` (`0`=path, `1`=URL, `2`=base64/data URI), `SetPdfPrnMode`, `SetPdfPrnSyncType`, `SetPdfPrnTimeout`, `SetPdfPrnSize`, `SetPdfPrnRotate`, `SetPdfHalftoneAlgo`, `SetPdfRFIDData`, `PrintPdf`, `DeletePdf`
- **Label Canvas:** `CreateLabelContext`, `Lbl_DrawText`, `Lbl_DrawBarCode`, `Lbl_DrawLine`, `LcRfid_SetData`, `PrintLc`, `DeleteLabelContext`, `PrintSelfCheckPage`, `LocateLabel`
- **Konfigurasi/Kontrol:** `SetPrnEmulation`, `SetImgDpi`, `SetPrnOffset`, `SetRTStatus`, `SetCommTimeout`, `RFID_Get/SetReadPower`, `RFID_Get/SetWritePower`, `RFID_Get/SetProto`, `RFID_ReadData`

### 2. REST API Modern
- `GET /` — Dashboard lokal status backend, ukuran label, dan tombol *Test Print / Probe / Flush Queue*
- `GET /health` — Health check ringan (dipakai juga oleh *single-instance guard*)
- `GET /api/status` — Snapshot lengkap backend, konfigurasi label, & 40 log terakhir
- `POST /api/print/zpl` — Kirim `{ zpl }` atau `{ label, elements, rfid, copies }`
- `POST /api/print/test` — Cetak label uji coba
- `POST /api/config` — Simpan patch konfigurasi ke `config.json`
- `GET /api/queue` & `POST /api/queue/flush` — Lihat / kirim ulang job offline
- `POST /api/backends/probe` — Paksa cek ulang semua backend (`{ "reset": true }` untuk reset circuit breaker)

---

## Build Installer Lintas OS

```bash
# macOS (.dmg berisi .pkg, Uninstall .app, Dashboard shortcut, & /Applications launcher)
npm run build:mac

# Linux (.deb untuk Debian/Ubuntu & .run universal untuk semua distro)
npm run build:linux

# Windows 10/11 (.exe NSIS — dapat di-build dari macOS/Linux jika makensis terpasang)
# Catatan: membutuhkan folder driver vendor berada satu level di atas SonarRayUnifiedAgent/
npm run build:win
```

Alternatif di Windows dengan **Inno Setup 6**: jalankan `install\windows\build-exe.bat`.

---

## Keamanan & Panduan Berbagi ke GitHub

- **Aman di-commit ke Git:** seluruh isi folder `SonarRayUnifiedAgent/` (`.gitignore` sudah mengecualikan `dist/`, `runtime/`, binary vendor, sertifikat/private key, log, dan queue).
- **Jangan pernah di-commit ke Git:**
  - Folder vendor asli (`Micro Servel Local Print/`, `SONARAY_4英寸合集驱动_*/`, `打印机智能助手1.0.13.exe`) — selain berukuran besar, folder vendor memuat **private key self-signed (`crt/server.key`) yang sudah expired Sep 2025**.
  - Folder `dist/` — unggah hasil build ke **GitHub Releases**, bukan ke git history.
- **Catatan Distribusi Hasil Build (`dist/`):**
  - `.dmg`, `.deb`, `.run`: **100% hanya berisi kode sumber proyek ini** — aman dibagikan secara internal maupun publik.
  - `SonarRayAllInOne-Setup-1.0.0.exe`: **membundel driver & binary vendor pihak ketiga** (`SONARAY_4英寸合集驱动`, `Micro Servel Local Print`, dan opsional `打印机智能助手1.0.13.exe`) — aman untuk **distribusi internal tim**, tetapi periksa izin redistribusi vendor sebelum dipublikasikan ke repo publik.
- **Keterbatasan Keamanan Default:** server mendengarkan di loopback `127.0.0.1` dengan CORS terbuka (`*`) agar dapat dipakai aplikasi web lokal mana pun tanpa token. Jika dipakai di lingkungan sensitif, batasi header `Access-Control-Allow-Origin` di `src/server.js` ke daftar domain yang diizinkan.

---

## Troubleshooting Cepat

| OS | Cek Log / Restart Manual |
| --- | --- |
| **Windows 10/11** | Klik shortcut Desktop **`Restart SONARAY Print Server`**, atau cek `%LOCALAPPDATA%\SonarRayUnifiedAgent\logs\install.log` & `Get-NetTCPConnection -LocalPort 9001 -State Listen`. |
| **macOS** | Buka **`/Applications/SONARAY Print Server.app`** (Buka Dashboard / Restart Server), atau cek `/Users/Shared/SonarRayUnifiedAgent/launchd.err.log`. Pastikan **System Settings → General → Login Items & Extensions → Allow in the Background** aktif. |
| **Linux** | `systemctl --user restart sonaray-unified-agent.service` & `systemctl --user status sonaray-unified-agent.service`. Pastikan paket `poppler-utils` terpasang untuk cetak PDF. |

## Lisensi

Kode sumber `SonarRayUnifiedAgent` menggunakan lisensi **MIT**. Driver, utilitas, dan SDK milik vendor (`SONARAY` / `Dascom`) tetap tunduk pada lisensi masing-masing vendor.
