// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

import { describe, expect, it } from 'vitest';
import { buildInsightRunUrl } from '../../src/cli/insight-run-url';

describe('buildInsightRunUrl', () => {
  it('encodes reserved characters in the session ID path segment', () => {
    expect(buildInsightRunUrl('https://insight.example', 'e2e:lifecycle:01'))
      .toBe('https://insight.example/run/solo:e2e%3Alifecycle%3A01');
  });
});
