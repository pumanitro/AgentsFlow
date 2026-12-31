#!/usr/bin/env node
// Prints the download address of the published phone app and a QR code for it.
// The running Peers Flow writes link.json; this only reads it.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = process.env.PEERSFLOW_MOBILE_APK_DIR || path.join(os.homedir(), '.peersflow-mobile');

function readLink() {
  try {
    const link = JSON.parse(fs.readFileSync(path.join(dir, 'link.json'), 'utf8'));
    return typeof link.url === 'string' && /^https?:\/\//.test(link.url) && Date.parse(link.expiresAt) > Date.now() ? link : null;
  } catch {
    return null;
  }
}

async function main() {
  const link = readLink();
  if (!link) {
    console.error('No link yet: publish the app (android/publish-apk.sh) and restart Peers Flow.');
    process.exitCode = 1;
    return;
  }
  console.log(link.url);
  console.log(await require('qrcode').toString(link.url, { type: 'terminal', small: true }));
}

main();
