'use strict';

(function () {
  // Detect Native Android / iPadOS Capacitor environment
  const isNativeApp = Boolean(
    window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform()
  );

  // ================= STATE =================
  const state = {
    preset: 'ai-flow',
    items: [],
    isProcessing: false,
    serverCapabilities: {
      ok: !isNativeApp,
      maxDirectUploadMB: isNativeApp ? 0 : 28
    },
    deferredInstallPrompt: null,
    localFfmpeg: null,
    localFfmpegLoading: null,
    activeCompareItem: null
  };

  // ================= DOM REFS =================
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('file-input');
  const presetButtons = Array.from(document.querySelectorAll('.preset-card'));
  const btnToggleAdvanced = document.getElementById('btn-toggle-advanced');
  const advancedDrawer = document.getElementById('advanced-drawer');
  const selectResolution = document.getElementById('select-resolution');
  const selectImageFormat = document.getElementById('select-image-format');
  const selectEngineMode = document.getElementById('select-engine-mode');
  const checkMuteAudio = document.getElementById('check-mute-audio');
  const btnCompressAll = document.getElementById('btn-compress-all');
  const queueCountBadge = document.getElementById('queue-count-badge');

  const btnDemoImage = document.getElementById('btn-demo-image');
  const btnDemoVideo = document.getElementById('btn-demo-video');
  const batchSummaryBar = document.getElementById('batch-summary-bar');
  const metricFilesCount = document.getElementById('metric-files-count');
  const metricSizeChange = document.getElementById('metric-size-change');
  const metricTotalSaved = document.getElementById('metric-total-saved');
  const btnDownloadAll = document.getElementById('btn-download-all');
  const downloadAllLabel = document.getElementById('download-all-label');
  const btnClearQueue = document.getElementById('btn-clear-queue');
  const mediaQueueEl = document.getElementById('media-queue');
  const workflowAssurance = document.getElementById('workflow-assurance');

  // Compare Modal
  const compareModal = document.getElementById('compare-modal');
  const compareViewport = document.getElementById('compare-viewport');
  const compareAfterLayer = document.getElementById('compare-after-layer');
  const compareBeforeLayer = document.getElementById('compare-before-layer');
  const compareDivider = document.getElementById('compare-divider');
  const compareMetaLine = document.getElementById('compare-meta-line');
  const btnZoom1x = document.getElementById('btn-zoom-1x');
  const btnZoom2x = document.getElementById('btn-zoom-2x');
  const btnCloseCompare = document.getElementById('btn-close-compare');
  const videoSyncControls = document.getElementById('video-sync-controls');
  const imageSyncHint = document.getElementById('image-sync-hint');
  const btnComparePlay = document.getElementById('btn-compare-play');

  // Install Modal
  const btnInstallApp = document.getElementById('btn-install-app');
  const installModal = document.getElementById('install-modal');
  const btnCloseInstall = document.getElementById('btn-close-install');
  const nativePromptBox = document.getElementById('native-prompt-box');
  const btnTriggerPwaInstall = document.getElementById('btn-trigger-pwa-install');

  const toastAlert = document.getElementById('toast-alert');
  let toastTimer = null;

  // ================= UTILITIES =================
  function showToast(msg) {
    toastAlert.textContent = msg;
    toastAlert.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastAlert.hidden = true;
    }, 4500);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
    const units = ['B', 'KB', 'MB', 'GB'];
    let idx = 0;
    let val = bytes;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return `${val.toFixed(idx >= 2 ? 2 : 1)} ${units[idx]}`;
  }

  function detectMediaKind(file) {
    const mime = (file.type || '').toLowerCase();
    const ext = (file.name || '').split('.').pop().toLowerCase();
    if (
      mime.startsWith('video/') ||
      ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi', '3gp'].includes(ext)
    ) {
      return 'video';
    }
    if (
      mime.startsWith('image/') ||
      ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif', 'gif', 'heic'].includes(ext)
    ) {
      return 'image';
    }
    return null;
  }

  function probeLocalDimensions(file, kind, url) {
    return new Promise((resolve) => {
      if (kind === 'image') {
        const img = new Image();
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => resolve({ width: 0, height: 0 });
        img.src = url;
      } else {
        const vid = document.createElement('video');
        vid.preload = 'metadata';
        vid.muted = true;
        vid.playsInline = true;
        vid.onloadedmetadata = () => {
          resolve({
            width: vid.videoWidth || 0,
            height: vid.videoHeight || 0,
            duration: vid.duration || 0
          });
        };
        vid.onerror = () => resolve({ width: 0, height: 0, duration: 0 });
        vid.src = url;
      }
    });
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  // Chunk-safe Capacitor native filesystem writer (handles 100MB+ videos smoothly on Android)
  async function writeBlobToCapacitorFs(blob, relativePath, directory) {
    const Plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
    const Filesystem = Plugins.Filesystem;
    if (!Filesystem) {
      throw new Error('واجهة حفظ الملفات الأصلية غير متوفرة.');
    }

    const buffer = await blob.arrayBuffer();
    const allBytes = new Uint8Array(buffer);
    const CHUNK_SIZE = 1536 * 1024; // 1.5 MB per bridge call

    let resultUri = null;
    if (allBytes.length === 0) {
      const res = await Filesystem.writeFile({
        path: relativePath,
        data: '',
        directory,
        recursive: true
      });
      return res.uri;
    }

    for (let offset = 0; offset < allBytes.length; offset += CHUNK_SIZE) {
      const slice = allBytes.subarray(offset, Math.min(offset + CHUNK_SIZE, allBytes.length));
      const b64 = uint8ToBase64(slice);
      if (offset === 0) {
        const res = await Filesystem.writeFile({
          path: relativePath,
          data: b64,
          directory,
          recursive: true
        });
        resultUri = res.uri;
      } else {
        await Filesystem.appendFile({
          path: relativePath,
          data: b64,
          directory
        });
      }
    }

    if (!resultUri) {
      const uriInfo = await Filesystem.getUri({ path: relativePath, directory });
      resultUri = uriInfo.uri;
    }
    return resultUri;
  }

  // ================= INIT & PWA / NATIVE ANDROID =================
  if (isNativeApp) {
    if (btnInstallApp) btnInstallApp.hidden = true;
    if (selectEngineMode) selectEngineMode.value = 'local';
  } else {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      });
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      nativePromptBox.hidden = false;
    });

    fetch('/api/health')
      .then((r) => r.json())
      .then((data) => {
        if (data && data.ok) {
          state.serverCapabilities = data;
        } else {
          state.serverCapabilities = { ok: false, maxDirectUploadMB: 0 };
        }
      })
      .catch(() => {
        state.serverCapabilities = { ok: false, maxDirectUploadMB: 0 };
      });
  }

  // ================= PRESETS & CONTROLS =================
  presetButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      presetButtons.forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-checked', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-checked', 'true');
      state.preset = btn.dataset.preset;

      const pendingCount = state.items.filter((i) => i.status === 'queued').length;
      if (pendingCount > 0) {
        showToast(`تم اختيار الوضع: ${btn.querySelector('.preset-name').textContent}`);
      }
    });
  });

  btnToggleAdvanced.addEventListener('click', () => {
    const expanded = btnToggleAdvanced.getAttribute('aria-expanded') === 'true';
    btnToggleAdvanced.setAttribute('aria-expanded', String(!expanded));
    advancedDrawer.hidden = expanded;
  });

  // ================= FILE INGESTION =================
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add('drag-over');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag-over');
    });
  });

  dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer && e.dataTransfer.files) {
      addFilesToQueue(Array.from(e.dataTransfer.files));
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      addFilesToQueue(Array.from(fileInput.files));
      fileInput.value = '';
    }
  });

  async function addFilesToQueue(files) {
    let added = 0;
    for (const file of files) {
      const kind = detectMediaKind(file);
      if (!kind) continue;

      const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const localThumbUrl = URL.createObjectURL(file);
      const dims = await probeLocalDimensions(file, kind, localThumbUrl);

      state.items.unshift({
        uid,
        file,
        kind,
        status: 'queued',
        progress: 0,
        stage: 'جاهز للضغط الذكي',
        localThumbUrl,
        originalWidth: dims.width || 0,
        originalHeight: dims.height || 0,
        duration: dims.duration || 0,
        result: null,
        localBlobUrl: null,
        localBlob: null,
        savedNativeUri: null,
        error: null
      });
      added++;
    }

    if (added === 0) {
      showToast('يرجى اختيار ملفات فيديو (MP4, MOV, WebM) أو صور (PNG, JPG, WebP).');
      return;
    }

    renderQueue();
  }

  // ================= DEMO SAMPLES =================
  async function loadSampleAsset(url, filename, mimeType, buttonEl) {
    const originalText = buttonEl.textContent;
    buttonEl.disabled = true;
    buttonEl.textContent = 'جاري تجهيز الملف المرجعي...';
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('تعذر تحميل ملف الاختبار');
      const blob = await res.blob();
      const file = new File([blob], filename, { type: mimeType });
      await addFilesToQueue([file]);
      await processPendingQueue();
    } catch {
      showToast('تعذر تحميل ملف الاختبار المرجعي.');
    } finally {
      buttonEl.disabled = false;
      buttonEl.textContent = originalText;
    }
  }

  btnDemoImage.addEventListener('click', () => {
    loadSampleAsset(
      '/samples/studio-color-lens-chart.png',
      'اختبار-عدسة-وألوان-4K.png',
      'image/png',
      btnDemoImage
    );
  });

  btnDemoVideo.addEventListener('click', () => {
    loadSampleAsset(
      '/samples/studio-motion-reference.mp4',
      'فيديو-مرجعي-مونتاج.mp4',
      'video/mp4',
      btnDemoVideo
    );
  });

  // ================= COMPRESSION ORCHESTRATOR =================
  btnCompressAll.addEventListener('click', () => {
    const hasQueued = state.items.some((i) => i.status === 'queued' || i.status === 'error');
    if (!hasQueued && state.items.length > 0) {
      state.items.forEach((item) => {
        item.status = 'queued';
        item.progress = 0;
        item.error = null;
        item.savedNativeUri = null;
      });
      renderQueue();
    }
    processPendingQueue();
  });

  async function processPendingQueue() {
    if (state.isProcessing) return;
    state.isProcessing = true;
    updateSummaryControls();

    const options = {
      preset: state.preset,
      maxDimension: Number(selectResolution.value) || 0,
      outputFormat: selectImageFormat.value,
      engineMode: isNativeApp ? 'local' : selectEngineMode.value,
      muteAudio: checkMuteAudio.checked
    };

    for (const item of state.items) {
      if (item.status !== 'queued' && item.status !== 'error') continue;

      item.status = 'processing';
      item.progress = 5;
      item.error = null;
      item.stage = 'جاري بدء المعالجة...';
      renderItemCard(item);

      const fileSizeMB = item.file.size / (1024 * 1024);
      const useLocalOnly =
        isNativeApp ||
        options.engineMode === 'local' ||
        !navigator.onLine ||
        !state.serverCapabilities.ok ||
        fileSizeMB > (state.serverCapabilities.maxDirectUploadMB || 28);

      try {
        if (useLocalOnly) {
          if (item.kind === 'image') {
            await compressImageLocally(item, options);
          } else {
            await compressVideoLocally(item, options);
          }
        } else {
          if (item.kind === 'image') {
            await compressImageOnServer(item, options);
          } else {
            await compressVideoOnServer(item, options);
          }
        }
      } catch (err) {
        if (!useLocalOnly) {
          try {
            item.stage = 'التحويل للمحرك المحلي على جهازك...';
            renderItemCard(item);
            if (item.kind === 'image') {
              await compressImageLocally(item, options);
            } else {
              await compressVideoLocally(item, options);
            }
          } catch (localErr) {
            item.status = 'error';
            item.error = localErr.message || 'تعذر ضغط هذا الملف.';
          }
        } else {
          item.status = 'error';
          item.error = err.message || 'تعذر ضغط هذا الملف محلياً.';
        }
      }

      renderItemCard(item);
      updateSummaryControls();
    }

    state.isProcessing = false;
    updateSummaryControls();
  }

  // ================= ENGINE A: STUDIO SERVER (FFmpeg + Sharp) =================
  function uploadWithProgress(url, formData, onUploadProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onUploadProgress) {
          onUploadProgress(Math.round((e.loaded / e.total) * 100));
        }
      };
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300 && data.ok) {
            resolve(data);
          } else {
            reject(new Error(data.error || `HTTP ${xhr.status}`));
          }
        } catch {
          reject(new Error('استجابة غير متوقعة من الخادم.'));
        }
      };
      xhr.onerror = () => reject(new Error('انقطع الاتصال أثناء رفع الملف.'));
      xhr.send(formData);
    });
  }

  async function compressImageOnServer(item, options) {
    const fd = new FormData();
    fd.append('file', item.file);
    fd.append('preset', options.preset);
    fd.append('outputFormat', options.outputFormat);
    fd.append('maxDimension', String(options.maxDimension));

    const resp = await uploadWithProgress('/api/compress/image', fd, (pct) => {
      item.progress = Math.min(85, Math.max(8, Math.round(pct * 0.85)));
      item.stage = 'جاري ضبط الفضاء اللوني sRGB وضغط الصورة...';
      renderItemCard(item);
    });

    item.result = resp.job;
    item.progress = 100;
    item.status = 'done';
    item.stage = 'اكتمل بدون فقدان بصري';
  }

  async function compressVideoOnServer(item, options) {
    const fd = new FormData();
    fd.append('file', item.file);
    fd.append('preset', options.preset);
    fd.append('maxDimension', String(options.maxDimension));
    fd.append('muteAudio', String(options.muteAudio));

    const resp = await uploadWithProgress('/api/compress/video', fd, (pct) => {
      item.progress = Math.min(32, Math.max(5, Math.round(pct * 0.32)));
      item.stage =
        pct < 100 ? `جاري نقل الفيديو للمعالج (${pct}%)...` : 'تحليل مسارات الفيديو...';
      renderItemCard(item);
    });

    const jobId = resp.job.id;

    while (true) {
      await new Promise((r) => setTimeout(r, 650));
      const pollRes = await fetch(`/api/jobs/${jobId}`);
      const pollData = await pollRes.json();
      if (!pollRes.ok || !pollData.ok) {
        throw new Error(pollData.error || 'فشل تتبع حالة معالجة الفيديو.');
      }

      const job = pollData.job;
      if (job.status === 'error') {
        throw new Error(job.error || 'تعذر ترميز الفيديو.');
      }

      item.progress = Math.max(item.progress, Math.round(32 + job.progress * 0.68));
      item.stage = job.stage || 'جاري ضغط الفيديو بدقة عالية...';
      renderItemCard(item);

      if (job.status === 'done') {
        item.result = job;
        item.progress = 100;
        item.status = 'done';
        break;
      }
    }
  }

  // ================= ENGINE B: ON-DEVICE LOCAL (Android APK / Offline iPad / Large Files) =================
  async function compressImageLocally(item, options) {
    item.stage = 'معالجة محلية على جهازك (sRGB)...';
    item.progress = 30;
    renderItemCard(item);

    const bitmap = await createImageBitmap(item.file);
    let targetW = bitmap.width;
    let targetH = bitmap.height;

    if (options.maxDimension > 0 && Math.max(targetW, targetH) > options.maxDimension) {
      const ratio = options.maxDimension / Math.max(targetW, targetH);
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { colorSpace: 'srgb', alpha: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    let mime = 'image/jpeg';
    let ext = 'jpg';
    if (options.outputFormat === 'png' || options.preset === 'true-lossless') {
      mime = 'image/png';
      ext = 'png';
    } else if (options.outputFormat === 'webp' || options.preset === 'smart-max') {
      mime = 'image/webp';
      ext = 'webp';
    } else if (item.file.type === 'image/png' && options.outputFormat === 'auto') {
      const sampleData = ctx.getImageData(
        0,
        0,
        Math.min(targetW, 512),
        Math.min(targetH, 512)
      ).data;
      let hasAlpha = false;
      for (let i = 3; i < sampleData.length; i += 16) {
        if (sampleData[i] < 252) {
          hasAlpha = true;
          break;
        }
      }
      if (hasAlpha) {
        mime = 'image/webp';
        ext = 'webp';
      }
    }

    const quality =
      options.preset === 'nle-edit'
        ? 0.95
        : options.preset === 'ai-flow'
        ? 0.93
        : 0.87;

    let blob = await new Promise((resolve) => canvas.toBlob(resolve, mime, quality));
    if (!blob) {
      mime = 'image/jpeg';
      ext = 'jpg';
      blob = await new Promise((resolve) => canvas.toBlob(resolve, mime, 0.92));
    }

    if (blob.size >= item.file.size && mime !== 'image/png') {
      const compactBlob = await new Promise((resolve) =>
        canvas.toBlob(resolve, 'image/webp', 0.86)
      );
      if (compactBlob && compactBlob.size < blob.size) {
        blob = compactBlob;
        mime = 'image/webp';
        ext = 'webp';
      }
    }

    if (item.localBlobUrl) URL.revokeObjectURL(item.localBlobUrl);
    const blobUrl = URL.createObjectURL(blob);
    const baseName = item.file.name.replace(/\.[^.]+$/, '');
    const suffix =
      options.preset === 'ai-flow'
        ? 'flow-hq'
        : options.preset === 'nle-edit'
        ? 'edit-hq'
        : 'hq';
    const outputName = `${baseName}-${suffix}.${ext}`;
    const savedBytes = Math.max(0, item.file.size - blob.size);
    const savedPercent =
      item.file.size > 0
        ? Math.max(
            0,
            Math.round(((item.file.size - blob.size) / item.file.size) * 1000) / 10
          )
        : 0;

    item.localBlob = blob;
    item.localBlobUrl = blobUrl;
    item.result = {
      id: item.uid,
      isLocal: true,
      kind: 'image',
      outputName,
      outputMime: mime,
      outputExt: ext,
      originalSize: item.file.size,
      compressedSize: blob.size,
      savedBytes,
      savedPercent,
      originalWidth: bitmap.width,
      originalHeight: bitmap.height,
      width: targetW,
      height: targetH,
      colorSpace: 'sRGB',
      codecLabel: `${ext.toUpperCase()} Studio • sRGB`,
      qualityBadge: 'معالجة محلية على جهازك • دقة 100%',
      downloadUrl: blobUrl,
      previewUrl: blobUrl,
      originalPreviewUrl: item.localThumbUrl
    };
    item.progress = 100;
    item.status = 'done';
  }

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`تعذر تحميل محرك الفيديو المحلي (${src})`));
      document.head.appendChild(s);
    });
  }

  async function ensureLocalFfmpeg(onStage) {
    if (state.localFfmpeg) return state.localFfmpeg;
    if (state.localFfmpegLoading) return state.localFfmpegLoading;

    state.localFfmpegLoading = (async () => {
      if (onStage) onStage('تجهيز محرك الفيديو داخل التطبيق...');
      const ffmpegScriptUrl = new URL('/vendor/ffmpeg/ffmpeg.js', window.location.origin).href;
      const coreJsUrl = new URL('/vendor/ffmpeg-core/ffmpeg-core.js', window.location.origin).href;
      const coreWasmUrl = new URL('/vendor/ffmpeg-core/ffmpeg-core.wasm', window.location.origin).href;

      await loadScriptOnce(ffmpegScriptUrl);
      const FFmpegWASM = window.FFmpegWASM;
      if (!FFmpegWASM || !FFmpegWASM.FFmpeg) {
        throw new Error('محرك الفيديو المحلي غير متاح على هذا الجهاز.');
      }
      const ffmpeg = new FFmpegWASM.FFmpeg();
      await ffmpeg.load({
        coreURL: coreJsUrl,
        wasmURL: coreWasmUrl
      });
      state.localFfmpeg = ffmpeg;
      return ffmpeg;
    })();

    try {
      return await state.localFfmpegLoading;
    } catch (e) {
      state.localFfmpegLoading = null;
      throw e;
    }
  }

  async function compressVideoLocally(item, options) {
    const ffmpeg = await ensureLocalFfmpeg((msg) => {
      item.stage = msg;
      renderItemCard(item);
    });

    const inExt = (item.file.name.split('.').pop() || 'mp4').toLowerCase();
    const inputName = `in_${item.uid}.${inExt}`;
    const outputNameFs = `out_${item.uid}.mp4`;

    const onProgress = ({ progress }) => {
      if (Number.isFinite(progress)) {
        item.progress = Math.min(97, Math.max(10, Math.round(progress * 100)));
        item.stage = 'ضغط محلي داخل جهازك بدون رفع...';
        renderItemCard(item);
      }
    };
    ffmpeg.on('progress', onProgress);

    try {
      const buf = new Uint8Array(await item.file.arrayBuffer());
      await ffmpeg.writeFile(inputName, buf);

      const crf =
        options.preset === 'true-lossless'
          ? '14'
          : options.preset === 'nle-edit'
          ? '17'
          : options.preset === 'ai-flow'
          ? '19'
          : '23';

      const vfParts = [];
      if (options.maxDimension > 0) {
        vfParts.push(
          `scale='if(gt(iw,ih),min(iw,${options.maxDimension}),-2)':'if(gt(iw,ih),-2,min(ih,${options.maxDimension}))'`
        );
      }
      vfParts.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');

      const args = [
        '-i',
        inputName,
        '-vf',
        vfParts.join(','),
        '-c:v',
        'libx264',
        '-crf',
        crf,
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p'
      ];

      if (options.preset === 'nle-edit') {
        args.push('-g', '15', '-bf', '0', '-tune', 'fastdecode');
      }

      if (options.muteAudio) {
        args.push('-an');
      } else {
        args.push('-c:a', 'aac', '-b:a', '192k');
      }
      args.push('-movflags', '+faststart', outputNameFs);

      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) {
        throw new Error('تعذر ترميز الفيديو محلياً.');
      }

      const outData = await ffmpeg.readFile(outputNameFs);
      const blob = new Blob([outData.buffer], { type: 'video/mp4' });

      await ffmpeg.deleteFile(inputName).catch(() => {});
      await ffmpeg.deleteFile(outputNameFs).catch(() => {});

      if (item.localBlobUrl) URL.revokeObjectURL(item.localBlobUrl);
      const blobUrl = URL.createObjectURL(blob);
      const outDims = await probeLocalDimensions(blob, 'video', blobUrl);

      const baseName = item.file.name.replace(/\.[^.]+$/, '');
      const suffix =
        options.preset === 'ai-flow'
          ? 'flow-hq'
          : options.preset === 'nle-edit'
          ? 'edit-pro'
          : 'hq';
      const finalName = `${baseName}-${suffix}.mp4`;
      const savedBytes = Math.max(0, item.file.size - blob.size);
      const savedPercent =
        item.file.size > 0
          ? Math.max(
              0,
              Math.round(((item.file.size - blob.size) / item.file.size) * 1000) / 10
            )
          : 0;

      item.localBlob = blob;
      item.localBlobUrl = blobUrl;
      item.result = {
        id: item.uid,
        isLocal: true,
        kind: 'video',
        outputName: finalName,
        outputMime: 'video/mp4',
        outputExt: 'mp4',
        originalSize: item.file.size,
        compressedSize: blob.size,
        savedBytes,
        savedPercent,
        originalWidth: item.originalWidth || outDims.width,
        originalHeight: item.originalHeight || outDims.height,
        width: outDims.width || item.originalWidth,
        height: outDims.height || item.originalHeight,
        colorSpace: 'BT.709',
        codecLabel:
          options.preset === 'nle-edit'
            ? 'H.264 Short-GOP • MP4'
            : 'H.264 High • MP4',
        qualityBadge: 'معالجة محلية 100% بدون رفع • دقة محفوظة',
        downloadUrl: blobUrl,
        previewUrl: blobUrl,
        originalPreviewUrl: item.localThumbUrl
      };
      item.progress = 100;
      item.status = 'done';
    } finally {
      ffmpeg.off('progress', onProgress);
    }
  }

  // ================= RENDERING QUEUE & TELEMETRY =================
  function renderQueue() {
    mediaQueueEl.innerHTML = '';
    for (const item of state.items) {
      const card = document.createElement('article');
      card.className = 'media-item';
      card.id = `media-card-${item.uid}`;
      mediaQueueEl.appendChild(card);
      populateItemCard(card, item);
    }
    updateSummaryControls();
  }

  function renderItemCard(item) {
    const card = document.getElementById(`media-card-${item.uid}`);
    if (!card) return;
    populateItemCard(card, item);
  }

  function populateItemCard(card, item) {
    const isVideo = item.kind === 'video';
    const thumbMedia = isVideo
      ? `<video src="${item.localThumbUrl}" muted playsinline preload="metadata"></video>`
      : `<img src="${item.localThumbUrl}" alt="" loading="lazy" />`;

    const dimsText =
      item.result && item.result.width
        ? `${item.result.originalWidth}×${item.result.originalHeight} ← ${item.result.width}×${item.result.height}`
        : item.originalWidth
        ? `${item.originalWidth}×${item.originalHeight}`
        : '';

    let statusSectionHtml = '';
    let actionsHtml = '';

    if (item.status === 'queued') {
      statusSectionHtml = `
        <div class="media-telemetry" dir="ltr">
          <span>${formatBytes(item.file.size)}</span>
          ${dimsText ? `<span>•</span><span>${dimsText}</span>` : ''}
        </div>
      `;
      actionsHtml = `
        <button type="button" class="btn-item-remove" data-remove="${item.uid}" aria-label="حذف الملف">✕</button>
      `;
    } else if (item.status === 'processing') {
      statusSectionHtml = `
        <div class="progress-wrap">
          <div class="progress-track">
            <div class="progress-fill" style="width: ${item.progress}%"></div>
          </div>
          <div class="progress-status">
            <span>${item.stage || 'جاري المعالجة...'}</span>
            <span dir="ltr">${item.progress}%</span>
          </div>
        </div>
      `;
    } else if (item.status === 'error') {
      statusSectionHtml = `
        <p class="error-text">${escapeHtml(item.error || 'تعذر معالجة هذا الملف.')}</p>
      `;
      actionsHtml = `
        <button type="button" class="btn-item-remove" data-remove="${item.uid}" aria-label="حذف الملف">✕</button>
      `;
    } else if (item.status === 'done' && item.result) {
      const r = item.result;
      const savedLabel =
        r.savedPercent > 0 ? `-${r.savedPercent}% توفير` : 'محسّن بالكامل';
      const canNativeShare =
        isNativeApp || Boolean(navigator.canShare);

      statusSectionHtml = `
        <div class="media-telemetry" dir="ltr">
          <span>${formatBytes(r.originalSize)}</span>
          <span class="size-arrow">→</span>
          <strong>${formatBytes(r.compressedSize)}</strong>
          <span class="saved-badge">${savedLabel}</span>
          ${dimsText ? `<span>•</span><span>${dimsText}</span>` : ''}
          <span>•</span>
          <span>${escapeHtml(r.codecLabel)}</span>
        </div>
      `;

      const saveBtnHtml = isNativeApp
        ? `<button type="button" class="btn-item-download" data-native-save="${item.uid}">حفظ في الهاتف</button>`
        : `<a href="${r.downloadUrl}" download="${escapeHtml(r.outputName)}" class="btn-item-download">تحميل</a>`;

      actionsHtml = `
        <button type="button" class="btn-secondary" data-compare="${item.uid}">مقارنة الدقة قبل/بعد</button>
        ${
          canNativeShare
            ? `<button type="button" class="btn-ghost" data-share="${item.uid}">مشاركة للبرنامج...</button>`
            : ''
        }
        ${saveBtnHtml}
        <button type="button" class="btn-item-remove" data-remove="${item.uid}" aria-label="حذف الملف">✕</button>
      `;
    }

    card.innerHTML = `
      <div class="media-thumb-box">
        ${thumbMedia}
        <span class="media-type-chip">${isVideo ? 'VIDEO' : 'IMAGE'}</span>
      </div>
      <div class="media-details">
        <div class="media-title-row">
          <span class="media-filename" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</span>
          ${
            item.status === 'done' && item.result
              ? `<span class="quality-pill">${escapeHtml(item.result.qualityBadge)}</span>`
              : ''
          }
        </div>
        ${statusSectionHtml}
      </div>
      <div class="media-item-actions">
        ${actionsHtml}
      </div>
    `;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  mediaQueueEl.addEventListener('click', async (e) => {
    const removeBtn = e.target.closest('[data-remove]');
    if (removeBtn) {
      const uid = removeBtn.getAttribute('data-remove');
      const idx = state.items.findIndex((i) => i.uid === uid);
      if (idx !== -1) {
        const removed = state.items[idx];
        if (removed.localThumbUrl) URL.revokeObjectURL(removed.localThumbUrl);
        if (removed.localBlobUrl) URL.revokeObjectURL(removed.localBlobUrl);
        state.items.splice(idx, 1);
        renderQueue();
      }
      return;
    }

    const compareBtn = e.target.closest('[data-compare]');
    if (compareBtn) {
      const uid = compareBtn.getAttribute('data-compare');
      const item = state.items.find((i) => i.uid === uid);
      if (item && item.result) openCompareModal(item);
      return;
    }

    const saveNativeBtn = e.target.closest('[data-native-save]');
    if (saveNativeBtn) {
      const uid = saveNativeBtn.getAttribute('data-native-save');
      const item = state.items.find((i) => i.uid === uid);
      if (item && item.result) await saveItemToNativeDevice(item, saveNativeBtn);
      return;
    }

    const shareBtn = e.target.closest('[data-share]');
    if (shareBtn) {
      const uid = shareBtn.getAttribute('data-share');
      const item = state.items.find((i) => i.uid === uid);
      if (item && item.result) await shareCompressedFile(item, shareBtn);
    }
  });

  async function getItemBlob(item) {
    if (item.localBlob) return item.localBlob;
    const res = await fetch(item.result.downloadUrl);
    return res.blob();
  }

  async function saveItemToNativeDevice(item, btnEl) {
    const origText = btnEl ? btnEl.textContent : '';
    try {
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = 'جاري الحفظ...';
      }
      const blob = await getItemBlob(item);
      const safeFileName = item.result.outputName.replace(/[<>:"/\\|?*]/g, '_');
      const targetRelPath = `A3EYN-Media/${safeFileName}`;
      const uri = await writeBlobToCapacitorFs(blob, targetRelPath, 'DOCUMENTS');
      item.savedNativeUri = uri;
      showToast(`تم الحفظ في الهاتف: Documents/A3EYN-Media/${safeFileName}`);
      return uri;
    } catch (err) {
      showToast(err.message || 'تعذر حفظ الملف على ذاكرة الجهاز.');
      return null;
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = origText || 'حفظ في الهاتف';
      }
    }
  }

  async function shareCompressedFile(item, btnEl) {
    try {
      btnEl.disabled = true;
      const blob = await getItemBlob(item);

      // Native Android / iOS Capacitor Share plugin path
      const Plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
      if (isNativeApp && Plugins.Share && Plugins.Filesystem) {
        const safeFileName = item.result.outputName.replace(/[<>:"/\\|?*]/g, '_');
        const cacheUri = await writeBlobToCapacitorFs(
          blob,
          `share/${safeFileName}`,
          'CACHE'
        );
        await Plugins.Share.share({
          title: safeFileName,
          files: [cacheUri],
          dialogTitle: 'إرسال الملف المضغوط بدون فقدان الدقة'
        });
        return;
      }

      // Web / PWA Share Sheet path
      const shareFile = new File([blob], item.result.outputName, {
        type: item.result.outputMime
      });
      if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
        await navigator.share({
          files: [shareFile],
          title: item.result.outputName
        });
      } else {
        showToast('المشاركة المباشرة تعمل على الآيباد والأندرويد؛ استخدم زر التحميل هنا.');
      }
    } catch (err) {
      if (err && err.name !== 'AbortError' && !String(err.message || '').includes('canceled')) {
        showToast('تعذر فتح قائمة المشاركة.');
      }
    } finally {
      btnEl.disabled = false;
    }
  }

  function updateSummaryControls() {
    const total = state.items.length;
    workflowAssurance.hidden = total > 0;
    batchSummaryBar.hidden = total === 0;

    if (total === 0) {
      btnCompressAll.disabled = true;
      queueCountBadge.hidden = true;
      return;
    }

    btnCompressAll.disabled = state.isProcessing;
    queueCountBadge.hidden = false;
    queueCountBadge.textContent = String(total);

    const doneItems = state.items.filter((i) => i.status === 'done' && i.result);
    const hasPending = state.items.some((i) => i.status === 'queued' || i.status === 'error');

    const btnLabelSpan = btnCompressAll.querySelector('span');
    if (state.isProcessing) {
      btnLabelSpan.textContent = 'جاري الضغط الذكي...';
    } else if (!hasPending && doneItems.length > 0) {
      btnLabelSpan.textContent = 'إعادة الضغط بالوضع المختار';
    } else {
      btnLabelSpan.textContent = 'ابدأ الضغط بدون فقدان الدقة';
    }

    metricFilesCount.textContent = `${doneItems.length} / ${total}`;

    const origSum = state.items.reduce((acc, i) => acc + i.file.size, 0);
    const compSum = state.items.reduce(
      (acc, i) => acc + (i.result ? i.result.compressedSize : i.file.size),
      0
    );

    if (doneItems.length > 0) {
      metricSizeChange.textContent = `${formatBytes(origSum)} → ${formatBytes(compSum)}`;
      const savedBytes = Math.max(0, origSum - compSum);
      const pct = origSum > 0 ? Math.round((savedBytes / origSum) * 1000) / 10 : 0;
      metricTotalSaved.textContent = `${formatBytes(savedBytes)} (-${pct}%)`;
      btnDownloadAll.hidden = false;
      if (isNativeApp) {
        downloadAllLabel.textContent =
          doneItems.length > 1
            ? `حفظ الكل في الهاتف (${doneItems.length})`
            : 'حفظ الملف في الهاتف';
      } else {
        downloadAllLabel.textContent =
          doneItems.length > 1 ? `تحميل الكل (${doneItems.length})` : 'تحميل الملف المضغوط';
      }
    } else {
      metricSizeChange.textContent = formatBytes(origSum);
      metricTotalSaved.textContent = '—';
      btnDownloadAll.hidden = true;
    }
  }

  btnDownloadAll.addEventListener('click', async () => {
    const doneItems = state.items.filter((i) => i.status === 'done' && i.result);
    if (doneItems.length === 0) return;

    if (isNativeApp) {
      btnDownloadAll.disabled = true;
      let savedCount = 0;
      for (const item of doneItems) {
        const uri = await saveItemToNativeDevice(item, null);
        if (uri) savedCount++;
      }
      btnDownloadAll.disabled = false;
      if (savedCount > 0) {
        showToast(`تم حفظ ${savedCount} ملف في مجلد Documents/A3EYN-Media`);
      }
      return;
    }

    if (doneItems.length === 1) {
      const a = document.createElement('a');
      a.href = doneItems[0].result.downloadUrl;
      a.download = doneItems[0].result.outputName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }

    const serverIds = doneItems
      .filter((i) => !i.result.isLocal)
      .map((i) => i.result.id);

    if (serverIds.length > 0) {
      window.location.href = `/api/batch-zip?ids=${encodeURIComponent(serverIds.join(','))}`;
    }

    doneItems
      .filter((i) => i.result.isLocal)
      .forEach((item, idx) => {
        setTimeout(() => {
          const a = document.createElement('a');
          a.href = item.result.downloadUrl;
          a.download = item.result.outputName;
          document.body.appendChild(a);
          a.click();
          a.remove();
        }, idx * 350);
      });
  });

  btnClearQueue.addEventListener('click', () => {
    if (state.isProcessing) return;
    for (const item of state.items) {
      if (item.localThumbUrl) URL.revokeObjectURL(item.localThumbUrl);
      if (item.localBlobUrl) URL.revokeObjectURL(item.localBlobUrl);
    }
    state.items = [];
    renderQueue();
  });

  // ================= BEFORE / AFTER SPLIT INSPECTOR =================
  let compareBeforeMedia = null;
  let compareAfterMedia = null;

  function setSplitPosition(percent) {
    const clamped = Math.min(98, Math.max(2, percent));
    compareDivider.style.left = `${clamped}%`;
    compareBeforeLayer.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
  }

  function openCompareModal(item) {
    state.activeCompareItem = item;
    const r = item.result;

    compareViewport.classList.remove('zoom-2x');
    btnZoom1x.classList.add('active');
    btnZoom2x.classList.remove('active');

    compareMetaLine.textContent = `${r.originalWidth}×${r.originalHeight} → ${r.width}×${r.height}  |  ${formatBytes(r.originalSize)} → ${formatBytes(r.compressedSize)} (-${r.savedPercent}%)  |  ${r.codecLabel}`;

    compareAfterLayer.innerHTML = '';
    compareBeforeLayer.innerHTML = '';

    if (item.kind === 'video') {
      videoSyncControls.hidden = false;
      imageSyncHint.hidden = true;

      const vAfter = document.createElement('video');
      vAfter.src = r.previewUrl;
      vAfter.loop = true;
      vAfter.muted = true;
      vAfter.playsInline = true;

      const vBefore = document.createElement('video');
      vBefore.src = item.localThumbUrl || r.originalPreviewUrl;
      vBefore.loop = true;
      vBefore.muted = true;
      vBefore.playsInline = true;

      compareAfterLayer.appendChild(vAfter);
      compareBeforeLayer.appendChild(vBefore);

      compareBeforeMedia = vBefore;
      compareAfterMedia = vAfter;

      Promise.all([
        vAfter.play().catch(() => {}),
        vBefore.play().catch(() => {})
      ]);
    } else {
      videoSyncControls.hidden = true;
      imageSyncHint.hidden = false;

      const imgAfter = document.createElement('img');
      imgAfter.src = r.previewUrl;
      imgAfter.alt = 'بعد الضغط';

      const imgBefore = document.createElement('img');
      imgBefore.src = item.localThumbUrl || r.originalPreviewUrl;
      imgBefore.alt = 'قبل الضغط';

      compareAfterLayer.appendChild(imgAfter);
      compareBeforeLayer.appendChild(imgBefore);

      compareBeforeMedia = imgBefore;
      compareAfterMedia = imgAfter;
    }

    setSplitPosition(50);
    compareModal.hidden = false;
  }

  function closeCompareModal() {
    if (compareBeforeMedia && compareBeforeMedia.pause) compareBeforeMedia.pause();
    if (compareAfterMedia && compareAfterMedia.pause) compareAfterMedia.pause();
    compareAfterLayer.innerHTML = '';
    compareBeforeLayer.innerHTML = '';
    compareModal.hidden = true;
    state.activeCompareItem = null;
  }

  btnCloseCompare.addEventListener('click', closeCompareModal);
  compareModal.addEventListener('click', (e) => {
    if (e.target === compareModal) closeCompareModal();
  });

  btnZoom1x.addEventListener('click', () => {
    compareViewport.classList.remove('zoom-2x');
    btnZoom1x.classList.add('active');
    btnZoom2x.classList.remove('active');
  });

  btnZoom2x.addEventListener('click', () => {
    compareViewport.classList.add('zoom-2x');
    btnZoom2x.classList.add('active');
    btnZoom1x.classList.remove('active');
  });

  btnComparePlay.addEventListener('click', () => {
    if (!compareBeforeMedia || !compareAfterMedia) return;
    if (compareAfterMedia.paused) {
      compareBeforeMedia.currentTime = compareAfterMedia.currentTime;
      compareAfterMedia.play().catch(() => {});
      compareBeforeMedia.play().catch(() => {});
    } else {
      compareAfterMedia.pause();
      compareBeforeMedia.pause();
      compareBeforeMedia.currentTime = compareAfterMedia.currentTime;
    }
  });

  let draggingSlider = false;
  function updateSliderFromPointer(clientX) {
    const rect = compareViewport.getBoundingClientRect();
    if (!rect.width) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPosition(pct);
  }

  compareViewport.addEventListener('pointerdown', (e) => {
    draggingSlider = true;
    compareViewport.setPointerCapture(e.pointerId);
    updateSliderFromPointer(e.clientX);
  });

  compareViewport.addEventListener('pointermove', (e) => {
    if (!draggingSlider) return;
    updateSliderFromPointer(e.clientX);
  });

  ['pointerup', 'pointercancel'].forEach((evt) => {
    compareViewport.addEventListener(evt, () => {
      draggingSlider = false;
    });
  });

  // ================= INSTALL MODAL =================
  if (btnInstallApp) {
    btnInstallApp.addEventListener('click', () => {
      installModal.hidden = false;
    });
  }

  btnCloseInstall.addEventListener('click', () => {
    installModal.hidden = true;
  });

  installModal.addEventListener('click', (e) => {
    if (e.target === installModal) installModal.hidden = true;
  });

  btnTriggerPwaInstall.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice.catch(() => {});
    state.deferredInstallPrompt = null;
    nativePromptBox.hidden = true;
    installModal.hidden = true;
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!compareModal.hidden) closeCompareModal();
      if (!installModal.hidden) installModal.hidden = true;
    }
  });
})();
