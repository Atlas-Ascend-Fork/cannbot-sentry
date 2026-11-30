// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensure7z, readCaptureBuffer, decompressToPlain } from '@/lib/compression';

const captures = JSON.parse(fs.readFileSync(
  new URL('../data/compression-failure/captures.json', import.meta.url), 'utf8'
));
const original = Buffer.from(JSON.stringify(captures.old) + '\n');
const updated = Buffer.from(JSON.stringify(captures.new) + '\n');
let staged: string;
beforeEach(() => { staged = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-archive-')); });
afterEach(() => { fs.rmSync(staged, { force: true, recursive: true }); });

function expectUnreadableSourceFailure(input: string) {
  if (process.getuid?.() !== 0) {
    expect(() => ensure7z(input)).toThrow(/7za a failed/);
    return;
  }
  fs.chmodSync(path.dirname(input), 0o777);
  const child = spawnSync(process.execPath, [
    '--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '-e',
    'const module = await import(process.argv[1]);'
      + 'try { module.ensure7z(process.argv[2]); process.exitCode = 1; }'
      + 'catch (error) { console.error(String(error)); process.exitCode = 23; }',
    new URL('../../src/lib/compression.ts', import.meta.url).href, input,
  ], { uid: 65534, gid: 65534, env: { ...process.env, TSX_DISABLE_CACHE: '1' } });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(23);
  expect(child.stderr.toString()).toMatch(/7za a failed/);
  expect(child.stderr.toString()).toMatch(/Permission denied/i);
}

describe('staging archive publication', () => {
  it('identifies an empty staging product while preserving the durable snapshot and source', () => {
    const input = path.join(staged, 'empty-stage.jsonl');
    fs.writeFileSync(input, original);
    const durable = ensure7z(input);
    const durableBytes = fs.readFileSync(durable);
    fs.writeFileSync(input, updated);
    const emptyMetadata = fs.statSync(durable);
    emptyMetadata.size = 0;
    const metadata = vi.spyOn(fs, 'statSync').mockReturnValueOnce(emptyMetadata);
    let failure: unknown;
    try { ensure7z(input); } catch (error) { failure = error; }
    finally { metadata.mockRestore(); }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(/7z compress produced no output: .*\.capture-compress-[^/]+\//);
    expect(String(failure)).not.toBe('Error: 7z compress produced no output: ' + durable);
    expect(fs.readFileSync(durable)).toEqual(durableBytes);
    expect(readCaptureBuffer(durable)).toEqual(original);
    expect(fs.readFileSync(input)).toEqual(updated);
    expect(fs.readdirSync(staged).some(name => name.startsWith('.capture-compress-'))).toBe(false);
  });

  it.each(['unreadable', 'missing'])('preserves durable artifacts when the %s source fails', (fault) => {
    const input = path.join(staged, 'session with spaces.jsonl');
    fs.writeFileSync(input, original);
    const durable = ensure7z(input);
    const durableBytes = fs.readFileSync(durable);
    const legacy = input + '.gz';
    const gzip = zlib.gzipSync(original);
    fs.writeFileSync(legacy, gzip);
    if (fault === 'unreadable') {
      fs.writeFileSync(input, updated);
      fs.chmodSync(input, 0);
    }
    try {
      if (fault === 'unreadable') expectUnreadableSourceFailure(input);
      else expect(() => ensure7z(input)).toThrow(/7za a failed/);
      expect(readCaptureBuffer(durable)).toEqual(original);
      expect(fs.readFileSync(durable)).toEqual(durableBytes);
      expect(fs.readFileSync(legacy)).toEqual(gzip);
    } finally {
      if (fault === 'unreadable') fs.chmodSync(input, 0o600);
    }
    if (fault === 'unreadable') expect(fs.readFileSync(input)).toEqual(updated);
    expect(fs.readdirSync(staged).some(name => name.startsWith('.capture-compress-'))).toBe(false);
  });

  it('replaces a prior snapshot only with a readable updated archive', () => {
    const live = path.join(staged, 'replace.jsonl');
    fs.writeFileSync(live, original);
    const prior = ensure7z(live);
    fs.writeFileSync(live + '.gz', zlib.gzipSync(original));
    fs.writeFileSync(live, updated);
    const published = ensure7z(live);
    expect(published).toBe(prior);
    expect(readCaptureBuffer(published)).toEqual(updated);
    expect(fs.readdirSync(staged)).toEqual(['replace.jsonl.7z']);
  });

  it('produces identical archive bytes from equal synthetic inputs in distinct stages', () => {
    const snapshots = ['one', 'two'].map(folder => {
      const parent = path.join(staged, folder);
      fs.mkdirSync(parent);
      const input = path.join(parent, '会话 with spaces.jsonl');
      fs.writeFileSync(input, updated);
      const archive = ensure7z(input);
      expect(readCaptureBuffer(archive)).toEqual(updated);
      return fs.readFileSync(archive);
    });
    expect(snapshots[1]).toEqual(snapshots[0]);
  });

  it('migrates legacy gzip and preserves data through a later staging round trip', () => {
    const legacy = path.join(staged, 'legacy.jsonl.gz');
    fs.writeFileSync(legacy, zlib.gzipSync(original));
    const encoded = ensure7z(legacy);
    expect(fs.existsSync(legacy)).toBe(false);
    const plaintext = decompressToPlain(encoded);
    fs.writeFileSync(plaintext, Buffer.concat([original, updated]));
    expect(readCaptureBuffer(ensure7z(plaintext))).toEqual(Buffer.concat([original, updated]));
    expect(fs.existsSync(plaintext)).toBe(false);
  });
});
