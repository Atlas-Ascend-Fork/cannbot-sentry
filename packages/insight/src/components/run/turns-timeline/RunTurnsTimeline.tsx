"use client";
// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// Run Turns 时间线（压顶导航轨；自 Perf 页执行时间线迁入并重建）。
//
// 一条时间轴把整个 run 的真实时间摊开：root 道（多成员 = 成员各一道）在上、
// 子代理按真实并发落槽在下，深色是活跃、浅色是休眠。它是 Turns 的「地图」：
//   ① 单击即跳——点到哪一刻，就选中那一刻的轮次（root 道整道可点；槽道点
//      条子内任一时刻落到该子代理当时的轮），走既有选中管线（详情归属 →
//      成员懒加载 → 节点自动展开 → 行居中揭示）；
//   ② 选中区间（iOS 风格：只用条子本色的填充，不用描边）——选中轮（列表点击 /
//      ←→ 走查 / 深链 / 搜索命中）的时间窗在所有道上铺一束同色柔光（这一轮期间
//      别的成员在做什么一目了然），它自己的那段活跃条浮起成同色胶囊，轴上居中于
//      起点滑一枚实色时刻胶囊；放大后走出视野自动跟随滚动；
//   ③ 缩放以选中区间为锚——放大/缩小（按钮 / Ctrl+滚轮）后锚点停在原屏幕位置，
//      放大后滚轮横走时间轴；
//   ④ 测距是显式模式（工具条尺子）：开着才量时距，不与导航抢单击。
//
// 版面：一个纵向滚动容器装下「轴行（吸顶）+ 名列与道 + 横向滚动条（吸底，
// 放大后才出现）」——道多的 run 包纵向翻看时轴与滚动条始终在位，名列与道
// 永远同步；轴与道的横向滚动位置只有一个来源（道区容器），轴区镜像它。
//
// 性能契约：道行子树逐道 memo——换选只有「上一选 / 当前选」两道重渲染，其余
// 动的只是覆盖层里的选中层，且只动 transform / width / opacity（见 globals.css
// .turns-sel-slide）；悬停游标线与时刻牌直写 DOM，不触发渲染；刻度
// 只为可视窗口生成（放大 1024× 时整段上有数千个刻度点，全画会卡），横向滚动只
// 重画轴这一层，条子不重渲染；道内不画竖向网格线，时间只看横坐标；时刻 → 轮次是模型里的二分查找，不拉任何数据。

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ChevronDownIcon, MinusIcon, PlusIcon, RulerIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { buildAxis, fmtClock, fmtDuration, fmtTokens, type AxisView } from "@/lib/swimlane-axis";
import {
  buildSwimlaneModel,
  pickTurnAt,
  swimBarTop,
  swimLaneHeight,
  type SwimAgent,
  type SwimBar,
  type SwimBridge,
} from "@/lib/swimlane-model";
import { TimelineHScroll, type TimelineHScrollHandle, type TimelineHScrollSource } from "./TimelineHScroll";
import {
  PILL_W,
  SELECTION_BAR_PX,
  beamOf,
  glowOf,
  type SelectionGeometry,
  type SelectionSegment,
} from "./selection-geometry";
import { TimelineLanes, type LaneSelection } from "./TimelineLanes";

const THRESHOLDS = [
  { ms: 60_000, label: "1m" },
  { ms: 300_000, label: "5m" },
  { ms: 900_000, label: "15m" },
  { ms: 1_800_000, label: "30m" },
] as const;
const DEFAULT_THRESHOLD_INDEX = 1;

const MIN_ZOOM = 1;
/** 87h 会话放到 1024×：一屏 ≈ 5min，一像素 ≈ 0.3s——足以逐轮落点 */
const MAX_ZOOM = 1024;
const ZOOM_FACTOR = 2;

const AXIS_H = 20;
const LABEL_W = 96;
/** 整个图区（轴 + 道 + 滚动条）的最大高度：约 12 道一屏，再多纵向翻 */
const MAX_PLOT_H = 288;
/** 选中区间的离视口边缘不足这么多像素即视为「走出视野」 */
const FOLLOW_MARGIN_PX = 48;
/** 测距瞄准时刻牌过了这个百分比改挂光标左侧，免得出右界 */
const CURSOR_FLIP_PCT = 90;

interface MeasurePoint {
  /** 相对整段时长（0–100）——缩放不改变它 */
  pct: number;
  ms: number;
}

/** 选中轮的时间窗（百分比相对整段时长；缩放不改变它） */
interface Selection {
  startPct: number;
  endPct: number;
  startMs: number;
}

