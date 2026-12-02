import { useEffect, useRef, useState } from "react";
import { createWorker } from "tesseract.js";

// প্রাইজ বন্ডের নম্বর সাধারণত ৭ থেকে ৮ ডিজিট। দরকার হলে বদলে নিন।
const BOND_REGEX = /\b\d{7,8}\b/;
const SCAN_INTERVAL_MS = 1200;

export default function Camera() {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const workerRef = useRef(null);
  const busyRef = useRef(false);

  const [cameraOn, setCameraOn] = useState(false);
  const [detected, setDetected] = useState("");
  const [bondNumber, setBondNumber] = useState("");
  const [status, setStatus] = useState("");

  // OCR worker একবার তৈরি করা হয়
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const worker = await createWorker("eng");
      await worker.setParameters({
        tessedit_char_whitelist: "0123456789",
        tessedit_pageseg_mode: "7", // single text line
      });
      if (!cancelled) workerRef.current = worker;
    })();
    return () => {
      cancelled = true;
      workerRef.current?.terminate();
    };
  }, []);

  // ক্যামেরা চালু
  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "environment",
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
      setCameraOn(true);
    } catch (err) {
      setStatus("ক্যামেরা চালু করা যায়নি: " + err.message);
    }
  };

  // ক্যামেরা বন্ধ
  const stopCamera = () => {
    const stream = videoRef.current?.srcObject;
    stream?.getTracks().forEach((t) => t.stop());
    videoRef.current.srcObject = null;
    setCameraOn(false);
    setDetected("");
  };

  // লাইভ স্ক্যান লুপ
  useEffect(() => {
    if (!cameraOn) return;
    const id = setInterval(async () => {
      if (busyRef.current || !workerRef.current) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || video.videoWidth === 0) return;

      busyRef.current = true;
      try {
        // গাইড বক্স: ভিডিওর মাঝখানে, ৭০% প্রস্থ, ২০% উচ্চতা
        const cropW = video.videoWidth * 0.7;
        const cropH = video.videoHeight * 0.2;
        const cropX = (video.videoWidth - cropW) / 2;
        const cropY = (video.videoHeight - cropH) / 2;

        canvas.width = cropW;
        canvas.height = cropH;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

        // গ্রেস্কেল + কন্ট্রাস্ট
        const img = ctx.getImageData(0, 0, cropW, cropH);
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const v = gray > 140 ? 255 : 0;
          d[i] = d[i + 1] = d[i + 2] = v;
        }
        ctx.putImageData(img, 0, 0);

        const { data } = await workerRef.current.recognize(canvas);
        const text = data.text.replace(/\s+/g, "");
        const match = text.match(BOND_REGEX);
        setDetected(match ? match[0] : "");
      } finally {
        busyRef.current = false;
      }
    }, SCAN_INTERVAL_MS);
    return () => clearInterval(id);
  }, [cameraOn]);

  // ইউজার নম্বর কনফার্ম করলে ইনপুট ফিল্ডে বসবে
  const useDetected = () => {
    if (!detected) return;
    setBondNumber(detected);
    setStatus("");
  };

  // ডাটাবেজে সেভ
  const save = async () => {
    if (!/^\d{7,8}$/.test(bondNumber)) {
      setStatus("সঠিক প্রাইজ বন্ড নম্বর দিন");
      return;
    }
    try {
      const res = await fetch("/api/bonds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number: bondNumber }),
      });
      if (!res.ok) throw new Error("Save failed");
      setStatus("সেভ হয়েছে ✅");
      setBondNumber("");
      setDetected("");
    } catch (e) {
      setStatus("সেভ করা যায়নি: " + e.message);
    }
  };

  return (
    <div style={{ maxWidth: 480, margin: "0 auto", padding: 16 }}>
      <div
        style={{
          position: "relative",
          background: "#000",
          borderRadius: 12,
          overflow: "hidden",
        }}
      >
        <video
          ref={videoRef}
          playsInline
          muted
          style={{ width: "100%", display: "block" }}
        />

        {/* গাইড বক্স */}
        {cameraOn && (
          <div
            style={{
              position: "absolute",
              top: "40%",
              left: "15%",
              width: "70%",
              height: "20%",
              border: "3px solid #22c55e",
              borderRadius: 8,
              boxSizing: "border-box",
            }}
          />
        )}

        {/* ভিডিওর উপরে লাইভ নম্বর */}
        {cameraOn && (
          <div
            style={{
              position: "absolute",
              bottom: 12,
              left: 0,
              right: 0,
              textAlign: "center",
              color: "#fff",
              fontSize: 28,
              fontWeight: 700,
              letterSpacing: 3,
              textShadow: "0 2px 6px #000",
            }}
          >
            {detected || "নম্বরটি গাইড বক্সের ভেতরে ধরুন..."}
          </div>
        )}
      </div>

      <canvas ref={canvasRef} style={{ display: "none" }} />

      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
        {!cameraOn ? (
          <button onClick={startCamera}>ক্যামেরা চালু করুন</button>
        ) : (
          <button onClick={stopCamera}>ক্যামেরা বন্ধ করুন</button>
        )}
        <button onClick={useDetected} disabled={!detected}>
          এই নম্বরটি ব্যবহার করুন
        </button>
      </div>

      <div style={{ marginTop: 16 }}>
        <label>প্রাইজ বন্ড নম্বর</label>
        <input
          value={bondNumber}
          onChange={(e) => setBondNumber(e.target.value.replace(/\D/g, ""))}
          inputMode="numeric"
          maxLength={8}
          style={{ display: "block", width: "100%", fontSize: 20, padding: 8 }}
        />
        <button onClick={save} style={{ marginTop: 8 }}>
          সেভ করুন
        </button>
        <p>{status}</p>
      </div>
    </div>
  );
}
