const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const {
  findFilesByPrefix,
  removeFilesByPrefix,
  safeUnlink,
  setDownloadHeaders,
} = require('../utils');

test('setDownloadHeaders applies shared media download headers', () => {
  const headers = {};
  const res = {
    setHeader(name, value) {
      headers[name] = value;
    },
  };

  setDownloadHeaders(res, 'track.mp3', 'mp3', 0);

  assert.deepEqual(headers, {
    'Content-Type': 'audio/mpeg',
    'Content-Disposition': 'attachment; filename="track.mp3"',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': 0,
  });
});

test('setDownloadHeaders supports caller-specific MIME fallbacks', () => {
  const headers = {};
  const res = {
    setHeader(name, value) {
      headers[name] = value;
    },
  };

  setDownloadHeaders(res, 'download.bin', 'unknown', undefined, 'video/mp4');

  assert.equal(headers['Content-Type'], 'video/mp4');
  assert.equal(headers['Content-Length'], undefined);
});

test('prefix helpers find and remove only matching temporary files', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'viddown-utils-'));
  const basePath = path.join(directory, 'yt_video_123');
  const matchingFiles = [`${basePath}.mp4`, `${basePath}.part`];
  const unrelatedFile = path.join(directory, 'other.mp4');

  matchingFiles.forEach(file => fs.writeFileSync(file, 'data'));
  fs.writeFileSync(unrelatedFile, 'data');

  assert.deepEqual(findFilesByPrefix(basePath).sort(), matchingFiles.sort());

  removeFilesByPrefix(basePath);

  assert.deepEqual(findFilesByPrefix(basePath), []);
  assert.equal(fs.existsSync(unrelatedFile), true);

  safeUnlink(unrelatedFile);
  fs.rmdirSync(directory);
});
