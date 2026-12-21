(() => {
  "use strict";
  if (window.__NAFA_IMPERIAL_LUXURY_BOT__) return;
  window.__NAFA_IMPERIAL_LUXURY_BOT__ = true;

  const DEFAULTS = {
    gameRefreshMs: 0,
    standbyDelayMs: 1500,
    retryDelayMs: 15000,
    perUnitDelayMs: 60000,
    diffRouteDelayMs: 2000,
    checkIntervalMs: 8000,
    menuName: "Armada Bus",
    autoOpenMenu: true,
    autoServis80: true,
    autoServisBodi10: true,
    batasServisUmum: 90,
    batasAvgBodi: 50,
    kuotaBerangkatSebelumServis: 16,
    jumlahUnitServisPerJatah: 2,
    cekBodiTiapNBerangkat: 4,
    cekUmumTiapNBerangkat: 3,
    berangkatPerScan: 4,
    autoJatah: true,
    autoBatasRute: true,
    statTurunRute: {},
    statTurunRuteBackup: {},
    versiCfg: 0
  };
  const JEDA_SETELAH_KLIK_DETAIL_MS = 1600;
  const JEDA_SETELAH_TUTUP_DETAIL_MS = 850;
  const TTL_PRIORITAS_JALAN_MS = 2 * 60 * 1000;
  const TTL_CACHE_BODI_AMAN_MS = 6 * 60 * 60 * 1000; // batas pengaman saja; yang utama: cek tiap N berangkat
  const TTL_CACHE_RUTE_LENGKAP_MS = 5 * 60 * 1000;

  let cfg = { ...DEFAULTS };
  let cfgSudahDimuat = false;
  let busy = false;
  let servisBusy = false;
  let refreshBusy = false;
  let insidenBusy = false;
  let insidenStartedAt = 0;
  let sedangProsesScanUlangDanBodi = false;
  let menuOpened = false;
  let pausedForLogin = false;
  let groupsInitialized = false;
  let diminimize = false;
  let nyangkutCount = 0;
  const batasSiklusNyangkut = 3;

  let discoveredGroups = new Map();
  let selectedGroups = new Set();
  let busStates = new Map();
  let lastRouteByUnit = new Map();
  let lastDispatchByRoute = new Map();
  let lastDispatchedRouteKey = "";
  let lastDispatchAt = 0;
  let jumlahBerangkatSejakServis = 0;
  // Catatan waktu keberangkatan, untuk mengukur laju berangkat bot (unit per menit).
  const waktuBerangkatLog = [];
  const waktuMulaiBot = Date.now();
  function lajuBerangkatPerMenit() {
    const now = Date.now();
    while (waktuBerangkatLog.length && now - waktuBerangkatLog[0] > 10 * 60000) waktuBerangkatLog.shift();
    const menit = Math.max(1, Math.min(10, (now - waktuMulaiBot) / 60000));
    return waktuBerangkatLog.length / menit;
  }
  // Jatah otomatis: nilai yang sedang dipakai + rata-rata halus antrean agar tidak naik-turun.
  // Belajar penurunan kondisi per rute (disimpan di storage supaya tidak hilang saat reload).
  let catatBerangkatUnit = new Map();
  let simpanStatTimer = null;
  let statVersi = 0;
  const memoTurun = new Map();
  let memoTurunVersi = -1;
  let jatahAuto = { jalan: null, servis: null, antreanEma: null, siapEma: null, kandidat: "", kandidatSejak: 0, terakhirGanti: 0 };
  let jumlahPpUnit = new Map();

  function ambilJumlahPp(name) {
    return jumlahPpUnit.get(norm(name)) || 0;
  }

  function hitungInfoSesiArmada() {
    const aktifNames = selectedBusNames();
    if (!aktifNames.length) {
      return { sesi: 1, selesaiCount: 0, totalCount: 0 };
    }
    const counts = aktifNames.map((n) => ambilJumlahPp(n));
    const minPp = Math.min(...counts);
    const sesi = minPp + 1;
    const selesaiDiSesiIni = counts.filter((c) => c >= sesi).length;
    return {
      sesi,
      selesaiCount: selesaiDiSesiIni,
      totalCount: aktifNames.length
    };
  }
  function getKuotaBerangkatSebelumServis() {
    if (cfg.autoJatah && jatahAuto.jalan) return jatahAuto.jalan;
    const v = Number(cfg.kuotaBerangkatSebelumServis);
    return Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULTS.kuotaBerangkatSebelumServis;
  }
  // ---- Batas servis per rute otomatis ----
  // Bot mencatat berapa persen kondisi unit turun tiap sekali PP di tiap rute. Rute yang turunnya
  // kecil boleh dilepas lebih longgar; rute yang turunnya paling besar tetap memakai batas dasar.
  // Dengan begitu kondisi terendah di jalan kurang lebih sama untuk semua rute.
  function ruteKeyUnit(name) {
    const u = norm(name);
    const raw = mapRuteLengkapUnit.get(u)?.rute || lastRouteByUnit.get(u) || "";
    return normalisasiKunciRute(raw);
  }

  // Simpan hanya kalau memang ada perubahan di memori, dan selalu tulis salinan cadangan.
  // Dengan begitu halaman yang baru dimuat (memori masih kosong) tidak bisa menimpa data lama.
  // Lapisan cadangan ke-2: localStorage milik situs game. Tidak ikut hilang kalau ekstensi
  // dihapus/dipasang ulang atau dimuat dari folder lain (ID ekstensi berubah).
  const LS_KEY_STAT = "nafaStatTurunRuteCadangan";
  function bacaCadanganLokal() {
    try {
      const o = JSON.parse(window.localStorage.getItem(LS_KEY_STAT) || "null");
      return o && typeof o === "object" && !Array.isArray(o) ? o : null;
    } catch (_) {
      return null;
    }
  }
  function tulisCadanganLokal(stat) {
    try {
      if (stat) window.localStorage.setItem(LS_KEY_STAT, JSON.stringify(stat));
    } catch (_) {}
  }

  let statPerluSimpan = false;
  function simpanStatTurunSekarang() {
    if (!statPerluSimpan) return;
    statPerluSimpan = false;
    tulisCadanganLokal(cfg.statTurunRute);
    saveConfigPartial({ statTurunRute: cfg.statTurunRute, statTurunRuteBackup: cfg.statTurunRute });
  }

  function jadwalSimpanStatTurun() {
    statPerluSimpan = true;
    if (simpanStatTimer) return;
    simpanStatTimer = setTimeout(() => {
      simpanStatTimer = null;
      simpanStatTurunSekarang();
    }, 30000);
  }

  function catatTurunKondisi(name, t) {
    const u = norm(name);
    const rec = catatBerangkatUnit.get(u);
    if (!rec) return;
    if (t.statusText === "berjalan") {
      rec.terlihatJalan = true;
      return;
    }
    if (t.statusText !== "standby") return;
    // Hitung kalau unit terlihat berjalan lalu standby, atau (jika baris "berjalan" tidak
    // pernah terbaca) kalau sudah lewat 8 menit sejak berangkat dan kondisinya memang turun.
    const lamaMs = Date.now() - (rec.at || 0);
    if (!rec.terlihatJalan) {
      if (lamaMs < 8 * 60 * 1000) return;
      if (typeof rec.persen === "number" && typeof t.persen === "number" && rec.persen === t.persen) return;
    }
    catatBerangkatUnit.delete(u);
    if (typeof rec.persen !== "number" || typeof t.persen !== "number" || !rec.rute) return;
    const turun = rec.persen - t.persen;
    if (turun < 0 || turun > 40) return;
    log("catat turun", name, rec.rute, rec.persen, "->", t.persen);
    const stat = cfg.statTurunRute || {};
    const arr = (stat[rec.rute] || []).concat(turun).slice(-40);
    cfg.statTurunRute = { ...stat, [rec.rute]: arr };
    statVersi++;
    jadwalSimpanStatTurun();
  }

  function turunRute(rute) {
    if (memoTurunVersi !== statVersi) {
      memoTurun.clear();
      memoTurunVersi = statVersi;
    }
    if (memoTurun.has(rute)) return memoTurun.get(rute);
    const arr = cfg.statTurunRute?.[rute];
    let hasil = null;
    if (arr && arr.length >= 8) {
      const sorted = [...arr].sort((a, b) => a - b);
      hasil = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.8))];
    }
    memoTurun.set(rute, hasil);
    return hasil;
  }

  function turunMaksRute() {
    if (memoTurunVersi !== statVersi) {
      memoTurun.clear();
      memoTurunVersi = statVersi;
    }
    if (memoTurun.has("__maks__")) return memoTurun.get("__maks__");
    let m = 0;
    for (const r of Object.keys(cfg.statTurunRute || {})) {
      const d = turunRute(r);
      if (d !== null && d > m) m = d;
    }
    memoTurun.set("__maks__", m);
    return m;
  }

  function getBatasServisRute(rute) {
    const manual = getBatasServisUmum();
    if (!cfg.autoBatasRute || !rute) return manual;
    const d = turunRute(rute);
    if (d === null) return manual; // data belum cukup (min. 8 PP): pakai batas dasar
    const relaks = Math.max(0, turunMaksRute() - d - 1);
    return Math.max(60, manual - 8, manual - relaks);
  }

  function getBatasServisUnit(name) {
    return getBatasServisRute(ruteKeyUnit(name));
  }

  function ringkasBatasRute() {
    const stat = cfg.statTurunRute || {};
    const manual = getBatasServisUmum();
    const baris = [];
    let siap = 0;
    let kumpul = 0;
    let minBatas = manual;
    for (const r of Object.keys(stat)) {
      const d = turunRute(r);
      const n = stat[r].length;
      if (d === null) {
        kumpul++;
        baris.push({ r, d: null, b: manual, n });
        continue;
      }
      const b = getBatasServisRute(r);
      siap++;
      if (b < minBatas) minBatas = b;
      baris.push({ r, d, b, n });
    }
    baris.sort((x, y) => x.b - y.b || x.r.localeCompare(y.r));
    const head = cfg.autoBatasRute
      ? `Belajar: ${siap} rute siap • ${kumpul} mengumpulkan data • batas terendah ${minBatas}`
      : `Mati: semua rute pakai batas ${manual}`;
    const detail = baris.length
      ? baris
          .map((x) =>
            x.d === null
              ? `${x.r.toUpperCase()}: mengumpulkan ${x.n}/8`
              : `${x.r.toUpperCase()}: turun ±${x.d}% → batas ${x.b} (${x.n}x)`
          )
          .join("\n")
      : "Belum ada data penurunan. Bot mencatat tiap unit yang pulang.";
    return { head, detail, baris };
  }

  // Hapus data penurunan HANYA untuk satu rute (dari memori dan storage).
  function hapusDataRute(rute) {
    if (!rute || !cfg.statTurunRute || !(rute in cfg.statTurunRute)) return;
    const stat = { ...cfg.statTurunRute };
    delete stat[rute];
    cfg.statTurunRute = stat;
    statVersi++;
    // Buang PP yang sedang berjalan di rute ini supaya tidak langsung mencatat sampel lama lagi.
    for (const [u, rec] of [...catatBerangkatUnit.entries()]) {
      if (rec && rec.rute === rute) catatBerangkatUnit.delete(u);
    }
    statPerluSimpan = true;
    simpanStatTurunSekarang();
    resetKeputusanServis();
    message(`Data rute ${rute.toUpperCase()} dihapus`);
    render(true);
  }

  function renderDaftarTurunRute(el, info) {
    if (!el) return;
    if (el.dataset.snap === info.detail) return;
    el.dataset.snap = info.detail;
    el.textContent = "";
    if (!info.baris.length) {
      el.textContent = info.detail;
      return;
    }
    for (const x of info.baris) {
      const row = document.createElement("div");
      row.className = "rrow";
      const teks = document.createElement("span");
      teks.textContent =
        x.d === null
          ? `${x.r.toUpperCase()}: mengumpulkan ${x.n}/8`
          : `${x.r.toUpperCase()}: turun ±${x.d}% → batas ${x.b} (${x.n}x)`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rdel";
      btn.textContent = "×";
      btn.title = `Hapus data rute ${x.r.toUpperCase()}`;
      btn.addEventListener("click", () => {
        if (window.confirm(`Hapus data penurunan rute ${x.r.toUpperCase()}? Rute lain tidak terpengaruh.`)) {
          hapusDataRute(x.r);
        }
      });
      row.append(teks, btn);
      el.appendChild(row);
    }
  }

  // ---- Jatah jalan : servis otomatis ----
  // Antrean servis = unit yang ditahan menunggu servis/scan. Siap = unit yang bisa langsung berangkat.
  function hitungRingkasanAntrean() {
    let siap = 0;
    let antreanServis = 0;
    for (const u of lastUnitStatusList) {
      if (u.kategori === "SIAP") siap++;
      else if (u.kategori === "KETAHAN" && /^(KETAHAN|PENDING SCAN|DITAHAN)/.test(u.badge || "")) antreanServis++;
    }
    return { siap, antreanServis };
  }

  function pilihJatahDariAntrean(antrean, siap, total) {
    const rA = antrean / total;
    const rS = siap / total;
    const k = rA <= 0.12 ? 0 : rA <= 0.23 ? 1 : rA <= 0.385 ? 2 : 3;
    const sIdx = rS < 0.15 ? 0 : rS <= 0.385 ? 1 : 2;
    const tabel = [
      [[16, 2], [16, 2], [20, 2]],
      [[12, 3], [12, 3], [16, 3]],
      [[8, 4], [8, 4], [12, 4]],
      [[6, 5], [6, 5], [8, 5]]
    ];
    const [jalan, servis] = tabel[k][sIdx];
    return { jalan, servis };
  }

  function resetJatahOtomatis() {
    jatahAuto = { jalan: null, servis: null, antreanEma: null, siapEma: null, kandidat: "", kandidatSejak: 0, terakhirGanti: 0 };
  }

  function perbaruiJatahOtomatis() {
    if (!cfg.autoJatah) return;
    const total = Math.max(1, selectedBusNames().length);
    const { siap, antreanServis } = hitungRingkasanAntrean();
    const a = 0.15;
    jatahAuto.siapEma = jatahAuto.siapEma === null ? siap : jatahAuto.siapEma * (1 - a) + siap * a;
    jatahAuto.antreanEma = jatahAuto.antreanEma === null ? antreanServis : jatahAuto.antreanEma * (1 - a) + antreanServis * a;

    // Awal: pakai angka manual dulu sampai ada pembacaan yang stabil.
    if (!jatahAuto.jalan) {
      jatahAuto.jalan = Math.max(1, Math.floor(Number(cfg.kuotaBerangkatSebelumServis)) || DEFAULTS.kuotaBerangkatSebelumServis);
      jatahAuto.servis = Math.max(1, Math.floor(Number(cfg.jumlahUnitServisPerJatah)) || DEFAULTS.jumlahUnitServisPerJatah);
      jatahAuto.terakhirGanti = Date.now();
    }

    const t = pilihJatahDariAntrean(jatahAuto.antreanEma, jatahAuto.siapEma, total);
    const key = `${t.jalan}:${t.servis}`;
    if (key === `${jatahAuto.jalan}:${jatahAuto.servis}`) {
      jatahAuto.kandidat = "";
      return;
    }
    const now = Date.now();
    if (jatahAuto.kandidat !== key) {
      jatahAuto.kandidat = key;
      jatahAuto.kandidatSejak = now;
      return;
    }
    // Ganti hanya kalau target sama bertahan 90 detik, dan minimal 90 detik sejak pergantian terakhir.
    if (now - jatahAuto.kandidatSejak >= 90000 && now - jatahAuto.terakhirGanti >= 90000) {
      jatahAuto.jalan = t.jalan;
      jatahAuto.servis = t.servis;
      jatahAuto.terakhirGanti = now;
      jatahAuto.kandidat = "";
      message(`Jatah otomatis ${t.jalan} : ${t.servis} (antrean servis ${Math.round(jatahAuto.antreanEma)}, siap ${Math.round(jatahAuto.siapEma)})`);
    }
  }

  function getCekBodiTiapN() {
    const v = Number(cfg.cekBodiTiapNBerangkat);
    return Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULTS.cekBodiTiapNBerangkat;
  }
  // N untuk servis umum: setelah unit di-scan (hasil baik) atau baru diservis umum,
  // detailnya tidak dibuka lagi selama kurang dari N PP. Terpisah dari N bodi.
  function getCekUmumTiapN() {
    const v = Number(cfg.cekUmumTiapNBerangkat);
    return Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULTS.cekUmumTiapNBerangkat;
  }
  function getJumlahUnitServisPerJatah() {
    if (cfg.autoJatah && jatahAuto.servis) return jatahAuto.servis;
    const v = Number(cfg.jumlahUnitServisPerJatah);
    return Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULTS.jumlahUnitServisPerJatah;
  }
function getBatasServisUmum() {
  const v = Number(cfg.batasServisUmum);
  return Number.isFinite(v)
    ? Math.max(0, Math.min(100, v))
    : DEFAULTS.batasServisUmum;
}

function getBatasAvgBodi() {
  const v = Number(cfg.batasAvgBodi);
  return Number.isFinite(v)
    ? Math.max(0, Math.min(100, v))
    : DEFAULTS.batasAvgBodi;
}
  let prioritasJalanUnit = new Map();
  let mapRuteLengkapUnit = new Map();
  let mapProsesServisUnit = {};
  let mapProsesServisBodiUnit = {};
  let mapHasilScanBodiUnit = {};
  let mapServisLanjutanUnit = {};
  const mapGagalTombolUmum = new Map();
  let mapTahanJalanSetelahServis = {};
