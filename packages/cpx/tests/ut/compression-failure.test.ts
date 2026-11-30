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

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-failure-')); });
afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

const captures = JSON.parse(fs.readFileSync(
  new URL('../data/compression-failure/captures.json', import.meta.url), 'utf8'
));
const first = JSON.stringify(captures.old) + '\n';
const second = JSON.stringify(captures.new) + '\n';

function existingArchive() {
  const plain = path.join(directory, 'capture with spaces.jsonl');
  fs.writeFileSync(plain, first);
  const archive = compressCaptureFile(plain);
  const bytes = fs.readFileSync(archive);
  const legacy = plain + '.gz';
  const gzip = zlib.gzipSync(first);
  fs.writeFileSync(legacy, gzip);
  return { plain, archive, bytes, legacy, gzip };
}
import { compressCaptureFile, readCaptureText, appendClaudeLine } from '../../src/writer.ts';
import { ensure7z, readCaptureText as readArchiveText } from '../../src/compression.ts';

function expectUnreadableSourceFailure(input: string) {
  if (process.getuid?.() !== 0) {
    expect(() => compressCaptureFile(input)).toThrow(/7za a failed/);
    return;
  }
  fs.chmodSync(path.dirname(input), 0o777);
  const child = spawnSync(process.execPath, [
    '--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '-e',
    'const module = await import(process.argv[1]);'
      + 'try { module.compressCaptureFile(process.argv[2]); process.exitCode = 1; }'
      + 'catch (error) { console.error(String(error)); process.exitCode = 23; }',
    new URL('../../src/writer.ts', import.meta.url).href, input,
  ], { uid: 65534, gid: 65534, env: { ...process.env, TSX_DISABLE_CACHE: '1' } });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(23);
  expect(child.stderr.toString()).toMatch(/7za a failed/);
  expect(child.stderr.toString()).toMatch(/Permission denied/i);
}

describe('capture archive failure recovery', () => {
  it('identifies an empty staging product while preserving the durable snapshot and source', () => {
    const state = existingArchive();
    fs.writeFileSync(state.plain, second);
    const emptyMetadata = fs.statSync(state.archive);
    emptyMetadata.size = 0;
    const metadata = vi.spyOn(fs, 'statSync').mockReturnValueOnce(emptyMetadata);
    let failure: unknown;
    try { compressCaptureFile(state.plain); } catch (error) { failure = error; }
    finally { metadata.mockRestore(); }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(/7z compress produced no output: .*\.capture-compress-[^/]+\//);
    expect(String(failure)).not.toBe('Error: 7z compress produced no output: ' + state.archive);
    expect(fs.readFileSync(state.archive)).toEqual(state.bytes);
    expect(readArchiveText(state.archive)).toBe(first);
    expect(fs.readFileSync(state.plain, 'utf8')).toBe(second);
    expect(fs.readFileSync(state.legacy)).toEqual(state.gzip);
    expect(fs.readdirSync(directory).some(name => name.startsWith('.capture-compress-'))).toBe(false);
  });

  it('retains the prior readable archive and legacy gzip on a real source permission error', () => {
    const state = existingArchive();
    fs.writeFileSync(state.plain, second);
    fs.chmodSync(state.plain, 0);
    try {
      expectUnreadableSourceFailure(state.plain);
      expect(fs.readFileSync(state.archive)).toEqual(state.bytes);
      expect(readArchiveText(state.archive)).toBe(first);
      expect(fs.readFileSync(state.legacy)).toEqual(state.gzip);
      expect(fs.statSync(state.plain).mode & 0o777).toBe(0);
    } finally {
      fs.chmodSync(state.plain, 0o600);
    }
    expect(fs.readFileSync(state.plain, 'utf8')).toBe(second);
    expect(fs.readdirSync(directory).sort()).toEqual([
      path.basename(state.plain), path.basename(state.archive), path.basename(state.legacy),
    ].sort());
  });

  it('keeps an existing archive when a staging plaintext source disappears', () => {
    const state = existingArchive();
    expect(() => ensure7z(state.plain)).toThrow(/7za a failed/);
    expect(fs.readFileSync(state.archive)).toEqual(state.bytes);
    expect(readArchiveText(state.archive)).toBe(first);
    expect(fs.readFileSync(state.legacy)).toEqual(state.gzip);
    expect(fs.existsSync(state.plain)).toBe(false);
  });

  it('publishes the new readable capture before clearing the plaintext and legacy gzip', () => {
    const state = existingArchive();
    fs.writeFileSync(state.plain, second);
    expect(compressCaptureFile(state.plain)).toBe(state.archive);
    expect(readCaptureText(state.archive)).toBe(second);
    expect(fs.existsSync(state.plain)).toBe(false);
    expect(fs.existsSync(state.legacy)).toBe(false);
    expect(fs.readdirSync(directory)).toEqual([path.basename(state.archive)]);
  });

  it('keeps deterministic bytes and round trips fresh captures with spaces and Unicode', () => {
    const outputs = [];
    for (const name of ['left', 'right']) {
      const folder = path.join(directory, name);
      fs.mkdirSync(folder);
      const plain = path.join(folder, 'synthetic 中文 with spaces.jsonl');
      fs.writeFileSync(plain, second);
      const archive = compressCaptureFile(plain);
      expect(readCaptureText(archive)).toBe(second);
      outputs.push(fs.readFileSync(archive));
    }
    expect(outputs[0]).toEqual(outputs[1]);
  });
  it('resumes, appends and rearchives a real capture through the writer lifecycle', () => {
    const plain = path.join(directory, 'resume.jsonl');
    appendClaudeLine(plain, JSON.parse(first));
    const archive = compressCaptureFile(plain);
    appendClaudeLine(archive, JSON.parse(second));
    const updated = compressCaptureFile(plain);
    expect(readCaptureText(updated)).toBe(first + second);
    expect(fs.existsSync(plain)).toBe(false);
  });
});
