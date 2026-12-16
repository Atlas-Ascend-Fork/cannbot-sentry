// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.
"use client";

// 站内跳转的收尾：浏览器地址一变，就通知跳转状态「到了」。挂在根布局里，
// 任何地方发起的跳转（链接、router.push、浏览器后退）都会经过这里。
// 读取地址会让静态页面改为在浏览器里渲染，所以本组件要放在 Suspense 里。

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { arriveNavigation } from "./navigation-state";

export function PageTransition() {
  const pathname = usePathname();
  const search = useSearchParams();
  const here = `${pathname}${search.toString() ? `?${search}` : ""}`;

  useEffect(() => {
    arriveNavigation(here);
  }, [here]);

  return null;
}
