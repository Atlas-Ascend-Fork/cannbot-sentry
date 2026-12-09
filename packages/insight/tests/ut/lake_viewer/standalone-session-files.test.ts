// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 数据湖对「直接推入的原始目录」的识别与导入物化：这类目录没有经过上传管道
// 整理，一个文件就是一个会话，身份在文件名里（codex 的 sessions/年/月/日/、
// claude 的 projects/<项目>/<会话id>.jsonl）。识别规则由解析器注册表按来源
// 声明，数据湖不认识具体来源——这里用两种来源验证同一条规则。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { seedLakeConfig } from '../../helpers/lake-env';
import { isStandaloneSessionMain, listSessions, listSessionsDetailed, materializeSession } from '../../../src/lib/lake/mirror';
import { pruneStandaloneSessionFiles } from '../../../src/lib/lake/standalone';
import { classifyStandaloneSessionFile } from '../../../src/lib/ingest/adapters/standalone-naming';
import { getSource, resolveSource } from '../../../src/lib/ingest/adapters/registry';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lake-standalone-sessions-'));
const bare = path.join(TMP, 'lake.git');
const work = path.join(TMP, 'work');
seedLakeConfig(TMP, { address: bare });
process.env.LAKE_LFS = '0';
process.env.LAKE_VIEWER_CACHE_DIR = path.join(TMP, 'cache');

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' },
  });
const put = (rel: string, content = 'x'): void => {
  const p = path.join(work, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};

const sid = (n: number): string => `0199f0a1-0000-7000-8000-${String(n).padStart(12, '0')}`;
// codex 会话（issue #97 的目录结构：任务目录下有说明文件，会话按日期分目录）
const TASK = 'day0-v0.1/qwen_3_8_flash_codex';
const A = sid(1);
const B = sid(2);
const C = sid(3);
const D = sid(4);
const E = sid(5);
const rolloutName = (session: string, day: string): string => `rollout-2026-10-${day}T10-00-00-${session}.jsonl`;
const rolloutLine = (session: string): string =>
  `{"timestamp":"2026-10-24T10:00:00.000Z","type":"session_meta","payload":{"id":"${session}"},"ordinal":0}\n`;
// claude 会话（原始目录结构：projects/<项目>/<会话id>.jsonl，子代理在 <会话id>/subagents/）
const PROJECT = 'claude-raw/projects/demo-app';
const CA = 'a1a1a1a1-0000-7000-8000-000000000001';
const CB = 'b2b2b2b2-0000-7000-8000-000000000002';
const CC = 'c3c3c3c3-0000-7000-8000-000000000003';
const claudeLine = (session: string): string =>
  `{"type":"user","message":{"role":"user","content":"hi"},"sessionId":"${session}","uuid":"${session}"}\n`;

beforeAll(() => {
  git(TMP, 'init', '--bare', '-b', 'main', bare);
  git(TMP, 'clone', bare, work);
  put(`${TASK}/README.txt`, 'notes');
  put(`${TASK}/manifest.json`, '{}');
  put(`${TASK}/sessions/2026/10/24/${rolloutName(A, '24')}`, rolloutLine(A));
  put(`${TASK}/sessions/2026/10/26/${rolloutName(B, '26')}`, rolloutLine(B));
  put(`${TASK}/sessions/2026/10/27/${rolloutName(C, '27')}`, rolloutLine(C));
  put(`${TASK}/sessions/2026/10/28/${rolloutName(D, '28')}`, rolloutLine(D));
  // B 次日续聊：新日期目录下生成文件名不同、会话 id 相同的文件
  put(`${TASK}/sessions/2026/10/25/${rolloutName(B, '25')}`, rolloutLine(B));
  // 另一个范式下的同名日期目录：不能与 day0-v0.1 的会话并成一条
  put(`pure-codex/sessions/2026/10/24/${rolloutName(E, '24')}`, rolloutLine(E));
  put(`${PROJECT}/notes.md`, 'not a session');
  put(`${PROJECT}/${CA}.jsonl`, claudeLine(CA));
  put(`${PROJECT}/${CA}/subagents/${CB}.jsonl`, claudeLine(CB));
  put(`${PROJECT}/${CC}.jsonl`, claudeLine(CC));
  // 对照：viewer 范式目标文件与标准上传结构不受影响
  put('para/para.jsonl', claudeLine('target'));
  put('standard/demo-aaaa1111/demo-aaaa1111.jsonl.7z', 'zz');
  put('standard/demo-aaaa1111/demo-aaaa1111.meta.json', '{}');
  // 会话目录里的附属文件（查看器备注）：属于该会话，不是独立会话文件
  put('standard/demo-aaaa1111/demo-aaaa1111.notes.jsonl', claudeLine('note'));
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'raw session directory push');
  git(work, 'push', '-q', 'origin', 'main');
});

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

