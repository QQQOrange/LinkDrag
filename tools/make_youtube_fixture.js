'use strict';
/**
 * Build test/fixtures/youtube_visionos.json from a real VISIONOS player
 * response: every field is kept, only the signed URLs are replaced so the
 * fixture stays small and never expires.
 */
const fs = require('node:fs');
const path = require('node:path');

const source = process.argv[2] || path.join(__dirname, '..', '..', 'probe', 'visionos-player.json');
const out = process.argv[3] || path.join(__dirname, '..', 'test', 'fixtures', 'youtube_visionos.json');

const data = JSON.parse(fs.readFileSync(source, 'utf8'));
const keep = new Set(['itag', 'mimeType', 'bitrate', 'averageBitrate', 'width', 'height', 'fps', 'quality', 'qualityLabel',
  'audioSampleRate', 'audioChannels', 'contentLength', 'approxDurationMs', 'audioTrack', 'xtags', 'initRange', 'indexRange']);
const formats = (data.streamingData.adaptiveFormats || []).map(format => {
  const copy = {};
  for (const key of Object.keys(format)) {
    if (keep.has(key)) copy[key] = format[key];
  }
  copy.url = 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=' + format.itag
    + '&mime=' + encodeURIComponent(format.mimeType) + '&sig=test-signature';
  return copy;
});
const fixture = {
  playabilityStatus: data.playabilityStatus,
  videoDetails: {
    videoId: data.videoDetails.videoId,
    title: data.videoDetails.title,
    lengthSeconds: data.videoDetails.lengthSeconds,
    author: data.videoDetails.author,
    channelId: data.videoDetails.channelId,
    thumbnail: data.videoDetails.thumbnail
  },
  streamingData: {
    expiresInSeconds: '21540',
    adaptiveFormats: formats,
    hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls_variant/expire/1794481300/id/test/index.m3u8'
  }
};
fs.writeFileSync(out, JSON.stringify(fixture, null, 1));
console.log('wrote', out, formats.length, 'formats');
