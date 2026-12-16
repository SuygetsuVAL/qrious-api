// Shared Real-Time Web QR Scanner & Web Audio Feedback Engine (US-03)
// Compatible with Chrome Mobile, Safari iOS (playsinline + jsQR fallback), & Desktop browsers.

let sharedAudioCtx = null;

function getAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctx();
  }
  if (sharedAudioCtx.state === "suspended") {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function playFeedbackTone(kind = "success", enabled = true) {
  if (!enabled) return;
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const scheduleNote = (freq, startOffset, duration, type = "sine", peak = 0.18) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(peak, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.02);
    };

    if (kind === "success") {
      scheduleNote(880, 0, 0.11, "sine", 0.2);
      scheduleNote(1318.5, 0.11, 0.16, "sine", 0.22);
    } else if (kind === "duplicate") {
      scheduleNote(440, 0, 0.12, "triangle", 0.2);
      scheduleNote(330, 0.14, 0.18, "triangle", 0.2);
    } else {
      scheduleNote(210, 0, 0.24, "sawtooth", 0.14);
    }
  } catch {
    // Ignore browser audio restrictions
  }
}

export async function decodeQrFromImageFile(file) {
  if (!file) throw new Error("Tidak ada file gambar QR dipilih.");
  if (typeof window.jsQR !== "function") {
    throw new Error("Decoder jsQR belum termuat.");
  }

  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Gambar QR tidak dapat dibaca."));
      el.src = bitmapUrl;
    });

    const maxDim = 900;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const decoded = window.jsQR(imgData.data, w, h, { inversionAttempts: "attemptBoth" });
    if (!decoded || !decoded.data) {
      throw new Error("QR Code tidak terdeteksi di dalam gambar tersebut.");
    }
    return decoded.data.trim();
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

export function createQrCameraController({ videoEl, onDecode, onStatus, cooldownMs = 2200 }) {
  let stream = null;
  let rafId = null;
  let active = false;
  let isDecoding = false;
  let lastFrameAt = 0;
  let lastDecodedText = "";
  let lastDecodedAt = 0;
  let detector = null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  if ("BarcodeDetector" in window) {
    try {
      detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch {
      detector = null;
    }
  }

  function stop() {
    active = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      stream = null;
    }
    if (videoEl) {
      videoEl.srcObject = null;
      videoEl.hidden = true;
    }
    onStatus?.("idle", "Kamera nonaktif. Klik Nyalakan Kamera untuk memindai QR.");
  }

  async function scanLoop(ts) {
    if (!active) return;

    if (isDecoding || ts - lastFrameAt < 110) {
      rafId = requestAnimationFrame(scanLoop);
      return;
    }
    lastFrameAt = ts;

    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
      rafId = requestAnimationFrame(scanLoop);
      return;
    }

    isDecoding = true;
    let decodedValue = "";
    try {
      if (detector) {
        const hits = await detector.detect(videoEl);
        if (hits && hits.length > 0 && hits[0].rawValue) {
          decodedValue = String(hits[0].rawValue).trim();
        }
      }
      if (!decodedValue && typeof window.jsQR === "function") {
        const w = Math.min(640, videoEl.videoWidth);
        const h = Math.round((videoEl.videoHeight / videoEl.videoWidth) * w);
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(videoEl, 0, 0, w, h);
        const frame = ctx.getImageData(0, 0, w, h);
        const hit = window.jsQR(frame.data, w, h, { inversionAttempts: "attemptBoth" });
        if (hit && hit.data) {
          decodedValue = hit.data.trim();
        }
      }
    } catch {
      // Ignore single frame decode error
    } finally {
      isDecoding = false;
    }

    if (!active) return;

    if (decodedValue) {
      const now = Date.now();
      if (!(decodedValue === lastDecodedText && now - lastDecodedAt < cooldownMs)) {
        lastDecodedText = decodedValue;
        lastDecodedAt = now;
        onDecode?.(decodedValue);
      }
    }

    if (active) {
      rafId = requestAnimationFrame(scanLoop);
    }
  }

  async function start() {
    if (active) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const hint = window.isSecureContext
        ? "Browser tidak mendukung akses kamera."
        : "Kamera HP membutuhkan HTTPS (jalankan `npm run start:https` lalu buka https://<IP>:3443).";
      onStatus?.("error", hint);
      return;
    }

    onStatus?.("starting", "Meminta izin kamera browser (Chrome/Safari/Firefox)...");
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
      } catch (constraintErr) {
        // Fallback untuk perangkat desktop/Safari/Firefox yang menolak constraint resolusi/facingMode (BUG-02 fix)
        if (constraintErr?.name === "OverconstrainedError" || constraintErr?.name === "NotFoundError") {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } else {
          throw constraintErr;
        }
      }

      videoEl.setAttribute("playsinline", "true");
      videoEl.setAttribute("webkit-playsinline", "true");
      videoEl.muted = true;
      videoEl.autoplay = true;
      videoEl.srcObject = stream;
      videoEl.hidden = false;
      await videoEl.play();

      active = true;
      onStatus?.("live", "Kamera aktif (Real-Time QR Scanner siap < 2 detik)");
      rafId = requestAnimationFrame(scanLoop);
    } catch (err) {
      stop();
      const reason =
        err?.name === "NotAllowedError"
          ? "Izin kamera ditolak browser. Aktifkan izin kamera di pengaturan situs atau gunakan Upload Gambar QR."
          : err?.name === "NotFoundError"
            ? "Perangkat kamera tidak ditemukan. Gunakan tombol Upload Gambar QR atau input kode manual."
            : `Gagal membuka kamera (${err?.message || "HTTPS diperlukan pada HP"}).`;
      onStatus?.("error", reason);
    }
  }

  return {
    start,
    stop,
    isActive: () => active,
  };
}