const bySid = <T extends { sid: string }>(rows: T[]): Map<string, T> => new Map(rows.map(r => [r.sid, r]));
const EXPECTED = [A, B, C, D, E, CA, CC, 'demo-aaaa1111'].sort();
/** 与导入编排层（lake/index.ts importLakeSession）相同的两步：导出，再按来源声明的会话文件集裁剪 */
const importFiles = (session: string): { main: string; dir: string; sourceType: string } => {
  const main = materializeSession(session);
  const sourceType = resolveSource('jsonl', main).sourceType;
  if (isStandaloneSessionMain(main, session)) pruneStandaloneSessionFiles(main, session, sourceType);
  return { main, dir: path.dirname(main), sourceType };
};

describe('lake 对直接推入的原始会话目录的识别', () => {
  it('注册表按来源声明识别独立会话文件并给出会话 id', () => {
    expect(classifyStandaloneSessionFile(`x/sessions/2026/10/24/${rolloutName(A, '24')}`)).toEqual({ sourceType: 'codex-jsonl', sessionId: A });
    expect(classifyStandaloneSessionFile(`${PROJECT}/${CA}.jsonl`)).toEqual({ sourceType: 'claude-jsonl', sessionId: CA });
    expect(classifyStandaloneSessionFile(`${TASK}/README.txt`)).toBeNull();
    expect(classifyStandaloneSessionFile(`${PROJECT}/notes.md`)).toBeNull();
  });

  it('查看器列表：codex 与 claude 的原始目录都按会话文件归组，每个会话一条', async () => {
    const m = bySid(await listSessionsDetailed());

    expect([...m.keys()].sort()).toEqual(EXPECTED);
    // 日期目录名、任务目录名、项目目录名都不再成为会话；范式目标文件也不是会话
    // 会话目录里的附属文件（<sid>.notes.jsonl）不产生 <sid>.notes 会话，也不把会话目录变成容器
    for (const phantom of ['24', '25', '26', '27', '28', 'qwen_3_8_flash_codex', 'demo-app', 'para', 'demo-aaaa1111.notes']) {
      expect(m.has(phantom)).toBe(false);
    }
    for (const s of [A, C, D]) {
      expect(m.get(s)).toMatchObject({ paradigm: 'day0-v0.1', framework: 'codex', fileCount: 1, recording: 'capture', isBaseline: false });
    }
    expect(m.get(E)).toMatchObject({ paradigm: 'pure-codex', framework: 'codex', fileCount: 1 });
    // 续聊：同一会话的两份文件归为一条
    expect(m.get(B)).toMatchObject({ paradigm: 'day0-v0.1', fileCount: 2 });
    expect(m.get(CA)).toMatchObject({ paradigm: 'claude-raw', framework: 'claude-code', fileCount: 2, recording: 'capture' });
    expect(m.get(CC)).toMatchObject({ paradigm: 'claude-raw', framework: 'claude-code', fileCount: 1 });
    expect(m.get('demo-aaaa1111')).toMatchObject({ paradigm: 'standard', fileCount: 3, framework: null });
  });

  it('查看器列表：上传提交归属到会话文件所在的目录', async () => {
    const m = bySid(await listSessionsDetailed());

    expect(m.get(A)?.commitSubject).toBe('raw session directory push');
    expect(m.get(CA)?.commitSubject).toBe('raw session directory push');
    expect(m.get(A)?.commitTime).not.toBe('');
  });

  it('导入对话框的同步列表与查看器列表一致', () => {
    const m = bySid(listSessions());

    expect([...m.keys()].sort()).toEqual(EXPECTED);
    expect(m.get(A)).toMatchObject({ paradigm: 'day0-v0.1', framework: 'codex', fileCount: 1 });
    expect(m.get(CA)).toMatchObject({ paradigm: 'claude-raw', framework: 'claude-code', fileCount: 2 });
  });
});

