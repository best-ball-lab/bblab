// generate-icons.js
// Run this once with Node.js to generate the PNG icons needed by the extension:
// node generate-icons.js
//
// Requires: npm install canvas
// OR just use any image editor to create simple 16x16, 48x48, 128x128 PNG icons
// and save them as icons/icon16.png, icons/icon48.png, icons/icon128.png

const { createCanvas } = require('canvas');
const fs = require('fs');
const path = require('path');

if (!fs.existsSync('icons')) fs.mkdirSync('icons');

function makeIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');

  // Background
  ctx.fillStyle = '#0f1318';
  ctx.beginPath();
  ctx.roundRect(0, 0, size, size, size * 0.18);
  ctx.fill();

  // Green "M" for Matrix
  ctx.fillStyle = '#4ade80';
  ctx.font = `bold ${size * 0.58}px Arial`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('M', size / 2, size / 2 + size * 0.04);

  const buffer = canvas.toBuffer('image/png');
  fs.writeFileSync(path.join('icons', `icon${size}.png`), buffer);
  console.log(`Created icon${size}.png`);
}

[16, 48, 128].forEach(makeIcon);
console.log('Done! Icons saved to icons/ folder.');
