'use strict';
/**
 * DASH manifest planning: representations, templated/timeline/byte-range
 * segments and the quality selection used by the download engine.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const dash = require(path.join(__dirname, '..', 'extension', 'engines', 'dash.js'));

const TEMPLATE_MANIFEST = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M10.5S">
  <BaseURL>https://cdn.example.com/vod/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentTemplate="shared">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1"
        media="video-$RepresentationID$-$Number$.m4s"
        initialization="video-$RepresentationID$-init.mp4"/>
      <Representation id="480" bandwidth="1200000" width="854" height="480" codecs="avc1.64001F"/>
      <Representation id="1080" bandwidth="5200000" width="1920" height="1080" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="zh">
      <SegmentTemplate timescale="44100" duration="176400" startNumber="1"
        media="audio-$RepresentationID$-$Number$.m4s"
        initialization="audio-$RepresentationID$-init.mp4"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

const TIMELINE_MANIFEST = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT13S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="90000" media="v/$RepresentationID$/$Time$.m4s"
        initialization="v/$RepresentationID$/init.mp4">
        <SegmentTimeline>
          <S t="0" d="270000" r="2"/>
          <S d="180000"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="900000" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
  </Period>
</MPD>`;

const LIST_MANIFEST = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT8S">
  <Period>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="audio" bandwidth="64000" codecs="mp4a.40.5">
        <SegmentList timescale="1000" duration="4000">
          <Initialization sourceURL="audio/init.mp4"/>
          <SegmentURL media="audio/seg-1.m4s"/>
          <SegmentURL media="audio/seg-2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const BASE_MANIFEST = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT30S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="1" bandwidth="2000000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>media-720.mp4</BaseURL>
        <SegmentBase indexRange="0-999" initializationRange="0-799"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

test('expands $Number$ templates into concrete segment URLs', () => {
  const parsed = dash.parse(TEMPLATE_MANIFEST, 'https://cdn.example.com/vod/manifest.mpd');
  assert.equal(parsed.ok, true);
  const video = dash.best(parsed, 'video');
  assert.ok(video);
  assert.equal(video.height, 1080);
  assert.equal(video.initUrl, 'https://cdn.example.com/vod/video-1080-init.mp4');
  // 70.5s / 4s per segment -> 18 segments
  assert.equal(video.segments.length, 18);
  assert.equal(video.segments[0].url, 'https://cdn.example.com/vod/video-1080-1.m4s');
  assert.equal(video.segments[17].url, 'https://cdn.example.com/vod/video-1080-18.m4s');
});

test('audio representations are selected by bandwidth', () => {
  const parsed = dash.parse(TEMPLATE_MANIFEST, 'https://cdn.example.com/vod/manifest.mpd');
  const audio = dash.best(parsed, 'audio');
  assert.equal(audio.id, 'a128');
  assert.equal(audio.segments.length, 18);
  // 176400 ticks at 44100 Hz == 4s per segment
  assert.equal(audio.segments[0].url, 'https://cdn.example.com/vod/audio-a128-1.m4s');
});

test('expands $Time$ segments from a SegmentTimeline, including r= repeats', () => {
  const parsed = dash.parse(TIMELINE_MANIFEST, 'https://cdn.example.com/timeline.mpd');
  const video = dash.videoOptions(parsed)[0];
  assert.equal(video.segments.length, 4);
  assert.deepEqual(video.segments.map(item => item.url), [
    'https://cdn.example.com/v/v0/0.m4s',
    'https://cdn.example.com/v/v0/270000.m4s',
    'https://cdn.example.com/v/v0/540000.m4s',
    'https://cdn.example.com/v/v0/810000.m4s'
  ]);
  assert.equal(video.segments[3].duration, 2);
});

test('handles SegmentList with an Initialization sourceURL', () => {
  const parsed = dash.parse(LIST_MANIFEST, 'https://cdn.example.com/list.mpd');
  const audio = dash.audioOptions(parsed)[0];
  assert.equal(audio.initUrl, 'https://cdn.example.com/audio/init.mp4');
  assert.deepEqual(audio.segments.map(item => item.url), [
    'https://cdn.example.com/audio/seg-1.m4s',
    'https://cdn.example.com/audio/seg-2.m4s'
  ]);
});

test('keeps single-file SegmentBase representations downloadable with byte ranges', () => {
  const parsed = dash.parse(BASE_MANIFEST, 'https://cdn.example.com/base.mpd');
  const video = dash.videoOptions(parsed)[0];
  assert.equal(video.segments.length, 0);
  assert.equal(video.single, 'https://cdn.example.com/media-720.mp4');
  assert.equal(video.initRange, '0-799');
  assert.equal(video.indexRange, '0-999');
});

test('ISO-8601 durations are parsed', () => {
  assert.equal(dash.parseDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(dash.parseDuration('PT13S'), 13);
  assert.equal(dash.parseDuration('PT4M'), 240);
  assert.equal(dash.parseDuration(''), 0);
});

test('rejects documents that are not manifests', () => {
  assert.equal(dash.parse('<html><body>nope</body></html>', 'https://a.test/').ok, false);
  assert.equal(dash.parse('', 'https://a.test/').reason, 'invalid-mpd');
});

test('multi-period manifests keep every representation', () => {
  const manifest = `<MPD mediaPresentationDuration="PT20S" type="static">
    <Period duration="PT10S"><AdaptationSet mimeType="video/mp4">
      <SegmentTemplate media="p1-$Number$.m4s" duration="5" timescale="1" startNumber="1"/>
      <Representation id="p1" bandwidth="1" height="480"/></AdaptationSet></Period>
    <Period duration="PT10S"><AdaptationSet mimeType="video/mp4">
      <SegmentTemplate media="p2-$Number$.m4s" duration="5" timescale="1" startNumber="1"/>
      <Representation id="p2" bandwidth="1" height="1080"/></AdaptationSet></Period>
  </MPD>`;
  const parsed = dash.parse(manifest, 'https://cdn.example.com/mpd.xml');
  assert.equal(dash.videoOptions(parsed).length, 2);
  assert.equal(dash.videoOptions(parsed)[0].height, 1080);
});
