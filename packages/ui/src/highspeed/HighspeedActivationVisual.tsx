import { memo, useCallback, useEffect, useRef, useState, type TransitionEvent } from "react";
import { useReducedMotion } from "motion/react";

type HighspeedVisualPhase = "diffusing" | "handoff" | "stable";

/** 与旧 Canvas 实现同一套时序：延迟 500ms、扩散 1400ms、0.8 进度发模型切换、0.84 进度开始交接。 */
const HIGHSPEED_DIFFUSION_DELAY_MS = 500;
const HIGHSPEED_DIFFUSION_DURATION_MS = 1_400;
const HIGHSPEED_MODEL_SWITCH_AT_MS =
  HIGHSPEED_DIFFUSION_DELAY_MS + HIGHSPEED_DIFFUSION_DURATION_MS * 0.8;
const HIGHSPEED_HANDOFF_AT_MS =
  HIGHSPEED_DIFFUSION_DELAY_MS + HIGHSPEED_DIFFUSION_DURATION_MS * 0.84;
const HIGHSPEED_HANDOFF_FALLBACK_MS = 1_000;

/**
 * 仅渲染 Highspeed 输入壳的视觉层；激活资格、有效期和模型仍由外部卡片快照决定。
 *
 * W6 起视觉层是纯 CSS 材质（highspeed-activation.css 的渐变层 + 静态粒子点阵），
 * 不再有 Canvas 逐像素扩散和粒子 rAF 循环；相位机与回调契约与旧实现一致：
 * diffusing 尾段发 onModelTransitionStart（模型翻页与视觉同钟），扩散结束进入
 * handoff（视觉层淡出），淡出的 transitionend（或超时兜底）后进入 stable，
 * 宿主壳的紫色描边与辉光在 stable 才接管。
 */
export const HighspeedComposerBackground = memo(function HighspeedComposerBackground({
  animated,
  onModelTransitionStart,
}: {
  /**
   * 是否为 draw 新命中的激活入场。恢复入场直接从 stable 挂载，不播扩散；
   * 入场方式只在挂载时生效，宿主以 cardId 作 key。
   */
  animated: boolean;
  onModelTransitionStart: () => void;
}) {
  const [phase, setPhase] = useState<HighspeedVisualPhase>(animated ? "diffusing" : "stable");
  const reducedMotion = useReducedMotion();
  const modelTransitionStartRef = useRef(onModelTransitionStart);
  modelTransitionStartRef.current = onModelTransitionStart;
  // 入场序列只结算一次：稳定后系统动效偏好再变化，不得重播扩散或重发模型切换回调。
  const sequenceSettledRef = useRef(!animated);

  const handleHandoffStart = useCallback(() => setPhase("handoff"), []);
  const handleDiffusionComplete = useCallback(() => {
    sequenceSettledRef.current = true;
    setPhase("stable");
  }, []);

  useEffect(() => {
    if (!animated || sequenceSettledRef.current) return;
    if (reducedMotion) {
      // 与旧实现一致：减少动态时不播扩散，回调立即发齐、直接稳定。
      sequenceSettledRef.current = true;
      modelTransitionStartRef.current();
      setPhase("stable");
      return;
    }
    const modelTimer = window.setTimeout(
      () => modelTransitionStartRef.current(),
      HIGHSPEED_MODEL_SWITCH_AT_MS,
    );
    const handoffTimer = window.setTimeout(handleHandoffStart, HIGHSPEED_HANDOFF_AT_MS);
    return () => {
      window.clearTimeout(modelTimer);
      window.clearTimeout(handoffTimer);
    };
  }, [animated, handleHandoffStart, reducedMotion]);

  useEffect(() => {
    if (phase !== "handoff") return;
    // Bug 根因：窗口后台化或 Renderer 忙碌时，视觉层的 opacity transitionend 可能丢失，
    // 动画状态会永久停在 handoff，使只在 stable 生效的紫色边框和阴影一起消失。
    // 正常路径仍由 transitionend 精确收口；超时只负责把丢事件的状态机推进到稳定态。
    const fallbackTimer = window.setTimeout(handleDiffusionComplete, HIGHSPEED_HANDOFF_FALLBACK_MS);
    return () => window.clearTimeout(fallbackTimer);
  }, [handleDiffusionComplete, phase]);

  const handleLayerTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLDivElement>) => {
      if (event.propertyName !== "opacity") return;
      handleDiffusionComplete();
    },
    [handleDiffusionComplete],
  );

  return (
    <div
      data-testid="highspeed-composer-background"
      data-phase={phase}
      aria-hidden="true"
      className="highspeed-composer-background pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      {phase !== "stable" ? (
        <div className="highspeed-diffusion-layer" onTransitionEnd={handleLayerTransitionEnd} />
      ) : null}
      <div className="highspeed-particle-layer highspeed-particle-field z-0" />
    </div>
  );
});
