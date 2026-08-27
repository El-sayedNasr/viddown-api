const fs = require('fs');
const path = require('path');

const MIME_TYPES = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  aiff: 'audio/aiff',
  opus: 'audio/opus',
  mp4: 'video/mp4',
};

function setDownloadHeaders(res, filename, format, contentLength, fallbackMime = 'application/octet-stream') {
  res.setHeader('Content-Type', MIME_TYPES[format] || fallbackMime);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (contentLength !== undefined && contentLength !== null) {
    res.setHeader('Content-Length', contentLength);
  }
}

function findFilesByPrefix(basePath) {
  const directory = path.dirname(basePath);
  const prefix = path.basename(basePath);
  try {
    return fs.readdirSync(directory)
      .filter(file => file.startsWith(prefix))
      .map(file => path.join(directory, file))
      .filter(file => fs.existsSync(file));
  } catch (_) {
    return [];
  }
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (_) {}
}

function removeFilesByPrefix(basePath) {
  findFilesByPrefix(basePath).forEach(safeUnlink);
}

module.exports = {
  findFilesByPrefix,
  removeFilesByPrefix,
  safeUnlink,
  setDownloadHeaders,
};
