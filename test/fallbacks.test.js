import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fallbackFor } from '../js/fallbacks.js';

const allOn = () => true;
const err = (status, message) => Object.assign(new Error(message), { status });
const IMAGES = { images: true, toolImages: false, files: false };
const TOOL_IMAGES = { images: true, toolImages: true, files: false };
const FILES = { images: false, toolImages: false, files: true };
const NONE = { images: false, toolImages: false, files: false };

test('media rejections switch off the matching feature', () => {
  assert.equal(fallbackFor(err(400, 'image input is not supported by this model'), IMAGES, allOn)?.key, 'vision');
  assert.equal(fallbackFor(err(400, 'tool message content must be a string'), TOOL_IMAGES, allOn)?.key, 'toolImages');
  assert.equal(fallbackFor(err(400, 'unsupported content part type: file'), FILES, allOn)?.key, 'documents');
});

test('a media fallback needs the request to have carried that media', () => {
  assert.equal(fallbackFor(err(400, 'image input is not supported'), NONE, allOn), null);
});

test('proxy error pages never switch media off', () => {
  const page = '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"><title>502 Bad Gateway</title></head><body>image</body></html>';
  assert.equal(fallbackFor(err(502, page), { images: true, toolImages: true, files: true }, allOn), null);
  assert.equal(fallbackFor(err(400, page), { images: true, toolImages: true, files: true }, allOn), null);
});

test('server errors and context overflows never switch media off', () => {
  assert.equal(fallbackFor(err(500, 'CUDA out of memory while encoding the image'), IMAGES, allOn), null);
  assert.equal(fallbackFor(err(400, 'the request (140000 tokens with images) exceeds the context size 131072'), IMAGES, allOn), null);
  assert.equal(fallbackFor(err(413, 'request entity too large'), FILES, allOn), null);
});

test('explicit tool capability errors switch tools off', () => {
  const errors = [
    err(500, 'HTTP 500: tools param requires --jinja flag'),
    err(400, 'HTTP 400: This model does not support tool calling.'),
    err(400, 'Tool calls are not supported for this model.'),
    err(400, 'Unsupported parameter: "tools".'),
    Object.assign(err(400, 'This request option is unavailable.'), { code: 'unsupported_parameter', param: 'tools' }),
  ];
  for (const error of errors) assert.equal(fallbackFor(error, NONE, allOn)?.key, 'toolsSupported', error.message);
});

test('tool history, schema and other request failures do not switch tools off', () => {
  const errors = [
    err(400, 'HTTP 400: Tool calls need results before the next message.'),
    err(400, 'Unknown or duplicate tool result call_id: call_1.'),
    err(400, 'Tool calls are not supported in user messages.'),
    err(400, 'This model does not support tools together with this input format.'),
    err(400, 'Unsupported parameter: tools[0].'),
    Object.assign(err(400, 'Tool calls are not supported.'), { code: 'unsupported_parameter', param: 'input[2]' }),
    Object.assign(err(400, 'Malformed tool schema.'), { code: 'invalid_request', param: 'tools' }),
    err(400, 'Context length exceeded with tools'),
    err(502, 'HTTP 502: <!doctype html><title>Tool gateway</title>'),
    err(500, 'jinja: exception rendering tool arguments'),
  ];
  for (const error of errors) assert.equal(fallbackFor(error, NONE, allOn), null, error.message);
});

test('reasoning and usage fallbacks still match', () => {
  assert.equal(fallbackFor(err(400, 'unsupported field: reasoning_content'), NONE, allOn)?.key, 'sendReasoning');
  assert.equal(fallbackFor(err(400, 'unknown field stream_options'), NONE, allOn)?.key, 'requestUsage');
});

test('a feature already off is skipped', () => {
  assert.equal(fallbackFor(err(400, 'image input is not supported'), IMAGES, (f) => f.key !== 'vision'), null);
});

test('network errors (no status) never fall back', () => {
  assert.equal(fallbackFor(new Error('image'), IMAGES, allOn), null);
});