export interface RunTurnsTimelineProps {
  /** null = 首次取数在途 */
  agents: SwimAgent[] | null;
  bridges: SwimBridge[];
  /** 声明车道表 */
  lanes: string[];
  lanesInferred: boolean;
  /** 当前选中轮：只驱动选中区间，不进道行子树 */
  selectedTurnId: string | null;
  onSelectTurn: (turnId: string) => void;
  /** 工具条右端插槽（搜索胶囊） */
  children?: ReactNode;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function RunTurnsTimeline({
  agents,
  bridges,
  lanes,
  lanesInferred,
  selectedTurnId,
  onSelectTurn,
  children,
}: RunTurnsTimelineProps) {
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [thresholdIndex, setThresholdIndex] = useState<number>(DEFAULT_THRESHOLD_INDEX);
  const [hiddenTypes, setHiddenTypes] = useState<ReadonlySet<string>>(() => new Set());
  const [measuring, setMeasuring] = useState(false);
  const [measure, setMeasure] = useState<{ a: MeasurePoint; b: MeasurePoint | null } | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  /** 可视窗口（整段时长的百分比范围）——刻度只为它生成；{0,0} = 尚未测量 */
  const [view, setView] = useState<AxisView>({ fromPct: 0, toPct: 0 });
  const [hover, setHover] = useState<{ bar: SwimBar; x: number; y: number } | null>(null);
  /** 轨道像素宽：选中层的几何全用它换算成 px，位移才能走 transform */
  const [trackW, setTrackW] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const lanesScrollId = useId();
  const trackRef = useRef<HTMLDivElement>(null);
  const vScrollRef = useRef<HTMLDivElement>(null);
  const axisScrollRef = useRef<HTMLDivElement>(null);
  const hScrollRef = useRef<TimelineHScrollHandle>(null);
  const hoverLineRef = useRef<HTMLDivElement>(null);
  const hoverTimeRef = useRef<HTMLSpanElement>(null);
  const anchorRef = useRef<{ pct: number; offset: number } | null>(null);

  // 回调与状态的只读镜像：事件回调读镜像而非闭包捕获，身份恒定
  const latestOnSelect = useRef(onSelectTurn);
  useEffect(() => { latestOnSelect.current = onSelectTurn; }, [onSelectTurn]);
  const zoomRef = useRef(zoom);
  useEffect(() => { zoomRef.current = zoom; }, [zoom]);
  const measuringRef = useRef(measuring);
  useEffect(() => { measuringRef.current = measuring; }, [measuring]);

  const thresholdMs = (THRESHOLDS[thresholdIndex] ?? THRESHOLDS[DEFAULT_THRESHOLD_INDEX]).ms;
  const model = useMemo(
    () => (agents ? buildSwimlaneModel({ agents, bridges, lanes, thresholdMs, hiddenTypes }) : null),
    [agents, bridges, lanes, thresholdMs, hiddenTypes],
  );
  const modelRef = useRef(model);
  useEffect(() => { modelRef.current = model; }, [model]);

  const showPlot = model !== null && model.lanes.length > 0;

  // ── 可视窗口测量：滚动（rAF 节流）与缩放/折叠（提交内同步）两条路 ──
  const measureView = useCallback(() => {
    const el = scrollRef.current;
    const track = trackRef.current;
    if (!el || !track || track.offsetWidth <= 0) return;
    const width = track.offsetWidth;
    const next = { fromPct: (el.scrollLeft / width) * 100, toPct: ((el.scrollLeft + el.clientWidth) / width) * 100 };
    setView(prev => (Math.abs(prev.fromPct - next.fromPct) < 0.01 && Math.abs(prev.toPct - next.toPct) < 0.01 ? prev : next));
  }, []);
  const viewFrame = useRef<number | null>(null);
  const scheduleMeasureView = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      measureView();
      return;
    }
    if (viewFrame.current !== null) return;
    viewFrame.current = requestAnimationFrame(() => {
      viewFrame.current = null;
      measureView();
    });
  }, [measureView]);
  useEffect(() => () => {
    if (viewFrame.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(viewFrame.current);
  }, []);
  useLayoutEffect(() => { measureView(); }, [measureView, showPlot, collapsed, zoom]);

  const measureTrack = useCallback(() => {
    const w = trackRef.current?.getBoundingClientRect().width ?? 0;
    setTrackW(prev => (prev === w ? prev : w));
  }, []);
  useLayoutEffect(measureTrack, [measureTrack, showPlot, collapsed, zoom]);
  // 视口变宽窄（窗口缩放 / 侧栏开合）：轨道随之变宽，重测
  useEffect(() => {
    const el = scrollRef.current;
    if (!showPlot || collapsed || !el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      measureTrack();
      scheduleMeasureView();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [showPlot, collapsed, measureTrack, scheduleMeasureView]);
  // 选中层只在「换选」时滑动；缩放 / 轨道变宽窄（首帧布局落定、窗口缩放）是
  // 几何换算变了而不是选了别的轮——直接落位（data-sel-instant 关掉过渡）。标记要
  // 等到「再下一帧」才移除：提交若发生在某帧 rAF 阶段之前，单层 rAF 会在样式计算
  // 前就把标记拿掉，新位置就带着过渡飘过去；嵌套两帧保证至少有一帧以无过渡绘制
  useLayoutEffect(() => {
    const host = vScrollRef.current;
    if (!host) return;
    host.setAttribute("data-sel-instant", "");
    if (typeof requestAnimationFrame !== "function") return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => host.removeAttribute("data-sel-instant"));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      // 标记由本效果独占：换缩放档时先撤，重跑时再加（中间不绘制）
      host.removeAttribute("data-sel-instant");
    };
  }, [showPlot, collapsed, zoom, trackW]);

  // ── 横向滚动位置只有一个来源（道区容器）：轴区与滚动条镜像它 ──
  const syncScroll = useCallback(() => {
    const el = scrollRef.current;
    const axis = axisScrollRef.current;
    if (el && axis && axis.scrollLeft !== el.scrollLeft) axis.scrollLeft = el.scrollLeft;
    hScrollRef.current?.sync();
  }, []);
  const onLanesScroll = useCallback(() => {
    syncScroll();
    scheduleMeasureView();
  }, [syncScroll, scheduleMeasureView]);
}
