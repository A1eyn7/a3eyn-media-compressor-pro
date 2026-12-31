'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function copyDirSync(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else if (!entry.name.endsWith('.map')) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function main() {
  // 1. Bundle local FFmpeg WASM runtime into public/vendor for standalone Android APK & offline PWA
  copyDirSync(
    path.join(ROOT, 'node_modules/@ffmpeg/ffmpeg/dist/umd'),
    path.join(ROOT, 'public/vendor/ffmpeg')
  );
  copyDirSync(
    path.join(ROOT, 'node_modules/@ffmpeg/core/dist/umd'),
    path.join(ROOT, 'public/vendor/ffmpeg-core')
  );
  copyDirSync(
    path.join(ROOT, 'node_modules/@ffmpeg/util/dist/umd'),
    path.join(ROOT, 'public/vendor/ffmpeg-util')
  );

  // 2. Ensure PWA & App Icons
  const iconsDir = path.join(ROOT, 'public/icons');
  const samplesDir = path.join(ROOT, 'public/samples');
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.mkdirSync(samplesDir, { recursive: true });

  const iconSrc = path.join(ROOT, 'assets-src/icon-source.jpg');
  if (fs.existsSync(iconSrc)) {
    await sharp(iconSrc).resize(512, 512).png().toFile(path.join(iconsDir, 'icon-512.png'));
    await sharp(iconSrc).resize(192, 192).png().toFile(path.join(iconsDir, 'icon-192.png'));
    await sharp(iconSrc).resize(180, 180).png().toFile(path.join(iconsDir, 'apple-touch-icon.png'));
  }

  // 3. Ensure Sample Test Media
  const sampleSrc = path.join(ROOT, 'assets-src/sample-source.jpg');
  const samplePng = path.join(samplesDir, 'studio-color-lens-chart.png');
  if (fs.existsSync(sampleSrc) && !fs.existsSync(samplePng)) {
    await sharp(sampleSrc).png({ compressionLevel: 1 }).toFile(samplePng);
  }

  const sampleVideo = path.join(samplesDir, 'studio-motion-reference.mp4');
  if (ffmpegPath && fs.existsSync(ffmpegPath) && !fs.existsSync(sampleVideo)) {
    await new Promise((resolve) => {
      const p = spawn(
        ffmpegPath,
        [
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
        ],
        { stdio: 'ignore' }
      );
      p.on('close', () => resolve());
      p.on('error', () => resolve());
    });
  }

  console.log('Prepared public/vendor, public/icons, and public/samples successfully.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
