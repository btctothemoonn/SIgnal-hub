import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import ts from 'typescript';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const path = new URL(`./important-push-settings.apewire-${process.pid}.mjs`, import.meta.url);
const realFetch = globalThis.fetch;
let renderer;
const calls = [];
let state = { enabled: true, envEnabled: true, effective: true, reader: { updatedAt: 1, channel: 'apewirenewsCN', joined: false, lastMessageAt: null, read: { error: null }, ingest: { error: null }, push: { error: null } } };
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, method: init.method ?? 'GET', body: init.body });
  if (init.method === 'PUT') state = { ...state, enabled: JSON.parse(init.body).enabled };
  return { ok: true, json: async () => state };
};
try {
  const source = readFileSync(new URL('./important-push-settings.tsx', import.meta.url), 'utf8');
  writeFileSync(path, ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  const { ApeWirePushToggle } = await import(path.href);
  await act(async () => { renderer = TestRenderer.create(React.createElement(ApeWirePushToggle)); });
  const box = () => renderer.root.findByProps({ 'aria-label': 'ApeWire 快讯推送' });
  assert.equal(box().props.checked, true, 'default on');
  assert.ok(JSON.stringify(renderer.toJSON()).includes('未关注 @apewirenewsCN'), 'reader problems show next to the switch');
  await act(async () => { box().props.onChange({ target: { checked: false } }); });
  assert.deepEqual(calls.at(-1), { url: '/api/eqn-news/apewire-push', method: 'PUT', body: '{"enabled":false}' });
  assert.equal(box().props.checked, false);
  state = { ...state, envEnabled: false, effective: false };
  await act(async () => renderer.unmount());
  await act(async () => { renderer = TestRenderer.create(React.createElement(ApeWirePushToggle)); });
  assert.ok(JSON.stringify(renderer.toJSON()).includes('APEWIRE_NEWS_PUSH'), 'env switch off is explained');
} finally {
  if (renderer) await act(async () => renderer.unmount());
  globalThis.fetch = realFetch;
  rmSync(path, { force: true });
}
console.log('apewire push toggle passed');
