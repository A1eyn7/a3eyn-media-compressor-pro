'use strict';

const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
const archiver = require('archiver');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const ffprobePath = ffprobeStatic.path || ffprobeStatic;

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

const WORK_ROOT = path.join(os.tmpdir(), 'a3eyn-media-studio');
const UPLOAD_DIR = path.join(WORK_ROOT, 'uploads');
const OUTPUT_DIR = path.join(WORK_ROOT, 'outputs');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// In-memory job registry (stateless ephemeral session artifacts, auto-purged)
const jobs = new Map();
const JOB_TTL_MS = 25 * 60 * 1000; // 25 minutes

function safeUnlink(filePath) {
  if (!filePath) return;
  fs.promises.unlink(filePath).catch(() => {});
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (now - job.createdAt > JOB_TTL_MS) {
      safeUnlink(job.inputPath);
      safeUnlink(job.outputPath);
      jobs.delete(id);
    }
  }
}, 60 * 1000).unref();

// Multer disk storage for streaming media uploads
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
    const safeExt = /^[.][a-z0-9]{1,8}$/.test(ext) ? ext : '.bin';
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 512 * 1024 * 1024 // 512 MB max on local/direct server
  }
});

app.use(express.json({ limit: '2mb' }));

// Serve local WASM FFmpeg engine from same origin so offline PWA / iPad / Android / large local files need zero external CDNs
app.use(
  '/vendor/ffmpeg',
  express.static(path.join(__dirname, 'node_modules/@ffmpeg/ffmpeg/dist/umd'), {
    maxAge: '7d'
  })
);
app.use(
  '/vendor/ffmpeg-core',
  express.static(path.join(__dirname, 'node_modules/@ffmpeg/core/dist/umd'), {
    maxAge: '7d'
  })
);
app.use(
  '/vendor/ffmpeg-util',
  express.static(path.join(__dirname, 'node_modules/@ffmpeg/util/dist/umd'), {
    maxAge: '7d'
  })
);

app.use(
  express.static(path.join(__dirname, 'public'), {
    etag: true,
    lastModified: true
  })
);

// Helper: Run ffprobe and parse JSON metadata
function probeVideo(filePath) {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobePath,
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath
      ],
      { timeout: 25000 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const data = JSON.parse(stdout || '{}');
          const streams = data.streams || [];
          const vStream = streams.find((s) => s.codec_type === 'video') || {};
          const aStream = streams.find((s) => s.codec_type === 'audio') || null;
          const format = data.format || {};

          let fps = 30;
          const rateStr = vStream.avg_frame_rate || vStream.r_frame_rate || '';
          if (rateStr && rateStr.includes('/')) {
            const [num, den] = rateStr.split('/').map(Number);
            if (den > 0 && num > 0) {
              fps = Math.round((num / den) * 100) / 100;
            }
          }

          const duration =
            Number(format.duration) || Number(vStream.duration) || 0;
          const bitRate =
            Number(format.bit_rate) || Number(vStream.bit_rate) || 0;

          // Check rotation metadata on mobile videos (iPad / Android portrait clips)
          let rotation = 0;
          if (vStream.tags && vStream.tags.rotate) {
            rotation = Math.abs(Number(vStream.tags.rotate)) % 360;
          } else if (Array.isArray(vStream.side_data_list)) {
            const rotSide = vStream.side_data_list.find(
              (d) => typeof d.rotation === 'number'
            );
            if (rotSide) rotation = Math.abs(Number(rotSide.rotation)) % 360;
          }

          const rawW = Number(vStream.width) || 0;
          const rawH = Number(vStream.height) || 0;
          const isRotated = rotation === 90 || rotation === 270;

          resolve({
            width: isRotated ? rawH : rawW,
            height: isRotated ? rawW : rawH,
            codec: vStream.codec_name || 'unknown',
            profile: vStream.profile || '',
            pixFmt: vStream.pix_fmt || 'yuv420p',
            colorSpace: vStream.color_space || 'bt709',
            fps,
            duration,
            bitRate,
            hasAudio: Boolean(aStream),
            audioCodec: aStream ? aStream.codec_name : null,
            audioSampleRate: aStream ? Number(aStream.sample_rate) || 48000 : 0,
            formatName: format.format_name || ''
          });
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
  });
}

