import test from 'node:test';
import assert from 'node:assert/strict';
import { safePreviewContentType, buildInlineDisposition } from '../src/controllers/document.controller';
import { getKraStoragePath } from '../src/utils/document.utils';

test('preview never serves script-capable types inline', () => {
  assert.equal(safePreviewContentType('text/html', 'evil.html'), 'application/octet-stream');
  assert.equal(safePreviewContentType('image/svg+xml', 'evil.svg'), 'application/octet-stream');
  assert.equal(safePreviewContentType('text/html; charset=utf-8', 'x.pdf'), 'application/pdf');
});

test('preview keeps the accepted formats', () => {
  assert.equal(safePreviewContentType('application/pdf', 'a.pdf'), 'application/pdf');
  assert.equal(safePreviewContentType('IMAGE/PNG', 'a.png'), 'image/png');
  assert.equal(safePreviewContentType(null, 'scan.TIFF'), 'image/tiff');
  assert.equal(safePreviewContentType('application/octet-stream', 'scan.jpg'), 'image/jpeg');
});

test('content-disposition survives non-latin1 and hostile file names', () => {
  const header = buildInlineDisposition('Certificate – 2024 “final”.pdf');
  assert.doesNotThrow(() => {
    // Node validates header values the same way when they are set on a response.
    const { ServerResponse, IncomingMessage } = require('node:http');
    new ServerResponse(new IncomingMessage(null as never)).setHeader('Content-Disposition', header);
  });
  assert.match(header, /filename\*=UTF-8''Certificate%20%E2%80%93/);
  assert.doesNotMatch(buildInlineDisposition('a"\r\nX-Evil: 1.pdf'), /[\r\n]/);
});

test('every generated storage key fits the shape register accepts', () => {
  const shape = /^(?:general|kra[1-4])\/[a-z0-9_]{1,80}\/[0-9a-f-]{36}(?:\.[a-z0-9]{1,10})?$/;
  for (const [panel, name, mime] of [
    ['kra1_teaching_effectiveness', 'a b.PDF', 'application/pdf'],
    ['kra2_research_outputs', 'weird.p d f', 'application/pdf'],
    [undefined, 'noext', 'image/png'],
    ['kra4_continuing_development', 'x.' + 'a'.repeat(30), ''],
  ] as const) {
    assert.match(getKraStoragePath(panel, name, mime), shape);
  }
});