describe('lake 对直接推入的原始会话目录的导入物化', () => {
  it('codex：导出本会话的文件并保留原文件名，导入侧据此选中 codex 来源', () => {
    const { main, sourceType } = importFiles(A);

    expect(isStandaloneSessionMain(main, A)).toBe(true);
    expect(sourceType).toBe('codex-jsonl');
    expect(path.basename(main)).toBe(rolloutName(A, '24'));
    expect(fs.readFileSync(main, 'utf8')).toBe(rolloutLine(A));
    expect(getSource('codex-jsonl')!.listSessions!.call(null, path.dirname(main)).map(s => s.id)).toEqual([A]);
  });

  it('codex：同一日期目录下其他会话的文件不会被带出', () => {
    const a = importFiles(A);
    const e = importFiles(E);

    expect(path.basename(a.main)).toBe(rolloutName(A, '24'));
    expect(path.basename(e.main)).toBe(rolloutName(E, '24'));
    expect(fs.readdirSync(a.dir).sort()).toEqual([rolloutName(A, '24')]);
    expect(fs.readdirSync(e.dir).sort()).toEqual([rolloutName(E, '24')]);
  });

  it('codex：会话续聊后分布在两个日期目录的文件都能定位，主文件取最新一份', () => {
    // 来源的会话文件集不含同一 id 的其他文件（适配器约定一个文件一个会话），
    // 裁剪后只留主文件；不因同一会话 id 出现在多个目录而报错
    const b = importFiles(B);

    expect(path.basename(b.main)).toBe(rolloutName(B, '26'));
    expect(fs.readdirSync(b.dir).sort()).toEqual([rolloutName(B, '26')]);
  });

  it('claude：主文件与来源自己发现的子代理文件一起导出，同目录其他会话不带出', () => {
    const { main, dir, sourceType } = importFiles(CA);

    expect(sourceType).toBe('claude-jsonl');
    // 主文件平铺在物化根目录，与本会话的子代理目录并列
    expect(path.basename(main)).toBe(`${CA}.jsonl`);
    // 同目录下没有别的会话文件（CC 的主文件不带出）
    expect(fs.readdirSync(dir).filter(n => n.endsWith('.jsonl'))).toEqual([`${CA}.jsonl`]);
    expect(fs.readdirSync(dir).filter(n => n.startsWith(CA)).sort()).toEqual([CA, `${CA}.jsonl`]);
    expect(fs.readdirSync(path.join(dir, CA, 'subagents'))).toEqual([`${CB}.jsonl`]);
    expect(getSource('claude-jsonl')!.listSessionFiles!(main, CA)?.map(r => r.role)).toEqual(['main', 'subagent']);
  });

  it('裁剪只动本会话的文件，其他会话已导出的文件不受影响', () => {
    const a = importFiles(A);
    const ca = importFiles(CA);
    importFiles(E);

    // A 先导出、CA 后导出并裁剪：A 的主文件必须还在
    expect(fs.existsSync(a.main)).toBe(true);
    expect(path.basename(ca.main)).toBe(`${CA}.jsonl`);
  });

  it('标准上传结构的会话不走独立会话文件的处理', () => {
    // 会话目录形态的主文件 <sid>.jsonl[.7z|.gz] 不是独立会话文件
    expect(isStandaloneSessionMain(path.join('x', 'materialized', 'demo-aaaa1111.jsonl.7z'), 'demo-aaaa1111')).toBe(false);
    expect(isStandaloneSessionMain(path.join('x', 'materialized', 'demo-aaaa1111.native.jsonl'), 'demo-aaaa1111')).toBe(false);
    expect(isStandaloneSessionMain(path.join('x', 'materialized', rolloutName(A, '24')), A)).toBe(true);
  });

  it('原始目录名不再是可导入的会话，未知的会话 id 报找不到', () => {
    expect(() => materializeSession('24')).toThrow(/Session folder not found in lake/);
    expect(() => materializeSession('demo-app')).toThrow(/Session folder not found in lake/);
    expect(() => materializeSession(sid(99))).toThrow(/Session folder not found in lake/);
  });
});
