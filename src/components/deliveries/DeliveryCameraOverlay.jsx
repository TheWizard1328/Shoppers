import React, { useState, useCallback, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { Camera, SwitchCamera, X, Check, User, Phone, MapPin, AlertCircle, Zap, ScanLine } from "lucide-react";
import { listCameras, cycleRearCamera } from "./useDeliveryCamera";
import { scanPrescriptionLabel } from "./prescriptionScanHelpers";
import { formatPhoneNumber } from "../utils/phoneFormatter";
import { BrowserMultiFormatReader } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';
import { pickAutoSelectMatch } from './scanAutoSelect';

// ── Laplacian sharpness ──
const calculateSharpness = (canvas, ctx) => {
  const w = canvas.width;
  const h = canvas.height;
  const scale = Math.min(1, 240 / Math.max(w, h));
  const sw = Math.round(w * scale);
  const sh = Math.round(h * scale);
  const imageData = ctx.getImageData(0, 0, sw, sh > 0 ? sh : 1);
  const data = imageData.data;
  const gray = new Float32Array(sw * sh);
  for (let i = 0; i < sw * sh; i++) {
    gray[i] = 0.299 * data[i*4] + 0.587 * data[i*4+1] + 0.114 * data[i*4+2];
  }
  let sum = 0, sumSq = 0, count = 0;
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const idx = y * sw + x;
      const lap = -4 * gray[idx] + gray[idx-1] + gray[idx+1] + gray[idx-sw] + gray[idx+sw];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return (sumSq / count) - (mean * mean);
};

const CONFIDENCE_THRESHOLD = 80;
// OWNER REPORT (Dec 16 2026): a label scan felt very slow. The reader answers in
// about 2 s, so the wait was the phone: 5 full-resolution frames each encoded to
// JPEG (0.92) while the loop was still capturing. Three frames is still enough
// to pick a sharp one, and only the sharpest is encoded now.
const BURST_COUNT = 3;
const BURST_INTERVAL = 120; // ms between frames
const SCAN_MAX_WIDTH = 1400;      // matches compressImage's default
const SCAN_JPEG_QUALITY = 0.82;
const MIN_SHARPNESS = 20;   // if best frame is below this, show "too blurry"

export default function DeliveryCameraOverlay({
  show,
  videoRef,
  canvasRef,
  isScanning,
  error,
  onCapture,
  onClose,
  onPatientSelect,
  onCreatePatient,
  stores,
  appUser,
}) {
  const [cameraCount, setCameraCount] = useState(1);
  const [switching, setSwitching] = useState(false);
  const [scanState, setScanState] = useState('idle'); // idle | bursting | scanning | results | selected | error
  const [scanResults, setScanResults] = useState(null);
  const [blurWarning, setBlurWarning] = useState(false);
  const [burstProgress, setBurstProgress] = useState(0);
  // OWNER REPORT (Dec 16 2026): the vision read takes several seconds with no
  // evidence anything happened. The frame that was sent is shown frozen in the
  // viewfinder with a "Reading label" spinner, so the wait is visible.
  const [capturedPreview, setCapturedPreview] = useState(null);
  const capturedPreviewRef = useRef(null);
  const setCapturedPhoto = useCallback((blob) => {
    try {
      if (capturedPreviewRef.current) URL.revokeObjectURL(capturedPreviewRef.current);
      const url = blob ? URL.createObjectURL(blob) : null;
      capturedPreviewRef.current = url;
      setCapturedPreview(url);
    } catch {
      capturedPreviewRef.current = null;
      setCapturedPreview(null);
    }
  }, []);

  const overlayActiveRef = useRef(false);
  const scanInProgressRef = useRef(false);

  // ── Barcode-triggered auto-capture ──
  const nativeDetectorRef = useRef(null);
  const barcodeLoopRef = useRef(null);
  const lastBarcodeAtRef = useRef(0);
  const lastBarcodeValueRef = useRef('');
  const [barcodeDetected, setBarcodeDetected] = useState(false);

  // ── ZXing barcode detection (fallback for APK / when BarcodeDetector fails) ──
  const zxingReaderRef = useRef(null);
  const zxingLoopRef = useRef(null);
  const zxingCanvasRef = useRef(null);

  // Refs for interval-safe access
  const scanStateRef = useRef(scanState);
  scanStateRef.current = scanState;

  // ── Camera switching ──
  const handleSwitch = useCallback(async () => {
    if (switching || scanState === 'scanning' || scanState === 'bursting' || !videoRef.current) return;
    setSwitching(true);
    try {
      const result = await cycleRearCamera(videoRef.current);
      if (result?.stream && videoRef.current) {
        videoRef.current.srcObject = result.stream;
        try { await videoRef.current.play(); } catch {}
      }
      try { setCameraCount((await listCameras()).length); } catch {}
    } catch (e) {
      console.warn('[DeliveryCameraOverlay] Switch failed:', e?.message);
    } finally {
      setSwitching(false);
    }
  }, [switching, scanState, videoRef]);

  // ── Barcode-triggered fast capture: single frame, no sharpness gate ──
  const handleBarcodeCapture = useCallback(async () => {
    if (scanInProgressRef.current || !videoRef.current || !canvasRef.current) return;
    if (!overlayActiveRef.current) return;

    scanInProgressRef.current = true;
    setScanState('scanning');
    setBlurWarning(false);

    try {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!blob) throw new Error('Failed to capture image');
      setCapturedPhoto(blob);

      console.log('[DeliveryCameraOverlay] Barcode-triggered capture → LLM');
      const file = new File([blob], 'prescription_scan.jpg', { type: 'image/jpeg' });
      const result = await scanPrescriptionLabel({ file, appUser, compressed: true });

      if (result.error) throw new Error(result.error);
      setScanResults(result);

      const allMatches = [...(result.exactMatches || []), ...(result.matches || [])];
      // OWNER REPORT (Dec 24 2026): a clear 98% beside a 63% decoy used to fall to
      // the list because only a lone match auto-selected. See scanAutoSelect.js.
      const _winner = pickAutoSelectMatch(allMatches, { threshold: CONFIDENCE_THRESHOLD });
      if (_winner) {
        setScanState('selected');
        if (onPatientSelect) await onPatientSelect(_winner.patient, _winner.matchScore === 100, { fridge: result?.extractedData?.fridge === true });
        setTimeout(() => handleClose(), 600);
      } else {
        setScanState('results');
      }
    } catch (e) {
      console.error('[DeliveryCameraOverlay] Barcode scan failed:', e?.message);
      setScanState('error');
      setScanResults({ error: e?.message || 'Scan failed' });
      setTimeout(() => {
        if (overlayActiveRef.current) { setScanState('idle'); setScanResults(null); }
      }, 2500);
    } finally {
      scanInProgressRef.current = false;
    }
  }, [onPatientSelect, onClose]);

  const handleBarcodeCaptureRef = useRef(handleBarcodeCapture);
  handleBarcodeCaptureRef.current = handleBarcodeCapture;

  // ── ZXing-based barcode detection (runs on APK and as web fallback) ──
  // Scans the full video frame for barcodes using ZXing canvas decode.
  // When a barcode is detected, triggers handleBarcodeCapture() which captures
  // the current video frame and sends it to the LLM for label scanning.
  const startZxingBarcodeLoop = useCallback(() => {
    if (zxingReaderRef.current) return; // already running
    console.log('[DeliveryCameraOverlay] Starting ZXing barcode detection loop');
    zxingReaderRef.current = new BrowserMultiFormatReader();

    const hints = new Map();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.CODE_128, BarcodeFormat.CODE_39,
      BarcodeFormat.EAN_13, BarcodeFormat.EAN_8,
      BarcodeFormat.UPC_A, BarcodeFormat.UPC_E,
      BarcodeFormat.ITF, BarcodeFormat.CODABAR
    ]);
    hints.set(DecodeHintType.ASSUME_GS1, false);
    hints.set(DecodeHintType.PURE_FORMATS, false);
    try { zxingReaderRef.current.setHints(hints); } catch {}

    if (!zxingCanvasRef.current) zxingCanvasRef.current = document.createElement('canvas');
    const zxingCanvas = zxingCanvasRef.current;
    const zxingCtx = zxingCanvas.getContext('2d', { willReadFrequently: true });

    const decodeLoop = () => {
      if (!overlayActiveRef.current || !videoRef.current || videoRef.current.readyState < 2) {
        if (overlayActiveRef.current) zxingLoopRef.current = setTimeout(decodeLoop, 150);
        return;
      }
      const st = scanStateRef.current;
      if (st !== 'idle' && st !== 'error') {
        if (overlayActiveRef.current) zxingLoopRef.current = setTimeout(decodeLoop, 200);
        return;
      }
      if (scanInProgressRef.current) {
        if (overlayActiveRef.current) zxingLoopRef.current = setTimeout(decodeLoop, 200);
        return;
      }
      try {
        const vw = videoRef.current.videoWidth;
        const vh = videoRef.current.videoHeight;
        if (!vw || !vh) { zxingLoopRef.current = setTimeout(decodeLoop, 150); return; }

        // Full-frame decode, downscaled to max 800px for speed
        const scale = Math.min(1, 800 / vw);
        zxingCanvas.width = Math.round(vw * scale);
        zxingCanvas.height = Math.round(vh * scale);
        zxingCtx.drawImage(videoRef.current, 0, 0, zxingCanvas.width, zxingCanvas.height);

        const result = zxingReaderRef.current.decodeFromCanvas(zxingCanvas);
        if (result) {
          const text = result.getText ? result.getText() : String(result?.text || '');
          if (text && (text !== lastBarcodeValueRef.current || Date.now() - lastBarcodeAtRef.current > 2000)) {
            lastBarcodeValueRef.current = text;
            lastBarcodeAtRef.current = Date.now();
            setBarcodeDetected(true);
            console.log('[DeliveryCameraOverlay] ZXing detected barcode:', text, '→ auto-capture');
            handleBarcodeCaptureRef.current();
          }
        }
      } catch {
        // NotFoundException — no barcode this frame, normal
      }
      if (overlayActiveRef.current) zxingLoopRef.current = setTimeout(decodeLoop, 150);
    };
    decodeLoop();
  }, []);

  const stopZxingBarcodeLoop = useCallback(() => {
    if (zxingLoopRef.current) { clearTimeout(zxingLoopRef.current); zxingLoopRef.current = null; }
    if (zxingReaderRef.current) { try { zxingReaderRef.current.stop?.(); } catch {} zxingReaderRef.current = null; }
  }, []);

  // ── Barcode detection loop ──
  const startBarcodeLoop = useCallback(() => {
    if (barcodeLoopRef.current) return;
    // OWNER REPORT (Dec 16 2026): auto-capture took ~10 s per label. The APK used
    // to skip BarcodeDetector entirely and go straight to the ZXing full-frame
    // loop, which is the slow path. The native detector is now tried first on
    // every platform; if it errors 10 times or returns nothing for 5 s the ZXing
    // backup starts automatically, so a WebView that cannot do it still works.
    if (typeof window === 'undefined' || !('BarcodeDetector' in window)) {
      console.log('[DeliveryCameraOverlay] BarcodeDetector unavailable or native APK — starting ZXing barcode detection');
      startZxingBarcodeLoop();
      return;
    }
    try {
      nativeDetectorRef.current = new window.BarcodeDetector({
        formats: ['code_128', 'code_39', 'ean_13', 'ean_8', 'upc_a', 'upc_e']
      });
    } catch {
      console.warn('[DeliveryCameraOverlay] BarcodeDetector init failed');
      return;
    }
    let lastDetectAt = 0;
    let emptyDetects = 0;
    let nativeErrors = 0;
    const nativeStartedAt = Date.now();
    barcodeLoopRef.current = setInterval(async () => {
      if (!overlayActiveRef.current || !videoRef.current || videoRef.current.readyState < 2) return;
      if (scanInProgressRef.current) return;
      const st = scanStateRef.current;
      if (st !== 'idle' && st !== 'error') return;

      const now = Date.now();
      if (now - lastDetectAt < 150) return;
      lastDetectAt = now;

      try {
        const barcodes = await nativeDetectorRef.current.detect(videoRef.current);
        // OWNER REPORT (Dec 16 2026): the ZXing backup used to run alongside the
        // native detector from the first frame, so two full-frame decoders fought
        // for the same phone CPU and both felt slow. The native loop now runs
        // alone, and the backup only starts if native has found nothing for 3 s
        // (or keeps erroring) — which is exactly when it is actually needed.
        if (!barcodes?.length) {
          emptyDetects++;
          if (emptyDetects === 25 && !zxingReaderRef.current) {
            console.log('[DeliveryCameraOverlay] No native barcode for 3s — starting ZXing backup');
            startZxingBarcodeLoop();
          }
        } else {
          emptyDetects = 0;
        }
        if (barcodes?.length > 0) {
          const text = barcodes[0].rawValue || '';
          if (text && (text !== lastBarcodeValueRef.current || now - lastBarcodeAtRef.current > 800)) {
            lastBarcodeValueRef.current = text;
            lastBarcodeAtRef.current = now;
            setBarcodeDetected(true);
            console.log('[DeliveryCameraOverlay] Barcode:', text, `(${now - nativeStartedAt}ms after camera open)`, '→ auto-capture');
            handleBarcodeCaptureRef.current();
          }
        } else {
          if (scanStateRef.current === 'idle') setBarcodeDetected(false);
        }
      } catch {
        nativeErrors++;
        if (nativeErrors >= 10 && !zxingReaderRef.current) {
          console.warn('[DeliveryCameraOverlay] Native detect failing — starting ZXing backup');
          startZxingBarcodeLoop();
        }
      }
    }, 120);
    console.log('[DeliveryCameraOverlay] Barcode auto-capture loop started (native)');
  }, [startZxingBarcodeLoop]);

  const stopBarcodeLoop = useCallback(() => {
    if (barcodeLoopRef.current) { clearInterval(barcodeLoopRef.current); barcodeLoopRef.current = null; }
    nativeDetectorRef.current = null;
    lastBarcodeValueRef.current = '';
    setBarcodeDetected(false);
    stopZxingBarcodeLoop();
  }, [stopZxingBarcodeLoop]);

  // ── iOS fallback: sharpness-based auto-capture timer ──
  // When BarcodeDetector is not available (iOS Safari), poll sharpness every 1.8s
  // and auto-fire burst capture if image is sharp enough (user has the label in frame).
  const iosAutoCaptureRef = useRef(null);
  const handleBurstCaptureRef = useRef(null);

  const startIosAutoCapture = useCallback(() => {
    // ALWAYS run sharpness-based auto-capture alongside BarcodeDetector.
    // BarcodeDetector catches labels with visible barcodes (fast path),
    // sharpness catches labels without detectable barcodes (fallback).
    // Previously this was skipped when BarcodeDetector was available, causing
    // auto-capture to never fire for labels without machine-readable barcodes.
    if (iosAutoCaptureRef.current) return;
    const IOS_SHARPNESS_THRESHOLD = 8;  // lowered from 12 — iPhone cameras need a lower bar
    const IOS_POLL_INTERVAL = 500;      // ms between auto-capture checks (was 600)
    let consecutiveSharpFrames = 0;     // require 2 consecutive sharp frames to avoid false triggers
    let lastSharpness = 0;

    iosAutoCaptureRef.current = setInterval(() => {
      if (!overlayActiveRef.current || !videoRef.current || !canvasRef.current) return;
      if (scanInProgressRef.current) return;
      const st = scanStateRef.current;
      if (st !== 'idle' && st !== 'error') return;
      if (!videoRef.current.videoWidth || !videoRef.current.videoHeight) return;

      try {
        // Quick sharpness check using a small canvas
        const tempCanvas = document.createElement('canvas');
        const tempCtx = tempCanvas.getContext('2d');
        tempCanvas.width = videoRef.current.videoWidth;
        tempCanvas.height = videoRef.current.videoHeight;
        tempCtx.drawImage(videoRef.current, 0, 0, tempCanvas.width, tempCanvas.height);
        const sharpness = calculateSharpness(tempCanvas, tempCtx);
        lastSharpness = sharpness;

        if (sharpness >= IOS_SHARPNESS_THRESHOLD) {
          consecutiveSharpFrames++;
          // After 2 consecutive sharp frames, trigger capture (avoids motion blur false positives)
          if (consecutiveSharpFrames >= 2) {
            console.log('[DeliveryCameraOverlay] iOS auto-capture triggered, sharpness:', sharpness.toFixed(1), 'consecutive:', consecutiveSharpFrames);
            consecutiveSharpFrames = 0;
            if (handleBurstCaptureRef.current) handleBurstCaptureRef.current();
          }
        } else {
          consecutiveSharpFrames = 0;
        }
      } catch (e) {
        // Canvas taint or other iOS quirk — silently skip this frame
        console.warn('[DeliveryCameraOverlay] iOS sharpness check failed:', e?.message);
      }
    }, IOS_POLL_INTERVAL);
    console.log('[DeliveryCameraOverlay] Sharpness auto-capture loop started (threshold:', IOS_SHARPNESS_THRESHOLD + ', runs alongside BarcodeDetector)');
  }, []);

  const stopIosAutoCapture = useCallback(() => {
    if (iosAutoCaptureRef.current) { clearInterval(iosAutoCaptureRef.current); iosAutoCaptureRef.current = null; }
  }, []);

  // ── Burst capture: grab N frames, pick the sharpest (manual fallback) ──
  const handleBurstCapture = useCallback(async () => {
    if (scanInProgressRef.current || !videoRef.current || !canvasRef.current) return;
    // Use ref instead of stale closure value — iOS auto-capture calls this via ref
    const currentState = scanStateRef.current;
    if (currentState === 'scanning' || currentState === 'bursting') return;

    scanInProgressRef.current = true;
    setScanState('bursting');
    setBlurWarning(false);
    setBurstProgress(0);

    const video = videoRef.current;

    // Use a temp canvas for sharpness checks (small, fast)
    const tempCanvas = document.createElement('canvas');
    const tempCtx = tempCanvas.getContext('2d');

    let bestSharpness = -1;
    let bestBlob = null;
    // The sharpest frame is copied into a second canvas as it is found; the JPEG
    // is encoded once, after the loop, instead of once per frame.
    const bestCanvas = document.createElement('canvas');
    const bestCtx = bestCanvas.getContext('2d');

    for (let i = 0; i < BURST_COUNT; i++) {
      if (!overlayActiveRef.current) break;

      // Wait for next frame if possible
      if (i > 0) await new Promise(r => setTimeout(r, BURST_INTERVAL));

      if (!video.videoWidth || !video.videoHeight) continue;

      // Draw to temp canvas for sharpness check
      tempCanvas.width = video.videoWidth;
      tempCanvas.height = video.videoHeight;
      tempCtx.drawImage(video, 0, 0, tempCanvas.width, tempCanvas.height);

      const sharpness = calculateSharpness(tempCanvas, tempCtx);
      console.log(`[burst] frame ${i}: sharpness=${sharpness.toFixed(1)}`);

      if (sharpness > bestSharpness) {
        bestSharpness = sharpness;
        // Scale to the size the reader wants while copying, so the JPEG is
        // encoded once at its final size and the helper does not decode and
        // re-encode the same photo again.
        const scale = Math.min(1, SCAN_MAX_WIDTH / video.videoWidth);
        bestCanvas.width = Math.round(video.videoWidth * scale);
        bestCanvas.height = Math.round(video.videoHeight * scale);
        bestCtx.drawImage(video, 0, 0, bestCanvas.width, bestCanvas.height);
      }

      setBurstProgress(((i + 1) / BURST_COUNT) * 100);
    }

    if (bestSharpness >= 0) {
      bestBlob = await new Promise(resolve => bestCanvas.toBlob(resolve, 'image/jpeg', SCAN_JPEG_QUALITY));
    }

    if (!bestBlob) {
      setScanState('error');
      setScanResults({ error: 'Failed to capture image' });
      scanInProgressRef.current = false;
      return;
    }

    // If the best frame is still too blurry, show warning and return to idle
    if (bestSharpness < MIN_SHARPNESS) {
      console.warn(`[burst] Best sharpness ${bestSharpness.toFixed(1)} below threshold ${MIN_SHARPNESS}`);
      setScanState('idle');
      setBlurWarning(true);
      scanInProgressRef.current = false;
      // Clear blur warning after 3s
      setTimeout(() => { if (overlayActiveRef.current) setBlurWarning(false); }, 3000);
      return;
    }

    // Send the sharpest frame to the LLM
    setScanState('scanning');
    setCapturedPhoto(bestBlob);
    try {
      const file = new File([bestBlob], 'prescription_scan.jpg', { type: 'image/jpeg' });
      const result = await scanPrescriptionLabel({ file, appUser, compressed: true });

      if (result.error) throw new Error(result.error);

      setScanResults(result);

      const allMatches = [
        ...(result.exactMatches || []),
        ...(result.matches || [])
      ];

      const _winner = pickAutoSelectMatch(allMatches, { threshold: CONFIDENCE_THRESHOLD });
      if (_winner) {
        setScanState('selected');
        if (onPatientSelect) {
          await onPatientSelect(_winner.patient, _winner.matchScore === 100, { fridge: result?.extractedData?.fridge === true });
        }
        setTimeout(() => handleClose(), 600);
      } else {
        setScanState('results');
      }
    } catch (e) {
      console.error('[DeliveryCameraOverlay] Scan failed:', e?.message);
      setScanState('error');
      setScanResults({ error: e?.message || 'Scan failed' });
      setTimeout(() => {
        if (overlayActiveRef.current) {
          setScanState('idle');
          setScanResults(null);
        }
      }, 2500);
    } finally {
      scanInProgressRef.current = false;
    }
  }, [onPatientSelect, onClose]);

  // Keep iOS auto-capture ref in sync with latest handleBurstCapture
  handleBurstCaptureRef.current = handleBurstCapture;

  // ── Patient selection from results ──
  const handleSelectPatient = useCallback(async (patient) => {
    setScanState('selected');
    if (onPatientSelect) await onPatientSelect(patient, false, { fridge: scanResults?.extractedData?.fridge === true });
    setTimeout(() => handleClose(), 400);
  }, [onPatientSelect, scanResults]);

  // ── Create new patient ──
  const handleCreateNew = useCallback(() => {
    if (!scanResults?.extractedData || !onCreatePatient) return;
    const ed = scanResults.extractedData;
    // OWNER REPORT (Nov 9 2026): the camera stayed live while the patient form
    // was open, because the close callback only fired after the form saved.
    // The scanner has done its job once it hands off, so close it now.
    handleClose();
    onCreatePatient(() => {}, {
      full_name: ed.patient_name,
      address: ed.street_address,
      phone: ed.phone_number,
      _isNew: true
    });
  }, [scanResults, onCreatePatient]);

  // ── Close ──
  const handleClose = useCallback(() => {
    overlayActiveRef.current = false;
    setScanState('idle');
    setScanResults(null);
    setBlurWarning(false);
    setCapturedPhoto(null);
    onClose();
  }, [onClose, setCapturedPhoto]);

  // ── Retake ──
  const handleRetake = useCallback(() => {
    setScanState('idle');
    setScanResults(null);
    setBlurWarning(false);
    setCapturedPhoto(null);
    lastBarcodeValueRef.current = '';
  }, [setCapturedPhoto]);

  // ── Reset state when overlay opens; hide GuideAssistant while open ──
  useEffect(() => {
    if (!show) {
      overlayActiveRef.current = false;
      stopBarcodeLoop();
      stopIosAutoCapture();
      stopZxingBarcodeLoop();
      window.dispatchEvent(new CustomEvent('cameraOverlayChange', { detail: { open: false } }));
      return;
    }
    overlayActiveRef.current = true;
    setScanState('idle');
    setScanResults(null);
    setBlurWarning(false);
    listCameras().then(cams => setCameraCount(cams.length)).catch(() => {});
    window.dispatchEvent(new CustomEvent('cameraOverlayChange', { detail: { open: true } }));
    setTimeout(() => { startBarcodeLoop(); startIosAutoCapture(); }, 300);
  }, [show, startBarcodeLoop, stopBarcodeLoop, startIosAutoCapture, stopIosAutoCapture, stopZxingBarcodeLoop]);

  if (!show) return null;

  const showCaptureButton = scanState === 'idle' || scanState === 'error';

  return createPortal(
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="scan-overlay-dark fixed inset-0 z-[1000000] bg-black flex flex-col items-center justify-between"
        style={{ paddingTop: "max(var(--app-inset-top), 12px)", paddingBottom: "0px", colorScheme: "dark", forcedColorAdjust: "none", color: "#ffffff" }}
      >
        {/* ── Top: viewfinder + status hint + results ── */}
        <div className="w-full max-w-lg flex flex-col items-center px-2 pt-2 gap-2">
          {/* Viewfinder */}
          <div className="relative w-full" style={{ aspectRatio: '16 / 8' }}>
            <div className={`relative w-full h-full rounded-lg overflow-hidden border-2 transition-colors duration-200 ${
              scanState === 'selected' ? 'border-emerald-400' :
              scanState === 'scanning' ? 'border-blue-400' :
              scanState === 'bursting' ? 'border-amber-400' :
              blurWarning ? 'border-red-400/60' :
              'border-white/30'
            }`}>
              <video ref={videoRef} autoPlay playsInline muted className="absolute inset-0 w-full h-full object-cover" style={{ objectPosition: "center" }} />
              <canvas ref={canvasRef} style={{ display: 'none' }} />

              {/* Burst progress bar */}
              {scanState === 'bursting' && (
                <div className="absolute top-0 left-0 right-0 h-1 bg-black/40">
                  <div className="h-full bg-amber-400 transition-all duration-100" style={{ width: `${burstProgress}%` }} />
                </div>
              )}

              {/* Scanning overlay — the frozen frame that was sent, so the
                  driver can see the photo the reader is working from. */}
              {scanState === 'scanning' && (
                <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                  {capturedPreview && (
                    <img
                      src={capturedPreview}
                      alt="Captured label"
                      className="absolute inset-0 w-full h-full object-cover opacity-70"
                    />
                  )}
                  <div className="relative flex flex-col items-center gap-2 px-3 py-2 rounded-lg bg-black/50 backdrop-blur-sm">
                    <div className="animate-spin w-8 h-8 border-3 border-white border-t-transparent rounded-full" />
                    <div className="text-white text-sm font-medium">Reading label...</div>
                  </div>
                </div>
              )}

              {/* Selected flash */}
              {scanState === 'selected' && (
                <div className="absolute inset-0 bg-emerald-500/30 flex items-center justify-center">
                  <div className="flex items-center gap-2 text-white text-lg font-semibold">
                    <Check className="w-7 h-7" /> Matched
                  </div>
                </div>
              )}

              {/* Blur warning flash */}
              {blurWarning && scanState === 'idle' && (
                <div className="absolute inset-0 bg-red-500/20 flex items-center justify-center">
                  <div className="flex items-center gap-2 text-white text-base font-medium">
                    <AlertCircle className="w-6 h-6" /> Too blurry
                  </div>
                </div>
              )}

              {/* Corner brackets — turn green when barcode detected */}
              {scanState === 'idle' && !blurWarning && (
                <>
                  <div className={`absolute top-3 left-3 w-6 h-6 border-t-2 border-l-2 rounded-tl transition-colors duration-200 ${barcodeDetected ? 'border-emerald-400' : 'border-white/40'}`} />
                  <div className={`absolute top-3 right-3 w-6 h-6 border-t-2 border-r-2 rounded-tr transition-colors duration-200 ${barcodeDetected ? 'border-emerald-400' : 'border-white/40'}`} />
                  <div className={`absolute bottom-3 left-3 w-6 h-6 border-b-2 border-l-2 rounded-bl transition-colors duration-200 ${barcodeDetected ? 'border-emerald-400' : 'border-white/40'}`} />
                  <div className={`absolute bottom-3 right-3 w-6 h-6 border-b-2 border-r-2 rounded-br transition-colors duration-200 ${barcodeDetected ? 'border-emerald-400' : 'border-white/40'}`} />
                </>
              )}
              {/* Barcode detected badge */}
              {barcodeDetected && scanState === 'idle' && (
                <div className="absolute top-2 left-1/2 -translate-x-1/2 flex items-center gap-1.5 bg-emerald-500/30 backdrop-blur-sm px-3 py-1 rounded-full">
                  <ScanLine className="w-4 h-4 text-emerald-300" />
                  <span className="text-emerald-200 text-xs font-medium">Barcode found</span>
                </div>
              )}
            </div>
          </div>

          {/* Status hint — centered white text below viewfinder */}
          <div className="text-white text-sm font-medium text-center px-4">
            {scanState === 'bursting' ? `Capturing... ${Math.round(burstProgress)}%` :
             scanState === 'scanning' ? 'Reading label — hold still' :
             scanState === 'results' ? 'Select patient' :
             scanState === 'selected' ? '\u2713 Patient selected' :
             scanState === 'error' ? 'Scan failed' :
             blurWarning ? 'Too blurry — try again' :
             barcodeDetected ? 'Barcode detected — capturing...' :
             'Point at a prescription label — auto-captures on barcode detection'}
          </div>

          {/* Results panel (scrollable if needed) */}
          {scanState === 'error' && scanResults?.error && (
            <div className="flex items-center gap-2 p-3 bg-red-700 border-2 border-red-400 rounded-lg text-white text-sm font-semibold w-full">
              <AlertCircle className="w-5 h-5 flex-shrink-0" />
              {scanResults.error}
            </div>
          )}

          {scanState === 'results' && scanResults && !scanResults.error && (
            <ResultsPanel
              scanResults={scanResults}
              stores={stores}
              onSelectPatient={handleSelectPatient}
              onCreateNew={handleCreateNew}
              onRetake={handleRetake}
            />
          )}
        </div>

        {/* ── Bottom: action bar pinned to bottom of screen ── */}
        <div className="w-full max-w-lg flex items-center justify-between px-6" style={{ paddingBottom: "max(40px, var(--app-inset-bottom))" }}>
          {/* Left: switch camera — always visible, same size/shape as capture */}
          <button
            type="button"
            onClick={handleSwitch}
            disabled={switching || scanState === 'scanning' || scanState === 'bursting'}
            className="flex items-center justify-center rounded-full bg-white/20 backdrop-blur-sm w-16 h-16 text-white transition active:scale-95 disabled:opacity-50 touch-manipulation"
            style={{ WebkitTapHighlightColor: 'transparent' }}
          >
            {switching
              ? <div className="animate-spin w-6 h-6 border-2 border-white border-t-transparent rounded-full" />
              : <SwitchCamera className="w-7 h-7" />}
          </button>

          {/* Center: capture */}
          {showCaptureButton ? (
            <button
              type="button"
              onClick={handleBurstCapture}
              disabled={switching}
              className="flex items-center justify-center rounded-full bg-white dark:bg-slate-900 text-black w-16 h-16 shadow-lg transition active:scale-95 disabled:opacity-50 touch-manipulation"
              style={{ WebkitTapHighlightColor: 'transparent' }}
            >
              <Camera className="w-7 h-7" />
            </button>
          ) : <div className="w-16 h-16" />}

          {/* Right: close — same size/shape as capture */}
          <button
            type="button"
            onClick={handleClose}
            className="flex items-center justify-center rounded-full bg-white/20 backdrop-blur-sm w-16 h-16 text-white transition active:scale-95 touch-manipulation"
            style={{ WebkitTapHighlightColor: 'transparent' }}
          >
            <X className="w-7 h-7" />
          </button>
        </div>
      </motion.div>
    </AnimatePresence>
  , document.body);
}

