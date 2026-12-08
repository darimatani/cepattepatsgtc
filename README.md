# Cerdas Cermat Online — Papan Skor 9 Kelompok + Bel Rebutan HP

Aplikasi terpadu **tanpa dependensi npm** (cukup Node.js bawaan). Bisa dipakai untuk **simulasi di 1 layar**, **lomba offline lewat Wi-Fi lokal/Hotspot**, maupun **di-online-kan gratis ke internet**!

## 1. Cara Menjalankan di Komputer Lokal
Buka terminal di folder ini lalu ketik:
```bash
node server.js
```
Lalu buka di browser:
- **Halaman Simulasi (Panitia + 2 HP sekaligus):** `http://localhost:3000/simulasi`
- **Layar Panitia / Proyektor:** `http://localhost:3000/host`
- **Layar HP Peserta:** `http://localhost:3000/peserta` (atau klik tombol **📱 QR Peserta** di Layar Panitia)

## 2. Cara Membuatnya Online (Akses dari HP Pakai Kuota Masing-Masing)
### Opsi Paling Cepat (Pakai Laptop Sendiri + Link Publik Sementara)
Saat `node server.js` sedang berjalan, jalankan Cloudflare Quick Tunnel (gratis, tanpa daftar akun):
```bash
npx cloudflared tunnel --url http://localhost:3000
```
Salin link `https://....trycloudflare.com` yang muncul, buka `/host` di laptop, lalu klik **📱 QR Peserta** — QR Code otomatis mengarah ke link online tersebut!

### Opsi Hosting Permanen Gratis (Render.com / Railway)
1. Upload folder `cerdas-cermat-online` ini ke GitHub.
2. Buat **Web Service** baru di [render.com](https://render.com) atau [railway.app](https://railway.app).
3. Start Command: `node server.js` (tidak perlu build command karena 0 dependensi!).
4. Setelah deploy selesai, buka `https://nama-app-kamu.onrender.com/host` dan klik **📱 QR Peserta**.
