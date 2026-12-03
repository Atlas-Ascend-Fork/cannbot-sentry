// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 非流式响应体读取失败 E2E IT（到达序墓碑推进）：handleNonStream 的
// upstreamRes.text() 无兜底时，body 读取失败的异常冒泡到顶层 catch 只回
// 500，该请求的 arrivalSeq 永不 submit——所有协议共用一个
// OrderedDispatcher，卡死 = 之后全部记录只进内存缓冲、永不落盘（捕获侧
// 静默全丢，代理表面正常）。本 IT 锁全链路：真 server → mock 网关无效
// gzip 体 → 客户端 502 + 墓碑推进 → 后续请求照常捕获落盘。
// （proxy 层 IT：spawnProxy 直起 server.ts，不经 cpx-cli——被测物是代理
//  本身的错误路径；stub 用 raw 剧本构造「完整送达的头 + 无效 gzip 体」。）
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, type UpstreamStub } from './harness/upstream-stub';
import { spawnProxy, type ProxyHandle } from './harness/session';
import { readCaptureText } from '../../src/compression.ts';
import { ROUTES } from './harness/constants';

const SID = 'cpx-e2e-nonstream';

let sandbox: Sandbox;
let stub: UpstreamStub;
let proxy: ProxyHandle;

// normal 分支：完整 JSON 应答
const NORMAL_BODY = JSON.stringify({
  id: 'cmpl-e2e-nonstream-ok',
  model: 'test-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});

beforeAll(async () => {
  sandbox = createSandbox('cpx-nonstream-e2e-');
  stub = await startUpstreamStub();

  // mock 网关：broken 分支用「完整送达的头 + 无效 gzip 体」确定性触发
  // upstreamRes.text() reject——undici 的 fetch 读 body 时按 content-encoding
  // 解压，无效 gzip 必失败。不用 destroy() 抢断：那可能连响应头都没送达，
  // 落进本就有墓碑兜底的 fetch 失败路径，打不到被测的 text() 链。
  stub.fallback({ kind: 'json', status: 404, body: { error: 'unmocked' } });
  stub.script(ROUTES.openai, { kind: 'json', status: 200, body: JSON.parse(NORMAL_BODY) });

  // 直起会话代理（startSessionProxy 同款纪律：node --import tsx loader）
  proxy = await spawnProxy(sandbox, { sid: SID, upstreams: { CONTEXT_PROXY_OPENAI_UPSTREAM: stub.url } });
});

afterAll(() => {
  proxy.kill();
  sandbox.cleanup();
  return stub.close();
});

function post(body: string, headers: Record<string, string> = {}) {
  return fetch(`${proxy.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

const REQ = JSON.stringify({ model: 'test-model', stream: false, messages: [{ role: 'user', content: 'hi' }] });

describe('cpx 非流式响应体读取失败 E2E（墓碑推进，dispatcher 不卡死）', () => {
  it('上游 body 读取失败 → 客户端 502；后续请求照常 200 且捕获落盘', async () => {
    // 第 1 个请求：无效 gzip 体让 text() reject。修复前：异常冒泡到顶层
    // catch 回 500、arrivalSeq 永不 submit，dispatcher 卡死；修复后：墓碑
    // submit + 502。
    stub.script(ROUTES.openai, {
      kind: 'raw',
      status: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: 'definitely-not-gzip',
    });
    const r1 = await post(REQ, { 'x-test-case': 'broken' });
    expect(r1.status).toBe(502);

    // 第 2 个请求：必须 200，且其记录必须落盘（修复前：滞留 pending 缓冲
    // 永不写盘——本断言红）
    stub.script(ROUTES.openai, { kind: 'json', status: 200, body: JSON.parse(NORMAL_BODY) });
    const r2 = await post(REQ);
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain('ok');

    // 捕获文件最终有且仅有第 2 个请求的记录（第 1 个墓碑丢弃）
    const stem = path.join(sandbox.captures, `cpx-${SID}`);
    let text = '';
    for (let i = 0; i < 100; i++) {
      const f = [`${stem}.jsonl`, `${stem}.jsonl.7z`].find(p => fs.existsSync(p));
      if (f) {
        text = readCaptureText(f);
        if (text.trim()) break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    expect(text.trim(), `capture never landed: ${stem}.jsonl(.7z)`).not.toBe('');
    const lines = text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    // 恰好第 2 个请求的一轮（user + assistant 两行；第 1 个请求墓碑丢弃，
    // 修复前两行都不会落盘）
    expect(lines).toHaveLength(2);
    expect(lines.filter((l) => l.type === 'user')).toHaveLength(1);
    const assistant = lines.filter((l) => l.type === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(JSON.stringify(assistant[0])).toContain('ok');
  }, 60000);
});

describe('nonstream request metadata through the actual proxy', () => {
  const PINNED = 'host-nonstream-pinned';
  const REPLY = { model: 'host-fixture', choices: [{ message: { role: 'assistant', content: 'host reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 3 } };
  let temporary: string;
  let captures: string;
  let upstream: http.Server;
  let proxy: ChildProcess;
  let endpoint: string;
  const forwardedByRequest = new Map<string, number>();
  let requestSequence = 0;

  function readLines(file: string): Record<string, any>[] {
    return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  }

  async function readWhenReady<T>(read: () => T | undefined, file: string): Promise<T> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`Capture was not written: ${file}`);
  }

  function readAssistant(file: string) {
    return readWhenReady(
      () => fs.existsSync(file) ? readLines(file).find(line => line.type === 'assistant') : undefined,
      file,
    );
  }

  function readMeta(file: string) {
    return readWhenReady(() => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined, file);
  }

  async function send(sid: string, agent?: string, parent?: string, stream = false): Promise<void> {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-session-id': sid };
    if (agent) headers['user-agent'] = `${agent}/1.2.3`;
    if (parent) headers['x-parent-session-id'] = parent;
    const requestText = `host request ${sid} #${++requestSequence}`;
    const response = await fetch(`${endpoint}/v1/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ model: 'host-fixture', stream, messages: [{ role: 'user', content: requestText }] }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    if (stream) expect(text).toContain('[DONE]');
    else expect(JSON.parse(text)).toEqual(REPLY);
    expect(forwardedByRequest.get(requestText)).toBe(1);
  }

  beforeAll(async () => {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-nonstream-host-'));
    captures = path.join(temporary, 'captures');
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const request = JSON.parse(body);
        const requestText = request.messages[0].content;
        forwardedByRequest.set(requestText, (forwardedByRequest.get(requestText) ?? 0) + 1);
        if (request.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ model: 'host-fixture', choices: [{ delta: { content: 'host reply' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(REPLY));
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const env: NodeJS.ProcessEnv = { ...process.env, CONTEXT_PROXY_DIR: captures, CONTEXT_PROXY_PORT: '0', CONTEXT_PROXY_SESSION_ID: PINNED, CONTEXT_PROXY_OPENAI_UPSTREAM: base, CONTEXT_PROXY_PROVIDER_UPSTREAMS: '{}' };
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[key];
    proxy = spawn(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('src/server.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    endpoint = await new Promise<string>((resolve, reject) => {
      let output = '';
      proxy.once('error', reject);
      proxy.once('exit', code => reject(new Error(`Proxy exited before startup: ${code}`)));
      proxy.stdout!.on('data', chunk => {
        output += chunk.toString();
        const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) resolve(match[1]);
      });
      proxy.stderr!.on('data', chunk => { output += chunk.toString(); });
    });
  });

  afterAll(async () => {
    if (proxy && proxy.exitCode == null) {
      await new Promise<void>(resolve => {
        proxy.once('exit', () => resolve());
        proxy.kill('SIGTERM');
      });
    }
    if (upstream?.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  });

    it.each(['opencode', 'cannbot'])('retains %s identity for JSON replies', async agent => {
      const sid = `host-json-${agent}`;
      await send(sid, agent);
      const metaFile = path.join(captures, `cpx-${sid}.meta.json`);
      const meta = await readMeta(metaFile);
      expect(meta.x_lake.data.framework).toBe(agent);
      const assistant = await readAssistant(path.join(captures, `cpx-${sid}.jsonl`));
      expect(assistant?.source).toBe(`${agent}-proxy`);
      expect(assistant?.message.content).toEqual([{ type: 'text', text: 'host reply' }]);
      expect(assistant?.message.usage).toMatchObject({ input_tokens: 2, output_tokens: 3 });
    });

    it.each(['opencode', 'cannbot'])('keeps a %s JSON child under its declared parent', async agent => {
      const sid = `host-child-${agent}`;
      const parent = `host-parent-${agent}`;
      await send(sid, agent, parent);
      const file = path.join(captures, parent, 'subagents', `${sid}.jsonl`);
      const assistant = await readAssistant(file);
      expect(fs.existsSync(path.join(captures, `cpx-${sid}.jsonl`))).toBe(false);
      expect(assistant?.source).toBe(`${agent}-proxy`);
      expect(assistant?.message.content).toEqual([{ type: 'text', text: 'host reply' }]);
      const manifest = path.join(captures, `cpx-${PINNED}.sids`);
      expect(fs.existsSync(manifest) ? fs.readFileSync(manifest, 'utf8').split('\n') : []).not.toContain(sid);
    });

    it.each(['opencode', 'cannbot'])('preserves %s streaming identity as a control', async agent => {
      const sid = `host-stream-${agent}`;
      await send(sid, agent, undefined, true);
      const metaFile = path.join(captures, `cpx-${sid}.meta.json`);
      const meta = await readMeta(metaFile);
      expect(meta.x_lake.data.framework).toBe(agent);
      const assistant = await readAssistant(path.join(captures, `cpx-${sid}.jsonl`));
      expect(assistant?.source).toBe(`${agent}-proxy`);
      expect(assistant?.message.content).toEqual([{ type: 'text', text: 'host reply' }]);
    });

    it('retains the existing fallback for requests without agent metadata', async () => {
      await send('host-legacy');
      const assistant = await readAssistant(path.join(captures, 'cpx-host-legacy.jsonl'));
      expect(assistant?.source).toBe('opencode-proxy');
      expect(assistant?.message.content).toEqual([{ type: 'text', text: 'host reply' }]);
    });
});
