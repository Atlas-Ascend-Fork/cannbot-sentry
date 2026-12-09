// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 独立会话文件的命名层（纯函数：无 fs、无路径别名）。
// 「一个文件就是一个会话、身份在文件名里」的来源，在这里声明文件名识别与会话
// id 推导，按优先级排列（精确前缀在前、扩展名兜底在后）。两处消费：
// - registry.ts：来源描述符的 framework / sniffFile / deriveSessionId 取自这里，
//   与注册表声明序同源，规则只有一份；
// - lake/mirror.ts：数据湖读取直接推入的原始目录（未经上传管道整理布局）时，
//   按这里判断一个文件是不是会话。mirror 是低层模块，命令行与子进程会单独
//   加载它，不能依赖带路径别名的整个注册表，所以规则单独成模块。
// 不属于此列的来源：目录即会话的（id 取自目录名，数据湖的目录规则已覆盖）、
// 容器型的（一个库存多个会话，没有会话级文件名）。

import { isRolloutFileName, rolloutSessionIdOf } from './codex-naming';

export interface StandaloneSessionNaming {
  sourceType: string;
  framework: string;
  /** 文件名级识别 */
  sniffFile(fileName: string): boolean;
  /** 文件名 → 会话 id；认不出命名约定时返回 null */
  sessionIdOf(fileName: string): string | null;
}

export const STANDALONE_SESSION_NAMING: readonly StandaloneSessionNaming[] = [
  {
    sourceType: 'codex-jsonl',
    framework: 'codex',
    sniffFile: isRolloutFileName,
    sessionIdOf: rolloutSessionIdOf,
  },
  {
    sourceType: 'claude-jsonl',
    framework: 'claude-code',
    // 不能用 extname：'x.jsonl.7z' 的 extname 是 '.7z'，只看结尾是不是这三种
    sniffFile: (fileName) => /\.jsonl(\.7z|\.gz)?$/i.test(fileName),
    // .jsonl.7z / .jsonl.gz（压缩态）与 .jsonl（明文）三形态取 stem；proxy
    // 捕获文件的 cpx- 前缀剥掉——否则同一会话以 cpx-<sid>/<sid> 双身份入库
    sessionIdOf: (fileName) => fileName.replace(/\.jsonl(\.7z|\.gz)?$/i, '').replace(/^cpx-/, ''),
  },
];

/** 文件 → 独立会话文件的身份。按声明序取第一个认领文件名且能推出会话 id
 *  的来源；认不出返回 null。收完整路径，内部只看文件名。 */
export function classifyStandaloneSessionFile(filePath: string): { sourceType: string; sessionId: string } | null {
  const fileName = filePath.slice(filePath.lastIndexOf('/') + 1);
  for (const naming of STANDALONE_SESSION_NAMING) {
    const sessionId = naming.sniffFile(fileName) ? naming.sessionIdOf(fileName) : null;
    if (sessionId) return { sourceType: naming.sourceType, sessionId };
  }
  return null;
}