// ── Results panel ──
function ResultsPanel({ scanResults, stores, onSelectPatient, onCreateNew, onRetake }) {
  const { extractedData, exactMatches = [], matches = [] } = scanResults;
  // OWNER REPORT (Dec 24 2026): best match first, always. The list used exact
  // matches then partials in matcher order, so a 63% record could sit above or
  // beside the 98% one with nothing to say which was right.
  const allMatches = [...exactMatches, ...matches].sort(
    (a, b) => (b.matchScore || b.score || 0) - (a.matchScore || a.score || 0)
  );

  return (
    <div className="space-y-3">
      {extractedData && (
        <div className="p-3 bg-zinc-900 rounded-lg border-2 border-zinc-500">
          <div className="scan-text-dim text-zinc-400 text-xs font-bold mb-1.5 uppercase tracking-wide" style={{ color: "#a1a1aa" }}>Scanned Label</div>
          <div className="scan-text-white space-y-1.5 text-white text-sm font-medium" style={{ color: "#ffffff" }}>
            {extractedData.patient_name && (
              <div className="flex items-center gap-2">
                <User className="w-3.5 h-3.5 text-white flex-shrink-0" />
                <span style={{ color: "#ffffff" }}>{extractedData.patient_name}</span>
              </div>
            )}
            {extractedData.phone_number && (
              <div className="flex items-center gap-2">
                <Phone className="w-3.5 h-3.5 text-white flex-shrink-0" />
                <span style={{ color: "#ffffff" }}>{formatPhoneNumber(extractedData.phone_number)}</span>
              </div>
            )}
            {extractedData.street_address && (
              <div className="flex items-center gap-2">
                <MapPin className="w-3.5 h-3.5 text-white flex-shrink-0" />
                <span style={{ color: "#ffffff" }}>{extractedData.street_address}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {allMatches.length > 0 ? (
        <>
          {allMatches.length === 1 && allMatches[0].matchScore < CONFIDENCE_THRESHOLD && (
            <div className="scan-text-black flex items-center gap-2 text-black text-sm font-bold px-3 bg-amber-400 border-2 border-amber-200 rounded-lg py-2.5 shadow-lg" style={{ color: "#000000" }}>
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
              Low confidence ({allMatches[0].matchScore}%). Confirm or create new.
            </div>
          )}
          {allMatches.length > 1 && (
            <div className="scan-text-white text-white text-sm font-semibold px-1" style={{ color: "#ffffff" }}>
              {allMatches.length} potential matches:
            </div>
          )}
          <div className="space-y-2">
            {allMatches.map((match, i) => {
              const score = match.matchScore || match.score || 0;
              const isExact = score >= 100;
              const isHigh = score >= CONFIDENCE_THRESHOLD;
              const isBest = i === 0 && isHigh && allMatches.length > 1;
              return (
                <button
                  key={match.patient.id || i}
                  type="button"
                  onClick={() => onSelectPatient(match.patient)}
                  className={`w-full text-left p-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border-2 transition touch-manipulation ${isBest ? 'border-emerald-400 hover:border-emerald-300' : 'border-zinc-500 hover:border-zinc-300'}`}
                  style={{ WebkitTapHighlightColor: 'transparent' }}
                >
                  <div className="flex items-start justify-between mb-1.5">
                    <div className="scan-text-white font-semibold text-white text-sm" style={{ color: "#ffffff" }}>
                      {match.patient.full_name}
                      {isBest && <span className="ml-2 text-[10px] font-bold uppercase tracking-wide text-emerald-300">Best match</span>}
                    </div>
                    <div className={`text-xs font-bold px-2 py-0.5 rounded-full text-white ${
                      isExact ? 'bg-emerald-600' :
                      isHigh ? 'bg-blue-600' :
                      'bg-amber-600'
                    }`}>
                      {score}%
                    </div>
                  </div>
                  <div className="scan-text-muted space-y-0.5 text-zinc-300 text-xs font-medium" style={{ color: "#d4d4d8" }}>
                    {match.patient.phone && (
                      <div className="flex items-center gap-1.5">
                        <Phone className="w-3 h-3 flex-shrink-0" />
                        <span style={{ color: "#d4d4d8" }}>{formatPhoneNumber(match.patient.phone)}</span>
                      </div>
                    )}
                    {match.patient.address && (
                      <div className="flex items-center gap-1.5">
                        <MapPin className="w-3 h-3 flex-shrink-0" />
                        <span style={{ color: "#d4d4d8" }}>{match.patient.address}</span>
                      </div>
                    )}
                    {stores && match.patient.store_id && (() => {
                      const s = stores.find(s => s?.id === match.patient.store_id);
                      return s ? <div className="scan-text-dim text-zinc-400" style={{ color: "#a1a1aa" }}>{s.name}</div> : null;
                    })()}
                  </div>
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <div className="scan-text-black text-black text-sm px-1 font-bold bg-amber-400 border-2 border-amber-200 rounded-lg py-2.5 text-center shadow-lg" style={{ color: "#000000" }}>No matching patients found.</div>
      )}

      {extractedData?.patient_name && onCreateNew && (
        <button
          type="button"
          onClick={onCreateNew}
          className="w-full p-3 rounded-lg bg-blue-600 hover:bg-blue-700 scan-text-white border-2 border-blue-400 text-white text-sm font-bold transition flex items-center justify-center gap-2 touch-manipulation"
          style={{ WebkitTapHighlightColor: 'transparent' }}
        >
          <User className="w-4 h-4" />
          Create New Patient
        </button>
      )}

      <button
        type="button"
        onClick={onRetake}
        className="w-full p-2.5 rounded-lg scan-text-white bg-zinc-900 hover:bg-zinc-800 border-2 border-zinc-500 text-white text-sm font-bold transition flex items-center justify-center gap-2 touch-manipulation"
        style={{ WebkitTapHighlightColor: 'transparent' }}
      >
        <Camera className="w-4 h-4" />
        Scan Again
      </button>
    </div>
  );
}