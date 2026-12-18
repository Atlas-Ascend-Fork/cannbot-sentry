// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You should not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// codex-emitter 线程模型单测：主线程与子代理线程共用一个 proxy 端口、一个 sid、
// 无 header 信号——路由完全靠「首条非注入 user 消息 ↔ spawn_agent 任务文本」
// 逐字节匹配（真机 codex 0.161 核实的信号链）。fixture 模拟：
//   rec1 main r0（用户 prompt）
//   rec2 main r1（响应含 spawn_agent tool_use → 登记派发）
//   rec3 sub  r0（input=[env_ctx 注入, 任务文本] → 路由进子代理文件）
//   rec4 sub  r1（子代理自己的 exec 工具轮）
//   rec5 main r2（input 含 spawn 的 function_call_output {agent_id,nickname}
//                → 子代理 meta 富化重写 + subagent_notification 事件）
// 关键回归：旧实现 contextKey='main' 硬编码——子代理 input 被主线程游标吞掉、
// roundIndex 串扰；本测试钉死两线程的文件隔离与各自独立的轮次号。

import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveSession } from '../../src/session-resolver';
import type { ProxyRecord } from '../../src/types';
import { emit } from '../../src/codex-emitter.ts';
import { sessionFilePath, sessionMetaPath } from '../../src/writer.ts';

const SID = 'cpx-codex-thread';
const FIXTURE = path.resolve(__dirname, 'data/cpx-codex-thread.jsonl');
const TASK_TEXT = '你是资料整理助手 Cartographer。工作目录：/workspace/demo。请整理 docs 目录的资料并输出摘要。';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-codex-emit-'));
process.env.CONTEXT_PROXY_DIR = tmpDir; // BEFORE sessionFilePath 评估（模块级懒读）

const mainFile = sessionFilePath(SID);
const subagentsDir = path.join(tmpDir, SID, 'subagents');
const subId = 'sub-' + crypto.createHash('md5').update(TASK_TEXT).digest('hex').slice(0, 12);
const subFile = path.join(subagentsDir, `${subId}.jsonl`);
const subMetaFile = path.join(subagentsDir, `${subId}.meta.json`);

