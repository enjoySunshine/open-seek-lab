'use strict';

var mp4 = require('../lib/mp4'),
    flv = require('../lib/flv'),
    codecs = require('../lib/codecs'),
    utils = require('./utils'),
    QUnit = require('qunit'),

    mp4tools = require('../lib/tools/mp4-inspector'),

    H264Stream = codecs.h264.H264Stream,

    PAT = utils.PAT,
    generatePMT = utils.generatePMT,
    packetize = utils.packetize,
    videoPes = utils.videoPes,

    accessUnitDelimiter = [0x09, 0x01],
    idrSlice = [0x05, 0x01],
    // a non-IDR coded slice, nal_unit_type 1
    predictedSlice = [0x01, 0x01],
    // a recovery point sei_message with recovery_frame_cnt 0
    recoveryPointZero = [0x06, 0x06, 0x01, 0x80, 0x80],
    // a recovery point sei_message with recovery_frame_cnt 2
    recoveryPointTwo = [0x06, 0x06, 0x01, 0x60, 0x80],
    // an sei_message of payload type 5, which is not a recovery point
    userDataUnregistered = [0x06, 0x05, 0x01, 0x00, 0x80],
    sps = [
      0x07,
      0x27, 0x42, 0xe0, 0x0b,
      0xa9, 0x18, 0x60, 0x9d,
      0x80, 0x53, 0x06, 0x01,
      0x06, 0xb6, 0xc2, 0xb5,
      0xef, 0x7c, 0x04
    ],
    pps = [0x08, 0x01];

mp4.tools = mp4tools;

var runTransmuxer = function(Transmuxer) {
  var
    transmuxer = new Transmuxer(),
    segments = [];

  transmuxer.on('data', function(segment) {
    segments.push(segment);
  });

  transmuxer.push(packetize(PAT));
  transmuxer.push(packetize(generatePMT({hasVideo: true})));

  var push = function(nal, pts) {
    transmuxer.push(packetize(videoPes(nal, true, pts)));
  };

  // an initial IDR frame so that the segment has a valid leading keyframe
  push(accessUnitDelimiter, 90000);
  push(pps, 90000);
  push(sps, 90000);
  push(idrSlice, 90000);

  // an open-gop recovery point that needs no earlier frames
  push(accessUnitDelimiter, 90004);
  push(recoveryPointZero, 90004);
  push(predictedSlice, 90004);

  // a recovery point that still needs two later frames
  push(accessUnitDelimiter, 90008);
  push(recoveryPointTwo, 90008);
  push(predictedSlice, 90008);

  // an sei that is not a recovery point at all
  push(accessUnitDelimiter, 90012);
  push(userDataUnregistered, 90012);
  push(predictedSlice, 90012);

  // a plain predicted frame with no sei
  push(accessUnitDelimiter, 90016);
  push(predictedSlice, 90016);

  transmuxer.flush();

  return segments;
};

QUnit.module('H264 Stream - recovery point');

QUnit.test('parses recovery point sei messages', function(assert) {
  var
    h264Stream = new H264Stream(),
    events = [];

  h264Stream.on('data', function(event) {
    events.push(event);
  });

  h264Stream.push({
    type: 'video',
    pts: 1,
    dts: 1,
    data: new Uint8Array([0x00, 0x00, 0x00, 0x01].concat(recoveryPointZero))
  });
  h264Stream.push({
    type: 'video',
    pts: 2,
    dts: 2,
    data: new Uint8Array([0x00, 0x00, 0x00, 0x01].concat(recoveryPointTwo))
  });
  h264Stream.push({
    type: 'video',
    pts: 3,
    dts: 3,
    data: new Uint8Array([0x00, 0x00, 0x00, 0x01].concat(userDataUnregistered))
  });
  h264Stream.flush();

  assert.equal(events.length, 3, 'parsed three sei nal units');
  assert.equal(events[0].recoveryPoint.recoveryFrameCount, 0,
    'read recovery_frame_cnt 0 from the 0x80 payload');
  assert.equal(events[1].recoveryPoint.recoveryFrameCount, 2,
    'read recovery_frame_cnt 2 from the 0x60 payload');
  assert.equal(events[2].recoveryPoint, null,
    'ignored an sei that is not a recovery point');
});

QUnit.module('MP4 - open gop recovery point');

QUnit.test('marks only count-zero recovery points as random access samples', function(assert) {
  var segments = runTransmuxer(mp4.Transmuxer),
      boxes = mp4.tools.inspect(segments[0].data),
      trun = boxes[0].boxes[1].boxes[2],
      samples = trun.samples;

  assert.equal(samples.length, 5, 'generated five video samples');

  assert.equal(samples[0].flags.dependsOn, 2, 'the Idr sample depends on nothing');
  assert.equal(samples[0].flags.isNonSyncSample, 0, 'the Idr sample is a sync sample');

  assert.equal(samples[1].flags.dependsOn, 2,
    'the count-zero recovery sample depends on nothing');
  assert.equal(samples[1].flags.isNonSyncSample, 0,
    'the count-zero recovery sample is a sync sample');

  [2, 3, 4].forEach(function(index) {
    assert.equal(samples[index].flags.dependsOn, 1,
      'sample ' + index + ' depends on other samples');
    assert.equal(samples[index].flags.isNonSyncSample, 1,
      'sample ' + index + ' is a non-sync sample');
  });
});

QUnit.test('does not prepend an earlier gop to a count-zero recovery frame', function(assert) {
  var
    segments = runTransmuxer(mp4.Transmuxer),
    boxes = mp4.tools.inspect(segments[0].data),
    trun = boxes[0].boxes[1].boxes[2];

  assert.equal(trun.samples.length, 5,
    'kept every frame, so the recovery frame was treated as a segment start');
});

QUnit.module('FLV - open gop recovery point');

QUnit.test('marks only count-zero recovery points as key frames', function(assert) {
  var
    segments = runTransmuxer(flv.Transmuxer),
    // the sequence header and extra data tags share the video tag type but
    // are not media samples; AVCPacketType 1 marks a NALU tag
    tags = segments[0].tags.videoTags.filter(function(tag) {
      return tag.bytes[12] === 1;
    }),
    frameType = function(tag) {
      return (tag.bytes[11] & 0xf0) >>> 4;
    };

  assert.equal(tags.length, 5, 'generated five video tags');

  assert.equal(frameType(tags[0]), 1, 'the Idr tag is a key frame');
  assert.equal(tags[0].keyFrame, true, 'the Idr tag is flagged as a key frame');

  assert.equal(frameType(tags[1]), 1, 'the count-zero recovery tag is a key frame');
  assert.equal(tags[1].keyFrame, true,
    'the count-zero recovery tag is flagged as a key frame');

  [2, 3, 4].forEach(function(index) {
    assert.equal(frameType(tags[index]), 2,
      'tag ' + index + ' is an inter frame');
    assert.notOk(tags[index].keyFrame,
      'tag ' + index + ' is not flagged as a key frame');
  });
});