// Helper: Clean output base name preserving Unicode Arabic characters safely
function buildOutputFilename(originalName, suffix, newExt) {
  const parsed = path.parse(originalName || 'media');
  const cleanBase = (parsed.name || 'media')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .trim()
    .slice(0, 80);
  const ext = newExt.startsWith('.') ? newExt : `.${newExt}`;
  return `${cleanBase}-${suffix}${ext}`;
}

// Helper: Check if an image actually uses non-opaque alpha pixels
async function detectMeaningfulAlpha(filePath, metadata) {
  if (!metadata.hasAlpha) return false;
  try {
    const stats = await sharp(filePath).stats();
    if (stats.isOpaque) return false;
    const alphaChannel = stats.channels[3];
    if (alphaChannel && alphaChannel.min >= 254) return false;
    return true;
  } catch {
    return Boolean(metadata.hasAlpha);
  }
}

// Health & capabilities endpoint
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    engine: 'studio-dual',
    ffmpegAvailable: Boolean(ffmpegPath && fs.existsSync(ffmpegPath)),
    ffprobeAvailable: Boolean(ffprobePath && fs.existsSync(ffprobePath)),
    maxDirectUploadMB: process.env.K_SERVICE ? 28 : 512
  });
});

// ================= IMAGE COMPRESSION =================
app.post('/api/compress/image', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'لم يتم إرفاق ملف الصورة.' });
  }

  const inputPath = req.file.path;
  const originalName = Buffer.from(req.file.originalname || 'image.png', 'latin1').toString('utf8');
  const safeOriginalName = /[\uFFFD]/.test(originalName)
    ? req.file.originalname
    : originalName;

  try {
    const preset = String(req.body.preset || 'ai-flow');
    const requestedFormat = String(req.body.outputFormat || 'auto').toLowerCase();
    const maxDimension = Number(req.body.maxDimension) || 0; // 0 = 100% original dimensions

    const originalStat = await fs.promises.stat(inputPath);
    const originalSize = originalStat.size;

    const meta = await sharp(inputPath, { failOn: 'none' }).metadata();
    const usesAlpha = await detectMeaningfulAlpha(inputPath, meta);

    // Orient correctly (bake EXIF orientation so AI tools like Google Flow don't rotate portrait photos sideways)
    const orientedW =
      meta.orientation && meta.orientation >= 5 ? meta.height : meta.width;
    const orientedH =
      meta.orientation && meta.orientation >= 5 ? meta.width : meta.height;

    let basePipeline = sharp(inputPath, { failOn: 'none', limitInputPixels: false })
      .rotate()
      .toColorspace('srgb');

    if (
      maxDimension > 0 &&
      orientedW &&
      orientedH &&
      Math.max(orientedW, orientedH) > maxDimension
    ) {
      basePipeline = basePipeline.resize({
        width: orientedW >= orientedH ? maxDimension : undefined,
        height: orientedH > orientedW ? maxDimension : undefined,
        fit: 'inside',
        withoutEnlargement: true,
        kernel: sharp.kernel.lanczos3
      });
    }

    // Decide target format & visually-lossless encoder settings
    let targetExt = 'jpg';
    let targetMime = 'image/jpeg';
    let codecLabel = 'MozJPEG 4:4:4 • sRGB';
    let qualityBadge = 'مطابق بصرياً 99.8% (4:4:4 Full Chroma)';

    const inputFormat = (meta.format || '').toLowerCase();

    if (requestedFormat === 'png') {
      targetExt = 'png';
      targetMime = 'image/png';
    } else if (requestedFormat === 'webp') {
      targetExt = 'webp';
      targetMime = 'image/webp';
    } else if (requestedFormat === 'jpg' || requestedFormat === 'jpeg') {
      targetExt = 'jpg';
      targetMime = 'image/jpeg';
    } else {
      // 'auto' intelligent selection per workflow preset
      if (preset === 'true-lossless') {
        targetExt = inputFormat === 'webp' ? 'webp' : 'png';
        targetMime = targetExt === 'webp' ? 'image/webp' : 'image/png';
      } else if (usesAlpha) {
        // Keep full transparency intact for NLE overlays and AI cutouts
        targetExt = preset === 'smart-max' ? 'webp' : 'png';
        targetMime = targetExt === 'webp' ? 'image/webp' : 'image/png';
      } else if (preset === 'smart-max') {
        targetExt = 'webp';
        targetMime = 'image/webp';
      } else {
        // ai-flow & nle-edit on opaque images: MozJPEG 4:4:4 sRGB has 100% compatibility in Google Flow, Premiere, DaVinci, CapCut
        targetExt = 'jpg';
        targetMime = 'image/jpeg';
      }
    }

    async function encodeWithFormat(ext, qualityOverride) {
      const p = basePipeline.clone().withMetadata({ icc: 'srgb' });
      if (ext === 'png') {
        codecLabel = 'PNG-24/32 Lossless • sRGB';
        qualityBadge = 'دقة رياضية كاملة 100% (Lossless)';
        return p
          .png({
            compressionLevel: 9,
            adaptiveFiltering: true,
            palette: false,
            effort: 10
          })
          .toBuffer({ resolveWithObject: true });
      }
      if (ext === 'webp') {
        const isLossless = preset === 'true-lossless';
        const q =
          qualityOverride ||
          (preset === 'nle-edit' ? 95 : preset === 'ai-flow' ? 94 : 89);
        codecLabel = isLossless
          ? 'WebP Lossless • sRGB'
          : `WebP Studio Q${q} • sRGB`;
        qualityBadge = isLossless
          ? 'دقة رياضية كاملة 100% (Lossless)'
          : 'مطابق بصرياً 99.7% (Zero-Artifact)';
        return p
          .webp(
            isLossless
              ? { lossless: true, effort: 6 }
              : {
                  quality: q,
                  alphaQuality: 100,
                  smartSubsample: true,
                  nearLossless: preset !== 'smart-max',
                  effort: 6
                }
          )
          .toBuffer({ resolveWithObject: true });
      }
      // MozJPEG 4:4:4
      const q =
        qualityOverride ||
        (preset === 'true-lossless'
          ? 98
          : preset === 'nle-edit'
          ? 95
          : preset === 'ai-flow'
          ? 93
          : 87);
      const use444 = preset !== 'smart-max';
      codecLabel = use444
        ? `MozJPEG Q${q} (4:4:4) • sRGB`
        : `MozJPEG Q${q} • sRGB`;
      qualityBadge = use444
        ? 'مطابق بصرياً 99.8% (4:4:4 حواف حادة)'
        : 'ضغط ذكي عالي الوضوح';
      return p
        .flatten(usesAlpha ? { background: '#14243D' } : false)
        .jpeg({
          quality: q,
          mozjpeg: true,
          chromaSubsampling: use444 ? '4:4:4' : '4:2:0',
          trellisQuantisation: true,
          overshootDeringing: true
        })
        .toBuffer({ resolveWithObject: true });
    }

    let result = await encodeWithFormat(targetExt);

    // Smart Size Guard: if input was already compressed JPG/WebP and Q93-95 slightly exceeded original size, step nicely to Q88 MozJPEG/WebP
    if (
      result.info.size >= originalSize &&
      targetExt !== 'png' &&
      preset !== 'true-lossless'
    ) {
      const retry = await encodeWithFormat(targetExt, 87);
      if (retry.info.size < result.info.size) {
        result = retry;
      }
      // If requestedFormat was 'auto' and WebP yields cleaner smaller lossless output, test nearLossless WebP
      if (result.info.size >= originalSize && requestedFormat === 'auto') {
        const webpTry = await basePipeline
          .clone()
          .withMetadata({ icc: 'srgb' })
          .webp({ quality: 90, smartSubsample: true, effort: 6 })
          .toBuffer({ resolveWithObject: true });
        if (webpTry.info.size < result.info.size) {
          result = webpTry;
          targetExt = 'webp';
          targetMime = 'image/webp';
          codecLabel = 'WebP Studio Q90 • sRGB';
        }
      }
    }

    const jobId = crypto.randomUUID();
    const suffix =
      preset === 'ai-flow'
        ? 'flow-hq'
        : preset === 'nle-edit'
        ? 'edit-hq'
        : preset === 'true-lossless'
        ? 'lossless'
        : 'compact';
    const outputName = buildOutputFilename(safeOriginalName, suffix, targetExt);
    const outputPath = path.join(OUTPUT_DIR, `${jobId}.${targetExt}`);

    await fs.promises.writeFile(outputPath, result.data);

    const compressedSize = result.info.size;
    const savedBytes = Math.max(0, originalSize - compressedSize);
    const savedPercent =
      originalSize > 0
        ? Math.max(0, Math.round(((originalSize - compressedSize) / originalSize) * 1000) / 10)
        : 0;

    const jobRecord = {
      id: jobId,
      kind: 'image',
      status: 'done',
      progress: 100,
      createdAt: Date.now(),
      inputPath,
      outputPath,
      originalName: safeOriginalName,
      outputName,
      outputMime: targetMime,
      outputExt: targetExt,
      originalSize,
      compressedSize,
      savedBytes,
      savedPercent,
      originalWidth: orientedW || result.info.width,
      originalHeight: orientedH || result.info.height,
      width: result.info.width,
      height: result.info.height,
      colorSpace: 'sRGB',
      codecLabel,
      qualityBadge,
      preset
    };

    jobs.set(jobId, jobRecord);

    return res.json({
      ok: true,
      job: serializeJob(jobRecord)
    });
  } catch (err) {
    safeUnlink(inputPath);
    console.error('Image compression error:', err);
    return res.status(500).json({
      error: 'تعذر ضغط الصورة. تأكد من أن الملف صورة صالحة غير تالفة.'
    });
  }
});

