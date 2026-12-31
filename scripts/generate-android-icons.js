'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.resolve(__dirname, '..');
const ICON_SRC = path.join(ROOT, 'assets-src/icon-source.jpg');
const RES_DIR = path.join(ROOT, 'android/app/src/main/res');

const DENSITIES = [
  { folder: 'mipmap-mdpi', launcher: 48, foreground: 108 },
  { folder: 'mipmap-hdpi', launcher: 72, foreground: 162 },
  { folder: 'mipmap-xhdpi', launcher: 96, foreground: 216 },
  { folder: 'mipmap-xxhdpi', launcher: 144, foreground: 324 },
  { folder: 'mipmap-xxxhdpi', launcher: 192, foreground: 432 }
];

async function main() {
  if (!fs.existsSync(ICON_SRC) || !fs.existsSync(RES_DIR)) {
    console.log('Skipping icon generation: source or android/res not found.');
    return;
  }

  for (const d of DENSITIES) {
    const dir = path.join(RES_DIR, d.folder);
    fs.mkdirSync(dir, { recursive: true });

    // Standard square/rounded launcher icon
    await sharp(ICON_SRC)
      .resize(d.launcher, d.launcher)
      .png()
      .toFile(path.join(dir, 'ic_launcher.png'));

    // Round mask icon
    const r = d.launcher / 2;
    const circleSvg = Buffer.from(
      `<svg width="${d.launcher}" height="${d.launcher}"><circle cx="${r}" cy="${r}" r="${r}" fill="#fff"/></svg>`
    );
    await sharp(ICON_SRC)
      .resize(d.launcher, d.launcher)
      .composite([{ input: circleSvg, blend: 'dest-in' }])
      .png()
      .toFile(path.join(dir, 'ic_launcher_round.png'));

    // Adaptive foreground (centered 72% safe zone on #14243D background)
    const inner = Math.round(d.foreground * 0.74);
    const resizedInner = await sharp(ICON_SRC).resize(inner, inner).png().toBuffer();
    await sharp({
      create: {
        width: d.foreground,
        height: d.foreground,
        channels: 4,
        background: '#14243D'
      }
    })
      .composite([{ input: resizedInner, gravity: 'center' }])
      .png()
      .toFile(path.join(dir, 'ic_launcher_foreground.png'));
  }

  // Set adaptive icon background color to @a3eyn Primary Navy (#14243D)
  const bgValuesFile = path.join(RES_DIR, 'values/ic_launcher_background.xml');
  fs.mkdirSync(path.dirname(bgValuesFile), { recursive: true });
  fs.writeFileSync(
    bgValuesFile,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#14243D</color>\n</resources>\n`
  );

  console.log('Generated @a3eyn Android launcher icons across all densities.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
