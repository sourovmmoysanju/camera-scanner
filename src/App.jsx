import { useEffect, useRef, useState } from "react";
import { createWorker } from "tesseract.js";

// প্রাইজ বন্ডের বাংলা সংখ্যা (৭ থেকে ৮ ডিজিট) অথবা বাংলা সিরিজ + সংখ্যা ম্যাচ করার Regex
// শুধু বাংলা ৭-৮ ডিজিট সংখ্যার জন্য: /[০-৯]{7,8}/
// বাংলা সিরিজ (যেমন কখ) + ৭ ডিজিট সংখ্যার জন্য: /([অ-হ]{1,3}\s*[০-৯]{7,8}|[০-৯]{7,8})/
const BOND_REGEX = /([অ-হ]{1,3}\s*[০-৯]{7,8}|[০-৯]{7,8})/;

const SCAN_INTERVAL_MS = 300; // দ্রুত স্যাম্পল নেওয়ার জন্য ৭০০ms
const REQUIRED_MATCHES = 1; // পরপর ৩ বার একই রেজাল্ট পেলে তবেই লক হবে
const MIN_CONFIDENCE = 60; // ৬০% এর নিচের ঝাপসা রিডিং বাদ যাবে

export default function Camera() {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const workerRef = useRef(null);
  const busyRef = useRef(false);

  // স্ট্যাবিলিটি ট্র্যাক করার জন্য Ref (রি-রেন্ডার এড়াতে)
  const historyRef = useRef([]);

  const [cameraOn, setCameraOn] = useState(false);
  const [isWorkerReady, setIsWorkerReady] = useState(false);
  const [livePreview, setLivePreview] = useState(""); // স্ক্যান চলাকালীন প্রিভিউ
  const [isLocked, setIsLocked] = useState(false); // সঠিক নম্বর লক হয়েছে কি না
  const [lockProgress, setLockProgress] = useState(0); // ৩ বারের মধ্যে কয়বার ম্যাচ হলো (0 to 3)
  const [bondNumber, setBondNumber] = useState("");
  const [status, setStatus] = useState("বাংলা OCR মডেল লোড হচ্ছে...");

  // ১. বাংলা OCR ওয়ার্কার একবার তৈরি করা
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const worker = await createWorker("ben");
        await worker.setParameters({
          // প্রাইজ বন্ডের বাংলা বর্ণ ও সংখ্যা ছাড়া বাকি অপ্রয়োজনীয় চিহ্ন বাদ দেওয়া হলো
          tessedit_char_whitelist:
            "০১২৩৪৫৬৭৮৯অআইঈউঊঋএঐওঔকখগঘঙচছজঝঞটঠডঢণতথদধনপফবভমযরলশষসহড়ঢ়য়ংঃ ",
          tessedit_pageseg_mode: "7", // সিঙ্গেল লাইন টেক্সট
        });
        if (!cancelled) {
          workerRef.current = worker;
          setIsWorkerReady(true);
          setStatus("");
        }
      } catch (err) {
        if (!cancelled) setStatus("মডেল লোড হতে সমস্যা হয়েছে: " + err.message);
      }
    })();

    return () => {
      cancelled = true;
      workerRef.current?.terminate();
    };
  }, []);

  // ২. ক্যামেরা চালু
  const startCamera = async () => {
    if (!isWorkerReady) {
      setStatus("অপেক্ষা করুন, OCR মডেল এখনো লোড হচ্ছে...");
      return;
    }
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
      resetScan();
      setCameraOn(true);
      setStatus("");
    } catch (err) {
      setStatus("ক্যামেরা চালু করা যায়নি: " + err.message);
    }
  };

  // ৩. ক্যামেরা বন্ধ
  const stopCamera = () => {
    const stream = videoRef.current?.srcObject;
    stream?.getTracks().forEach((t) => t.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOn(false);
    resetScan();
  };

  // ৪. স্ক্যান রিসেট (আবার নতুন বন্ড স্ক্যান করার জন্য)
  const resetScan = () => {
    historyRef.current = [];
    setLivePreview("");
    setIsLocked(false);
    setLockProgress(0);
  };

  // ৫. লাইভ স্ক্যান ও স্ট্যাবিলিটি লক লুপ
  useEffect(() => {
    // ক্যামেরা বন্ধ থাকলে বা নম্বর ইতিমধ্যে লক হয়ে গেলে স্ক্যান বন্ধ থাকবে
    if (!cameraOn || isLocked) return;

    const id = setInterval(async () => {
      if (busyRef.current || !workerRef.current) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || video.videoWidth === 0) return;

      busyRef.current = true;
      try {
        // গাইড বক্স: বাংলা মাত্রার জন্য উচ্চতা ২৫% করা হয়েছে
        const cropW = video.videoWidth * 0.75;
        const cropH = video.videoHeight * 0.25;
        const cropX = (video.videoWidth - cropW) / 2;
        const cropY = (video.videoHeight - cropH) / 2;

        canvas.width = cropW;
        canvas.height = cropH;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

        // গ্রেস্কেল + অ্যাডাপ্টিভ কন্ট্রাস্ট (প্রাইজ বন্ডের জলছাপ দূর করতে)
        const img = ctx.getImageData(0, 0, cropW, cropH);
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const v = gray > 130 ? 255 : 0;
          d[i] = d[i + 1] = d[i + 2] = v;
        }
        ctx.putImageData(img, 0, 0);

        const { data } = await workerRef.current.recognize(canvas);

        // ঝাপসা বা লো-কনফিডেন্স রিডিং ইগনোর করা
        if (data.confidence < MIN_CONFIDENCE) return;

        // বাড়তি স্পেস ও নিউলাইন পরিষ্কার করা
        const cleanedText = data.text.replace(/[\r\n]+/g, " ").trim();
        const match = cleanedText.match(BOND_REGEX);

        if (match) {
          // স্পেস ফরম্যাট ঠিক করা (যেমন: "কখ   ১২৩৪৫৬৭" -> "কখ ১২৩৪৫৬৭")
          const candidate = match[0].replace(/\s+/g, " ").trim();
          setLivePreview(candidate);

          // স্ট্যাবিলিটি চেক: আগের রিডিংগুলোর সাথে মিলিয়ে দেখা
          const history = historyRef.current;
          if (history.length > 0 && history[history.length - 1] === candidate) {
            history.push(candidate);
          } else {
            // নতুন কোনো নম্বর এলে কাউন্টার ১ থেকে শুরু হবে
            historyRef.current = [candidate];
          }

          const currentStreak = historyRef.current.length;
          setLockProgress(currentStreak);

          // যদি পরপর ৩ বার একই নম্বর পাওয়া যায় -> অটো লক!
          if (currentStreak >= REQUIRED_MATCHES) {
            setIsLocked(true);
            setBondNumber(candidate);
            // মোবাইলে হালকা ভাইব্রেশন ফিডব্যাক (সাপোর্ট করলে)
            if (navigator.vibrate) navigator.vibrate(100);
          }
        }
      } finally {
        busyRef.current = false;
      }
    }, SCAN_INTERVAL_MS);

    return () => clearInterval(id);
  }, [cameraOn, isLocked]);

  // ৬. ডাটাবেজে সেভ
  const save = async () => {
    if (!bondNumber.trim()) {
      setStatus("সঠিক প্রাইজ বন্ড নম্বর দিন");
      return;
    }
    try {
      const res = await fetch("/api/bonds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number: bondNumber.trim() }),
      });
      if (!res.ok) throw new Error("Save failed");
      setStatus("সেভ হয়েছে ✅");
      setBondNumber("");
      resetScan();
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

        {/* গাইড বক্স: লক হয়ে গেলে সবুজ, স্ক্যান চললে হলুদ/সাদা */}
        {cameraOn && (
          <div
            style={{
              position: "absolute",
              top: "37.5%",
              left: "12.5%",
              width: "75%",
              height: "25%",
              border: isLocked ? "4px solid #22c55e" : "3px dashed #facc15",
              backgroundColor: isLocked
                ? "rgba(34, 197, 94, 0.15)"
                : "transparent",
              borderRadius: 8,
              boxSizing: "border-box",
              transition: "all 0.2s ease",
            }}
          />
        )}

        {/* ভিডিওর উপরে স্ট্যাটাস ও ডিটেক্টেড নম্বর */}
        {cameraOn && (
          <div
            style={{
              position: "absolute",
              bottom: 12,
              left: 8,
              right: 8,
              textAlign: "center",
              color: isLocked ? "#4ade80" : "#fff",
              fontSize: 22,
              fontWeight: 700,
              textShadow: "0 2px 6px #000",
            }}
          >
            {isLocked ? (
              <span>🔒 লক হয়েছে: {bondNumber}</span>
            ) : livePreview ? (
              <span>
                যাচাই হচ্ছে ({lockProgress}/{REQUIRED_MATCHES}): {livePreview}
              </span>
            ) : (
              <span style={{ fontSize: 16 }}>
                বন্ডের নম্বরটি বক্সের ভেতরে স্থির করে ধরুন...
              </span>
            )}
          </div>
        )}
      </div>

      <canvas ref={canvasRef} style={{ display: "none" }} />

      {/* কন্ট্রোল বাটন */}
      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
        {!cameraOn ? (
          <button onClick={startCamera} disabled={!isWorkerReady}>
            {isWorkerReady ? "ক্যামেরা চালু করুন" : "লোড হচ্ছে..."}
          </button>
        ) : (
          <button onClick={stopCamera}>ক্যামেরা বন্ধ করুন</button>
        )}

        {cameraOn && isLocked && (
          <button
            onClick={resetScan}
            style={{ background: "#f59e0b", color: "#000", fontWeight: "bold" }}
          >
            🔄 আবার স্ক্যান করুন
          </button>
        )}
      </div>

      {/* ইনপুট ও সেভ সেকশন */}
      <div style={{ marginTop: 16 }}>
        <label style={{ fontWeight: "bold" }}>
          প্রাইজ বন্ড নম্বর (প্রয়োজনে এডিট করুন)
        </label>
        <input
          value={bondNumber}
          onChange={(e) => setBondNumber(e.target.value)}
          placeholder="যেমন: কখ ১২৩৪৫৬৭"
          style={{
            display: "block",
            width: "100%",
            fontSize: 20,
            padding: 8,
            marginTop: 4,
            boxSizing: "border-box",
          }}
        />
        <button onClick={save} style={{ marginTop: 10, padding: "8px 16px" }}>
          সেভ করুন
        </button>
        {status && <p style={{ marginTop: 8, fontWeight: "bold" }}>{status}</p>}
      </div>
    </div>
  );
}