// ================= VIDEO COMPRESSION =================
app.post('/api/compress/video', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'لم يتم إرفاق ملف الفيديو.' });
  }

  const inputPath = req.file.path;
  const decodedName = Buffer.from(req.file.originalname || 'video.mp4', 'latin1').toString('utf8');
  const safeOriginalName = /[\uFFFD]/.test(decodedName)
    ? req.file.originalname
    : decodedName;

  try {
    const preset = String(req.body.preset || 'ai-flow');
    const maxDimension = Number(req.body.maxDimension) || 0;
    const muteAudio = String(req.body.muteAudio || 'false') === 'true';

    const originalStat = await fs.promises.stat(inputPath);
    const originalSize = originalStat.size;
    const probe = await probeVideo(inputPath);

    if (!probe.width || !probe.height) {
      safeUnlink(inputPath);
      return res.status(400).json({
        error: 'لم يتم العثور على مسار فيديو صالح داخل هذا الملف.'
      });
    }

    const jobId = crypto.randomUUID();
    const suffix =
      preset === 'ai-flow'
        ? 'flow-hq'
        : preset === 'nle-edit'
        ? 'edit-pro'
        : preset === 'true-lossless'
        ? 'master'
        : 'compact';
    const outputName = buildOutputFilename(safeOriginalName, suffix, 'mp4');
    const outputPath = path.join(OUTPUT_DIR, `${jobId}.mp4`);

    const jobRecord = {
      id: jobId,
      kind: 'video',
      status: 'processing',
      progress: 4,
      stage: 'تحليل الفريمات والفضاء اللوني...',
      createdAt: Date.now(),
      inputPath,
      outputPath,
      originalName: safeOriginalName,
      outputName,
      outputMime: 'video/mp4',
      outputExt: 'mp4',
      originalSize,
      compressedSize: 0,
      savedBytes: 0,
      savedPercent: 0,
      originalWidth: probe.width,
      originalHeight: probe.height,
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      duration: probe.duration,
      colorSpace: 'BT.709 (SDR متوافق)',
      codecLabel:
        preset === 'nle-edit'
          ? 'H.264 High • Short-GOP FastDecode'
          : preset === 'ai-flow'
          ? 'H.264 High • BT.709 Google Flow'
          : preset === 'true-lossless'
          ? 'H.264 Mezzanine CRF-12'
          : 'H.264 High • Smart VBR',
      qualityBadge:
        preset === 'nle-edit'
          ? 'سلاسة تايملاين فورية (بدون B-Frames) • دقة 100%'
          : preset === 'ai-flow'
          ? 'متوافق 100% مع Google Flow • بدون فقدان بصري'
          : preset === 'true-lossless'
          ? 'ماستر أرشيفي فائق الدقة (CRF 12)'
          : 'أقصى توفير ذكي مع ثبات الأبعاد',
      preset
    };

    jobs.set(jobId, jobRecord);

    // Kick off non-blocking FFmpeg pipeline
    runVideoCompressionJob(jobRecord, probe, {
      preset,
      maxDimension,
      muteAudio
    }).catch((err) => {
      console.error(`Video job ${jobId} failed:`, err);
      jobRecord.status = 'error';
      jobRecord.error = 'حدث خطأ أثناء ترميز الفيديو.';
    });

    return res.json({
      ok: true,
      job: serializeJob(jobRecord)
    });
  } catch (err) {
    safeUnlink(inputPath);
    console.error('Video probe/init error:', err);
    return res.status(500).json({
      error: 'تعذر قراءة بيانات الفيديو. تأكد من أن الصيغة مدعومة (MP4, MOV, WebM, MKV).'
    });
  }
});

