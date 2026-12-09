// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.


// 独立会话文件的导入收尾：直接推入数据湖的原始目录里，一个会话的文件与其他
// 会话的文件并列在同一目录。mirror.materializeSession 导出时带上同来源的候选
// 文件（来源发现子代理要在盘上看到它们），这里按来源声明的会话文件集
// （SourceDescriptor.listSessionFiles）只留本会话的。放在编排层而不是
// mirror：mirror 是低层模块，不依赖带路径别名的注册表。
import fs from 'node:fs';
import path from 'node:path';
import { getSource } from '../ingest/adapters/registry';
import { classifyStandaloneSessionFile } from '../ingest/adapters/standalone-naming';

/** 把物化结果裁剪到来源声明的会话文件集。来源不提供该能力时只留主文件。
 *  只动两处：本会话的目录 <sid>/（claude 的子代理目录在这里；codex 的候选
 *  文件也落在这里），以及与主文件并列的同来源候选文件。其他会话已导出的
 *  文件不碰。 */
export function pruneStandaloneSessionFiles(mainJsonl: string, sid: string, sourceType: string): void {
  const refs = getSource(sourceType)?.listSessionFiles?.(mainJsonl, sid) ?? [];
  const keep = new Set([path.resolve(mainJsonl), ...refs.map(r => path.resolve(r.filePath))]);
  const matDir = path.dirname(mainJsonl);
  // 主文件在 <sid>/ 目录里时（候选文件落在该目录），该目录就是会话目录
  const sessionDir = path.basename(matDir) === sid ? matDir : path.join(matDir, sid);
  const remove = (d: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) remove(full);
      else if (!keep.has(path.resolve(full))) fs.rmSync(full);
    }
    if (fs.readdirSync(d).length === 0) fs.rmdirSync(d);
  };
  if (fs.existsSync(sessionDir)) remove(sessionDir);
  if (path.basename(matDir) !== sid) {
    for (const ent of fs.readdirSync(matDir, { withFileTypes: true })) {
      if (ent.isFile() && classifyStandaloneSessionFile(ent.name)?.sourceType === sourceType) {
        const full = path.join(matDir, ent.name);
        if (!keep.has(path.resolve(full))) fs.rmSync(full);
      }
    }
  }
}