// Menyimpan unit yang scan-nya belum berhasil.
const mapPendingScanUnit = new Map();
const JEDA_ULANG_SCAN_PENDING_MS = 15000;
  let mapSudahDicekTanpaServis = {};
  // Kondisi (%) terakhir yang terbaca per unit, dipakai untuk lantai pengaman lewati-cek.
  const mapPersenTerakhir = new Map();
  const LANTAI_LEWATI_CEK_POIN = 10; // lewati cek hanya selama kondisi > batas servis - 10
  // Sejak kapan unit ditahan menunggu giliran servis (untuk mencegah unit lama kelaparan antre).
  const mapTahanSejak = new Map();
  const TAHAN_BONUS_MENIT_PER_POIN = 4; // tiap 4 menit menunggu = dianggap 1 poin lebih rendah
  const TAHAN_BONUS_MAKS = 10;          // bonus maksimal 10 poin, unit kritis tetap didahulukan
  function bonusTahan(name) {
    const sejak = mapTahanSejak.get(norm(name));
    if (!sejak) return 0;
    return Math.min(TAHAN_BONUS_MAKS, (Date.now() - sejak) / 60000 / TAHAN_BONUS_MENIT_PER_POIN);
  }
  const cooldownServisUnitMs = 2 * 60 * 1000;
  const cooldownTidakAdaServisMs = 2 * 60 * 1000;
  const cooldownServisBodiMs = 60 * 1000;
  const cooldownJalanSetelahServisMs = 10 * 1000;
  const cooldownCekUlangTanpaServisMs = 3 * 60 * 60 * 1000;
  const ttlServisLanjutanMs = 2 * 60 * 1000;
  const verifikasiServisMs = 15 * 1000;

  let nextRefresh = Date.now() + DEFAULTS.gameRefreshMs;
  let timers = [];
  let pendingFastScanTimer = null;
  let lastMessage = "Memulai";
  let lastError = "";
  let lastRouteSummary = "Rute sama: memantau...";
  let lastRenderSnapshot = "";
  let visibleCache = null;
  let poolCache = null;
  let poolCacheTs = 0;
  let lastUnitStatusList = [];
  let monitorTerbuka = false;

  const norm = (s) =>
    (s || "")
      .replace(/[–—−‐‑‒-]/g, "-")
      .replace(/[()+%±]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const log = (...x) => console.log("[NAFA IMPERIAL LUXURY]", ...x);

  function renderMonitorUnit() {
    let modal = document.getElementById("nil-unit-monitor");
    if (!monitorTerbuka) {
      if (modal) modal.style.display = "none";
      return;
    }

    if (!modal) {
      modal = document.createElement("div");
      modal.id = "nil-unit-monitor";
      modal.style.cssText = `
        position:fixed; left:12px; bottom:14px; z-index:2147483647;
        width:min(380px, calc(100vw - 24px)); max-height:72vh; overflow:auto;
        background:linear-gradient(165deg,#0d241a 0%,#07140f 100%);
        color:#ecfdf3; border:1px solid rgba(74,222,128,.35);
        border-radius:14px; padding:11px 12px;
        box-shadow:0 12px 28px rgba(0,0,0,.6);
        font:11px/1.38 "Segoe UI",Arial,sans-serif; font-variant-numeric:tabular-nums;
      `;
      (document.body || document.documentElement).appendChild(modal);
    }

    modal.style.display = "block";

    const siap = lastUnitStatusList.filter((u) => u.kategori === "SIAP").length;
    const ketahan = lastUnitStatusList.filter((u) => u.kategori === "KETAHAN").length;
    const aktif = lastUnitStatusList.filter((u) => u.kategori === "AKTIF").length;

    // Unit terpilih yang belum pernah berangkat (0 PP) + alasan terakhir dari snapshot.
    const belumJalan = selectedBusNames()
      .filter((n) => ambilJumlahPp(n) === 0)
      .map((n) => {
        const s = lastUnitStatusList.find((u) => norm(u.name) === norm(n));
        return `${n}: ${s ? s.badge.replace(/ • \d+ PP$/, "") : "TIDAK ADA DI SCAN"}`;
      });
    const belumJalanHtml = belumJalan.length
      ? `<div style="margin-bottom:8px;padding:5px 7px;border-radius:8px;background:rgba(248,113,113,.1);color:#fca5a5;font-size:10px;overflow-wrap:anywhere"><b>Belum pernah jalan (${belumJalan.length}):</b> ${belumJalan.slice(0, 40).join(" • ")}${belumJalan.length > 40 ? " • ..." : ""}</div>`
      : "";

    // Rincian jumlah unit per status (badge), supaya kelihatan kenapa banyak unit standby.
    const hitungBadge = {};
    for (const u of lastUnitStatusList) {
      const label = String(u.badge || "?").split(" • ")[0].trim() || "?";
      hitungBadge[label] = (hitungBadge[label] || 0) + 1;
    }
    const rincianHtml = Object.entries(hitungBadge)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `<span style="display:inline-block;margin:0 8px 2px 0"><b>${k}</b> ${v}</span>`)
      .join("");
    const rincianBlok = `<div style="margin-bottom:8px;padding:5px 7px;border-radius:8px;background:rgba(56,189,248,.1);color:#bae6fd;font-size:10px;overflow-wrap:anywhere"><b>Laju berangkat:</b> ${lajuBerangkatPerMenit().toFixed(1)} unit/menit (rata-rata 10 menit terakhir)<br>${rincianHtml ? `<b>Rincian status (${lastUnitStatusList.length} unit):</b><br>${rincianHtml}` : ""}</div>`;

    const rowsHtml = lastUnitStatusList.length
      ? lastUnitStatusList
          .map((u, idx) => {
            let badgeBg = "rgba(250,204,21,.16)";
            let badgeColor = "#fde047";
            if (u.kategori === "SIAP") {
              badgeBg = "rgba(74,222,128,.18)";
              badgeColor = "#86efac";
            } else if (u.kategori === "AKTIF") {
              badgeBg = "rgba(56,189,248,.16)";
              badgeColor = "#7dd3fc";
            }

            return `
              <div style="padding:6px 7px;margin-bottom:5px;border-radius:8px;background:rgba(255,255,255,.035);border:1px solid rgba(134,239,172,.1)">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                  <strong style="color:#ecfdf3;font-size:11px">${idx + 1}. ${u.name}</strong>
                  <span style="background:${badgeBg};color:${badgeColor};padding:1px 6px;border-radius:999px;font-size:9.5px;font-weight:700">${u.badge}</span>
                </div>
                <div style="color:#a7f3d0;font-size:10px;margin-top:2px">${u.alasan}</div>
              </div>
            `;
          })
          .join("")
      : `<div style="color:#9ec2ad;padding:8px 0">Belum ada data unit terbaca...</div>`;

    modal.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;padding-bottom:7px;border-bottom:1px solid rgba(134,239,172,.16)">
        <strong style="font-size:12px;color:#86efac">Monitor Semua Unit (${lastUnitStatusList.length})</strong>
        <button id="nil-close-monitor" type="button" style="background:rgba(255,255,255,.08);color:#dcfce7;border:1px solid rgba(134,239,172,.28);border-radius:6px;padding:2px 8px;cursor:pointer;font-size:10.5px">Tutup</button>
      </div>
      <div style="display:flex;gap:6px;margin-bottom:8px;font-size:10px;font-weight:700">
        <span style="flex:1;text-align:center;padding:4px;border-radius:7px;background:rgba(74,222,128,.14);color:#86efac">SIAP: ${siap}</span>
        <span style="flex:1;text-align:center;padding:4px;border-radius:7px;background:rgba(250,204,21,.14);color:#fde047">KETAHAN: ${ketahan}</span>
        <span style="flex:1;text-align:center;padding:4px;border-radius:7px;background:rgba(56,189,248,.14);color:#7dd3fc">JALAN/SERVIS: ${aktif}</span>
        <span style="flex:1;text-align:center;padding:4px;border-radius:7px;background:rgba(167,243,208,.12);color:#a7f3d0">SESI ${hitungInfoSesiArmada().sesi}: ${hitungInfoSesiArmada().selesaiCount}/${hitungInfoSesiArmada().totalCount}</span>
      </div>
      ${rincianBlok}
      ${belumJalanHtml}
      <div>${rowsHtml}</div>
    `;

    document.getElementById("nil-close-monitor")?.addEventListener("click", () => {
      monitorTerbuka = false;
      renderMonitorUnit();
    });
  }

  function simpanCacheScanBodi(name, cekAngka) {
    if (!name || !cekAngka) return;
    const key = norm(name);
    mapHasilScanBodiUnit[key] = {
      persenBodi: cekAngka.persenBodi,
      persenInterior: cekAngka.persenInterior,
      avgBodi: cekAngka.avgBodi,
      layakServisBodi: Boolean(cekAngka.layakServisBodi),
      semuaAngkaCukupAman: Boolean(cekAngka.semuaAngkaCukupAman),
      ppSaatScan: ambilJumlahPp(name),
      updatedAt: Date.now()
    };
  }

  // Setelah servis bodi selesai, bodi dianggap 100%: lewati cek bodi sampai N berangkat berikutnya.
  function simpanCacheBodiSetelahServis(name) {
    simpanCacheScanBodi(name, {
      persenBodi: 100,
      persenInterior: 100,
      avgBodi: 100,
      layakServisBodi: false,
      semuaAngkaCukupAman: true
    });
  }

  function ambilCacheScanBodi(name) {
    if (!name) return null;
    const key = norm(name);
    const entry = mapHasilScanBodiUnit[key];
    if (!entry) return null;
    if (Date.now() - entry.updatedAt > TTL_CACHE_BODI_AMAN_MS) {
      delete mapHasilScanBodiUnit[key];
      return null;
    }
    return entry;
  }

  function hapusCacheScanBodi(name) {
    if (!name) return;
    delete mapHasilScanBodiUnit[norm(name)];
  }

  function bersihkanFastScanTimer() {
    if (pendingFastScanTimer) {
      clearTimeout(pendingFastScanTimer);
      pendingFastScanTimer = null;
    }
  }

  function jadwalScanCepat(delayMs = 700) {
    bersihkanFastScanTimer();
    pendingFastScanTimer = setTimeout(() => {
      pendingFastScanTimer = null;
      scan();
    }, Math.max(350, delayMs));
  }

  function bersihkanPrioritasKadaluarsa() {
    const now = Date.now();
    for (const [k, exp] of prioritasJalanUnit.entries()) {
      if (!exp || now >= exp) {
        prioritasJalanUnit.delete(k);
      }
    }
  }

  function punyaPrioritasJalan(name) {
    if (!name) return false;
    bersihkanPrioritasKadaluarsa();
    const key = norm(name);
    const exp = prioritasJalanUnit.get(key) || 0;
    return exp > Date.now();
  }

  function hapusPrioritasJalan(name) {
    if (!name) return;
    prioritasJalanUnit.delete(norm(name));
  }

  function tandaiSiapJalanLangsung(name) {
    if (!name) return;
    const sekarang = Date.now();
    const stateLama = busStates.get(name);
    busStates.set(name, {
      phase: "standby",
      due: sekarang,
      standbySince: stateLama?.standbySince || sekarang
    });
    jadwalScanCepat(700);
  }

  function tandaiSudahDicekTanpaServis(name) {
    if (!name) return;
    mapSudahDicekTanpaServis[norm(name)] = {
      exp: Date.now() + cooldownCekUlangTanpaServisMs,
      pp: ambilJumlahPp(name)
    };
  }

  function bodiPerluDicek(name) {
    if (!cfg.autoServisBodi10) return false;
    const c = ambilCacheScanBodi(name);
    const aman = Boolean(
      c &&
      c.avgBodi !== null &&
      c.avgBodi > getBatasAvgBodi() &&
      ambilJumlahPp(name) - (c.ppSaatScan || 0) < getCekBodiTiapN()
    );
    return !aman;
  }

  // Unit yang sudah di-scan dan dinyatakan "belum perlu servis" tidak ditahan / di-scan ulang
  // selama kurang dari N PP sejak scan atau servis umum itu (N = "Cek servis umum tiap N berangkat", terpisah dari bodi),
  // kecuali kondisinya sudah jatuh jauh di bawah batas servis (lantai pengaman).
  function sedangCooldownCekUlangTanpaServis(name) {
    if (!name) return false;
    const key = norm(name);
    const e = mapSudahDicekTanpaServis[key];
    if (!e) return false;
    const persen = mapPersenTerakhir.get(key);
    const lantai = Math.max(60, getBatasServisUnit(name) - LANTAI_LEWATI_CEK_POIN);
    const masihAman =
      Date.now() < e.exp &&
      ambilJumlahPp(name) - e.pp < getCekUmumTiapN() &&
      (typeof persen !== "number" || persen > lantai);
    if (masihAman) return true;
    delete mapSudahDicekTanpaServis[key];
    return false;
  }

  function bersihkanCekTanpaServis(name) {
    if (!name) return;
    delete mapSudahDicekTanpaServis[norm(name)];
  }

  function lepaskanLockJikaKadaluarsa() {
    if (insidenBusy && Date.now() - insidenStartedAt > 30000) {
      insidenBusy = false;
    }
  }

  function orderedSelectedGroups() {
    return [...selectedGroups].filter((g) => discoveredGroups.has(g));
  }

  function bukanSegmenTitikSinggah(segmen, unitName = "") {
    const clean = String(segmen || "").replace(/\s+/g, " ").trim();
    const low = norm(clean);
    if (!low || low.length < 3 || low.length > 36) return true;
    if (low === norm(unitName)) return true;
    if (/^\d+\s*%?$/.test(low) || /\bkm\/jam\b/i.test(low)) return true;
    if (/^(pilih rute|semua rute|rute|via|ke|dari|tujuan|asal|itb)$/i.test(low)) return true;
    if (/\b(standby|berjalan|servis|perawatan|bengkel|jalan|detail|bodi|kursi|interior|sopir|laba|menit|detik|jam|rp|idr|status|aksi|menu|nav|tab|filter|cari)\b/i.test(low)) {
      return true;
    }
    if (/^(HDD|HDDS|MHD|SHD|HC|ND|HD|DD|DDB|DDS|EV|MINI|AIR)\s*-?\s*0*\d+$/i.test(clean)) {
      return true;
    }
    return false;
  }

  function bukanTeksRuteValid(kandidat, unitName = "") {
    const low = norm(kandidat);
    if (!low || low.length < 5 || low.length > 500) return true;
    if (low === norm(unitName)) return true;
    if (/^\d+\s*%$/.test(low) || /\bkm\/jam\b/i.test(low)) return true;
    if (/^(pilih rute|semua rute|rute)$/i.test(low)) return true;
    if (/^(HDD|HDDS|MHD|SHD|HC|ND|HD|DD|DDB|DDS|EV|MINI|AIR)\s*-?\s*0*\d+$/i.test(String(kandidat || "").trim())) {
      return true;
    }
    return false;
  }

  function normalisasiKunciRute(ruteRaw) {
    if (!ruteRaw) return "";
    const tanpaEllipsis = String(ruteRaw)
      .replace(/\.{2,}|…/g, " ")
      .replace(/\([^)]*\)/g, " ");
    return norm(tanpaEllipsis);
  }

  function ambilTeksRuteBersihDariKontainer(container) {
    if (!container) return "";
    const bagian = [];
    const nodes = container.querySelectorAll("span,div,p,td,li,option,label,a");
    let count = 0;

    for (const el of nodes) {
      if (++count > 250) break;
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || !visible(el)) continue;
      if (el.closest("button,[role='button'],nav,aside,[role='navigation']")) continue;

      const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 140) continue;
      if (/^(standby|berjalan|servis|perawatan|bengkel|jalan|detail|bodi|kursi|interior)$/i.test(t)) continue;

      if (/(-+|–|—|->|→|>|\bke\b|\bvia\b)/i.test(t)) {
        bagian.push(t);
      }
    }

    return bagian.length ? bagian.join(" | ") : (container.innerText || "");
  }

  function tutupDropdownRuteTanpaMemilih(btnPanah) {
    try {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true })
      );
    } catch (_) {}
    if (btnPanah) {
      picuKlikElemen(btnPanah);
    }
  }

  function cariTombolPanahRuteDiBaris(row) {
    if (!row) return null;
    const candidates = [...row.querySelectorAll("button,[role='button'],a,div,span,svg")].filter((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || !visible(el)) return false;
      const lbl = norm(el.innerText || "");
      const aria = norm(el.getAttribute?.("aria-label") || "");
      const cls = norm(
        typeof el.className === "string"
          ? el.className
          : (typeof el.className?.baseVal === "string" ? el.className.baseVal : "")
      );
      const dataLucide = norm(el.getAttribute?.("data-lucide") || "");
      const svgLucide = norm(el.querySelector("svg")?.getAttribute("data-lucide") || "");

      if (/\b(jalan|detail|servis|perawatan)\b/.test(lbl)) return false;
      return (
        lbl === "⌄" ||
        lbl === "v" ||
        aria.includes("chevron") ||
        aria.includes("expand") ||
        aria.includes("dropdown") ||
        aria.includes("buka") ||
        cls.includes("chevron") ||
        cls.includes("caret") ||
        cls.includes("arrow-down") ||
        cls.includes("expand") ||
        dataLucide.includes("chevron") ||
        svgLucide.includes("chevron")
      );
    });

    if (!candidates.length) return null;
    return temukanTargetInteraktif(candidates[0]);
  }

  function ekstrakSemuaRuteDariKontainer(container, unitName = "") {
    if (!container) return "";
    const teksKandidat = [];

    const options = [...container.querySelectorAll("option,[role='option'],li,[data-value]")].filter(visible);
    for (const opt of options) {
      const t = (opt.innerText || opt.textContent || "").replace(/\s+/g, " ").trim();
      if (t && !bukanTeksRuteValid(t, unitName)) {
        teksKandidat.push(t);
      }
    }

    const barisTeks = ambilTeksRuteBersihDariKontainer(container)
      .replace(/\.{2,}|…/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (barisTeks) {
      const chainRegex =
        /\b([a-zA-Z0-9.()\-]{3,28}(?:\s+[a-zA-Z0-9.()\-]{3,28}){0,3})\s*(?:\s*(?:-+|–|—|->|→|>|\bke\b|\bvia\b)\s*[a-zA-Z0-9.()\-]{3,28}(?:\s+[a-zA-Z0-9.()\-]{3,28}){0,3})+/gi;
      let m;
      while ((m = chainRegex.exec(barisTeks)) !== null) {
        const parts = m[0]
          .split(/\s*(?:-+|–|—|->|→|>|\bke\b|\bvia\b)\s*/i)
          .map((p) => p.replace(/\.+$/g, "").trim())
          .filter((p) => !bukanSegmenTitikSinggah(p, unitName));
        if (parts.length >= 2) {
          teksKandidat.push(parts.join(" - "));
        }
      }
    }

    const unik = [...new Set(teksKandidat.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean))];
    unik.sort((a, b) => b.length - a.length);
    return (unik[0] || "").toUpperCase();
  }

  function ekstrakRuteSinkronDariBaris(rowInfo, unitName = "") {
    const row = rowInfo?.row;

    if (row) {
      const selects = [...row.querySelectorAll("select")];
      for (const sel of selects) {
        const selectedOption = sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
        const kandidat = String(selectedOption?.textContent || sel.value || "")
          .replace(/\s+/g, " ")
          .trim();

        if (!bukanTeksRuteValid(kandidat, unitName)) {
          return kandidat.toUpperCase();
        }
      }
    }

    const rawCombined = row
      ? ambilTeksRuteBersihDariKontainer(row)
      : (rowInfo?.rowText || "");

    const clean = rawCombined
      .replace(/\.{2,}|…/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (clean) {
      const chainRegex =
        /\b([a-zA-Z0-9.()\-]{2,32}(?:\s+[a-zA-Z0-9.()\-]{2,32}){0,3})\s*(?:\s*(?:-+|–|—|->|→|>|\bke\b|\bvia\b)\s*[a-zA-Z0-9.()\-]{2,32}(?:\s+[a-zA-Z0-9.()\-]{2,32}){0,3})+/gi;

      let terbaik = "";
      let m;

      while ((m = chainRegex.exec(clean)) !== null) {
        const parts = m[0]
          .split(/\s*(?:-+|–|—|->|→|>|\bke\b|\bvia\b)\s*/i)
          .map((p) => p.replace(/\.+$/g, "").trim())
          .filter((p) => !bukanSegmenTitikSinggah(p, unitName));

        if (parts.length >= 2) {
          const gabungan = parts.join(" - ").toUpperCase();
          if (!bukanTeksRuteValid(gabungan, unitName) && gabungan.length > terbaik.length) {
            terbaik = gabungan;
          }
        }
      }

      if (terbaik) return terbaik;
    }

    return "";
  }

  async function ekstrakRuteDariBaris(rowInfo, unitName = "", allowExpandDropdown = false) {
    const key = norm(unitName);
    const cached = key ? mapRuteLengkapUnit.get(key) : null;
    if (cached && Date.now() - cached.ts < TTL_CACHE_RUTE_LENGKAP_MS && cached.rute) {
      return cached.rute;
    }

    const row = rowInfo?.row;
    const ruteAwal = ekstrakRuteSinkronDariBaris(rowInfo, unitName);
    const adaEllipsis = /\.{2,}|…/.test(rowInfo?.rowText || "");
    const perluBukaPanah = allowExpandDropdown && row && (!ruteAwal || adaEllipsis);

    if (perluBukaPanah) {
      const btnPanah = cariTombolPanahRuteDiBaris(row);
      if (btnPanah) {
        picuKlikElemen(btnPanah);
        await sleep(320);
        visibleCache = null;

        const ruteSetelahBuka = ekstrakSemuaRuteDariKontainer(row, unitName);

        tutupDropdownRuteTanpaMemilih(btnPanah);
        await sleep(180);
        visibleCache = null;

        if (ruteSetelahBuka && ruteSetelahBuka.length >= ruteAwal.length) {
          if (key) mapRuteLengkapUnit.set(key, { rute: ruteSetelahBuka, ts: Date.now() });
          return ruteSetelahBuka;
        }
      }
    }

    if (key && ruteAwal) {
      mapRuteLengkapUnit.set(key, { rute: ruteAwal, ts: Date.now() });
    }
    return ruteAwal;
  }

  async function buildDispatchQueueByRoute(cachedCandidates = null, allowExpandDropdown = false) {
    bersihkanPrioritasKadaluarsa();
    const groups = orderedSelectedGroups();
    const targets = [];
    for (const group of groups) {
      targets.push(...(discoveredGroups.get(group) || []));
    }
    if (!targets.length) return [];

    const pool = cachedCandidates || ambilKandidatLabelUnit();
    const byRoute = new Map();
    const fallbackQueue = [];
    let adaPerubahanRute = false;
    let expandCount = 0;

    for (const name of targets) {
      const rowInfo = strictRow(name, pool);
      const canExpand = allowExpandDropdown && expandCount < 2;
      const ruteRaw = rowInfo ? await ekstrakRuteDariBaris(rowInfo, name, canExpand) : "";
      if (canExpand && !mapRuteLengkapUnit.has(norm(name))) {
        expandCount++;
      }
      const ruteKey = normalisasiKunciRute(ruteRaw);
      const unitKey = norm(name);
      const prevRoute = lastRouteByUnit.get(unitKey);

      if (prevRoute !== undefined && prevRoute !== ruteKey) {
        adaPerubahanRute = true;
      }
      if (ruteRaw) {
        lastRouteByUnit.set(unitKey, ruteRaw);
      }

      if (ruteKey) {
        if (!byRoute.has(ruteKey)) byRoute.set(ruteKey, []);
        byRoute.get(ruteKey).push(name);
      } else {
        fallbackQueue.push(name);
      }
    }

    if (adaPerubahanRute) {
      message("Perubahan rute unit terdeteksi -> antrean rute diperbarui");
    }

    const baseQueue = !byRoute.size
      ? fallbackQueue
      : (() => {
          const routeQueues = [...byRoute.values()];
          const q = [];
          let adaSisa = true;
          let idx = 0;
          while (adaSisa) {
            adaSisa = false;
            for (const list of routeQueues) {
              if (idx < list.length) {
                q.push(list[idx]);
                adaSisa = true;
              }
            }
            idx++;
          }
          return q.concat(fallbackQueue);
        })();

    if (!prioritasJalanUnit.size) return baseQueue;

    const prioritas = [];
    const sisanya = [];
    for (const unitName of baseQueue) {
      if (punyaPrioritasJalan(unitName)) {
        prioritas.push(unitName);
      } else {
        sisanya.push(unitName);
      }
    }
    return prioritas.concat(sisanya);
  }

  function tandaiServisLanjutan(name) {
    if (!name) return;
    mapServisLanjutanUnit[norm(name)] = Date.now() + ttlServisLanjutanMs;
  }

  function punyaHakServisLanjutan(name) {
    if (!name) return false;
    const key = norm(name);
    const exp = mapServisLanjutanUnit[key] || 0;
    if (Date.now() <= exp) return true;
    if (exp) delete mapServisLanjutanUnit[key];
    return false;
  }

  function bersihkanHakServisLanjutan(name) {
    if (!name) return;
    delete mapServisLanjutanUnit[norm(name)];
  }

  function tahanJalanSetelahServis(name, durasiMs = cooldownJalanSetelahServisMs) {
    if (!name) return;
    mapTahanJalanSetelahServis[norm(name)] = Date.now() + durasiMs;
  }
function tandaiPendingScan(
  name,
  alasan = "Scan belum siap",
  tahap = "awal"
) {
  if (!name) return;

  const key = norm(name);
  const lama = mapPendingScanUnit.get(key);

  mapPendingScanUnit.set(key, {
    name,
    alasan,
    tahap,
    nextRetryAt: Date.now() + JEDA_ULANG_SCAN_PENDING_MS,
    percobaan: (lama?.percobaan || 0) + 1
  });

  // Tahan tanpa batas sampai scan berhasil.
  mapTahanJalanSetelahServis[key] = Number.MAX_SAFE_INTEGER;
}

function pendingScan(name) {
  return name ? mapPendingScanUnit.get(norm(name)) || null : null;
}

function bersihkanPendingScan(name) {
  if (!name) return;

  const key = norm(name);
  mapPendingScanUnit.delete(key);
  delete mapTahanJalanSetelahServis[key];
}
  function sedangDitahanJalan(name) {
    if (!name) return false;
    const key = norm(name);
    const exp = mapTahanJalanSetelahServis[key] || 0;
    if (Date.now() < exp) return true;
    if (exp) delete mapTahanJalanSetelahServis[key];
    return false;
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (visibleCache && visibleCache.has(el)) return visibleCache.get(el);
    const rect = el.getBoundingClientRect();
    let res = false;
    if (rect.width > 0 || rect.height > 0) {
      const s = getComputedStyle(el);
      res = s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) !== 0;
    }
    if (visibleCache) visibleCache.set(el, res);
    return res;
  }

  function temukanTargetInteraktif(el) {
    if (!el) return null;
    const interactive = el.closest("button,[role='button'],a,[onclick],input[type='button'],input[type='submit']");
    if (interactive && visible(interactive) && !interactive.disabled && interactive.getAttribute("aria-disabled") !== "true") {
      const r = interactive.getBoundingClientRect();
      if (r.width >= 10 && r.height >= 8) return interactive;
    }

    let cur = el;
    for (let i = 0; i < 6 && cur; i++, cur = cur.parentElement) {
      const btnInside = cur.querySelector("button,[role='button'],input[type='button'],input[type='submit']");
      if (btnInside && visible(btnInside) && !btnInside.disabled && btnInside.getAttribute("aria-disabled") !== "true") {
        return btnInside;
      }
      const r = cur.getBoundingClientRect();
      let st = "";
      try {
        st = getComputedStyle(cur).cursor || "";
      } catch (_) {}
      if (
        (st === "pointer" || cur.hasAttribute("onclick") || cur.getAttribute("role") === "button" || cur.tagName === "BUTTON") &&
        r.width >= 16 &&
        r.height >= 12 &&
        r.height <= 420
      ) {
        return cur;
      }
    }

    return el;
  }

  function kirimEventKlikKeNode(node, clientX, clientY) {
    if (!node) return;
    try {
      node.focus({ preventScroll: true });
    } catch (_) {}

    const baseOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      button: 0,
      buttons: 1
    };

    try {
      node.dispatchEvent(new PointerEvent("pointerdown", { ...baseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    } catch (_) {}
    try {
      node.dispatchEvent(new MouseEvent("mousedown", baseOpts));
    } catch (_) {}
    try {
      node.dispatchEvent(new MouseEvent("mouseup", baseOpts));
    } catch (_) {}
    try {
      node.dispatchEvent(new PointerEvent("pointerup", { ...baseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    } catch (_) {}

    if (typeof node.click === "function") {
      node.click();
    } else {
      try {
        node.dispatchEvent(new MouseEvent("click", baseOpts));
      } catch (_) {}
    }
  }

  function picuKlikElemen(el, options = {}) {
    if (!el) return;
    const { skipScroll = false, singleDispatch = false } = options;
    poolCache = null;
    const target = temukanTargetInteraktif(el);
    if (!skipScroll) {
      try {
        target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      } catch (_) {
        try {
          target.scrollIntoView();
        } catch (__) {}
      }
    }

    const rect = target.getBoundingClientRect();
    const cx = rect.width > 0 ? rect.left + rect.width / 2 : 0;
    const cy = rect.height > 0 ? rect.top + rect.height / 2 : 0;

    kirimEventKlikKeNode(target, cx, cy);
    if (!singleDispatch && el !== target && typeof el.click === "function") {
      try {
        el.click();
      } catch (_) {}
    }
  }

  async function klikDetailSantai(btnDetail, name = "", konteks = "") {
    if (!btnDetail) return false;
    picuKlikElemen(btnDetail);
    visibleCache = null;
    message(
      konteks
        ? `${konteks}: klik Detail ${name}, nunggu tampilan stabil...`
        : `Klik Detail ${name}, nunggu tampilan stabil...`
    );
    await sleep(JEDA_SETELAH_KLIK_DETAIL_MS);
    visibleCache = null;
    return true;
  }

  async function scrollKeAreaServisHasilScan() {
    const containers = [...document.querySelectorAll("div,section,main,article,[role='dialog']")].filter((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || !visible(el)) return false;
      const st = getComputedStyle(el);
      const canScrollY =
        (st.overflowY === "auto" || st.overflowY === "scroll" || st.overflow === "auto" || st.overflow === "scroll") &&
        el.scrollHeight > el.clientHeight + 40;
      return canScrollY;
    });

    for (const c of containers.reverse()) {
      c.scrollTop = c.scrollHeight;
    }
    try {
      window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
    } catch (_) {
      window.scrollTo(0, document.body.scrollHeight);
    }
    await sleep(350);
    visibleCache = null;
  }

  // Penyimpanan ganda: chrome.storage (kalau tersedia) + salinan di localStorage situs.
  // Kalau chrome.storage tidak ada (mis. izin "storage" tidak terdaftar), semua pengaturan dan
  // statistik tetap tersimpan lewat localStorage.
  const LS_CFG_KEY = "nafaCfgLokal";
  function adaChromeStorage() {
    return typeof chrome !== "undefined" && Boolean(chrome.storage && chrome.storage.local);
  }
  function lsBacaCfg() {
    try {
      const o = JSON.parse(window.localStorage.getItem(LS_CFG_KEY) || "null");
      return o && typeof o === "object" && !Array.isArray(o) ? o : {};
    } catch (_) {
      return {};
    }
  }
  function lsTulisCfg(patch) {
    try {
      window.localStorage.setItem(LS_CFG_KEY, JSON.stringify({ ...lsBacaCfg(), ...patch }));
    } catch (_) {}
  }
  function storageSet(patch) {
    lsTulisCfg(patch);
    try {
      if (adaChromeStorage()) chrome.storage.local.set(patch);
    } catch (_) {}
  }

  function loadConfig() {
    return new Promise((resolve) => {
      try {
        const proses = (data) => {
          const groups = Array.isArray(data.selectedGroups)
            ? data.selectedGroups.map((x) => String(x))
            : [];

          selectedGroups = new Set(groups);
          groupsInitialized = Array.isArray(data.selectedGroups) && data.selectedGroups.length > 0;

          const merged = { ...DEFAULTS, ...data };
          // Data rute kosong tapi cadangan ada: pulihkan dari cadangan.
          const jmlRute = Object.keys(merged.statTurunRute || {}).length;
          const jmlCadangan = Object.keys(merged.statTurunRuteBackup || {}).length;
          if (jmlRute === 0 && jmlCadangan > 0) {
            merged.statTurunRute = merged.statTurunRuteBackup;
            try {
              storageSet({ statTurunRute: merged.statTurunRute });
            } catch (_) {}
            console.log("[NAFA IMPERIAL LUXURY] data rute dipulihkan dari cadangan:", jmlCadangan, "rute");
          } else if (jmlRute === 0) {
            const lokal = bacaCadanganLokal();
            const jmlLokal = lokal ? Object.keys(lokal).length : 0;
            if (jmlLokal > 0) {
              merged.statTurunRute = lokal;
              merged.statTurunRuteBackup = lokal;
              try {
                storageSet({ statTurunRute: lokal, statTurunRuteBackup: lokal });
              } catch (_) {}
              console.log("[NAFA IMPERIAL LUXURY] data rute dipulihkan dari cadangan situs:", jmlLokal, "rute");
            } else {
              console.log("[NAFA IMPERIAL LUXURY] data rute dimuat: 0 rute (kosong)");
            }
          } else {
            tulisCadanganLokal(merged.statTurunRute);
            console.log("[NAFA IMPERIAL LUXURY] data rute dimuat:", jmlRute, "rute");
          }
          if ((Number(merged.versiCfg) || 0) < 2) {
            // Sekali saja: terapkan default baru jatah jalan/servis.
            merged.kuotaBerangkatSebelumServis = DEFAULTS.kuotaBerangkatSebelumServis;
            merged.jumlahUnitServisPerJatah = DEFAULTS.jumlahUnitServisPerJatah;
            merged.versiCfg = 2;
            try {
              storageSet({
                kuotaBerangkatSebelumServis: merged.kuotaBerangkatSebelumServis,
                jumlahUnitServisPerJatah: merged.jumlahUnitServisPerJatah,
                versiCfg: 2
              });
            } catch (_) {}
          }
          resolve(merged);
        };
        if (adaChromeStorage()) {
          // Urutan prioritas: bawaan < salinan situs < chrome.storage.
          chrome.storage.local.get(null, (all) => proses({ ...DEFAULTS, ...lsBacaCfg(), ...(all || {}) }));
        } else {
          console.log("[NAFA IMPERIAL LUXURY] chrome.storage tidak tersedia, memakai penyimpanan situs");
          proses({ ...DEFAULTS, ...lsBacaCfg() });
        }
      } catch (_) {
        resolve({ ...DEFAULTS, ...lsBacaCfg() });
      }
    });
  }

  function saveConfigPartial(patch) {
    cfg = { ...cfg, ...patch };
    try {
      storageSet(patch);
    } catch (_) {}
  }

  // Hapus semua keputusan servis lama (cache bodi, cooldown "tidak perlu servis")
  // supaya perubahan angka/centang di panel langsung berlaku.
  function resetKeputusanServis() {
    mapHasilScanBodiUnit = {};
    mapSudahDicekTanpaServis = {};
    mapProsesServisBodiUnit = {};
    mapServisLanjutanUnit = {};
    mapGagalTombolUmum.clear();
  }

  function saveGroups() {
    try {
      storageSet({ selectedGroups: [...selectedGroups] });
    } catch (_) {}
  }

  function loginDetected() {
    const pwInputs = document.querySelectorAll('input[type="password"]');
    for (const inp of pwInputs) {
      if (visible(inp)) return true;
    }
    return false;
  }

  function fmt(ms) {
    const n = Math.max(0, Math.ceil(ms / 1000));
    return `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
  }

  function selectedBusNames() {
    const names = [];
    for (const group of orderedSelectedGroups()) {
      names.push(...(discoveredGroups.get(group) || []));
    }
    return names;
  }

  function dashboard() {
    if ($("#nafa-imperial-luxury-bot")) return;
    if (!document.getElementById("nafa-imperial-luxury-style")) {
      const style = document.createElement("style");
      style.id = "nafa-imperial-luxury-style";
      style.textContent = `
        #nafa-imperial-luxury-bot{position:fixed;right:12px;bottom:14px;z-index:2147483647;width:min(322px,calc(100vw - 24px));max-height:80vh;overflow:auto;box-sizing:border-box;padding:10px 11px 8px;background:linear-gradient(165deg,#0f2b1f 0%,#091b14 100%);color:#ecfdf3;border:1px solid rgba(74,222,128,.26);border-radius:16px;box-shadow:0 12px 30px rgba(0,0,0,.55);font:11.5px/1.4 "Segoe UI",Arial,sans-serif;font-variant-numeric:tabular-nums;pointer-events:auto}
        #nafa-imperial-luxury-bot *{box-sizing:border-box}
        #nafa-imperial-luxury-bot::-webkit-scrollbar{width:5px}
        #nafa-imperial-luxury-bot::-webkit-scrollbar-thumb{background:rgba(134,239,172,.22);border-radius:999px}
        #nafa-imperial-luxury-bot .head{display:flex;align-items:center;gap:7px;margin-bottom:8px;font-weight:700;font-size:12.5px;letter-spacing:.2px}
        #nafa-imperial-luxury-bot .dot{width:8px;height:8px;flex:0 0 8px;border-radius:50%;background:#4ade80;box-shadow:0 0 7px rgba(74,222,128,.75)}
        #nafa-imperial-luxury-bot .active{margin-left:auto;color:#86efac;font-size:9.5px;font-weight:700;letter-spacing:.5px;background:rgba(34,197,94,.14);padding:2px 8px;border-radius:999px;border:1px solid rgba(74,222,128,.32)}
        #nafa-imperial-luxury-bot .min-btn{background:rgba(255,255,255,.06);color:#dcfce7;border:1px solid rgba(134,239,172,.24);border-radius:7px;padding:1px 8px;cursor:pointer;font-size:11px;line-height:1.25}
        #nafa-imperial-luxury-bot .min-btn:hover{background:rgba(74,222,128,.18);border-color:rgba(74,222,128,.5)}
        #nafa-imperial-luxury-bot .stats{display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-bottom:6px}
        #nafa-imperial-luxury-bot .tile{min-width:0;padding:5px 8px;background:rgba(255,255,255,.04);border:1px solid rgba(134,239,172,.1);border-radius:10px}
        #nafa-imperial-luxury-bot .tile.wide{grid-column:1/-1}
        #nafa-imperial-luxury-bot .tile small{display:block;font-size:8.5px;letter-spacing:.5px;text-transform:uppercase;color:#7fa690}
        #nafa-imperial-luxury-bot .tile b{display:block;text-align:left;font-size:11px;color:#86efac;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        #nafa-imperial-luxury-bot .last{margin:0 1px 6px;font-size:10px;color:#a7f3d0;overflow-wrap:anywhere;max-height:2.9em;overflow:hidden}
        #nafa-imperial-luxury-bot details.sec{border-top:1px solid rgba(134,239,172,.12)}
        #nafa-imperial-luxury-bot details.sec>summary{list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;padding:7px 1px;font-size:10px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#bbf7d0;user-select:none}
        #nafa-imperial-luxury-bot details.sec>summary::-webkit-details-marker{display:none}
        #nafa-imperial-luxury-bot details.sec>summary::after{content:"\\203A";font-size:15px;line-height:1;color:#6ee7a0;transform:rotate(90deg);transition:transform .15s}
        #nafa-imperial-luxury-bot details.sec[open]>summary::after{transform:rotate(-90deg)}
        #nafa-imperial-luxury-bot .sec-body{padding:0 0 8px}
        #nafa-imperial-luxury-bot .groups{display:flex;flex-wrap:wrap;gap:4px}
        #nafa-imperial-luxury-bot .group{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border:1px solid rgba(134,239,172,.2);border-radius:999px;background:rgba(20,58,41,.65);color:#dcfce7;font-size:10px;font-weight:600;cursor:pointer}
        #nafa-imperial-luxury-bot .group:hover{background:rgba(34,197,94,.2);border-color:rgba(74,222,128,.45)}
        #nafa-imperial-luxury-bot .group input{margin:0;accent-color:#4ade80;cursor:pointer}
        #nafa-imperial-luxury-bot .grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px}
        #nafa-imperial-luxury-bot .grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:6px}
        #nafa-imperial-luxury-bot .fld{display:flex;flex-direction:column;gap:3px;min-width:0}
        #nafa-imperial-luxury-bot .fld>span{font-size:9.5px;line-height:1.2;color:#8fb39e}
        #nafa-imperial-luxury-bot .num,#nafa-imperial-luxury-bot select{width:100%;background:#103022;color:#ecfdf3;border:1px solid rgba(134,239,172,.25);border-radius:8px;font-size:11px;padding:4px 6px;outline:none}
        #nafa-imperial-luxury-bot .num{text-align:center}
        #nafa-imperial-luxury-bot .num:disabled{opacity:.45;cursor:not-allowed}
        #nafa-imperial-luxury-bot .num:focus,#nafa-imperial-luxury-bot select:focus{border-color:#4ade80}
        #nafa-imperial-luxury-bot select{cursor:pointer;padding:4px 4px}
        #nafa-imperial-luxury-bot .tg{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 1px;font-size:11px;color:#e6f9ed;cursor:pointer}
        #nafa-imperial-luxury-bot .tg input{appearance:none;-webkit-appearance:none;flex:0 0 30px;width:30px;height:17px;margin:0;border-radius:999px;background:#274636;position:relative;cursor:pointer;transition:background .18s}
        #nafa-imperial-luxury-bot .tg input::after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#cfe9da;transition:transform .18s}
        #nafa-imperial-luxury-bot .tg input:checked{background:#22c55e}
        #nafa-imperial-luxury-bot .tg input:checked::after{transform:translateX(13px);background:#fff}
        #nafa-imperial-luxury-bot .btns{display:flex;gap:5px;margin-top:4px}
        #nafa-imperial-luxury-bot button.act{flex:1;background:linear-gradient(180deg,#194833 0%,#123525 100%);color:#bbf7d0;border:1px solid rgba(74,222,128,.34);border-radius:8px;font-size:10.5px;font-weight:700;padding:5px 8px;cursor:pointer;white-space:nowrap}
        #nafa-imperial-luxury-bot button.act:hover{background:linear-gradient(180deg,#225e43 0%,#174330 100%);border-color:#4ade80;color:#fff}
        #nafa-imperial-luxury-bot button.act:active{transform:scale(.98)}
        #nafa-imperial-luxury-bot .note{font-size:9.5px;color:#7fa690;margin:2px 1px 6px;line-height:1.3}
        #nafa-imperial-luxury-bot .line{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:3px 0;font-size:10.5px}
        #nafa-imperial-luxury-bot .line span{color:#9ec2ad}
        #nafa-imperial-luxury-bot .line b{color:#86efac;font-weight:700;text-align:right}
        #nafa-imperial-luxury-bot .route-log{font-size:9.5px;line-height:1.35;margin-top:6px;padding-top:6px;border-top:1px dashed rgba(134,239,172,.14);color:#86efac;white-space:pre-line;max-height:120px;overflow:auto;overflow-wrap:anywhere}
        #nafa-imperial-luxury-bot .rrow{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:1px 0}
        #nafa-imperial-luxury-bot .rrow span{min-width:0;overflow-wrap:anywhere}
        #nafa-imperial-luxury-bot .rdel{flex:0 0 auto;background:rgba(255,255,255,.06);color:#fca5a5;border:1px solid rgba(252,165,165,.3);border-radius:6px;font-size:11px;line-height:1.2;padding:0 6px;cursor:pointer}
        #nafa-imperial-luxury-bot .rdel:hover{background:rgba(248,113,113,.22);color:#fff}
      `;
      document.head?.appendChild(style);
    }

    const el = document.createElement("div");
    el.id = "nafa-imperial-luxury-bot";
    el.innerHTML = `
      <div class="head">
        <i class="dot"></i>
        <span>Nafa Imperial Luxury</span>
        <span class="active" id="nil-mode">ACTIVE</span>
        <button id="nil-min" class="min-btn" type="button">${diminimize ? "+" : "_"}</button>
      </div>
      <div id="nil-body" style="display:${diminimize ? "none" : "block"}">
        <div class="stats">
          <div class="tile wide"><small>Status</small><b id="nil-status">Memulai</b></div>
          <div class="tile"><small>Jalan</small><b id="nil-jalan">Menunggu Standby</b></div>
          <div class="tile"><small>Sesi / PP</small><b id="nil-sesi">Sesi 1 (0/0)</b></div>
          <div class="tile wide"><small>Armada aktif</small><b id="nil-target">Memindai...</b></div>
        </div>
        <div class="last" id="nil-last">Memulai</div>

        <details class="sec" open>
          <summary>Armada</summary>
          <div class="sec-body">
            <div class="groups" id="nil-groups">Memindai armada...</div>
          </div>
        </details>

        <details class="sec" open>
          <summary>Servis</summary>
          <div class="sec-body">
            <label class="tg"><span>Servis umum otomatis</span><input id="nil-auto-servis-umum" type="checkbox" /></label>
            <label class="tg"><span>Servis bodi otomatis</span><input id="nil-auto-servis-bodi" type="checkbox" /></label>
            <div class="grid3" style="margin-top:6px">
              <label class="fld" title="Batas dasar. Servis umum dikerjakan kalau kondisi unit sama atau di bawah angka ini. Rute yang turunnya kecil bisa diberi batas lebih longgar oleh mode otomatis"><span>Umum ≤ %</span><input class="num" id="nil-batas-servis-umum" type="number" min="0" max="100" step="1" /></label>
              <label class="fld" title="Servis bodi dikerjakan kalau rata-rata bodi sama atau di bawah angka ini"><span>Bodi rata² ≤ %</span><input class="num" id="nil-batas-bodi" type="number" min="0" max="100" step="1" /></label>
              <label class="fld" title="Detail unit baru dibuka untuk cek bodi setelah N kali berangkat"><span>Cek bodi tiap N berangkat</span><input class="num" id="nil-cek-bodi-n" type="number" min="1" max="20" step="1" /></label>
              <label class="fld" title="Detail unit tidak dibuka lagi untuk cek servis umum selama kurang dari N kali berangkat setelah scan baik atau servis umum"><span>Cek servis umum tiap N berangkat</span><input class="num" id="nil-cek-umum-n" type="number" min="1" max="20" step="1" /></label>
              <label class="fld" title="Jumlah maksimal unit siap yang diberangkatkan sekaligus dalam satu scan. 1 = satu per satu seperti sebelumnya."><span>Berangkat per scan (maks)</span><input class="num" id="nil-berangkat-scan" type="number" min="1" max="20" step="1" /></label>
            </div>
            <label class="tg" title="Bot belajar seberapa besar kondisi unit turun per rute. Rute yang turunnya kecil dilepas lebih longgar, rute yang turunnya paling besar tetap memakai batas Umum di atas"><span>Batas per rute otomatis</span><input id="nil-auto-batas-rute" type="checkbox" /></label>
            <div class="note" id="nil-batas-rute-info">-</div>
            <label class="tg" title="Bot mengatur jatah jalan : servis sendiri dari jumlah antrean servis dan unit siap"><span>Jatah otomatis</span><input id="nil-auto-jatah" type="checkbox" /></label>
            <div class="note" id="nil-jatah-info">-</div>
            <div class="grid2">
              <label class="fld" title="Jumlah unit berangkat sebelum bot menjalankan siklus servis"><span>Jatah jalan</span><input class="num" id="nil-kuota-jalan" type="number" min="1" max="200" step="1" /></label>
              <label class="fld" title="Jumlah unit yang diservis tiap siklus servis"><span>Jatah servis</span><input class="num" id="nil-jatah-servis" type="number" min="1" max="50" step="1" /></label>
            </div>
            <div class="btns">
              <button id="nil-btn-monitor" class="act" type="button">Monitor Unit</button>
              <button id="nil-btn-servis" class="act" type="button">Cek Siklus</button>
            </div>
          </div>
        </details>

        <details class="sec">
          <summary>Jeda &amp; Refresh</summary>
          <div class="sec-body">
            <div class="grid2">
              <label class="fld"><span>Jeda rute sama</span>
                <select id="nil-unit-delay">
                  <option value="1000">1 Detik</option>
		  <option value="2000">2 Detik</option>
                  <option value="3000">3 Detik</option>
                  <option value="5000">5 Detik</option>
                  <option value="10000">10 Detik</option>
                  <option value="30000">30 Detik</option>
                  <option value="50000">50 Detik</option>
                  <option value="60000">1 Menit</option>
                  <option value="90000">1 Menit 30 Detik</option>
                  <option value="120000">2 Menit</option>
                  <option value="150000">2 Menit 30 Detik</option>
                  <option value="180000">3 Menit</option>
                </select>
              </label>
              <label class="fld"><span>Jeda rute beda</span>
                <select id="nil-diff-route-delay">
                  <option value="1000">1 Detik</option>
		  <option value="2000">2 Detik</option>
                  <option value="3000">3 Detik</option>
                  <option value="5000">5 Detik</option>
                  <option value="10000">10 Detik</option>
                  <option value="15000">15 Detik</option>
                  <option value="30000">30 Detik</option>
                  <option value="60000">1 Menit</option>
                  <option value="90000">1 Menit 30 Detik</option>
                  <option value="120000">2 Menit</option>
                  <option value="180000">3 Menit</option>
                </select>
              </label>
            </div>
            <label class="fld" style="margin-bottom:6px"><span>Refresh ikon</span>
              <select id="nil-refresh-select">
                <option value="120000">2 Menit</option>
                <option value="300000">5 Menit</option>
                <option value="600000">10 Menit</option>
                <option value="1200000">20 Menit</option>
                <option value="0">Mati</option>
              </select>
            </label>
            <label class="tg"><span>Auto ke Armada Bus</span><input id="nil-auto-menu" type="checkbox" checked /></label>
          </div>
        </details>

        <details class="sec">
          <summary>Info &amp; Rute</summary>
          <div class="sec-body">
            <div class="line"><span>Refresh halaman</span><b id="nil-page">DIHINDARI</b></div>
            <div class="line"><span>Refresh ikon</span><b id="nil-refresh">10:00</b></div>
            <div class="route-log" id="nil-routes">Rute sama: memantau...</div>
            <div class="route-log" id="nil-turun-rute">-</div>
          </div>
        </details>
      </div>
    `;
    (document.body || document.documentElement).appendChild(el);

    const selUnitDelay = $("#nil-unit-delay");
    if (selUnitDelay) {
      selUnitDelay.value = String(cfg.perUnitDelayMs ?? DEFAULTS.perUnitDelayMs);
      selUnitDelay.addEventListener("change", () => {
        saveConfigPartial({ perUnitDelayMs: Number(selUnitDelay.value) || DEFAULTS.perUnitDelayMs });
      });
    }

    const selDiffRouteDelay = $("#nil-diff-route-delay");
    if (selDiffRouteDelay) {
      selDiffRouteDelay.value = String(cfg.diffRouteDelayMs ?? DEFAULTS.diffRouteDelayMs);
      selDiffRouteDelay.addEventListener("change", () => {
        saveConfigPartial({ diffRouteDelayMs: Number(selDiffRouteDelay.value) || DEFAULTS.diffRouteDelayMs });
      });
    }

    const selRef = $("#nil-refresh-select");
    if (selRef) {
      selRef.value = String(cfg.gameRefreshMs);
      selRef.addEventListener("change", () => {
        const ms = Number(selRef.value) || 0;
        saveConfigPartial({ gameRefreshMs: ms });
        nextRefresh = ms > 0 ? Date.now() + ms : 0;
        render(true);
      });
    }

    const cbServisUmum = $("#nil-auto-servis-umum");
if (cbServisUmum) {
  cbServisUmum.checked = Boolean(cfg.autoServis80);
  cbServisUmum.addEventListener("change", () => {
    saveConfigPartial({
      autoServis80: cbServisUmum.checked
    });
    resetKeputusanServis();
    render(true);
  });
}

const cbServisBodi = $("#nil-auto-servis-bodi");
if (cbServisBodi) {
  cbServisBodi.checked = Boolean(cfg.autoServisBodi10);
  cbServisBodi.addEventListener("change", () => {
    saveConfigPartial({
      autoServisBodi10: cbServisBodi.checked
    });
    resetKeputusanServis();
    render(true);
  });
}

const inpBatasUmum = $("#nil-batas-servis-umum");
if (inpBatasUmum) {
  inpBatasUmum.value = String(getBatasServisUmum());

  inpBatasUmum.addEventListener("change", () => {
    const raw = Number(inpBatasUmum.value);
    const val = inpBatasUmum.value.trim() === "" || !Number.isFinite(raw)
      ? DEFAULTS.batasServisUmum
      : Math.max(0, Math.min(100, Math.round(raw)));
    inpBatasUmum.value = String(val);
    saveConfigPartial({ batasServisUmum: val });
    resetKeputusanServis();
    render(true);
  });
}

const inpBatasBodi = $("#nil-batas-bodi");
if (inpBatasBodi) {
  inpBatasBodi.value = String(getBatasAvgBodi());

  inpBatasBodi.addEventListener("change", () => {
    const raw = Number(inpBatasBodi.value);
    const val = inpBatasBodi.value.trim() === "" || !Number.isFinite(raw)
      ? DEFAULTS.batasAvgBodi
      : Math.max(0, Math.min(100, Math.round(raw)));
    inpBatasBodi.value = String(val);
    saveConfigPartial({ batasAvgBodi: val });
    resetKeputusanServis();
    render(true);
  });
}

    const inpCekBodiN = $("#nil-cek-bodi-n");
    if (inpCekBodiN) {
      inpCekBodiN.value = String(getCekBodiTiapN());
      inpCekBodiN.addEventListener("change", () => {
        const val = Math.max(1, Math.min(20, Math.floor(Number(inpCekBodiN.value) || DEFAULTS.cekBodiTiapNBerangkat)));
        inpCekBodiN.value = String(val);
        saveConfigPartial({ cekBodiTiapNBerangkat: val });
        render(true);
      });
    }

    const inpBerangkatScan = $("#nil-berangkat-scan");
    if (inpBerangkatScan) {
      const nilaiAwal = Math.max(1, Math.min(20, Math.floor(Number(cfg.berangkatPerScan)) || DEFAULTS.berangkatPerScan));
      inpBerangkatScan.value = String(nilaiAwal);
      inpBerangkatScan.addEventListener("change", () => {
        const val = Math.max(1, Math.min(20, Math.floor(Number(inpBerangkatScan.value)) || DEFAULTS.berangkatPerScan));
        inpBerangkatScan.value = String(val);
        saveConfigPartial({ berangkatPerScan: val });
      });
    }
    const inpCekUmumN = $("#nil-cek-umum-n");
    if (inpCekUmumN) {
      inpCekUmumN.value = String(getCekUmumTiapN());
      inpCekUmumN.addEventListener("change", () => {
        const val = Math.max(1, Math.min(20, Math.floor(Number(inpCekUmumN.value) || DEFAULTS.cekUmumTiapNBerangkat)));
        inpCekUmumN.value = String(val);
        saveConfigPartial({ cekUmumTiapNBerangkat: val });
        resetKeputusanServis();
        render(true);
      });
    }

    const cbMenu = $("#nil-auto-menu");
    if (cbMenu) {
      cbMenu.checked = Boolean(cfg.autoOpenMenu);
      cbMenu.addEventListener("change", () => saveConfigPartial({ autoOpenMenu: cbMenu.checked }));
    }

    const cbAutoBatasRute = $("#nil-auto-batas-rute");
    if (cbAutoBatasRute) {
      cbAutoBatasRute.checked = Boolean(cfg.autoBatasRute);
      cbAutoBatasRute.addEventListener("change", () => {
        saveConfigPartial({ autoBatasRute: cbAutoBatasRute.checked });
        resetKeputusanServis();
        render(true);
      });
    }

    const cbAutoJatah = $("#nil-auto-jatah");
    if (cbAutoJatah) {
      cbAutoJatah.checked = Boolean(cfg.autoJatah);
      cbAutoJatah.addEventListener("change", () => {
        if (cbAutoJatah.checked) {
          saveConfigPartial({ autoJatah: true });
        } else {
          // Dimatikan: lanjutkan dengan angka yang tadi dipakai otomatis sebagai angka manual.
          const patch = { autoJatah: false };
          if (jatahAuto.jalan) patch.kuotaBerangkatSebelumServis = jatahAuto.jalan;
          if (jatahAuto.servis) patch.jumlahUnitServisPerJatah = jatahAuto.servis;
          saveConfigPartial(patch);
          const ik = $("#nil-kuota-jalan");
          const ij = $("#nil-jatah-servis");
          if (ik) ik.value = String(getKuotaBerangkatSebelumServis());
          if (ij) ij.value = String(getJumlahUnitServisPerJatah());
        }
        resetJatahOtomatis();
        render(true);
      });
    }

    const inpKuotaJalan = $("#nil-kuota-jalan");
    if (inpKuotaJalan) {
      inpKuotaJalan.value = String(getKuotaBerangkatSebelumServis());
      inpKuotaJalan.addEventListener("change", () => {
        const val = Math.max(1, Math.min(200, Math.floor(Number(inpKuotaJalan.value) || DEFAULTS.kuotaBerangkatSebelumServis)));
        inpKuotaJalan.value = String(val);
        saveConfigPartial({ kuotaBerangkatSebelumServis: val });
        render(true);
      });
    }

    const inpJatahServis = $("#nil-jatah-servis");
    if (inpJatahServis) {
      inpJatahServis.value = String(getJumlahUnitServisPerJatah());
      inpJatahServis.addEventListener("change", () => {
        const val = Math.max(1, Math.min(50, Math.floor(Number(inpJatahServis.value) || DEFAULTS.jumlahUnitServisPerJatah)));
        inpJatahServis.value = String(val);
        saveConfigPartial({ jumlahUnitServisPerJatah: val });
        render(true);
      });
    }

    $("#nil-min")?.addEventListener("click", () => {
      diminimize = !diminimize;
      const body = $("#nil-body");
      const btn = $("#nil-min");
      if (body) body.style.display = diminimize ? "none" : "block";
      if (btn) btn.textContent = diminimize ? "+" : "_";
    });

    $("#nil-btn-monitor")?.addEventListener("click", () => {
      monitorTerbuka = !monitorTerbuka;
      renderMonitorUnit();
    });

    $("#nil-btn-servis")?.addEventListener("click", () => {
      prosesSiklusServisTerpadu(false);
    });

    renderGroups();
    render(true);
  }

  function perbaruiRingkasanRute(petaInfoRute) {
    if (!petaInfoRute || !petaInfoRute.size) {
      lastRouteSummary = "Rute sama: tidak ada data";
      return;
    }

    const daftar = [...petaInfoRute.values()];
    const ruteSamaList = daftar.filter((info) => info.units.length >= 2 || info.sisaMs > 0);
    const targetList = ruteSamaList.length ? ruteSamaList : daftar;

    const baris = [];
    let idx = 1;
    for (const info of targetList) {
      const tagSama = info.units.length >= 2 ? `RUTE SAMA (${info.units.length} unit)` : "1 unit";
      const statusJeda = info.sisaMs > 0 ? `JEDA ${fmt(info.sisaMs)}` : "SIAP";
      const daftarUnit =
        info.units.slice(0, 4).join(", ") +
        (info.units.length > 4 ? ` +${info.units.length - 4}` : "");
      baris.push(`${idx++}. [${statusJeda}] [${tagSama}] ${info.label} -> ${daftarUnit}`);
    }

    lastRouteSummary = baris.join("\n");
  }

  function render(force = false) {
    if (!$("#nafa-imperial-luxury-bot")) dashboard();

    const pageText = pausedForLogin ? "LOGIN DIPERLUKAN" : "DIHINDARI";
    const refreshText = refreshBusy
      ? "MEMUAT..."
      : (cfg.gameRefreshMs > 0 ? fmt(nextRefresh - Date.now()) : "MATI");
    const waits = [...busStates.values()].filter((s) => s.phase === "standby" || s.phase === "retry");
    const jalanText = waits.length
      ? fmt(Math.min(...waits.map((s) => s.due - Date.now())))
      : "Menunggu Standby";
    const activeNames = selectedBusNames();
    const targetText = activeNames.length
      ? `${activeNames.length} bus / ${selectedGroups.size} grup`
      : "Tidak ada";
    const statusText = pausedForLogin
      ? "Login diperlukan"
      : (insidenBusy ? "Insiden & Mogok" : (servisBusy ? `Servis <=${getBatasServisUmum()}% & Bodi <=${getBatasAvgBodi()}%` : (busy ? "Memindai" : "Memantau")));
    const infoSesi = hitungInfoSesiArmada();
    const sesiText = `Sesi ${infoSesi.sesi} (${infoSesi.selesaiCount}/${infoSesi.totalCount})`;
    const lastText = lastError ? `${lastMessage} — ${lastError}` : lastMessage;
    const routesText = lastRouteSummary || "Rute sama: memantau...";

    const jatahText = cfg.autoJatah
      ? `Otomatis ${getKuotaBerangkatSebelumServis()} : ${getJumlahUnitServisPerJatah()} • antrean servis ${Math.round(jatahAuto.antreanEma ?? 0)} • siap ${Math.round(jatahAuto.siapEma ?? 0)}`
      : "Manual: pakai angka di bawah";

    const batasRute = ringkasBatasRute();
    const snap = `${batasRute.head}|${batasRute.detail}|${pageText}|${refreshText}|${jalanText}|${targetText}|${statusText}|${sesiText}|${lastText}|${routesText}|${lastUnitStatusList.length}|${jatahText}`;
    if (!force && snap === lastRenderSnapshot) {
      if (monitorTerbuka) renderMonitorUnit();
      return;
    }
    lastRenderSnapshot = snap;

    const pageEl = $("#nil-page");
    const refEl = $("#nil-refresh");
    const jalanEl = $("#nil-jalan");
    const targetEl = $("#nil-target");
    const statusEl = $("#nil-status");
    const sesiEl = $("#nil-sesi");
    const lastEl = $("#nil-last");
    const routesEl = $("#nil-routes");

    if (pageEl && pageEl.textContent !== pageText) pageEl.textContent = pageText;
    if (refEl && refEl.textContent !== refreshText) refEl.textContent = refreshText;
    if (jalanEl && jalanEl.textContent !== jalanText) jalanEl.textContent = jalanText;
    if (targetEl && targetEl.textContent !== targetText) targetEl.textContent = targetText;
    if (statusEl && statusEl.textContent !== statusText) statusEl.textContent = statusText;
    if (sesiEl && sesiEl.textContent !== sesiText) sesiEl.textContent = sesiText;
    if (lastEl && lastEl.textContent !== lastText) lastEl.textContent = lastText;

    const batasRuteInfoEl = $("#nil-batas-rute-info");
    if (batasRuteInfoEl && batasRuteInfoEl.textContent !== batasRute.head) batasRuteInfoEl.textContent = batasRute.head;
    const turunRuteEl = $("#nil-turun-rute");
    renderDaftarTurunRute(turunRuteEl, batasRute);

    const jatahInfoEl = $("#nil-jatah-info");
    if (jatahInfoEl && jatahInfoEl.textContent !== jatahText) jatahInfoEl.textContent = jatahText;
    const autoJatahOn = Boolean(cfg.autoJatah);
    const inpK = $("#nil-kuota-jalan");
    const inpJ = $("#nil-jatah-servis");
    if (inpK) {
      inpK.disabled = autoJatahOn;
      if (autoJatahOn) inpK.value = String(getKuotaBerangkatSebelumServis());
    }
    if (inpJ) {
      inpJ.disabled = autoJatahOn;
      if (autoJatahOn) inpJ.value = String(getJumlahUnitServisPerJatah());
    }
    if (routesEl && routesEl.textContent !== routesText) routesEl.textContent = routesText;

    if (monitorTerbuka) renderMonitorUnit();
  }

  function message(text, error = "") {
    if (lastMessage === text && lastError === error) return;
    lastMessage = text;
    lastError = error;
    render();
  }

  function findRefreshButton() {
    const controls = [...document.querySelectorAll("button,[role='button'],a,svg.lucide-refresh-cw,svg.lucide-refresh")].filter(visible);
    for (const rawEl of controls) {
      if (rawEl.closest("#nafa-imperial-luxury-bot") || rawEl.closest("#nil-unit-monitor")) continue;
      const el = rawEl.tagName.toLowerCase() === "svg"
        ? (rawEl.closest("button,[role='button'],a") || rawEl)
        : rawEl;
      if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;

      const svg = el.querySelector("svg");
      const meta = norm([
        el.getAttribute("aria-label"),
        el.getAttribute("title"),
        el.getAttribute("data-testid"),
        typeof el.className === "string" ? el.className : "",
        el.innerText,
        svg?.getAttribute("aria-label"),
        svg?.getAttribute("data-lucide"),
        typeof svg?.className?.baseVal === "string" ? svg.className.baseVal : ""
      ].join(" "));

      if (/\b(logout|keluar|sign out|signout|admin)\b/.test(meta)) continue;
      if (/\b(sinkronkan data|sinkron|refresh|reload|refresh-cw|refresh-ccw|rotate-cw)\b/.test(meta)) {
        return el;
      }
    }
    return null;
  }

  async function refreshGame() {
    if (pausedForLogin || refreshBusy || cfg.gameRefreshMs <= 0) return;

    const button = findRefreshButton();
    if (!button) {
      nextRefresh = Date.now() + cfg.gameRefreshMs;
      message("Ikon refresh belum dikenali", "Tidak mengeklik kontrol lain");
      return;
    }

    refreshBusy = true;
    visibleCache = null;
    poolCache = null;
    bersihkanFastScanTimer();
    render();

    try {
      picuKlikElemen(button);
      nextRefresh = Date.now() + cfg.gameRefreshMs;
      menuOpened = false;
      nyangkutCount = 0;
      message("Refresh game diklik; jadwal dan status servis dipertahankan");
      await sleep(1500);
    } finally {
      refreshBusy = false;
      visibleCache = null;
      poolCache = null;
      render();
      jadwalScanCepat(800);
    }
  }

  async function openMenu() {
    if (!cfg.autoOpenMenu) return false;
    for (const el of document.querySelectorAll("a,button,[role='button'],[role='menuitem']")) {
      if (!el.closest("#nafa-imperial-luxury-bot") && !el.closest("#nil-unit-monitor") && visible(el) && norm(el.innerText) === norm(cfg.menuName)) {
        picuKlikElemen(el);
        await sleep(1300);
        menuOpened = true;
        return true;
      }
    }
    return false;
  }

  async function pastikanTabSemua() {
    const tabSemua = [...document.querySelectorAll("button,a,[role='button'],[role='tab']")].find((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || !visible(el)) return false;
      const t = norm(el.innerText);
      return t === "semua" || t.startsWith("semua ");
    });
    if (tabSemua) {
      picuKlikElemen(tabSemua);
      await sleep(550);
      return true;
    }
    return false;
  }

  function jalanButtons(root) {
    return [...root.querySelectorAll("button,a,[role='button'],input[type='button'],input[type='submit']")].filter((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor")) return false;
      if (!visible(el) || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      const raw = (el.innerText || el.value || "").replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
      const lbl = norm(raw);
      const aria = norm(el.getAttribute("aria-label"));
      return (
        lbl === "jalan" ||
        aria === "jalan" ||
        (/\bjalan\b/.test(lbl) && lbl.length <= 18 && !/\b(berjalan|sedang jalan|lanjut jalan|perjalanan)\b/.test(lbl))
      );
    });
  }

  function ekstrakPersenKondisi(teks) {
    const clean = (teks || "").replace(/\s+/g, " ");
    const matches = [...clean.matchAll(/(\d{1,3})\s*%/g)]
      .map((m) => Number(m[1]))
      .filter((v) => v >= 0 && v <= 100);
    if (!matches.length) return null;
    if (matches.includes(100) && !matches.some((v) => v <= getBatasServisUmum())) return 100;
    return matches[0];
  }

  function bukanServisBodi(teks) {
    const lower = (teks || "").toLowerCase();
    return !(/\b(servis\s*bodi|bodi|body|cat|interior|kursi|kabin)\b/.test(lower));
  }

  // Teks halaman game TANPA panel bot sendiri. Panel bot menampilkan pesan seperti
  // "hasil scan baik -> siap jalan"; kalau ikut terbaca, unit berikutnya salah dianggap sudah baik.
  function teksHalamanTanpaBot(rootScope = document) {
    // Kalau yang diminta sebuah elemen (bukan seluruh dokumen), pakai teks elemen itu saja.
    if (rootScope !== document && !rootScope.body) return rootScope.innerText || "";
    const body = rootScope.body || document.body;
    if (!body) return "";
    const bots = [...document.querySelectorAll("#nafa-imperial-luxury-bot, #nil-unit-monitor")];
    if (!bots.length) return body.innerText || "";
    const prev = bots.map((b) => b.style.display);
    let teks = "";
    try {
      bots.forEach((b) => b.style.setProperty("display", "none", "important"));
      teks = body.innerText || "";
    } finally {
      bots.forEach((b, i) => {
        b.style.removeProperty("display");
        if (prev[i]) b.style.display = prev[i];
      });
    }
    return teks;
  }

  function ambilRootAksiServis() {
    const dialog = [...document.querySelectorAll("[role='dialog'], [aria-modal='true'], .modal")].reverse().find(visible);
    return dialog || document;
  }

  function tampilanDetailMasihTerbuka() {
    if (sedangProsesScanUlangDanBodi) return true;
    const dialog = [...document.querySelectorAll("[role='dialog'], [aria-modal='true'], .modal")].reverse().find(visible);
    if (dialog) return true;

    const txt = norm(teksHalamanTanpaBot());
    if (!txt) return false;
    return (
      txt.includes("scan ulang") ||
      txt.includes("scan diagnosis") ||
      txt.includes("hasil scan") ||
      txt.includes("servis bodi") ||
      txt.includes("servis ringan") ||
      txt.includes("servis berat") ||
      txt.includes("selesaikan sekarang") ||
      txt.includes("percepat")
    );
  }

  function deteksiStatusBaris(rowText, btns = []) {
    const low = norm(rowText);
    if (/\b(servis|perawatan|bengkel)\b/.test(low)) return "servicing";
    if (/\b(berjalan|sedang jalan|dalam perjalanan)\b/.test(low)) return "berjalan";
    if (/\bstandby\b/.test(low)) return "standby";
    if (btns.length === 1) return "standby";
    return "";
  }

  function ambilKandidatLabelUnit(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && poolCache && now - poolCacheTs < 1500) {
      return poolCache;
    }
    const items = [];
    const nodes = document.querySelectorAll("span,div,p,strong,b,td,label,a");
    for (const el of nodes) {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor")) continue;
      if (el.children.length > 4) continue;
      const raw = (el.textContent || "").trim();
      if (raw.length > 0 && raw.length <= 85) {
        items.push(el);
      }
    }
    poolCache = items;
    poolCacheTs = now;
    return items;
  }

  function strictRow(name, cachedCandidates = null) {
    const targetNorm = norm(name);
    const pool = cachedCandidates || ambilKandidatLabelUnit();
    const candidates = pool.filter((el) => {
      if (!visible(el)) return false;
      const raw = el.textContent || "";
      const n = norm(raw);
      if (n === targetNorm) return true;
      const firstLine = norm(raw.split(/\r?\n/)[0] || "");
      return firstLine === targetNorm && raw.length <= 90;
    });
    if (!candidates.length) return null;

    for (const nameEl of candidates) {
      const tr = nameEl.closest("tr");
      if (tr && !tr.closest("#nafa-imperial-luxury-bot") && !tr.closest("#nil-unit-monitor")) {
        const btnsTr = jalanButtons(tr);
        if (btnsTr.length === 1) {
          const rowText = tr.innerText || "";
          const statusText = deteksiStatusBaris(rowText, btnsTr);
          const persen = ekstrakPersenKondisi(rowText);
          return { row: tr, rowText, nameEl, statusText, persen, button: btnsTr[0] };
        }
      }

      let ancestor = nameEl.parentElement;
      for (let i = 0; i < 14 && ancestor; i++, ancestor = ancestor.parentElement) {
        if (ancestor.closest("#nafa-imperial-luxury-bot") || ancestor.closest("#nil-unit-monitor")) continue;
        const btns = jalanButtons(ancestor);
        if (btns.length === 1) {
          const rowText = ancestor.innerText || "";
          if (rowText.length > 2600) break;
          const statusText = deteksiStatusBaris(rowText, btns);
          const persen = ekstrakPersenKondisi(rowText);
          return { row: ancestor, rowText, nameEl, statusText, persen, button: btns[0] };
        }
      }
    }
    return null;
  }

  function memuatNamaUnitLain(container, currentUnitNorm, pool) {
    for (const el of pool) {
      const lbl = norm(el.textContent || "");
      if (!lbl || lbl === currentUnitNorm) continue;
      if (/^.+?-\d+$/.test(lbl) || /\b(?:hdd|hdds|mhd|shd|hc|nd|hd|dd|ddb|dds|ev|mini|air)\s*0*\d+\b/i.test(lbl)) {
        if (container.contains(el) && visible(el)) {
          return true;
        }
      }
    }
    return false;
  }

  function cariBarisDanDetailServis(name, cachedCandidates = null, poolPenuh = null) {
    const targetNorm = norm(name);
    const pool = cachedCandidates || ambilKandidatLabelUnit();
    const poolUnitLain = poolPenuh || pool;
    const candidates = pool.filter((el) => {
      if (!visible(el)) return false;
      const raw = el.textContent || "";
      const n = norm(raw);
      if (n === targetNorm) return true;
      const firstLine = norm(raw.split(/\r?\n/)[0] || "");
      return firstLine === targetNorm && raw.length <= 90;
    });
    for (const nameEl of candidates) {
      const tr = nameEl.closest("tr");
      if (tr && !tr.closest("#nafa-imperial-luxury-bot") && !tr.closest("#nil-unit-monitor")) {
        const btnDetailTr = [...tr.querySelectorAll("button,a,[role='button']")].find((b) => {
          const lbl = norm(b.innerText);
          return visible(b) && !b.disabled && (lbl === "detail" || lbl.includes("detail"));
        });
        if (btnDetailTr) {
          const txt = tr.innerText || "";
          const persen = ekstrakPersenKondisi(txt);
          return { persen, btnDetail: btnDetailTr, statusText: deteksiStatusBaris(txt), rowText: txt };
        }
      }

      let anc = nameEl.parentElement;
      for (let i = 0; i < 12 && anc; i++, anc = anc.parentElement) {
        if (memuatNamaUnitLain(anc, targetNorm, poolUnitLain)) break;
        const btnDetail = [...anc.querySelectorAll("button,a,[role='button']")].find((b) => {
          const lbl = norm(b.innerText);
          return (
            visible(b) &&
            !b.disabled &&
            !b.closest("nav, aside, [role='navigation']") &&
            (lbl === "detail" || lbl.includes("detail"))
          );
        });
        if (btnDetail) {
          const txt = anc.innerText || "";
          if (!txt || txt.length > 2200) continue;
          const persen = ekstrakPersenKondisi(txt);
          return { persen, btnDetail, statusText: deteksiStatusBaris(txt), rowText: txt };
        }
      }
    }
    return null;
  }

  function hasilScanMenyatakanBaikDanBelumPerluServis(rootScope = document) {
    const txt = norm(teksHalamanTanpaBot(rootScope));
    if (!txt) return false;
    if (
      txt.includes("semua komponen baik") ||
      txt.includes("hasil scan: baik") ||
      txt.includes("hasil scan baik")
    ) {
      return true;
    }
    if (!txt.includes("belum perlu servis")) return false;
    // Frasa "belum perlu servis" bisa muncul di satu komponen saja. Kalau masih ada
    // tombol servis yang bisa ditekan, unit ini BELUM baik.
    if (rootScope === document && (cariTombolServisRingan() || cariTombolServisBerat())) return false;
    return true;
  }

  function ekstrakPersenBagianDariTeks(teks, labelRegex) {
    const clean = (teks || "").replace(/\s+/g, " ");
    const m1 = clean.match(new RegExp(`${labelRegex.source}[^\\d%]{0,45}(\\d{1,3})\\s*%`, "i"));
    if (m1) return Number(m1[1]);
    const m2 = clean.match(new RegExp(`(\\d{1,3})\\s*%[^\\d%]{0,45}${labelRegex.source}`, "i"));
    if (m2) return Number(m2[1]);
    return null;
  }

  function bacaPersenBodiDanInterior(rootScope = document) {
    let persenBodi = null;
    let persenInterior = null;

    const wadahList = [...rootScope.querySelectorAll("div,section,article,li,tr")].filter((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || !visible(el)) return false;
      const raw = (el.innerText || "").trim();
      if (!raw || raw.length > 360) return false;
      const txt = norm(raw);
      return (
        /\b(bodi|body|cat)\b/.test(txt) ||
        /\b(interior\s*&\s*kursi|interior\s+dan\s+kursi|interior|kursi|kabin)\b/.test(txt)
      );
    });

    for (const el of wadahList) {
      const txt = norm(el.innerText);
      const pct = ekstrakPersenKondisi(txt);
      if (pct === null) continue;
      if (/\b(bodi|body|cat)\b/.test(txt) && !/\b(kursi|interior|kabin)\b/.test(txt) && persenBodi === null) {
        persenBodi = pct;
      }
      if (/\b(interior\s*&\s*kursi|interior\s+dan\s+kursi|interior|kursi|kabin)\b/.test(txt) && persenInterior === null) {
        persenInterior = pct;
      }
    }

    if (persenBodi === null || persenInterior === null) {
      const fullText = teksHalamanTanpaBot(rootScope);
      if (persenBodi === null) {
        persenBodi =
          ekstrakPersenBagianDariTeks(fullText, /\bbodi\b/) ??
          ekstrakPersenBagianDariTeks(fullText, /\bbody\b/) ??
          ekstrakPersenBagianDariTeks(fullText, /\bcat\b/);
      }
      if (persenInterior === null) {
        persenInterior =
          ekstrakPersenBagianDariTeks(fullText, /\binterior\s*&\s*kursi\b/) ??
          ekstrakPersenBagianDariTeks(fullText, /\binterior\s+dan\s+kursi\b/) ??
          ekstrakPersenBagianDariTeks(fullText, /\bkursi\b/) ??
          ekstrakPersenBagianDariTeks(fullText, /\binterior\b/) ??
          ekstrakPersenBagianDariTeks(fullText, /\bkabin\b/);
      }
    }

    return { persenBodi, persenInterior };
  }

  function bodiDiBawah10Persen(rootScope = document) {
    const { persenBodi, persenInterior } = bacaPersenBodiDanInterior(rootScope);
    const nilaiTerbaca = [persenBodi, persenInterior].filter((v) => v !== null);
    const avgBodi = nilaiTerbaca.length
      ? nilaiTerbaca.reduce((acc, v) => acc + v, 0) / nilaiTerbaca.length
      : null;

    const layakServisBodi = avgBodi !== null && avgBodi <= getBatasAvgBodi();
    const semuaAngkaCukupAman = avgBodi !== null && avgBodi > getBatasAvgBodi();

    return {
      persenBodi,
      persenInterior,
      avgBodi,
      layakServisBodi,
      semuaAngkaCukupAman
    };
  }

  function cariKartuAtauTombolServis(rootScope, matcherFn, options = {}) {
    const {
      izinkanYakin = false,
      maxLength = 900
    } = options;

    const semua = [...rootScope.querySelectorAll("button,[role='button'],input[type='button'],input[type='submit'],a,div,span,p")].filter((el) => {
      if (
        el.closest("#nafa-imperial-luxury-bot") ||
        el.closest("#nil-unit-monitor") ||
        el.closest("nav, aside, [role='navigation']") ||
        !visible(el)
      ) {
        return false;
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      const raw = (el.innerText || el.value || "").trim();
      const lbl = norm(raw);
      if (!lbl || lbl.length > maxLength) return false;
      if (!izinkanYakin && lbl.startsWith("yakin")) return false;
      if (/\b(belum perlu servis|semua komponen baik)\b/.test(lbl)) return false;
      return matcherFn(lbl, el);
    });

    if (!semua.length) return null;

    const tombolAsli = semua.filter((el) =>
      el.matches("button,[role='button'],input[type='button'],input[type='submit']")
    );
    const interaktif = tombolAsli.length
      ? tombolAsli
      : semua.filter((el) => {
          if (el.matches("a,[onclick]")) return true;
          try {
            return getComputedStyle(el).cursor === "pointer";
          } catch (_) {
            return false;
          }
        });

    const pool = interaktif.length ? interaktif : semua;
    const terdalam = pool.filter(
      (el) => !pool.some((anak) => anak !== el && el.contains(anak))
    );
    const kandidat = terdalam[0] || pool[0];
    return temukanTargetInteraktif(kandidat);
  }

  function cariDariRootAtauDokumen(matcherFn, options = {}) {
    const root = ambilRootAksiServis();
    const roots = root === document ? [document] : [root, document];
    for (const scope of roots) {
      const found = cariKartuAtauTombolServis(scope, matcherFn, options);
      if (found) return found;
    }
    return null;
  }

  function cariTombolServisRingan() {
    return cariDariRootAtauDokumen(
      (lbl) =>
        !lbl.includes("selesaikan") &&
        !lbl.includes("percepat") &&
        !lbl.includes("servis bodi") &&
        !lbl.includes("servis body") &&
        !lbl.includes("servis berat") &&
        !lbl.includes("perawatan berat") &&
        /\b(servis\s*ringan|perawatan\s*ringan|perbaikan\s*ringan|perbaiki\s*ringan)\b/.test(lbl)
    );
  }

  function cariTombolServisBerat() {
    return cariDariRootAtauDokumen(
      (lbl) =>
        !lbl.includes("selesaikan") &&
        !lbl.includes("percepat") &&
        !lbl.includes("servis bodi") &&
        !lbl.includes("servis body") &&
        !lbl.includes("servis ringan") &&
        !lbl.includes("perawatan ringan") &&
        /\b(servis\s*berat|perawatan\s*berat|perbaikan\s*berat|perbaiki\s*berat)\b/.test(lbl)
    );
  }

  function cariTombolDiDalamKartuBodi() {
    const root = ambilRootAksiServis();
    const scopes = root === document ? [document] : [root, document];
    const bodiKeywordRegex = /\b(servis\s*bodi|servis\s*body|bodi|body|cat|interior\s*&\s*kursi|interior\s+dan\s+kursi|interior|kursi|kabin)\b/;
    const aksiRegex = /\b(servis|perbaiki|perbaikan|perawatan|mulai|kerjakan|pilih|eksekusi|bengkel)\b/;

    for (const scope of scopes) {
      const semuaBtn = [...scope.querySelectorAll("button,[role='button'],input[type='button'],input[type='submit'],a")].filter((btn) => {
        if (
          btn.closest("#nafa-imperial-luxury-bot") ||
          btn.closest("#nil-unit-monitor") ||
          btn.closest("nav, aside, [role='navigation']") ||
          !visible(btn) ||
          btn.disabled ||
          btn.getAttribute("aria-disabled") === "true"
        ) {
          return false;
        }
        const lbl = norm(btn.innerText || btn.value || "");
        if (!lbl || lbl.length > 140) return false;
        if (/\b(selesaikan|percepat|scan ulang|scan diagnosis|tutup|close|batal|detail|jalan)\b/.test(lbl)) return false;
        return aksiRegex.test(lbl);
      });

      for (const btn of semuaBtn) {
        const btnLbl = norm(btn.innerText || btn.value || "");
        if (bodiKeywordRegex.test(btnLbl)) {
          return temukanTargetInteraktif(btn);
        }

        let anc = btn.parentElement;
        for (let i = 0; i < 6 && anc && anc !== scope; i++, anc = anc.parentElement) {
          if (anc.closest("#nafa-imperial-luxury-bot") || anc.closest("#nil-unit-monitor")) break;
          const cardTxt = norm(anc.innerText || "");
          if (!cardTxt || cardTxt.length > 520) continue;
          if (/\b(servis\s*ringan|servis\s*berat|mesin|transmisi|rem|suspensi)\b/.test(cardTxt)) break;
          if (bodiKeywordRegex.test(cardTxt)) {
            return temukanTargetInteraktif(btn);
          }
        }
      }
    }
    return null;
  }

  function cariTombolServisBodi() {
    const dariKartu = cariTombolDiDalamKartuBodi();
    if (dariKartu) return dariKartu;

    return cariDariRootAtauDokumen((lbl) => {
      if (lbl.includes("selesaikan") || lbl.includes("percepat") || lbl.includes("scan ulang")) return false;
      return (
        /\bservis\s*bodi\b/.test(lbl) ||
        /\bperbaiki\s*bodi\b/.test(lbl) ||
        /\bperbaikan\s*bodi\b/.test(lbl) ||
        /\bperawatan\s*bodi\b/.test(lbl) ||
        /\bservis\s*body\b/.test(lbl) ||
        /\bperbaiki\s*body\b/.test(lbl) ||
        /\bperbaikan\s*body\b/.test(lbl) ||
        /\bservis\s*interior\b/.test(lbl) ||
        /\bperbaiki\s*interior\b/.test(lbl) ||
        /\bperawatan\s*interior\b/.test(lbl) ||
        /\bservis\s*kursi\b/.test(lbl) ||
        /\bperbaiki\s*kursi\b/.test(lbl)
      );
    });
  }

  function cariTombolScanUlang() {
    const semuaElemen = [...document.querySelectorAll("button,[role='button'],a,div,span,p,label")].filter(
      (b) =>
        !b.closest("#nafa-imperial-luxury-bot") &&
        !b.closest("#nil-unit-monitor") &&
        !b.closest("nav, aside, [role='navigation']") &&
        visible(b) &&
        !(b.disabled || b.getAttribute("aria-disabled") === "true")
    );
    const cocok = semuaElemen.filter((el) => {
      const lbl = norm(el.innerText);
      if (!lbl || lbl.length > 90) return false;
      return lbl.includes("scan ulang") || lbl.includes("scan diagnosis");
    });
    if (!cocok.length) return null;
    const terdalam = cocok.filter((el) => !cocok.some((anak) => anak !== el && el.contains(anak)));
    return temukanTargetInteraktif(terdalam[0] || cocok[0]);
  }

  function sedangLoadingScanDiLayar() {
    const txt = norm(teksHalamanTanpaBot());
    if (
      txt.includes("sedang memindai") ||
      txt.includes("memindai...") ||
      txt.includes("scanning...") ||
      txt.includes("menyiapkan hasil scan") ||
      txt.includes("mendiagnosis")
    ) {
      return true;
    }
    const spinners = [...document.querySelectorAll("[class*='spin'],[class*='loader'],[class*='loading'],[aria-busy='true']")].filter(
      (el) => !el.closest("#nafa-imperial-luxury-bot") && !el.closest("#nil-unit-monitor") && visible(el)
    );
    return spinners.length > 0;
  }

  function hasilScanUlangSudahSiapDiLayar() {
    if (sedangLoadingScanDiLayar()) return false;
    if (hasilScanMenyatakanBaikDanBelumPerluServis(document)) return true;
    if (cariTombolServisBodi() || cariTombolSelesaikanServis()) return true;
    const cekAngka = bodiDiBawah10Persen(document);
    if (cekAngka.persenBodi !== null || cekAngka.persenInterior !== null) return true;
    const txt = norm(teksHalamanTanpaBot());
    return txt.includes("hasil scan") || txt.includes("servis yang disarankan");
  }

  async function tungguHasilScanUlangSelesai(name = "", maxWaitMs = 25000) {
    const start = Date.now();
    let lastTick = 0;
    let sempatMulai = false;
    let loadingTerakhir = 0;

    await sleep(1100);

    while (Date.now() - start < maxWaitMs) {
      visibleCache = null;

      const sedangLoading = sedangLoadingScanDiLayar();
      const elapsed = Date.now() - start;

      if (sedangLoading) {
        sempatMulai = true;
        loadingTerakhir = Date.now();
      }

      const selesaiSetelahLoading =
        sempatMulai &&
        !sedangLoading &&
        Date.now() - loadingTerakhir >= 1400;

      const selesaiTanpaSpinner =
        !sempatMulai &&
        elapsed >= 5500 &&
        !sedangLoading &&
        hasilScanUlangSudahSiapDiLayar();

      if (selesaiSetelahLoading || selesaiTanpaSpinner) {
        await sleep(900);
        visibleCache = null;
        return true;
      }

      if (Date.now() - lastTick >= 1800) {
        const sisaDetik = Math.max(1, Math.ceil((maxWaitMs - elapsed) / 1000));
        message(
          name
            ? `Scan ulang ${name} masih jalan (${sisaDetik}d)...`
            : `Scan ulang masih jalan (${sisaDetik}d)...`
        );
        lastTick = Date.now();
      }
      await sleep(550);
    }

    visibleCache = null;
    return true;
  }

  async function evaluasiDanEksekusiBodiDiTempat(name = "", cekAngkaAwal = null) {
    if (!cfg.autoServisBodi10) return { diservis: false, infoText: "servis bodi mati", detailTertutup: false };
    await sleep(600);
    visibleCache = null;

    if (hasilScanMenyatakanBaikDanBelumPerluServis(document)) {
      return { diservis: false, infoText: "scan aman", detailTertutup: false };
    }

    let cekAngka = bodiDiBawah10Persen(document);
    if (cekAngka.avgBodi === null && cekAngkaAwal && cekAngkaAwal.avgBodi !== null) {
      cekAngka = cekAngkaAwal;
    }

    if (name && cekAngka.avgBodi !== null) {
      simpanCacheScanBodi(name, cekAngka);
    }

    let btnBodi = cariTombolServisBodi();
    for (let coba = 0; coba < 4 && !btnBodi; coba++) {
      await scrollKeAreaServisHasilScan();
      await sleep(550);
      visibleCache = null;
      const fresh = bodiDiBawah10Persen(document);
      if (fresh.avgBodi !== null) {
        cekAngka = fresh;
        if (name) simpanCacheScanBodi(name, cekAngka);
      }
      btnBodi = cariTombolServisBodi();
    }

    const infoAvg = cekAngka.avgBodi !== null ? `avg ${Math.round(cekAngka.avgBodi)}%` : "avg ?";

    if (cekAngka.semuaAngkaCukupAman || (cekAngka.avgBodi !== null && !cekAngka.layakServisBodi)) {
      return { diservis: false, infoText: `bodi aman (${infoAvg} > ${getBatasAvgBodi()}%)`, detailTertutup: false };
    }

    if (!btnBodi) {
      return { diservis: false, infoText: `bodi ${infoAvg} (tombol bodi tidak muncul)`, detailTertutup: false };
    }

    const judulKartu = (btnBodi.innerText || "Servis Bodi").replace(/\s+/g, " ").trim().slice(0, 48);
    picuKlikElemen(btnBodi);
    message(
      name
        ? `Bodi ${infoAvg} <=${getBatasAvgBodi()}% (${cekAngka.persenBodi ?? "?"}% / ${cekAngka.persenInterior ?? "?"}%): kerjakan ${judulKartu} ${name}`
        : `Bodi ${infoAvg} <=${getBatasAvgBodi()}%: kerjakan ${judulKartu}`
    );
    await sleep(800);
    await selesaikanServisLangsungDiTempat(judulKartu);

    await sleep(450);
    await selesaikanServisLangsungDiTempat(`${judulKartu} (lanjutan)`);

    if (name) {
      const key = norm(name);
      mapProsesServisBodiUnit[key] = Date.now();
      simpanCacheBodiSetelahServis(name);
    }
    return { diservis: true, infoText: `servis bodi ${infoAvg} selesai`, detailTertutup: false };
  }

  async function scanUlangDiTempatLaluCekBodiDiBawah10(name = "", cekAngkaAwal = null) {
    if (!cfg.autoServisBodi10) return { diservis: false, detailTertutup: false };
    sedangProsesScanUlangDanBodi = true;
    try {
      visibleCache = null;

      if (hasilScanMenyatakanBaikDanBelumPerluServis(document)) {
        if (name) {
          tandaiSudahDicekTanpaServis(name);
          tandaiSiapJalanLangsung(name);
        }
        message(`${name || "Unit"}: scan aman, tidak ada servis disarankan -> siap jalan`);
        return { diservis: false, detailTertutup: false };
      }

      let btnScanUlang = cariTombolScanUlang();
      for (let coba = 0; coba < 4 && !btnScanUlang; coba++) {
        await sleep(650);
        visibleCache = null;
        btnScanUlang = cariTombolScanUlang();
      }

      if (btnScanUlang) {
        const lblScan = (btnScanUlang.innerText || "Scan ulang").replace(/\s+/g, " ").trim().slice(0, 32);
        picuKlikElemen(btnScanUlang);
        message(name ? `Klik [${lblScan}] ${name} buat cek bodi...` : `Klik [${lblScan}] buat cek bodi...`);

        await tungguHasilScanUlangSelesai(name, 25000);
        await scrollKeAreaServisHasilScan();
        await sleep(600);
      } else {
        await tungguHasilScanUlangSelesai(name, 12000);
        await scrollKeAreaServisHasilScan();
        await sleep(450);
      }

      visibleCache = null;

      const resBodi = await evaluasiDanEksekusiBodiDiTempat(name, cekAngkaAwal);
      if (resBodi.diservis) {
        if (name) {
          const key = norm(name);
          const now = Date.now();
          mapProsesServisBodiUnit[key] = now;
          mapProsesServisUnit[key] = now - (cooldownTidakAdaServisMs - cooldownServisUnitMs);
          bersihkanHakServisLanjutan(name);
          bersihkanCekTanpaServis(name);
          tahanJalanSetelahServis(name, 15000);
          tandaiSiapJalanLangsung(name);
        }
        return { diservis: true, detailTertutup: false };
      }

      if (resBodi.infoText) {
        message(`${name || "Unit"}: ${resBodi.infoText}`);
      }
      return { diservis: false, detailTertutup: false };
    } finally {
      sedangProsesScanUlangDanBodi = false;
    }
  }

  function hasilScanSudahMunculDiLayar() {
    if (sedangLoadingScanDiLayar()) return false;
    if (hasilScanMenyatakanBaikDanBelumPerluServis(document)) return true;
    const txt = norm(teksHalamanTanpaBot());
    if (
      txt.includes("hasil scan") ||
      txt.includes("servis yang disarankan") ||
      txt.includes("rekomendasi") ||
      txt.includes("scan ulang")
    ) {
      return true;
    }
    const aksi = cariTombolAksiPerawatan();
    return Boolean(aksi.btnServisRingan || aksi.btnServisBerat || aksi.btnServisUmum || cariTombolServisBodi() || cariTombolSelesaikanServis());
  }

  async function tungguHasilScanMuncul(maxWaitMs = 15000, teksSebelumScan = "") {
    const start = Date.now();
    let sempatLoading = false;

    while (Date.now() - start < maxWaitMs) {
      visibleCache = null;

      if (sedangLoadingScanDiLayar()) {
        sempatLoading = true;
        await sleep(450);
        continue;
      }

      const teksSekarang = norm(teksHalamanTanpaBot());
      const hasilAda = hasilScanSudahMunculDiLayar();
      const hasilBerubah = teksSekarang !== teksSebelumScan;

      if (hasilAda && (sempatLoading || hasilBerubah)) {
        await sleep(500);
        visibleCache = null;

        if (!sedangLoadingScanDiLayar() && hasilScanSudahMunculDiLayar()) {
          return true;
        }
      }

      await sleep(450);
    }

    return false;
  }

  async function klikTombolScanDiagnosisJikaAda(name = "") {
    visibleCache = null;

    const btnScan = cariTombolScanDiagnosisLangsung();
    if (!btnScan) {
      message(name ? `SCAN TIDAK KETEMU di ${name}` : "SCAN TIDAK KETEMU");
      return { diklik: false, hasilMuncul: false };
    }

    const teksSebelumScan = norm(teksHalamanTanpaBot());
    const tag = (btnScan.tagName || "el").toLowerCase();
    const lblScan = (btnScan.innerText || "Scan diagnosis bus")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 32);

    picuKlikElemen(btnScan);
    message(
      name
        ? `Klik [${lblScan} <${tag}>] ${name}, nunggu hasil...`
        : `Klik [${lblScan} <${tag}>], nunggu hasil...`
    );

    const hasilMuncul = await tungguHasilScanMuncul(15000, teksSebelumScan);
    if (hasilMuncul) {
      await scrollKeAreaServisHasilScan();
    } else {
      message(
        name
          ? `Scan ${name}: hasil scan belum terkonfirmasi`
          : "Scan: hasil scan belum terkonfirmasi"
      );
    }

    visibleCache = null;
    return { diklik: true, hasilMuncul };
  }

  function tentukanGrupDariNamaUnit(label) {
    const clean = (label || "").replace(/[–—−‐‑‒-]/g, "-").replace(/\s+/g, " ").trim();
    const dashMatch = clean.match(/^(.+?)-(\d+)$/);
    if (dashMatch && dashMatch[1].trim()) return dashMatch[1].trim().toUpperCase();
    const kodeMatch = clean.match(/\b(HDD|HDDS|MHD|SHD|HC|ND|HD|DD|DDB|DDS|EV|MINI|AIR)\s*0*\d+\b/i);
    if (kodeMatch) return kodeMatch[1].toUpperCase();
    return "";
  }

  function discoverBusGroups(cachedCandidates = null) {
    const found = new Map();
    const busDashPattern = /^(.+?)[–—−‐‑‒-](\d+)$/;
    const kodeUnitPattern = /\b(?:HDD|HDDS|MHD|SHD|HC|ND|HD|DD|DDB|DDS|EV|MINI|AIR)\s*0*\d+\b/i;

    const labels = (cachedCandidates || ambilKandidatLabelUnit()).filter((el) => {
      const value = (el.textContent || "").replace(/\s+/g, " ").trim();
      return busDashPattern.test(value) || kodeUnitPattern.test(value);
    });

    for (const el of labels) {
      const busName = (el.textContent || "").replace(/\s+/g, " ").trim();
      const group = tentukanGrupDariNamaUnit(busName);
      if (!group) continue;
      if (!found.has(group)) found.set(group, new Set());
      found.get(group).add(busName);
    }

    if (found.size) {
      const old = new Set(selectedGroups);
      const changed =
        [...found.keys()].join("|") !== [...discoveredGroups.keys()].join("|") ||
        [...found].some(
          ([g, buses]) => [...buses].sort().join("|") !== [...(discoveredGroups.get(g) || [])].sort().join("|")
        );
      discoveredGroups = found;
      if (!groupsInitialized) {
        selectedGroups = new Set(found.has("ELECTRIC") ? ["ELECTRIC"] : [...found.keys()].slice(0, 1));
        groupsInitialized = true;
        saveGroups();
      } else {
        selectedGroups = new Set([...old].filter((g) => found.has(g)));
      }
      if (changed) renderGroups();
    }
    return found;
  }

  function renderGroups() {
    const host = $("#nil-groups");
    if (!host) return;
    host.innerHTML = "";
    if (!discoveredGroups.size) {
      host.textContent = "Belum ada nama armada yang terbaca";
      return;
    }
    for (const [group, buses] of discoveredGroups.entries()) {
      const label = document.createElement("label");
      label.className = "group";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = selectedGroups.has(group);
      input.addEventListener("change", () => {
        if (input.checked) selectedGroups.add(group);
        else selectedGroups.delete(group);
        saveGroups();
        busStates.clear();
        render(true);
      });
      const text = document.createElement("span");
      text.textContent = `${group} (${buses.size})`;
      label.append(input, text);
      host.appendChild(label);
    }
  }

  function pilihKandidatTombolPendek(elements, predikat, izinkanTandaTanya = false, maxLen = 95) {
    const cocok = elements.filter((el) => {
      const raw = (el.innerText || el.value || "").trim();
      if (!raw || raw.length > maxLen) return false;
      if (!izinkanTandaTanya && raw.includes("?")) return false;
      const lbl = norm(raw);
      if (!lbl) return false;
      if (!izinkanTandaTanya && /\b(apakah|ingin|akan|biaya|tarif|estimasi)\b/.test(lbl)) return false;
      return predikat(lbl, el);
    });
    if (!cocok.length) return null;

    const tombolAsli = cocok.filter((el) =>
      el.matches("button,[role='button'],input[type='button'],input[type='submit']")
    );
    const interaktif = tombolAsli.length
      ? tombolAsli
      : cocok.filter((el) => {
          if (el.matches("a,[onclick]")) return true;
          try {
            return getComputedStyle(el).cursor === "pointer";
          } catch (_) {
            return false;
          }
        });

    const pool = interaktif.length ? interaktif : cocok;
    const terdalam = pool.filter(
      (el) => !pool.some((anak) => anak !== el && el.contains(anak))
    );
    return terdalam[0] || pool[0];
  }

  function cariTombolScanDiagnosisLangsung() {
    const semuaElemen = [...document.querySelectorAll("button,[role='button'],a,div,span,p,label")].filter(
      (b) =>
        !b.closest("#nafa-imperial-luxury-bot") &&
        !b.closest("#nil-unit-monitor") &&
        !b.closest("nav, aside, [role='navigation']") &&
        visible(b) &&
        !(b.disabled || b.getAttribute("aria-disabled") === "true")
    );

    const cocok = semuaElemen.filter((el) => {
      const lbl = norm(el.innerText);
      if (!lbl || lbl.length > 90) return false;
      if (lbl.includes("scan ulang") || lbl.includes("hasil scan")) return false;
      return (
        lbl.includes("scan diagnosis bus") ||
        lbl.includes("scan diagnosis") ||
        lbl.includes("diagnosis bus") ||
        lbl === "scan" ||
        lbl.startsWith("scan ")
      );
    });

    if (!cocok.length) return null;
    const terdalam = cocok.filter((el) => !cocok.some((anak) => anak !== el && el.contains(anak)));
    const terbaik = terdalam[0] || cocok[0];
    return temukanTargetInteraktif(terbaik);
  }

  function cariTombolAksiPerawatan() {
    if (hasilScanMenyatakanBaikDanBelumPerluServis(document)) {
      return { btnScan: null, btnServisRingan: null, btnServisBerat: null, btnServisUmum: null };
    }
    const btnScan = cariTombolScanDiagnosisLangsung();
    const btnServisRingan = cariTombolServisRingan();
    const btnServisBerat = cariTombolServisBerat();
    const btnServisUmum = cariDariRootAtauDokumen(
      (lbl) =>
        !lbl.includes("selesaikan") &&
        !lbl.includes("percepat") &&
        !lbl.includes("servis bodi") &&
        !lbl.includes("servis body") &&
        !lbl.includes("scan diagnosis") &&
        !lbl.includes("scan ulang") &&
        bukanServisBodi(lbl) &&
        (/\b(servis\s*umum|servis|perbaikan|perbaiki|bengkel)\b/.test(lbl))
    );

    return { btnScan, btnServisRingan, btnServisBerat, btnServisUmum };
  }

  async function tungguTombolScanDiagnosisMuncul(name = "", maxWaitMs = 20000) {
    const start = Date.now();
    let lastTick = 0;

    while (Date.now() - start < maxWaitMs) {
      visibleCache = null;

      if (cariTombolScanDiagnosisLangsung()) {
        return true;
      }

      if (Date.now() - lastTick >= 1800) {
        const sisaDetik = Math.max(1, Math.ceil((maxWaitMs - (Date.now() - start)) / 1000));
        message(
          name
            ? `Nunggu Scan diagnosis bus ${name} (${sisaDetik}d)...`
            : `Nunggu Scan diagnosis bus (${sisaDetik}d)...`
        );
        lastTick = Date.now();
      }

      await sleep(500);
    }

    return false;
  }

  function cariTombolPercepatanServis() {
    return cariDariRootAtauDokumen(
      (lbl) => {
        if (/\b(nunggu|menunggu|batal|tidak|gak|nggak)\b/.test(lbl)) return false;
        return (
          /\bpercepat\b/.test(lbl) ||
          lbl.includes("percepatan") ||
          lbl.includes("selesaikan cepat") ||
          lbl.includes("selesaikan instan") ||
          lbl.includes("selesai instan") ||
          lbl.includes("bayar percepat")
        );
      },
      { izinkanYakin: false, maxLen: 240 }
    );
  }

  function cariTombolSelesaikanServis() {
    const btnPercepat = cariTombolPercepatanServis();
    if (btnPercepat) return btnPercepat;

    return cariDariRootAtauDokumen(
      (lbl) => {
        if (/\b(nunggu|menunggu|lain|belum|batal)\b/.test(lbl)) return false;
        return (
          lbl.includes("selesaikan sekarang") ||
          lbl.includes("selesaikan servis") ||
          lbl.includes("selesai servis") ||
          lbl.includes("selesai sekarang") ||
          lbl === "selesaikan" ||
          lbl === "selesai" ||
          lbl.includes("bayar servis")
        );
      },
      { izinkanYakin: false, maxLen: 200 }
    );
  }

  function cariTombolYakinLangsung() {
    visibleCache = null;
    const semuaEl = [...document.querySelectorAll("button,[role='button'],input[type='button'],input[type='submit'],a,div,span,p")].filter((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || el.closest("nav, aside, [role='navigation']")) return false;
      if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      const raw = (el.innerText || el.textContent || el.value || "").trim();
      if (!raw || raw.length > 48) return false;
      const low = norm(raw);
      return (
        low === "yakin?" ||
        low === "yakin" ||
        low === "ya, yakin" ||
        low === "oke, yakin" ||
        low === "yakin!"
      );
    });

    if (!semuaEl.length) return null;

    const kelihatan = semuaEl.filter(visible);
    const pool = kelihatan.length ? kelihatan : semuaEl;
    const terdalam = pool.filter((el) => !pool.some((anak) => anak !== el && el.contains(anak)));
    const target = terdalam[0] || pool[0];
    return temukanTargetInteraktif(target);
  }

  function cariTombolKonfirmasiYakin() {
    const yakinPasti = cariTombolYakinLangsung();
    if (yakinPasti) return yakinPasti;

    const semuaBtn = [...document.querySelectorAll("button,[role='button'],input[type='button'],input[type='submit'],a,div,span,p")].filter(
      (b) =>
        !b.closest("#nafa-imperial-luxury-bot") &&
        !b.closest("#nil-unit-monitor") &&
        !b.closest("nav, aside, [role='navigation']") &&
        visible(b) &&
        !(b.disabled || b.getAttribute("aria-disabled") === "true")
    );

    const yakinPersisAtauServis = pilihKandidatTombolPendek(
      semuaBtn,
      (lbl) => {
        if (/\b(nunggu|menunggu|batal|tidak|gak|nggak)\b/.test(lbl)) return false;
        if (lbl === "yakin" || lbl === "yakin?" || lbl === "ya, yakin" || lbl === "oke, yakin") return true;
        return (
          (lbl.includes("yakin") || lbl.startsWith("ya ") || lbl.startsWith("oke ")) &&
          (/\b(percepat|percepatan|servis\s*ringan|servis\s*berat|servis\s*umum|servis|perawatan|selesaikan|selesai)\b/.test(lbl) || lbl.endsWith("yakin"))
        );
      },
      true,
      120
    );
    if (yakinPersisAtauServis) return yakinPersisAtauServis;

    return pilihKandidatTombolPendek(
      semuaBtn,
      (lbl) => {
        if (/\b(nunggu|menunggu|batal|tidak|gak|nggak)\b/.test(lbl)) return false;
        return (
          lbl === "yakin" ||
          lbl === "yakin?" ||
          lbl === "ya" ||
          lbl === "iya" ||
          lbl === "ok" ||
          lbl === "oke" ||
          lbl === "lanjut" ||
          lbl === "konfirmasi" ||
          lbl === "ya, yakin" ||
          lbl === "oke, yakin" ||
          lbl === "yakin!" ||
          lbl.endsWith(" yakin") ||
          lbl.includes("konfirmasi") ||
          lbl.includes("lanjutkan")
        );
      },
      true,
      120
    );
  }

  async function tungguDanKlikTombol(pencariFn, labelTunggu, labelKlik, maxWaitMs = 8000) {
    const start = Date.now();
    let lastTick = 0;
    while (Date.now() - start < maxWaitMs) {
      visibleCache = null;
      const btn = pencariFn();
      if (btn) {
        const teksBtn = (btn.innerText || btn.value || "").replace(/\s+/g, " ").trim().slice(0, 48);
        picuKlikElemen(btn);
        visibleCache = null;
        message(`${labelKlik} [${teksBtn}]`);
        await sleep(550);
        return true;
      }
      if (labelTunggu && Date.now() - lastTick >= 1200) {
        message(labelTunggu);
        lastTick = Date.now();
      }
      await sleep(450);
    }
    return false;
  }

  async function selesaikanServisLangsungDiTempat(labelAksi = "Servis") {
    visibleCache = null;
    await sleep(450);
    await scrollKeAreaServisHasilScan();

    let adaAksi = false;
    let jumlahKonfirmasiTerklik = 0;

    for (let putaran = 0; putaran < 16; putaran++) {
      visibleCache = null;
      const btnYakin = cariTombolKonfirmasiYakin();
      const btnPercepat = cariTombolPercepatanServis();
      const btnSelesai = cariTombolSelesaikanServis();

      if (btnYakin) {
        jumlahKonfirmasiTerklik++;
        const teksYakin = (btnYakin.innerText || btnYakin.textContent || btnYakin.value || "Yakin?").replace(/\s+/g, " ").trim().slice(0, 48);
        picuKlikElemen(btnYakin);
        if (typeof btnYakin.click === "function") {
          try { btnYakin.click(); } catch (_) {}
        }
        visibleCache = null;
        message(`${labelAksi}: pencet #${jumlahKonfirmasiTerklik} [${teksYakin}]`);
        adaAksi = true;
        await sleep(650);
        continue;
      }

      if (btnPercepat) {
        jumlahKonfirmasiTerklik++;
        const teksPercepat = (btnPercepat.innerText || btnPercepat.value || "Percepat").replace(/\s+/g, " ").trim().slice(0, 48);
        picuKlikElemen(btnPercepat);
        visibleCache = null;
        message(`${labelAksi}: percepat #${jumlahKonfirmasiTerklik} [${teksPercepat}]`);
        adaAksi = true;
        await sleep(550);
        const btnKonfirmasiSetelahPercepat = cariTombolKonfirmasiYakin();
        if (btnKonfirmasiSetelahPercepat) {
          jumlahKonfirmasiTerklik++;
          const teksKonf = (btnKonfirmasiSetelahPercepat.innerText || btnKonfirmasiSetelahPercepat.value || "Yakin?").replace(/\s+/g, " ").trim().slice(0, 48);
          picuKlikElemen(btnKonfirmasiSetelahPercepat);
          if (typeof btnKonfirmasiSetelahPercepat.click === "function") {
            try { btnKonfirmasiSetelahPercepat.click(); } catch (_) {}
          }
          visibleCache = null;
          message(`${labelAksi}: konfirmasi percepatan #${jumlahKonfirmasiTerklik} [${teksKonf}]`);
          await sleep(650);
        }
        continue;
      }

      if (btnSelesai) {
        jumlahKonfirmasiTerklik++;
        const teksSelesai = (btnSelesai.innerText || btnSelesai.value || "Selesaikan sekarang").replace(/\s+/g, " ").trim().slice(0, 48);
        picuKlikElemen(btnSelesai);
        visibleCache = null;
        message(`${labelAksi}: pencet #${jumlahKonfirmasiTerklik} [${teksSelesai}]`);
        adaAksi = true;
        await sleep(650);
        continue;
      }

      await scrollKeAreaServisHasilScan();
      const ketemuKonfirmasiLanjutan = await tungguDanKlikTombol(
        () => cariTombolKonfirmasiYakin() || cariTombolPercepatanServis() || cariTombolSelesaikanServis(),
        `${labelAksi}: nunggu percepatan/konfirmasi #${jumlahKonfirmasiTerklik + 1}...`,
        `${labelAksi}: pencet #${jumlahKonfirmasiTerklik + 1}`,
        4200
      );
      if (ketemuKonfirmasiLanjutan) {
        jumlahKonfirmasiTerklik++;
        adaAksi = true;
        continue;
      }

      break;
    }

    return adaAksi;
  }

  function ekstrakBadgeAngkaDariElemen(el) {
    if (!el) return 0;
    const badgeEls = [...el.querySelectorAll("span,div,b,strong,i,sup")].filter((c) => {
      if (!visible(c)) return false;
      const t = (c.innerText || "").trim();
      if (!/^\d{1,3}$/.test(t)) return false;
      const val = Number(t);
      return val >= 1 && val <= 200;
    });
    if (badgeEls.length) {
      return Math.max(...badgeEls.map((c) => Number((c.innerText || "").trim())));
    }

    const raw = norm(el.innerText);
    const m = raw.match(/(?:insiden\s*&\s*mogok|insiden|mogok|kecelakaan)\s*(\d{1,3})\b/);
    return m ? Number(m[1]) : 0;
  }

  function cariMenuInsidenDanMogokDenganNotif() {
    const candidates = [...document.querySelectorAll("a,button,[role='button'],[role='menuitem'],li,div")].filter((el) => {
      if (el.closest("#nafa-imperial-luxury-bot") || el.closest("#nil-unit-monitor") || !visible(el)) return false;
      const raw = (el.innerText || "").trim();
      if (!raw || raw.length > 90) return false;
      const txt = norm(raw);
      return /\b(insiden\s*&\s*mogok|insiden dan mogok|insiden|mogok)\b/.test(txt);
    });

    const tersempit = candidates.filter((el) => !candidates.some((anak) => anak !== el && el.contains(anak)));
    for (const el of tersempit) {
      const jumlahNotif = ekstrakBadgeAngkaDariElemen(el);
      if (jumlahNotif > 0) {
        const clickable = el.matches("a,button,[role='button'],[role='menuitem']")
          ? el
          : (el.closest("a,button,[role='button'],[role='menuitem']") || el.querySelector("a,button,[role='button']") || el);
        return { el: clickable, jumlahNotif };
      }
    }
    return null;
  }

  function adaModalInsidenMogokTerbuka() {
    const txt = norm(teksHalamanTanpaBot());
    return (
      txt.includes("bus mogok di jalan") ||
      txt.includes("insiden darurat di jalan raya") ||
      txt.includes("pilih keputusan operasional")
    );
  }

  function tombolTidakTersediaAtauSedangJalan(btn, containerText) {
    const lbl = norm(btn.innerText);
    const parentText = norm(btn.parentElement?.innerText || "");
    const combined = `${lbl} ${parentText} ${containerText}`;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return true;
    if (/\b(sedang jalan|sedang bertugas|tidak tersedia|kosong|sibuk|habis|on duty|in use)\b/.test(lbl)) return true;
    if (/\b(servis car|service car)\b/.test(lbl) && /\b(sedang jalan|tidak tersedia|habis|kosong)\b/.test(combined) && !/\bkirim\b/.test(lbl)) {
      return true;
    }
    return false;
  }

  function adalahOpsiMekanikDiTempat(lbl) {
    return (
      /\bmekanik\s+di\s+tempat\b/.test(lbl) ||
      /\blanjut\s+jalan\b/.test(lbl) ||
      /\bperbaiki\s+di\s+tempat\b/.test(lbl) ||
      /\bperbaiki\s+disini\b/.test(lbl) ||
      /\bperbaiki\s+di\s+sini\b/.test(lbl)
    );
  }

  function cariElemenKlikOpsiMekanik(rootScope = document) {
    const candidates = [...rootScope.querySelectorAll("button,[role='button'],a,div,li,section")].filter((el) => {
      if (
        el.closest("#nafa-imperial-luxury-bot") ||
        el.closest("#nil-unit-monitor") ||
        el.closest("nav, aside, [role='navigation']") ||
        !visible(el)
      ) {
        return false;
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      const raw = (el.innerText || "").trim();
      if (!raw || raw.length > 260) return false;
      const lbl = norm(raw);
      if (lbl.includes("derek") || lbl.includes("perjalanan batal")) return false;
      return adalahOpsiMekanikDiTempat(lbl);
    });

    const leafCandidates = candidates.filter(
      (el) => !candidates.some((anak) => anak !== el && el.contains(anak))
    );

    for (const el of leafCandidates) {
      const clickable = el.matches("button,[role='button'],a")
        ? el
        : el.closest("button,[role='button'],a") || el;
      if (clickable && !clickable.disabled && clickable.getAttribute("aria-disabled") !== "true") {
        return clickable;
      }
    }
    return null;
  }

  function cariElemenServisCarAktif(rootScope = document, scopeText = "") {
    const candidates = [...rootScope.querySelectorAll("button,[role='button'],a,div,li,section")].filter((el) => {
      if (
        el.closest("#nafa-imperial-luxury-bot") ||
        el.closest("#nil-unit-monitor") ||
        el.closest("nav, aside, [role='navigation']") ||
        !visible(el)
      ) {
        return false;
      }
      const raw = (el.innerText || "").trim();
      if (!raw || raw.length > 320) return false;
      const lbl = norm(raw);
      return /\b(kirim\s+servis\s+car|servis\s+car|service\s+car|panggil\s+servis\s+car)\b/.test(lbl);
    });

    const leafCandidates = candidates.filter(
      (el) => !candidates.some((anak) => anak !== el && el.contains(anak))
    );

    for (const el of leafCandidates) {
      const clickable = el.matches("button,[role='button'],a")
        ? el
        : el.closest("button,[role='button'],a") || el;
      if (!clickable) continue;
      if (!tombolTidakTersediaAtauSedangJalan(clickable, scopeText)) {
        return clickable;
      }
    }
    return null;
  }

  async function jalankanInstruksiLaluPilihServisCarAtauPerbaiki(rootScope = document) {
    const scopeText = norm(rootScope.innerText || "");

    const semuaBtn = [...rootScope.querySelectorAll("button,[role='button'],a")].filter(
      (b) =>
        !b.closest("#nafa-imperial-luxury-bot") &&
        !b.closest("#nil-unit-monitor") &&
        !b.closest("nav, aside, [role='navigation']") &&
        visible(b) &&
        !(b.disabled || b.getAttribute("aria-disabled") === "true")
    );

    const btnInstruksi = semuaBtn.find((b) => {
      const lbl = norm(b.innerText);
      return /\b(instruksi|beri instruksi|berikan instruksi|tangani|proses|tindak lanjuti|evakuasi)\b/.test(lbl);
    });

    if (btnInstruksi) {
      picuKlikElemen(btnInstruksi);
      message("Insiden & Mogok -> jalankan instruksi");
      await tungguDanKlikTombol(cariTombolKonfirmasiYakin, "", "Insiden -> pencet", 3500);
      await sleep(600);
    }

    const postInstrText = norm(rootScope.innerText || "");
    const btnServisCar = cariElemenServisCarAktif(rootScope, postInstrText);
    const btnMekanikLanjut = cariElemenKlikOpsiMekanik(rootScope);

    const servisCarSedangJalan = /\b(servis car|service car)\b/.test(postInstrText) &&
      /\b(sedang jalan|tidak tersedia|kosong|sibuk|habis)\b/.test(postInstrText);

    if (btnServisCar && !servisCarSedangJalan) {
      picuKlikElemen(btnServisCar);
      message("Insiden/mogok -> pilih Kirim Servis Car");
      await tungguDanKlikTombol(cariTombolKonfirmasiYakin, "", "Servis Car -> pencet", 3500);
      await sleep(650);

      if (adaModalInsidenMogokTerbuka()) {
        const postText = norm(rootScope.innerText || "");
        const btnMekanikLanjutan = cariElemenKlikOpsiMekanik(rootScope);
        if (btnMekanikLanjutan && /\b(sedang jalan|tidak tersedia|kosong|sibuk|habis|gagal)\b/.test(postText)) {
          picuKlikElemen(btnMekanikLanjutan);
          message("Servis Car jalan -> Mekanik di tempat & lanjut jalan");
          await tungguDanKlikTombol(cariTombolKonfirmasiYakin, "", "Mekanik -> pencet", 3500);
          await sleep(650);
        }
      }
      return true;
    }

    if (btnMekanikLanjut) {
      picuKlikElemen(btnMekanikLanjut);
      message("Insiden/mogok -> Mekanik di tempat & lanjut jalan");
      await tungguDanKlikTombol(cariTombolKonfirmasiYakin, "", "Mekanik -> pencet", 3500);
      await sleep(650);
      return true;
    }

    return Boolean(btnInstruksi);
  }

  async function tanganiNotifInsidenDanMogok() {
    lepaskanLockJikaKadaluarsa();
    if (insidenBusy) return false;
    const notif = cariMenuInsidenDanMogokDenganNotif();
    const modalLangsung = adaModalInsidenMogokTerbuka();
    if (!notif && !modalLangsung) return false;

    insidenBusy = true;
    insidenStartedAt = Date.now();
    try {
      if (notif) {
        message(`Notif Insiden & Mogok (${notif.jumlahNotif}) -> buka menu`);
        picuKlikElemen(notif.el);
        await sleep(900);
      } else {
        message("Modal Insiden Mogok muncul -> tangani keputusan");
      }

      for (let putaran = 0; putaran < 4; putaran++) {
        const tertangani = await jalankanInstruksiLaluPilihServisCarAtauPerbaiki(document);
        if (!tertangani && !adaModalInsidenMogokTerbuka()) break;
        await sleep(450);
      }

      menuOpened = false;
      if (!adaModalInsidenMogokTerbuka() && cfg.autoOpenMenu) {
        await openMenu();
        await pastikanTabSemua();
      }
      return true;
    } finally {
      insidenBusy = false;
      insidenStartedAt = 0;
    }
  }

  function cariTombolSilangTutup() {
    const dialog = [...document.querySelectorAll("[role='dialog'], [aria-modal='true'], .modal")].reverse().find(visible);
    const scope = dialog || document;
    const semuaBtn = [...scope.querySelectorAll("button,[role='button'],a")].filter(
      (b) =>
        !b.closest("#nafa-imperial-luxury-bot") &&
        !b.closest("#nil-unit-monitor") &&
        !b.closest("nav, aside, [role='navigation']") &&
        visible(b) &&
        !(b.disabled || b.getAttribute("aria-disabled") === "true")
    );
    return semuaBtn.find((b) => {
      const lbl = norm(b.innerText);
      const aria = norm(b.getAttribute("aria-label"));
      const title = norm(b.getAttribute("title"));
      const cls = norm(typeof b.className === "string" ? b.className : "");
      return lbl === "×" || lbl === "✕" || lbl === "x" || lbl === "tutup" || lbl === "close" ||
        aria.includes("close") || aria.includes("tutup") || title.includes("close") || title.includes("tutup") ||
        cls.includes("close") || cls.includes("modal-close") || cls.includes("btn-close");
    }) || null;
  }

  async function tutupDanKembaliKeTabel(paksaTutup = false) {
    if (sedangProsesScanUlangDanBodi && !paksaTutup) return;
    visibleCache = null;
    poolCache = null;
    const btnSilang = cariTombolSilangTutup();
    if (btnSilang) {
      picuKlikElemen(btnSilang);
      await sleep(JEDA_SETELAH_TUTUP_DETAIL_MS);
    }
    await pastikanTabSemua();
    await sleep(350);
    visibleCache = null;
  }

  async function bukaUlangDetailUnitSetelahServisUmum(name) {
    if (!name) return false;

    message(`Tutup detail ${name} pasca servis umum, buka lagi...`);
    await tutupDanKembaliKeTabel(true);
    await sleep(650);
    visibleCache = null;

    const poolFresh = ambilKandidatLabelUnit(true);
    let infoFresh = cariBarisDanDetailServis(name, poolFresh);

    if (!infoFresh?.btnDetail) {
      await pastikanTabSemua();
      await sleep(450);
      visibleCache = null;
      infoFresh = cariBarisDanDetailServis(
        name,
        ambilKandidatLabelUnit(true)
      );
    }

  if (!infoFresh?.btnDetail) {
  tandaiPendingScan(
    name,
    "Tombol Detail belum ditemukan",
    "pasca-umum"
  );
  return false;
}

    await klikDetailSantai(
      infoFresh.btnDetail,
      `${name} (${infoFresh.persen ?? "?"}%)`,
      "Buka Ulang Pasca Umum"
    );

    const siapScan = await tungguTombolScanDiagnosisMuncul(name, 20000);

   
if (!siapScan) {
  tandaiPendingScan(
    name,
    "Tombol Scan diagnosis belum muncul",
    "pasca-umum"
  );
  return false;
}

const resScan = await klikTombolScanDiagnosisJikaAda(name);

if (!resScan.hasilMuncul) {
  tandaiPendingScan(
    name,
    "Hasil scan diagnosis belum terkonfirmasi",
    "pasca-umum"
  );
  return false;
}

await scrollKeAreaServisHasilScan();
visibleCache = null;
bersihkanPendingScan(name);

return true;

  }


  async function pulihkanJikaNyangkut() {
    message("Terdeteksi nyangkut di luar armada -> pemulihan");
    visibleCache = null;
    poolCache = null;
    const btnSilang = cariTombolSilangTutup();
    if (btnSilang) {
      picuKlikElemen(btnSilang);
      await sleep(450);
    }
    await pastikanTabSemua();
    discoverBusGroups(ambilKandidatLabelUnit(true));
    if (!discoveredGroups.size && cfg.autoOpenMenu) {
      menuOpened = false;
      await openMenu();
    }
    nyangkutCount = 0;
  }

  async function prosesSiklusServisTerpadu(senyap = true, cachedCandidates = null) {
    if (servisBusy) return false;
    const aktifServisUmum = Boolean(cfg.autoServis80);
    const aktifServisBodi = Boolean(cfg.autoServisBodi10);
    if (!aktifServisUmum && !aktifServisBodi) return false;

    const targets = selectedBusNames();
    if (!targets.length) {
      if (!senyap) message("Pilih grup armada dulu sebelum cek servis");
      return false;
    }

    servisBusy = true;
    try {
      if (await tanganiNotifInsidenDanMogok()) {
        return true;
      }

      const pool = cachedCandidates || ambilKandidatLabelUnit();

// Hanya evaluasi unit yang memang perlu: lewati yang menunggu jadwal ulang, yang masih
// cooldown, dan yang baru berangkat (belum mungkin sudah pulang).
const sekarangEval = Date.now();
const MIN_DURASI_PP_MS = 8 * 60 * 1000;
const kandidatEval = targets.filter((n) => {
  const p = pendingScan(n);
  if (p) return sekarangEval >= p.nextRetryAt;
  if (sedangCooldownCekUlangTanpaServis(n) && !bodiPerluDicek(n)) return false;
  const terakhir = lastDispatchByRoute.get(`__unit__:${norm(n)}`) || 0;
  return !(terakhir && sekarangEval - terakhir < MIN_DURASI_PP_MS);
});

// Kelompokkan elemen label per nama unit dalam satu putaran (bukan disaring ulang per unit).
const kunciTarget = new Map(kandidatEval.map((n) => [norm(n), n]));
const poolPerNama = new Map();
for (const el of pool) {
  if (!visible(el)) continue;
  const raw = el.textContent || "";
  let kunci = norm(raw);
  if (!kunciTarget.has(kunci)) {
    if (raw.length > 90) continue;
    kunci = norm(raw.split(/\r?\n/)[0] || "");
    if (!kunciTarget.has(kunci)) continue;
  }
  if (!poolPerNama.has(kunci)) poolPerNama.set(kunci, []);
  poolPerNama.get(kunci).push(el);
}
const infoMap = new Map();
for (const n of kandidatEval) {
  infoMap.set(n, cariBarisDanDetailServis(n, poolPerNama.get(norm(n)) || [], pool));
}
const skorKondisi = (n) => {
  const p = infoMap.get(n)?.persen;
  // Kondisi efektif = kondisi nyata dikurangi bonus lama menunggu, supaya unit yang lama ditahan
  // (mis. 89%) bisa menyalip unit yang baru pulang dengan kondisi sedikit lebih rendah.
  return aktifServisUmum && typeof p === "number" && p <= getBatasServisUnit(n) ? p - bonusTahan(n) : 1000;
};

const targetsTerurut = [...kandidatEval].sort((a, b) => {
  const pendingA = pendingScan(a);
  const pendingB = pendingScan(b);

  // Unit pending yang sudah waktunya dicek didahulukan.
  const siapA = pendingA && Date.now() >= pendingA.nextRetryAt;
  const siapB = pendingB && Date.now() >= pendingB.nextRetryAt;

  if (siapA && !siapB) return -1;
  if (!siapA && siapB) return 1;

  // Unit yang butuh servis umum: kondisi terendah paling dulu (paling berisiko mogok).
  const kondisiA = skorKondisi(a);
  const kondisiB = skorKondisi(b);
  if (kondisiA !== kondisiB) return kondisiA - kondisiB;

  const tglA = lastDispatchByRoute.get(`__unit__:${norm(a)}`) || 0;
  const tglB = lastDispatchByRoute.get(`__unit__:${norm(b)}`) || 0;

  const belumJalanA = tglA === 0 ? 0 : 1;
  const belumJalanB = tglB === 0 ? 0 : 1;

  if (belumJalanA !== belumJalanB) {
    return belumJalanA - belumJalanB;
  }

  return tglA - tglB;
});
     for (const name of targetsTerurut) {
  const pending = pendingScan(name);
const pendingPascaUmum = pending?.tahap === "pasca-umum";

  // Kalau belum waktunya mencoba ulang, lewati dulu.
  if (pending && Date.now() < pending.nextRetryAt) continue;

  // Unit pending tidak boleh terhalang cooldown biasa.
  const umumDilewati = !pending && sedangCooldownCekUlangTanpaServis(name);
  if (umumDilewati && !bodiPerluDicek(name)) continue;

  const cooldownKey = norm(name);
        const info = infoMap.get(name);

if (!info || info.statusText === "berjalan" || info.statusText === "servicing") {
  if (pending) {
    pending.nextRetryAt = Date.now() + JEDA_ULANG_SCAN_PENDING_MS;
  }
  continue;
}

        const cachedBodi = ambilCacheScanBodi(name);
        const bolehLanjutan = punyaHakServisLanjutan(name);
        const perluCekUmum =
  aktifServisUmum &&
  !pendingPascaUmum &&
  !umumDilewati &&
  ((info.persen !== null && info.persen <= getBatasServisUnit(name)) || bolehLanjutan);

        const bodiSudahDiketahuiAman = Boolean(
          cachedBodi &&
          cachedBodi.avgBodi !== null &&
          cachedBodi.avgBodi > getBatasAvgBodi() &&
          ambilJumlahPp(name) - (cachedBodi.ppSaatScan || 0) < getCekBodiTiapN()
        );

        const perluCekBodiSaja =
  !perluCekUmum &&
  aktifServisBodi &&
  !bodiSudahDiketahuiAman;

        if (!perluCekUmum && !perluCekBodiSaja && !pending) {
  bersihkanHakServisLanjutan(name);
  if (!umumDilewati) bersihkanCekTanpaServis(name);
  continue;
}

      
if (
  !pending &&
  perluCekBodiSaja &&
  mapProsesServisBodiUnit[cooldownKey] &&
  Date.now() - mapProsesServisBodiUnit[cooldownKey] < cooldownServisBodiMs
) {
  continue;
}


        await klikDetailSantai(info.btnDetail, `${name} (${info.persen ?? "?"}%)`, "Siklus Servis");
        const siapScan = await tungguTombolScanDiagnosisMuncul(name, 20000);

        if (await tanganiNotifInsidenDanMogok()) {
          await tutupDanKembaliKeTabel(true);
          return true;
        }

       if (!siapScan) {
  tandaiPendingScan(name, "Tombol Scan diagnosis belum muncul");
  await tutupDanKembaliKeTabel(true);
  message(`${name}: scan belum siap -> ditahan dan akan dicoba ulang`);
  return true;
}

const resScan = await klikTombolScanDiagnosisJikaAda(name);

if (!resScan.hasilMuncul) {
  tandaiPendingScan(name, "Hasil scan diagnosis belum terkonfirmasi");
  await tutupDanKembaliKeTabel(true);
  message(`${name}: hasil scan belum muncul -> ditahan dan akan dicoba ulang`);
  return true;
}

await scrollKeAreaServisHasilScan();
visibleCache = null;
bersihkanPendingScan(name);

        const cekBodiPertama = bodiDiBawah10Persen(document);
        if (cekBodiPertama.avgBodi !== null) {
          simpanCacheScanBodi(name, cekBodiPertama);
        }

        if (hasilScanMenyatakanBaikDanBelumPerluServis(document)) {
          mapProsesServisUnit[cooldownKey] = Date.now();
          tandaiSudahDicekTanpaServis(name);
          bersihkanHakServisLanjutan(name);
          tandaiSiapJalanLangsung(name);
          await tutupDanKembaliKeTabel(true);
          message(`${name}: scan aman, tidak ada servis disarankan -> prioritas jalan`);
          return false;
        }

        let adaServisDikerjakan = false;
        let adaBodiDikerjakan = false;
        let lewatiScanUlang = false;

        sedangProsesScanUlangDanBodi = true;
        try {
          const pilihTargetUmum = () => {
            const a = perluCekUmum ? cariTombolAksiPerawatan() : null;
            return a ? (a.btnServisRingan || a.btnServisBerat || a.btnServisUmum) : null;
          };
          let targetServisPertama = pilihTargetUmum();

          // Tombol servis kadang telat muncul setelah hasil scan tampil: tunggu lalu cari lagi.
          if (perluCekUmum && !targetServisPertama) {
            for (let i = 0; i < 6 && !targetServisPertama; i++) {
              await sleep(700);
              visibleCache = null;
              await scrollKeAreaServisHasilScan();
              targetServisPertama = pilihTargetUmum();
            }
          }

          // Tetap tidak ketemu: jangan dianggap "sudah dicek". Tahan dan coba lagi (maks 3x).
          if (perluCekUmum && !targetServisPertama) {
            const gagal = (mapGagalTombolUmum.get(cooldownKey) || 0) + 1;
            if (gagal < 3) {
              mapGagalTombolUmum.set(cooldownKey, gagal);
              tandaiPendingScan(name, "Tombol servis umum belum muncul", "awal");
              await tutupDanKembaliKeTabel(true);
              message(`${name}: tombol servis umum belum muncul -> dicoba ulang (${gagal}/3)`);
              return true;
            }
            mapGagalTombolUmum.delete(cooldownKey);
            bersihkanPendingScan(name);
            message(`${name}: tombol servis umum tidak ditemukan -> dilewati`);
          }

          if (targetServisPertama) {
            mapGagalTombolUmum.delete(cooldownKey);
            const namaServis1 = (targetServisPertama.innerText || "Servis")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 44);

            picuKlikElemen(targetServisPertama);
            visibleCache = null;
            message(`Servis #1 [${namaServis1}]: ${name}`);
            await sleep(700);
            await selesaikanServisLangsungDiTempat(namaServis1);
            adaServisDikerjakan = true;
            await sleep(800);
            visibleCache = null;

            // Bodi sudah terbaca aman di scan pertama (atau servis bodi mati): tidak perlu
            // buka ulang detail + scan ulang. Game sendiri menahan unit selama masih diservis.
            const bodiPastiAman =
              !aktifServisBodi ||
              (cekBodiPertama.avgBodi !== null && cekBodiPertama.avgBodi > getBatasAvgBodi());

            if (bodiPastiAman) {
              lewatiScanUlang = true;
              message(`${name}: servis umum selesai -> langsung siap jalan`);
            } else {
              const scanUlangPascaUmumBerhasil = await bukaUlangDetailUnitSetelahServisUmum(name);
              if (!scanUlangPascaUmumBerhasil) {
                await tutupDanKembaliKeTabel(true);
                message(`${name}: scan pasca servis umum gagal -> keberangkatan DITAHAN`);
                return true;
              }
            }
          }

          if (!lewatiScanUlang && (adaServisDikerjakan || aktifServisBodi)) {
            await scrollKeAreaServisHasilScan();
            visibleCache = null;
            const cekBodiSebelumScan = bodiDiBawah10Persen(document);
            const bodiJelasAman =
              !adaServisDikerjakan &&
              cekBodiSebelumScan.avgBodi !== null &&
              !cekBodiSebelumScan.layakServisBodi;

            if (!bodiJelasAman) {
              const resScanUlang = await scanUlangDiTempatLaluCekBodiDiBawah10(name, cekBodiSebelumScan);
              adaBodiDikerjakan = Boolean(resScanUlang?.diservis);

              if (!adaBodiDikerjakan && aktifServisBodi) {
                await scrollKeAreaServisHasilScan();
                visibleCache = null;
                const cekBodiPascaScan = bodiDiBawah10Persen(document);
const btnBodiLanjutan = cekBodiPascaScan.layakServisBodi ? cariTombolServisBodi() : null;
                if (btnBodiLanjutan) {
                  const namaBodi = (btnBodiLanjutan.innerText || "Servis Bodi")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 44);
                  picuKlikElemen(btnBodiLanjutan);
                  visibleCache = null;
                  message(`Servis #2 [${namaBodi}] setelah scan ulang: ${name}`);
                  await sleep(700);
                  await selesaikanServisLangsungDiTempat(namaBodi);
                  adaBodiDikerjakan = true;
                  simpanCacheBodiSetelahServis(name);
                }
              }
            } else {
              message(`${name}: bodi avg ${Math.round(cekBodiSebelumScan.avgBodi)}% > ${getBatasAvgBodi()}% (aman)`);
            }
          }
        } finally {
          sedangProsesScanUlangDanBodi = false;
        }

        const now = Date.now();
        mapProsesServisUnit[cooldownKey] = (adaServisDikerjakan || adaBodiDikerjakan)
          ? now - (cooldownTidakAdaServisMs - cooldownServisUnitMs)
          : now;
        if (perluCekBodiSaja || adaBodiDikerjakan) {
          mapProsesServisBodiUnit[cooldownKey] = now;
        }
        // Hitung ke N servis umum hanya kalau memang ada pengecekan/servis umum (bukan cek bodi saja).
        if (perluCekUmum || adaServisDikerjakan) tandaiSudahDicekTanpaServis(name);
        tahanJalanSetelahServis(name, 15000);
        bersihkanHakServisLanjutan(name);
        tandaiSiapJalanLangsung(name);
        if (tampilanDetailMasihTerbuka()) {
          await tutupDanKembaliKeTabel(true);
        }
        return adaServisDikerjakan || adaBodiDikerjakan || perluCekBodiSaja;
      }

      if (!senyap) {
        message(`Tidak ada unit <=${getBatasServisUmum()}% atau bodi avg <=${getBatasAvgBodi()}% yang perlu diservis`);
      }
      return false;
    } finally {
      servisBusy = false;
      sedangProsesScanUlangDanBodi = false;
    }
  }

  function hitungSisaJedaRute(ruteKey, jedaRuteSamaMs) {
    if (!ruteKey || jedaRuteSamaMs <= 0) return 0;
    const waktuTerakhir = lastDispatchByRoute.get(ruteKey) || 0;
    if (!waktuTerakhir) return 0;
    const sisa = jedaRuteSamaMs - (Date.now() - waktuTerakhir);
    return sisa > 0 ? sisa : 0;
  }

  async function scan() {
    lepaskanLockJikaKadaluarsa();
    bersihkanPrioritasKadaluarsa();
    if (pausedForLogin || busy || servisBusy || refreshBusy || insidenBusy || sedangProsesScanUlangDanBodi) return;
    busy = true;
    visibleCache = new WeakMap();
    poolCache = null;
    const petaInfoRute = new Map();
    const snapshotUnit = [];

    try {
      if (loginDetected()) {
        pausedForLogin = true;
        nyangkutCount = 0;
        message("Halaman login terdeteksi", "Login diperlukan; gunakan autofill browser");
        return;
      }

      if (await tanganiNotifInsidenDanMogok()) {
        return;
      }

      if (!menuOpened && cfg.autoOpenMenu) {
        if (await openMenu()) message("Menu Armada Bus dibuka");
        else message("Mencari menu Armada Bus");
        return;
      }

      const bodyText = teksHalamanTanpaBot();
      if (/tidak ada bus dengan status ini/i.test(bodyText)) {
        await pastikanTabSemua();
      }

      const cachedCandidates = ambilKandidatLabelUnit(true);
      const foundGroups = discoverBusGroups(cachedCandidates);
      if (!foundGroups.size) {
        nyangkutCount++;
        if (nyangkutCount >= batasSiklusNyangkut) {
          await pulihkanJikaNyangkut();
          return;
        }
        message(`Armada belum terbaca (cek nyangkut ${nyangkutCount}/${batasSiklusNyangkut})`);
        return;
      }
      nyangkutCount = 0;

// Periksa ulang unit pending jika waktunya sudah tiba,
// tanpa menghentikan keberangkatan unit lainnya.
if (
  mapPendingScanUnit.size > 0 &&
  (cfg.autoServis80 || cfg.autoServisBodi10)
) {
  const adaPendingSiapDicek = [...mapPendingScanUnit.values()]
    .some((item) => Date.now() >= item.nextRetryAt);

    if (adaPendingSiapDicek) {
    await prosesSiklusServisTerpadu(
      true,
      cachedCandidates
    );
  }
}

      const dispatchQueue = await buildDispatchQueueByRoute(cachedCandidates, true);
      if (!dispatchQueue.length) {
        message("Pilih minimal satu grup armada");
        return;
      }

      const jedaRuteSama = Number(cfg.perUnitDelayMs) || DEFAULTS.perUnitDelayMs;
      const jedaBedaRute = Number(cfg.diffRouteDelayMs) || DEFAULTS.diffRouteDelayMs;

      let adaBarisValid = false;
      let adaStandby = false;
      let alasanTertahan = "";
      const kandidatSiapJalan = [];

     for (const name of dispatchQueue) {
  const pending = pendingScan(name);
const pendingPascaUmum = pending?.tahap === "pasca-umum";

  if (pending || sedangDitahanJalan(name) || punyaHakServisLanjutan(name)) {
    alasanTertahan = pending
      ? `Menunggu scan ulang: ${name}`
      : `Ditahan pasca servis: ${name}`;

    snapshotUnit.push({
      name,
      kategori: "KETAHAN",
      badge: `${pending ? "PENDING SCAN" : "DITAHAN"} • ${ambilJumlahPp(name)} PP`,
      alasan: pending
        ? `${pending.alasan}; menunggu scan ulang`
        : "Ditahan sementara pasca servis"
    });

    continue;
  }

        const t = strictRow(name, cachedCandidates);
        if (!t) {
          busStates.delete(name);
          snapshotUnit.push({
            name,
            kategori: "AKTIF",
            badge: `BERJALAN/SERVIS • ${ambilJumlahPp(name)} PP`,
            alasan: "Tidak ada tombol Jalan di baris (unit sedang berjalan/servis, atau baris tidak terbaca)"
          });
          continue;
        }
        adaBarisValid = true;
        if (typeof t.persen === "number") mapPersenTerakhir.set(norm(name), t.persen);
        catatTurunKondisi(name, t);

        const cooldownKey = norm(name);
        const waktuServisTerakhir = mapProsesServisUnit[cooldownKey] || 0;
        const baruDiservis = waktuServisTerakhir && (Date.now() - waktuServisTerakhir < verifikasiServisMs);

        if (t.statusText === "servicing" || t.statusText === "berjalan") {
          mapTahanSejak.delete(norm(name));
        }

        if (t.statusText === "servicing") {
          hapusPrioritasJalan(name);
          busStates.set(name, { phase: "servicing", due: 0 });
          alasanTertahan = `Unit lagi diservis: ${name}`;
          snapshotUnit.push({ name, kategori: "AKTIF", badge: `SERVIS • ${ambilJumlahPp(name)} PP`, alasan: "Sedang dalam proses servis" });
          continue;
        }

        if (baruDiservis && t.statusText !== "berjalan") {
          alasanTertahan = `Mastiin status servis: ${name}`;
          snapshotUnit.push({ name, kategori: "AKTIF", badge: `VERIFIKASI • ${ambilJumlahPp(name)} PP`, alasan: "Memastikan status setelah servis" });
          continue;
        }

        if (t.statusText === "berjalan") {
          hapusPrioritasJalan(name);
          busStates.set(name, { phase: "running", due: 0 });
          snapshotUnit.push({ name, kategori: "AKTIF", badge: `BERJALAN • ${ambilJumlahPp(name)} PP`, alasan: "Sedang beroperasi di rute" });
          continue;
        }

        if (
          t.persen !== null &&
          t.persen <= getBatasServisUnit(name) &&
          !sedangCooldownCekUlangTanpaServis(name)
        ) {
          if (!mapTahanSejak.has(norm(name))) mapTahanSejak.set(norm(name), Date.now());
          alasanTertahan = `${name}: kondisi ${t.persen}% — ditahan, tunggu giliran servis`;
          snapshotUnit.push({
            name,
            kategori: "KETAHAN",
            badge: `KETAHAN • ${ambilJumlahPp(name)} PP`,
            alasan: `Kondisi ${t.persen}% (nunggu giliran cek servis)`
          });
          continue;
        }

        if (t.statusText !== "standby") {
          snapshotUnit.push({ name, kategori: "KETAHAN", badge: `STATUS • ${ambilJumlahPp(name)} PP`, alasan: `Status baris: ${t.statusText || "tidak jelas"}` });
          continue;
        }

        adaStandby = true;
        const state = busStates.get(name) || { phase: "idle", due: 0 };

        if (state.phase === "unknown" || state.phase === "running" || state.phase === "servicing") {
          state.phase = "idle";
          state.due = 0;
        }

        if (state.phase === "retry" && Date.now() < state.due) {
          alasanTertahan = `Menunggu konfirmasi jalan: ${name}`;
          snapshotUnit.push({ name, kategori: "KETAHAN", badge: `KONFIRMASI • ${ambilJumlahPp(name)} PP`, alasan: `Menunggu konfirmasi jalan (${fmt(state.due - Date.now())})` });
          continue;
        }

        if (state.phase !== "standby" && state.phase !== "retry") {
          const sekarang = Date.now();
          const dueBaru = sekarang + cfg.standbyDelayMs;
          busStates.set(name, {
            phase: "standby",
            due: dueBaru,
            standbySince: sekarang
          });
          alasanTertahan = `Siap jalan (${name}) dalam ${fmt(dueBaru - sekarang)}`;
          snapshotUnit.push({ name, kategori: "KETAHAN", badge: `STANDBY • ${ambilJumlahPp(name)} PP`, alasan: `Masuk standby, siap dalam ${fmt(dueBaru - sekarang)}` });
          continue;
        }

        if (!state.standbySince) {
          state.standbySince = Date.now();
          busStates.set(name, state);
        }

        if (Date.now() < state.due) {
          alasanTertahan = `Nunggu standby ${name} (${fmt(state.due - Date.now())})`;
          snapshotUnit.push({ name, kategori: "KETAHAN", badge: `STANDBY • ${ambilJumlahPp(name)} PP`, alasan: `Nunggu standby sisa ${fmt(state.due - Date.now())}` });
          continue;
        }

        const unitNorm = norm(name);
        const ruteTerbaca = ekstrakRuteSinkronDariBaris(t, name);
        const ruteCache = mapRuteLengkapUnit.get(unitNorm)?.rute || "";
        const ruteUnit = ruteTerbaca || ruteCache || lastRouteByUnit.get(unitNorm) || "";

        if (ruteTerbaca) {
          mapRuteLengkapUnit.set(unitNorm, { rute: ruteTerbaca, ts: Date.now() });
          lastRouteByUnit.set(unitNorm, ruteTerbaca);
        }

        const ruteKeySekarang = normalisasiKunciRute(ruteUnit);

        if (!ruteKeySekarang) {
          alasanTertahan = `Rute ${name} belum terbaca, keberangkatan ditahan`;
          snapshotUnit.push({ name, kategori: "KETAHAN", badge: `RUTE KOSONG • ${ambilJumlahPp(name)} PP`, alasan: "Rute belum terbaca, keberangkatan ditahan" });
          continue;
        }

        const sisaJedaRute = hitungSisaJedaRute(ruteKeySekarang, jedaRuteSama);
        const mapKeyInfo = ruteKeySekarang;
        const labelRuteTampil = ruteUnit.toLowerCase();

        if (!petaInfoRute.has(mapKeyInfo)) {
          petaInfoRute.set(mapKeyInfo, {
            label: labelRuteTampil,
            key: ruteKeySekarang,
            unitNorm,
            sisaMs: sisaJedaRute,
            units: []
          });
        }

        const entryRute = petaInfoRute.get(mapKeyInfo);
        entryRute.units.push(name);
        if (sisaJedaRute > entryRute.sisaMs) {
          entryRute.sisaMs = sisaJedaRute;
        }

        if (sisaJedaRute > 0) {
          alasanTertahan = `Rute ${ruteKeySekarang} nahan jeda rute sama (${fmt(sisaJedaRute)})`;
          snapshotUnit.push({
            name,
            kategori: "KETAHAN",
            badge: `JEDA RUTE • ${ambilJumlahPp(name)} PP`,
            alasan: `Jeda rute sama (${ruteKeySekarang}) sisa ${fmt(sisaJedaRute)}`
          });
          continue;
        }

        if (
          lastDispatchedRouteKey &&
          ruteKeySekarang !== lastDispatchedRouteKey &&
          lastDispatchAt > 0
        ) {
          const sisaJedaBedaRute = jedaBedaRute - (Date.now() - lastDispatchAt);
          if (sisaJedaBedaRute > 0) {
            alasanTertahan = `Rute berbeda menunggu ${fmt(sisaJedaBedaRute)}`;
            snapshotUnit.push({
              name,
              kategori: "KETAHAN",
              badge: `JEDA BEDA • ${ambilJumlahPp(name)} PP`,
              alasan: `Jeda rute berbeda sisa ${fmt(sisaJedaBedaRute)}`
            });
            continue;
          }
        }

        const tglTerakhir = lastDispatchByRoute.get(`__unit__:${unitNorm}`) || 0;
        const infoGiliran = tglTerakhir === 0
          ? "Belum jalan di sesi ini (prioritas tinggi)"
          : `Terakhir jalan ${fmt(Date.now() - tglTerakhir)} lalu`;

        kandidatSiapJalan.push({
          name,
          t,
          ruteKeySekarang,
          ruteUnit,
          unitNorm,
          terakhirJalanUnit: tglTerakhir,
          waktuMenungguSejak: busStates.get(name)?.standbySince || Date.now()
        });

        snapshotUnit.push({
          name,
          kategori: "SIAP",
          badge: `SIAP • ${ambilJumlahPp(name)} PP`,
          alasan: `[${ruteUnit}] • ${infoGiliran}`
        });
      }

      lastUnitStatusList = snapshotUnit;
      perbaruiJatahOtomatis();

      if (
     (cfg.autoServis80 || cfg.autoServisBodi10) &&
     jumlahBerangkatSejakServis >= getKuotaBerangkatSebelumServis()
   ) {
     jumlahBerangkatSejakServis = 0;
     const jatahServis = getJumlahUnitServisPerJatah();
     for (let i = 0; i < jatahServis; i++) {
       const adaSiklusJatah = await prosesSiklusServisTerpadu(true, cachedCandidates);
       if (!adaSiklusJatah) break;
     }
     return;
   }

      if (kandidatSiapJalan.length) {
        kandidatSiapJalan.sort((a, b) => {
          const selisihTerakhirJalan = a.terakhirJalanUnit - b.terakhirJalanUnit;
          if (selisihTerakhirJalan !== 0) {
            return selisihTerakhirJalan;
          }

          const selisihWaktu = a.waktuMenungguSejak - b.waktuMenungguSejak;
          if (selisihWaktu !== 0) {
            return selisihWaktu;
          }

          const aBeda = a.ruteKeySekarang && a.ruteKeySekarang !== lastDispatchedRouteKey ? 0 : 1;
          const bBeda = b.ruteKeySekarang && b.ruteKeySekarang !== lastDispatchedRouteKey ? 0 : 1;
          return aBeda - bBeda;
        });

        // Mode gebrak: berangkatkan beberapa unit siap sekaligus dalam satu scan (maks "berangkatPerScan"),
        // tetap menghormati jeda rute sama (satu unit per rute per gelombang) dan kuota servis.
        const maksGelombang = Math.max(1, Math.min(20, Math.floor(Number(cfg.berangkatPerScan)) || 1));
        const ruteDalamGelombang = new Set();
        const adaServisAktif = Boolean(cfg.autoServis80 || cfg.autoServisBodi10);
        let terkirimGelombang = 0;

        for (const calon of kandidatSiapJalan) {
          if (terkirimGelombang >= maksGelombang) break;
          let terpilih = calon;
          if (terkirimGelombang > 0) {
            if (adaServisAktif && jumlahBerangkatSejakServis >= getKuotaBerangkatSebelumServis()) break;
            if (jedaRuteSama > 0 && calon.ruteKeySekarang && ruteDalamGelombang.has(calon.ruteKeySekarang)) continue;
            // Game bisa menggambar ulang tabel setelah klik sebelumnya: ambil tombol yang terbaru.
            const segar = strictRow(calon.name, ambilKandidatLabelUnit(true));
            if (!segar || segar.statusText !== "standby" || !segar.button || !segar.button.isConnected) continue;
            terpilih = { ...calon, t: segar };
          }

          picuKlikElemen(terpilih.t.button, { skipScroll: true, singleDispatch: true });
          hapusPrioritasJalan(terpilih.name);
          const nowDispatch = Date.now();

          lastDispatchAt = nowDispatch;
          jumlahBerangkatSejakServis++;
          waktuBerangkatLog.push(nowDispatch);
          jumlahPpUnit.set(terpilih.unitNorm, ambilJumlahPp(terpilih.name) + 1);
          catatBerangkatUnit.set(terpilih.unitNorm, {
            persen: terpilih.t.persen,
            rute: terpilih.ruteKeySekarang,
            terlihatJalan: false,
            at: nowDispatch
          });
          lastDispatchByRoute.set(`__unit__:${terpilih.unitNorm}`, nowDispatch);
          if (terpilih.ruteKeySekarang) {
            lastDispatchByRoute.set(terpilih.ruteKeySekarang, nowDispatch);
            lastDispatchedRouteKey = terpilih.ruteKeySekarang;
            ruteDalamGelombang.add(terpilih.ruteKeySekarang);
          }
          busStates.set(terpilih.name, {
            phase: "retry",
            due: nowDispatch + cfg.retryDelayMs,
            standbySince: nowDispatch
          });
          terkirimGelombang++;
          const infoRuteLog = terpilih.ruteUnit ? `[${terpilih.ruteUnit.toLowerCase()}]` : "[RUTE KOSONG]";
          message(
            `Perintah Jalan dikirim: ${terpilih.name} ${infoRuteLog} (${terkirimGelombang}/${maksGelombang}, jeda beda rute ${Math.round(jedaBedaRute / 1000)}d)`
          );
          perbaruiRingkasanRute(petaInfoRute);
          await sleep(Math.min(jedaBedaRute, 1500));
        }
        jadwalScanCepat(Math.max(1200, jedaBedaRute));
        return;
      }

      if (cfg.autoServis80 || cfg.autoServisBodi10) {
        const adaSiklus = await prosesSiklusServisTerpadu(true, cachedCandidates);
        if (adaSiklus) return;
      }
      perbaruiRingkasanRute(petaInfoRute);

      if (!adaBarisValid) {
        message("Baris unit/tombol Jalan belum cocok di layar", "Cek grup terpilih atau tampilan tabel");
      } else if (!adaStandby) {
        message("Semua bus terpilih sedang berjalan/servis");
      } else if (alasanTertahan) {
        message(alasanTertahan);
      } else {
        message("Memantau antrean jalan armada");
      }
    } catch (e) {
      console.error("[NAFA IMPERIAL LUXURY]", e);
      message("Kesalahan pemindaian", e.message || String(e));
    } finally {
      visibleCache = null;
      poolCache = null;
      busy = false;
      render();
    }
  }

  async function init() {
    cfg = await loadConfig();
    cfgSudahDimuat = true;
    nextRefresh = cfg.gameRefreshMs > 0 ? Date.now() + cfg.gameRefreshMs : 0;
    dashboard();
    if (loginDetected()) {
      pausedForLogin = true;
      message("Halaman login terdeteksi", "Silakan login dengan autofill browser");
    } else {
      message("Otomasi aktif");
    }

    timers.push(setInterval(scan, cfg.checkIntervalMs));
    timers.push(
      setInterval(() => {
        if (!pausedForLogin && cfg.gameRefreshMs > 0 && Date.now() >= nextRefresh) {
          refreshGame();
        }
      }, 4000)
    );
    timers.push(setInterval(() => render(false), 5000));
    scan();
  }

  window.addEventListener(
    "pagehide",
    () => {
      bersihkanFastScanTimer();
      timers.forEach(clearInterval);
      // Simpan statistik penurunan rute yang belum sempat tertulis (jeda simpan 30 detik).
      // Hanya kalau konfigurasi sudah dimuat, supaya data lama tidak tertimpa kosong.
      if (cfgSudahDimuat) {
        try {
          simpanStatTurunSekarang();
        } catch (_) {}
      }
    },
    { once: true }
  );
  init();
})();