function readJsonl(file: string): any[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

beforeAll(() => {
  const lines = fs.readFileSync(FIXTURE, 'utf-8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    emit(JSON.parse(line));
  }
});

describe('codex-emitter: 线程路由（spawn 任务文本指纹）', () => {
  it('子代理文件落在 <sid>/subagents/<subId>.jsonl（claude 约定布局）', () => {
    expect(fs.existsSync(subFile)).toBe(true);
    expect(fs.existsSync(subagentsDir)).toBe(true);
  });

  it('主线程文件不含子代理的任务文本/工具轮（游标隔离）', () => {
    const rows = readJsonl(mainFile);
    const userTexts = rows.filter((r) => r.type === 'user').map((r) =>
      typeof r.message?.content === 'string' ? r.message.content : JSON.stringify(r.message?.content));
    for (const t of userTexts) {
      expect(t).not.toContain('Cartographer');
      expect(t).not.toContain('ls docs');
    }
  });

  it('子代理文件不含主线程的用户 prompt / 通知（反向隔离）', () => {
    const rows = readJsonl(subFile);
    const text = JSON.stringify(rows);
    expect(text).not.toContain('请并行派发一个子代理整理资料');
    expect(text).not.toContain('<subagent_notification>');
    expect(text).not.toContain('call-spawn-1'); // spawn 输出属于主线程
  });
});

describe('codex-emitter: 每线程独立轮次号与 delta-emit', () => {
  it('主线程：注入 verbatim + user prompt r0、spawn tool_result r2、assistant r0/r1/r2', () => {
    const rows = readJsonl(mainFile);
    const users = rows.filter((r) => r.type === 'user');
    // rec1: env_ctx 注入 + user prompt（捕获 verbatim 原则——注入分类是
    // insight 适配器的职责，proxy 只记录）；rec5: spawn tool_result +
    // subagent_notification（r2）
    expect(users.length).toBe(4);
    expect(JSON.stringify(users[0].message.content)).toContain('<environment_context>');
    expect(users[1].message.content).toEqual([{ type: 'text', text: '请并行派发一个子代理整理资料' }]);
    expect(users[1].x_lake.data.roundIndex).toBe(0);
    expect(users[1].x_lake.data.kind).toBe('user');
    const toolResults = users.filter((u) => Array.isArray(u.message.content) && u.message.content[0]?.type === 'tool_result');
    expect(toolResults.length).toBe(1);
    expect(toolResults[0].message.content[0].tool_use_id).toBe('call-spawn-1');
    expect(toolResults[0].x_lake.data.roundIndex).toBe(2);
    expect(toolResults[0].x_lake.data.kind).toBe('tool-result');
    // subagent_notification 事件注入保留（system turn 语义在 insight 侧落）
    const notification = users.find((u) => JSON.stringify(u.message.content).includes('<subagent_notification>'));
    expect(notification).toBeTruthy();
    expect(notification!.x_lake.data.roundIndex).toBe(2);

    const assistants = rows.filter((r) => r.type === 'assistant');
    expect(assistants.map((a) => a.x_lake.data.roundIndex)).toEqual([0, 1, 2]);
  });

  it('子代理：注入 + 任务文本 r0、exec tool_result r1、assistant r0/r1', () => {
    const rows = readJsonl(subFile);
    const users = rows.filter((r) => r.type === 'user');
    expect(users.length).toBe(3);
    expect(JSON.stringify(users[0].message.content)).toContain('<environment_context>');
    expect(users[1].message.content).toEqual([{ type: 'text', text: TASK_TEXT }]);
    expect(users[1].x_lake.data.roundIndex).toBe(0);
    const toolResult = users.find((u) => Array.isArray(u.message.content) && u.message.content[0]?.type === 'tool_result');
    expect(toolResult!.message.content[0].tool_use_id).toBe('call-exec-1');
    expect(toolResult!.x_lake.data.roundIndex).toBe(1);

    const assistants = rows.filter((r) => r.type === 'assistant');
    expect(assistants.map((a) => a.x_lake.data.roundIndex)).toEqual([0, 1]);
    // spawn_agent tool_use 在主线程 r1 的 assistant 行里（泳道桥接信号）
    const mainRows = readJsonl(mainFile);
    const spawnAssistant = mainRows.filter((r) => r.type === 'assistant')[1];
    const toolUse = (spawnAssistant.message.content as any[]).find((b) => b.type === 'tool_use');
    expect(toolUse?.name).toBe('spawn_agent');
    expect(toolUse?.input?.message).toBe(TASK_TEXT);
  });

  it('thinking 块与 reasoning tokens 透传（reassembler 产物的捕获保真）', () => {
    const rows = readJsonl(mainFile);
    const a0 = rows.filter((r) => r.type === 'assistant')[0];
    expect((a0.message.content as any[])[0]?.type).toBe('thinking');
    expect(a0.message.usage?.reasoning_tokens).toBe(30);
  });
});

describe('codex-emitter: 子代理 meta 派发关联', () => {
  it('meta.json 携带 spawn 输出富化的 agent_id/nickname（晚到重写）', () => {
    expect(fs.existsSync(subMetaFile)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(subMetaFile, 'utf-8'));
    expect(meta.toolUseId).toBe('call-spawn-1');
    expect(meta.name).toBe('Volta');
    expect(meta.agentId).toBe('0199aa11-bb22-cc33-dd44-ee55ff660000');
    expect(meta.x_lake.schema).toBe('cc-subagent-meta');
    expect(meta.x_lake.data.subagentSessionId).toBe(subId);
    expect(meta.x_lake.data.nickname).toBe('Volta');
  });

  it('会话 meta 标记 framework=codex / protocol=responses', () => {
    const meta = JSON.parse(fs.readFileSync(sessionMetaPath(SID), 'utf-8'));
    expect(meta.x_lake.data.framework).toBe('codex');
    expect(meta.x_lake.data.protocol).toBe('responses');
  });
});

describe('Bounded per-session Responses capture', () => {
  let tempDir: string;
  let previousDir: string | undefined;
  let emit: typeof import('../../src/codex-emitter').emit;
  let sessionFilePath: typeof import('../../src/writer').sessionFilePath;
  let sessionMetaPath: typeof import('../../src/writer').sessionMetaPath;

  beforeEach(async () => {
    previousDir = process.env.CONTEXT_PROXY_DIR;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-codex-emitter-'));
    process.env.CONTEXT_PROXY_DIR = tempDir;
    vi.resetModules();
    ({ emit } = await import('../../src/codex-emitter'));
    ({ sessionFilePath, sessionMetaPath } = await import('../../src/writer'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (previousDir === undefined) delete process.env.CONTEXT_PROXY_DIR;
    else process.env.CONTEXT_PROXY_DIR = previousDir;
  });

  function user(text: string) {
    return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
  }

  function tool(callId: string, output: string) {
    return { type: 'function_call_output', call_id: callId, output };
  }

  function record(sid: string, input: object[]): ProxyRecord {
    const resolved = resolveSession('/v1/responses', name => name === 'x-session-id' ? sid : null, { input });
    return {
      ...resolved, receivedAt: 1700000000000,
      completedAt: 1700000001000, latencyMs: 1000,
      request: { path: '/v1/responses', model: 'fixture-model', body: { input } },
      response: { status: 200, model: 'fixture-model', content: [{ type: 'text', text: 'fixture reply' }],
        usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'stop' },
    } as ProxyRecord;
  }

  function rows(sid: string) {
    return fs.readFileSync(sessionFilePath(sid), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  }

  function messages(sid: string) {
    return rows(sid).filter(row => row.type === 'user');
  }

  function rounds(sid: string) {
    return rows(sid).filter(row => row.type === 'assistant').map(row => row.x_lake.data.roundIndex);
  }

  describe('codex-emitter session isolation with the actual JSONL writer', () => {
    it('captures both first prompts and starts each session at round zero', () => {
      emit(record('session-a', [user('first A')]));
      emit(record('session-b', [user('first B')]));
      expect(messages('session-a').map(row => row.message.content)).toEqual([[{ type: 'text', text: 'first A' }]]);
      expect(messages('session-b').map(row => row.message.content)).toEqual([[{ type: 'text', text: 'first B' }]]);
      expect(rounds('session-a')).toEqual([0]);
      expect(rounds('session-b')).toEqual([0]);
      for (const sid of ['session-a', 'session-b']) {
        const meta = JSON.parse(fs.readFileSync(sessionMetaPath(sid), 'utf8'));
        expect(meta.x_lake.data).toMatchObject({ sid, framework: 'codex', protocol: 'responses' });
      }
    });

    it('keeps append deltas and tool results independent for interleaved unequal histories', () => {
      const a = [user('A question'), tool('call-a', 'A tool result')];
      const b = [user('B question')];
      emit(record('interleaved-a', a));
      emit(record('interleaved-b', b));
      emit(record('interleaved-a', [...a, user('A follow-up')]));
      emit(record('interleaved-b', [...b, tool('call-b', 'B tool result')]));
      expect(messages('interleaved-a').map(row => row.message.content)).toEqual([
        [{ type: 'text', text: 'A question' }],
        [{ type: 'tool_result', tool_use_id: 'call-a', content: 'A tool result' }],
        [{ type: 'text', text: 'A follow-up' }],
      ]);
      expect(messages('interleaved-b').map(row => row.message.content)).toEqual([
        [{ type: 'text', text: 'B question' }],
        [{ type: 'tool_result', tool_use_id: 'call-b', content: 'B tool result' }],
      ]);
      for (const sid of ['interleaved-a', 'interleaved-b']) {
        expect(rounds(sid)).toEqual([0, 1]);
        expect(rows(sid).every(row => row.source === 'codex-proxy')).toBe(true);
        expect(rows(sid).map(row => [row.x_lake.schema, row.x_lake.version])).toEqual(
          rows(sid).map(row => [row.type === 'assistant' ? 'cc-wire-round' : 'cc-wire-input', 1]));
      }
    });

    it('preserves same-session append and replay deduplication', () => {
      const first = user('single first');
      const second = user('single follow-up');
      emit(record('single', [first]));
      emit(record('single', [first, second]));
      emit(record('single', [first, second]));
      expect(messages('single').map(row => row.message.content)).toEqual([
        [{ type: 'text', text: 'single first' }], [{ type: 'text', text: 'single follow-up' }],
      ]);
      expect(messages('single').map(row => row.x_lake.data.roundIndex)).toEqual([0, 1]);
      expect(rounds('single')).toEqual([0, 1, 2]);
    });
  });

  describe('session-local dispatch registration and subagent metadata', () => {
    it('does not route another session through an unrelated session dispatch', () => {
      const task = 'Task registered only in the first session';
      const parent = record('dispatch-owner', [user('Owner parent prompt')]);
      parent.response.content = [{
        type: 'tool_use', id: 'call-owner', name: 'spawn_agent', input: { message: task },
      }];
      emit(parent);
      emit(record('independent-session', [user(task)]));
      expect(messages('independent-session').map(row => row.message.content)).toEqual([
        [{ type: 'text', text: task }],
      ]);
      expect(rounds('independent-session')).toEqual([0]);
      expect(fs.existsSync(path.join(tempDir, 'independent-session', 'subagents'))).toBe(false);
    });

    it('writes metadata and starts at round zero for identical tasks in separate sessions', () => {
      const task = 'Same subagent task in two unrelated sessions';
      for (const sid of ['same-task-a', 'same-task-b']) {
        const parent = record(sid, [user('Parent for ' + sid)]);
        parent.response.content = [{
          type: 'tool_use', id: 'call-' + sid, name: 'spawn_agent', input: { message: task },
        }];
        emit(parent);
        emit(record(sid, [user(task)]));
        const directory = path.join(tempDir, sid, 'subagents');
        const files = fs.readdirSync(directory);
        const metadata = files.filter(file => file.endsWith('.meta.json'));
        const captures = files.filter(file => file.endsWith('.jsonl'));
        expect(metadata).toHaveLength(1);
        expect(captures).toHaveLength(1);
        const meta = JSON.parse(fs.readFileSync(path.join(directory, metadata[0]), 'utf8'));
        expect(meta.toolUseId).toBe('call-' + sid);
        const rows = fs.readFileSync(path.join(directory, captures[0]), 'utf8')
          .trim().split('\n').map(line => JSON.parse(line));
        expect(rows.filter(row => row.type === 'assistant')
          .map(row => row.x_lake.data.roundIndex)).toEqual([0]);
        expect(rows.map(row => [row.x_lake.schema, row.x_lake.version])).toEqual(
          rows.map(row => [row.type === 'assistant' ? 'cc-wire-round' : 'cc-wire-input', 1]));
      }
    });
  });


  describe('bounded recent-session capture state with the actual writer', () => {
    it('keeps recent state, recreates evicted state/metadata and preserves existing captures', () => {
      const first = 'lru-recent-first';
      emit(record(first, [user('recent prompt')]));
      const otherSids = Array.from({ length: 127 }, (_, index) => 'lru-other-' + index);
      for (const sid of otherSids) emit(record(sid, [user('prompt ' + sid)]));
      const evicted = otherSids[0];
      fs.utimesSync(sessionMetaPath(evicted), new Date(0), new Date(0));

      emit(record(first, [user('recent prompt')]));
      emit(record('lru-overflow', [user('overflow prompt')]));
      emit(record(first, [user('recent prompt')]));
      expect(messages(first)).toHaveLength(1);
      expect(rounds(first)).toEqual([0, 1, 2]);

      emit(record(evicted, [user('prompt ' + evicted)]));
      expect(messages(evicted).map(row => row.message.content)).toEqual([
        [{ type: 'text', text: 'prompt ' + evicted }],
        [{ type: 'text', text: 'prompt ' + evicted }],
      ]);
      expect(rounds(evicted)).toEqual([0, 0]);
      expect(fs.statSync(sessionMetaPath(evicted)).mtimeMs).toBeGreaterThan(0);
      const meta = JSON.parse(fs.readFileSync(sessionMetaPath(evicted), 'utf8'));
      expect(meta.x_lake.data).toMatchObject({ sid: evicted, framework: 'codex', protocol: 'responses' });
      for (const sid of [first, ...otherSids, 'lru-overflow']) {
        expect(fs.existsSync(sessionFilePath(sid))).toBe(true);
        expect(fs.existsSync(sessionMetaPath(sid))).toBe(true);
      }
    });
  });
});

describe('Responses request message forms', () => {
  interface CaptureLine {
    type: string;
    message: { content: string | Array<Record<string, unknown>> };
    x_lake: { data: { roundIndex: number } };
  }

  const texts = ['', '0', 'hello\nworld', '汉字🙂'];
  let directory: string;
  let oldDirectory: string | undefined;
  let emit: typeof import('../../src/codex-emitter').emit;
  let calls = 0;

  beforeEach(async () => {
    vi.resetModules();
    oldDirectory = process.env.CONTEXT_PROXY_DIR;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-message-forms-'));
    process.env.CONTEXT_PROXY_DIR = directory;
    emit = (await import('../../src/codex-emitter')).emit;
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    if (oldDirectory === undefined) delete process.env.CONTEXT_PROXY_DIR;
    else process.env.CONTEXT_PROXY_DIR = oldDirectory;
  });

  afterAll(() => {
    if (process.env.CANNBOT_HOST_CALL_AUDIT) {
      fs.writeFileSync(process.env.CANNBOT_HOST_CALL_AUDIT, JSON.stringify({ actualEmitterCalls: calls }));
    }
  });

  function capture(input: unknown, round = 0): void {
    const record: ProxyRecord = {
      sid: 'message-forms-host', protocol: 'responses',
      receivedAt: 1000 + round, completedAt: 1100 + round, latencyMs: 100, ttftMs: 5,
      request: { path: '/v1/responses', model: 'fixture-model', body: { input } },
      response: { status: 200, model: 'fixture-model', stop_reason: 'completed',
        content: [{ type: 'text', text: 'fixture reply' }], usage: { input_tokens: 5, output_tokens: 2 } },
    };
    const original = JSON.stringify(record);
    calls++;
    emit(record);
    expect(JSON.stringify(record)).toBe(original);
  }

  function lines(): CaptureLine[] {
    return fs.readFileSync(path.join(directory, 'cpx-message-forms-host.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
  }

  function userText(line: CaptureLine): string {
    return typeof line.message.content === 'string'
      ? line.message.content
      : line.message.content.map(block => block.text ?? '').join('');
  }

  function assertReply(line: CaptureLine): void {
    expect(line.type).toBe('assistant');
    expect(line.message.content).toEqual([{ type: 'text', text: 'fixture reply' }]);
  }

  describe('Responses message input forms (real emitter and filesystem)', () => {
    it.each(texts)('captures every current-turn string input %j', text => {
      capture(text, 0);
      capture(text, 1);
      capture(`${text} next`, 2);
      const output = lines();
      expect(output.map(line => line.type)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
      expect([output[0], output[2], output[4]].map(userText)).toEqual([text, text, `${text} next`]);
      expect([output[1], output[3], output[5]].map(line => line.x_lake.data.roundIndex)).toEqual([0, 1, 2]);
      [output[1], output[3], output[5]].forEach(assertReply);
    });

    for (const type of ['message', undefined]) {
      it.each(texts)(`captures user content string with type=${type}: %j`, text => {
        capture([{ ...(type ? { type } : {}), role: 'user', content: text }]);
        const output = lines();
        expect(output.map(line => line.type)).toEqual(['user', 'assistant']);
        expect(userText(output[0])).toBe(text);
        assertReply(output[1]);
      });

      it(`captures multiple text parts with type=${type}`, () => {
        capture([{ ...(type ? { type } : {}), role: 'user', content: [
          { type: 'input_text', text: 'first 汉字' }, { type: 'input_text', text: ' second 🙂' },
        ] }]);
        const output = lines();
        expect(output.map(line => line.type)).toEqual(['user', 'assistant']);
        expect(userText(output[0])).toBe('first 汉字 second 🙂');
        assertReply(output[1]);
      });

      for (const role of ['assistant', 'system', 'developer']) {
        for (const content of ['hidden text', [{ type: 'input_text', text: 'hidden text' }]]) {
          it(`keeps ${role} out of user capture, type=${type}, content=${typeof content}`, () => {
            capture([{ ...(type ? { type } : {}), role, content }]);
            const output = lines();
            expect(output.map(line => line.type)).toEqual(['assistant']);
            assertReply(output[0]);
          });
        }
      }
    }

    it('retains array prefix cursor and emits appended easy messages once', () => {
      const first = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] };
      const second = { role: 'user', content: 'second' };
      capture([first], 0);
      capture([first, second], 1);
      const output = lines();
      expect(output.map(line => line.type)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect([output[0], output[2]].map(userText)).toEqual(['first', 'second']);
      [output[1], output[3]].forEach(assertReply);
    });

    it('preserves function outputs and ignores unrelated input item types', () => {
      capture([
        { type: 'function_call', call_id: 'call-fixture', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-fixture', output: 'tool fixture' },
        { type: 'unknown', role: 'user', content: 'unrelated' },
      ]);
      const output = lines();
      expect(output.map(line => line.type)).toEqual(['user', 'assistant']);
      expect(output[0].message.content).toEqual([{ type: 'tool_result', tool_use_id: 'call-fixture', content: 'tool fixture' }]);
      assertReply(output[1]);
    });

    it.each([null, undefined, {}, { unexpected: 'object' }, 0, 1, false, true])('ignores invalid input %j and preserves the next valid request', input => {
      capture(input);
      expect(fs.readdirSync(directory)).toEqual([]);
      capture('valid following request', 1);
      expect(lines().map(line => line.type)).toEqual(['user', 'assistant']);
      expect(userText(lines()[0])).toBe('valid following request');
      assertReply(lines()[1]);
    });

    it('records a reply for an empty input array', () => {
      capture([]);
      expect(lines().map(line => line.type)).toEqual(['assistant']);
      assertReply(lines()[0]);
    });
  });

  describe('message forms through the current thread and compaction model', () => {
    it('keeps an array history cursor across intervening current-turn strings', () => {
      const first = { role: 'user', content: 'first array prompt' };
      const second = { role: 'user', content: 'second array prompt' };
      capture([first], 0);
      capture('current string', 1);
      capture([first, second], 2);
      capture('current string', 3);
      capture([first, second], 4);
      const output = lines();
      expect(output.filter(line => line.type === 'user').map(userText)).toEqual([
        'first array prompt', 'current string', 'second array prompt', 'current string',
      ]);
      expect(output.filter(line => line.type === 'assistant')
        .map(line => line.x_lake.data.roundIndex)).toEqual([0, 1, 2, 3, 4]);
    });

    for (const type of ['message', undefined]) {
      it('captures a developer string as system context with type=' + type, () => {
        capture([
          { ...(type ? { type } : {}), role: 'developer', content: 'Fixture developer instructions' },
          { role: 'user', content: 'Visible fixture prompt' },
        ]);
        const output = lines();
        expect(output.filter(line => line.type === 'user').map(userText)).toEqual(['Visible fixture prompt']);
        expect((output.find(line => line.type === 'assistant') as CaptureLine & { system: string }).system)
          .toBe('Fixture developer instructions');
      });
    }
  });
});