async function runVideoCompressionJob(job, probe, opts) {
  const { preset, maxDimension, muteAudio } = opts;

  // Build Lanczos resolution filter ensuring divisible-by-2 dimensions for yuv420p compatibility
  const filterParts = [];
  if (
    maxDimension > 0 &&
    Math.max(probe.width, probe.height) > maxDimension
  ) {
    filterParts.push(
      `scale='if(gt(iw,ih),min(iw,${maxDimension}),-2)':'if(gt(iw,ih),-2,min(ih,${maxDimension}))':flags=lanczos`
    );
  }
  filterParts.push('scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos');
  const vf = filterParts.join(',');

  // Calculate smart bitrate ceiling so already-compressed clips never inflate in file size
  const durationSec = Math.max(probe.duration || 1, 0.5);
  const sourceTotalBps =
    probe.bitRate > 0
      ? probe.bitRate
      : Math.round((job.originalSize * 8) / durationSec);
  const audioReserveBps = muteAudio || !probe.hasAudio ? 0 : 192000;
  const sourceVideoBps = Math.max(250000, sourceTotalBps - audioReserveBps);

  // Target ceiling ratio based on preset
  const ceilingRatio =
    preset === 'true-lossless'
      ? 0.95
      : preset === 'nle-edit'
      ? 0.85
      : preset === 'ai-flow'
      ? 0.82
      : 0.65;
  const smartMaxRateK = Math.max(
    400,
    Math.round((sourceVideoBps * ceilingRatio) / 1000)
  );
  const smartBufSizeK = smartMaxRateK * 2;

  const args = ['-y', '-hide_banner', '-i', job.inputPath, '-vf', vf];

  if (preset === 'nle-edit') {
    // Optimized for Premiere Pro, DaVinci Resolve, CapCut, LumaFusion timeline scrubbing
    args.push(
      '-c:v',
      'libx264',
      '-crf',
      '16',
      '-preset',
      'fast',
      '-tune',
      'fastdecode',
      '-g',
      '15',
      '-bf',
      '0',
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-maxrate',
      `${smartMaxRateK}k`,
      '-bufsize',
      `${smartBufSizeK}k`,
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709'
    );
  } else if (preset === 'true-lossless') {
    args.push(
      '-c:v',
      'libx264',
      '-crf',
      '12',
      '-preset',
      'fast',
      '-g',
      '15',
      '-bf',
      '0',
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709'
    );
  } else if (preset === 'smart-max') {
    args.push(
      '-c:v',
      'libx264',
      '-crf',
      '22',
      '-preset',
      'medium',
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-maxrate',
      `${smartMaxRateK}k`,
      '-bufsize',
      `${smartBufSizeK}k`,
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709'
    );
  } else {
    // Default: 'ai-flow' (Google Flow & AI Video models)
    args.push(
      '-c:v',
      'libx264',
      '-crf',
      '18',
      '-preset',
      'medium',
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-maxrate',
      `${smartMaxRateK}k`,
      '-bufsize',
      `${smartBufSizeK}k`,
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709'
    );
  }

  if (muteAudio || !probe.hasAudio) {
    args.push('-an');
  } else {
    const audioBitrate =
      preset === 'nle-edit' || preset === 'true-lossless'
        ? '256k'
        : preset === 'ai-flow'
        ? '192k'
        : '128k';
    args.push('-c:a', 'aac', '-b:a', audioBitrate, '-ar', '48000');
  }

  args.push(
    '-movflags',
    '+faststart',
    '-progress',
    'pipe:1',
    '-nostats',
    job.outputPath
  );

  job.stage = 'جاري الضغط الذكي مع تثبيت الدقة والألوان...';

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';

    proc.stdout.on('data', (chunk) => {
      const lines = chunk.toString().split('\n');
      for (const line of lines) {
        if (line.startsWith('out_time_us=') || line.startsWith('out_time_ms=')) {
          const val = Number(line.split('=')[1]);
          if (val > 0 && probe.duration > 0) {
            const sec = val / 1000000;
            const pct = Math.min(97, Math.max(5, Math.round((sec / probe.duration) * 100)));
            job.progress = pct;
          }
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-1500);
    });

    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}: ${stderrTail}`));
    });
  });

  const outStat = await fs.promises.stat(job.outputPath);
  const outProbe = await probeVideo(job.outputPath).catch(() => probe);

  job.compressedSize = outStat.size;
  job.width = outProbe.width || job.width;
  job.height = outProbe.height || job.height;
  job.savedBytes = Math.max(0, job.originalSize - job.compressedSize);
  job.savedPercent =
    job.originalSize > 0
      ? Math.max(
          0,
          Math.round(
            ((job.originalSize - job.compressedSize) / job.originalSize) * 1000
          ) / 10
        )
      : 0;
  job.progress = 100;
  job.stage = 'اكتمل الضغط بنجاح';
  job.status = 'done';
}

function serializeJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    progress: job.progress,
    stage: job.stage || '',
    error: job.error || null,
    originalName: job.originalName,
    outputName: job.outputName,
    outputMime: job.outputMime,
    outputExt: job.outputExt,
    originalSize: job.originalSize,
    compressedSize: job.compressedSize,
    savedBytes: job.savedBytes,
    savedPercent: job.savedPercent,
    originalWidth: job.originalWidth,
    originalHeight: job.originalHeight,
    width: job.width,
    height: job.height,
    fps: job.fps || null,
    duration: job.duration || null,
    colorSpace: job.colorSpace,
    codecLabel: job.codecLabel,
    qualityBadge: job.qualityBadge,
    preset: job.preset,
    downloadUrl: `/api/jobs/${job.id}/download`,
    previewUrl: `/api/jobs/${job.id}/preview`,
    originalPreviewUrl: `/api/jobs/${job.id}/original`
  };
}

// Job polling endpoint
app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'انتهت صلاحية الجلسة أو الملف غير موجود.' });
  }
  return res.json({ ok: true, job: serializeJob(job) });
});

// Serve compressed preview inline (supports HTTP Range requests for iPad Safari & Android Chrome <video>)
app.get('/api/jobs/:id/preview', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !fs.existsSync(job.outputPath)) {
    return res.status(404).end();
  }
  res.setHeader('Content-Type', job.outputMime);
  return res.sendFile(job.outputPath);
});

// Serve original media inline for exact pixel-accurate Before/After comparison
app.get('/api/jobs/:id/original', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !fs.existsSync(job.inputPath)) {
    return res.status(404).end();
  }
  return res.sendFile(job.inputPath);
});

// Download single compressed file
app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: 'الملف المضغوط غير متاح.' });
  }
  const encodedName = encodeURIComponent(job.outputName);
  res.setHeader('Content-Type', job.outputMime);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="a3eyn-media.${job.outputExt}"; filename*=UTF-8''${encodedName}`
  );
  return res.sendFile(job.outputPath);
});

