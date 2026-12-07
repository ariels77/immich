import path from 'node:path';

export const IMAGE_EXTENSIONS = new Set([
  '.3fr',
  '.ari',
  '.arw',
  '.avif',
  '.bmp',
  '.cap',
  '.cin',
  '.cr2',
  '.cr3',
  '.crw',
  '.dcr',
  '.dng',
  '.erf',
  '.fff',
  '.gif',
  '.heic',
  '.heif',
  '.hif',
  '.iiq',
  '.insp',
  '.jpe',
  '.jpeg',
  '.jpg',
  '.jxl',
  '.k25',
  '.kdc',
  '.mrw',
  '.nef',
  '.nrw',
  '.orf',
  '.ori',
  '.pef',
  '.png',
  '.psd',
  '.raf',
  '.raw',
  '.rw2',
  '.rwl',
  '.sr2',
  '.srf',
  '.srw',
  '.tif',
  '.tiff',
  '.webp',
  '.x3f',
]);

export const VIDEO_EXTENSIONS = new Set([
  '.3gp',
  '.3gpp',
  '.avi',
  '.flv',
  '.insv',
  '.m2t',
  '.m2ts',
  '.m4v',
  '.mkv',
  '.mov',
  '.mp4',
  '.mpe',
  '.mpeg',
  '.mpg',
  '.mts',
  '.mxf',
  '.ogg',
  '.ogv',
  '.ts',
  '.vob',
  '.webm',
  '.wmv',
]);

export const BROWSER_PREVIEWABLE_IMAGES = new Set([
  '.avif',
  '.bmp',
  '.gif',
  '.jpeg',
  '.jpg',
  '.jpe',
  '.png',
  '.webp',
]);

export const BROWSER_PREVIEWABLE_VIDEOS = new Set(['.m4v', '.mov', '.mp4', '.ogg', '.ogv', '.webm']);

export const MIME_BY_EXTENSION = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jpe': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.ogg': 'video/ogg',
  '.ogv': 'video/ogg',
  '.png': 'image/png',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
};

export const BACKUP_QUARANTINE_DIR_NAME = '.immich-companion-quarantine';

export const SYSTEM_EXCLUDED_DIR_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  '@eadir',
  '#recycle',
  '#snapshot',
  '.stversions',
  '.stfolder',
  '.git',
  'node_modules',
  '.immich-quarantine',
  BACKUP_QUARANTINE_DIR_NAME,
]);

export function getExtension(filePath) {
  return path.extname(filePath).toLowerCase();
}

export function classifyMediaType(filePath, allowedExtensions = null) {
  const ext = getExtension(filePath);
  if (!ext) {
    return null;
  }
  if (allowedExtensions) {
    if (!allowedExtensions.has(ext)) {
      return null;
    }
    return VIDEO_EXTENSIONS.has(ext) ? 'video' : 'image';
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  if (VIDEO_EXTENSIONS.has(ext)) {
    return 'video';
  }
  return null;
}

export function getMimeType(filePath) {
  const ext = getExtension(filePath);
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
}

export function isBrowserPreviewable(filePath) {
  const ext = getExtension(filePath);
  return BROWSER_PREVIEWABLE_IMAGES.has(ext) || BROWSER_PREVIEWABLE_VIDEOS.has(ext);
}