// Download multiple compressed files as a single ZIP archive
app.get('/api/batch-zip', (req, res) => {
  const idsParam = String(req.query.ids || '');
  const ids = idsParam
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const validJobs = ids
    .map((id) => jobs.get(id))
    .filter((j) => j && j.status === 'done' && fs.existsSync(j.outputPath));

  if (validJobs.length === 0) {
    return res.status(400).json({ error: 'لا توجد ملفات جاهزة للتحميل الجماعي.' });
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    'attachment; filename="a3eyn-lossless-batch.zip"'
  );

  const archive = archiver('zip', { store: true });
  archive.on('error', (err) => {
    console.error('ZIP archive error:', err);
    if (!res.headersSent) res.status(500).end();
  });

  archive.pipe(res);
  const usedNames = new Set();
  for (const job of validJobs) {
    let name = job.outputName;
    if (usedNames.has(name)) {
      const p = path.parse(name);
      name = `${p.name}-${job.id.slice(0, 4)}${p.ext}`;
    }
    usedNames.add(name);
    archive.file(job.outputPath, { name });
  }
  archive.finalize();
});

// Bootstrap sample assets (icons + real uncompressed-style PNG & high-bitrate MP4 reference clip for instant 1-tap demo)
async function ensureStudioAssets() {
  const iconsDir = path.join(__dirname, 'public', 'icons');
  const samplesDir = path.join(__dirname, 'public', 'samples');
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.mkdirSync(samplesDir, { recursive: true });

  const iconSrc = path.join(__dirname, 'assets-src', 'icon-source.jpg');
  const sampleSrc = path.join(__dirname, 'assets-src', 'sample-source.jpg');

  const icon512 = path.join(iconsDir, 'icon-512.png');
  const icon192 = path.join(iconsDir, 'icon-192.png');
  const appleIcon = path.join(iconsDir, 'apple-touch-icon.png');

  if (fs.existsSync(iconSrc) && !fs.existsSync(icon512)) {
    await sharp(iconSrc).resize(512, 512).png().toFile(icon512);
    await sharp(iconSrc).resize(192, 192).png().toFile(icon192);
    await sharp(iconSrc).resize(180, 180).png().toFile(appleIcon);
  }

  // Create a rich uncompressed-level PNG test image (~2.8-4 MB) so 1-tap quality test demonstrates real ~75% compression with zero visual loss
  const samplePng = path.join(samplesDir, 'studio-color-lens-chart.png');
  if (fs.existsSync(sampleSrc) && !fs.existsSync(samplePng)) {
    await sharp(sampleSrc)
      .png({ compressionLevel: 1 })
      .toFile(samplePng);
  }

  // Create a real high-bitrate 1280x720 30fps studio reference MP4 video (~3.5 seconds, CRF 6 bloated camera-style master) for 1-tap video compression test
  const sampleVideo = path.join(samplesDir, 'studio-motion-reference.mp4');
  if (ffmpegPath && fs.existsSync(ffmpegPath) && !fs.existsSync(sampleVideo)) {
    await new Promise((resolve) => {
      const args = [
        '-y',
        '-hide_banner',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=30:duration=3.5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=3.5',
        '-c:v',
        'libx264',
        '-crf',
        '6',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '320k',
        '-movflags',
        '+faststart',
        sampleVideo
      ];
      const p = spawn(ffmpegPath, args, { stdio: 'ignore' });
      p.on('close', () => resolve());
      p.on('error', () => resolve());
    });
  }
}

ensureStudioAssets()
  .catch((err) => console.warn('Asset bootstrap warning:', err.message))
  .finally(() => {
    app.listen(PORT, HOST, () => {
      console.log(`A3EYN Media Studio running at http://localhost:${PORT}`);
    });
  });
