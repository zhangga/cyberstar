import type { ReactNode } from "react";
import { ease, front, Glyph, Phrase, useShot } from "./Type";

function Feature({
  profile,
  title,
  children,
}: {
  profile?: boolean;
  title: string;
  children: ReactNode;
}) {
  const { t, tall } = useShot();
  const enter = ease(t, 0.06, 0.65);
  const exit = ease(t, profile ? 5.62 : 5.38, 5.98);
  return (
    <div
      style={{
        ...front,
        top: tall ? (profile ? 284 : 246) : 276,
        left: tall ? 85 : 162,
        opacity: 1 - exit,
        translate: `${-exit * 32}px 0`,
        filter: `drop-shadow(0 3px 14px #02051acc) blur(${exit * 7}px)`,
      }}
    >
      <div
        style={{
          opacity: enter,
          display: "flex",
          alignItems: "center",
          gap: 18,
          color: "#92e5ff",
          fontWeight: 510,
          fontSize: tall ? 43 : 38,
          letterSpacing: 2,
          marginBottom: tall ? (profile ? 53 : 31) : 44,
        }}
      >
        <Glyph
          type={profile ? "profile" : "plugins"}
          amount={enter}
          size={tall ? 53 : 46}
        />
        {title}
      </div>
      {children}
    </div>
  );
}

function Example({
  at,
  label,
  quote,
  color,
}: {
  at: number;
  label: string;
  quote: string;
  color: string;
}) {
  const { t, tall } = useShot();
  const p = ease(t, at, at + 0.52);
  return (
    <div style={{ marginBottom: tall ? 49 : 47 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 18,
          fontWeight: 440,
          letterSpacing: 3,
          fontSize: tall ? 37 : 33,
          color,
          opacity: p,
          marginBottom: 14,
        }}
      >
        <div
          style={{
            background: color,
            width: 5,
            height: p * (tall ? 36 : 30),
            boxShadow: `0 0 16px ${color}77`,
          }}
        />
        {label}
      </div>
      <Phrase
        at={at + 0.2}
        step={0.075}
        size={tall ? 82 : 74}
        text={quote}
        weight={560}
      />
    </div>
  );
}

export function StyleProfile() {
  return (
    <Feature profile title="数字记忆 · 风格画像">
      <Example
        label="和搭档私聊"
        quote="放心，今晚搞定！"
        at={0.36}
        color="#9ddfff"
      />
      <Example
        label="在项目群里"
        quote="预计今晚完成修复。"
        at={2.84}
        color="#ffd3ae"
      />
    </Feature>
  );
}

function Plugin({
  name,
  at,
  color,
}: {
  name: string;
  at: number;
  color: string;
}) {
  const { t, tall } = useShot();
  const inView = ease(t, at * 0.15 + 0.05, at * 0.15 + 0.6);
  const on = ease(t, at - 0.09, at + 0.29);
  const ping = ease(t, at, at + 0.67);
  const hot = Math.sin(ping * Math.PI);
  const width = tall ? 119 : 106;
  const height = width * 0.53;
  const d = height - 14;
  return (
    <div
      style={{
        width: tall ? 855 : 738,
        height: tall ? 116 : 135,
        position: "relative",
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        opacity: inView,
        translate: `0 ${(1 - inView) * 20}px`,
      }}
    >
      <div
        style={{
          color: "#f7faff",
          opacity: 0.65 + 0.35 * on,
          textShadow: `0 0 ${hot * 28}px ${color}55`,
          fontSize: tall ? 67 : 60,
          fontWeight: 550,
        }}
      >
        {name}
      </div>
      <div
        style={{
          width,
          height,
          position: "relative",
          borderRadius: height,
          background: "#172239",
          boxShadow: "0 0 0 2px #90aeda6b inset",
        }}
      >
        <div
          style={{
            position: "absolute",
            inset: 0,
            borderRadius: height,
            background: `linear-gradient(120deg,${color}55,${color}99)`,
            opacity: on,
            boxShadow: `0 0 0 2px ${color}92 inset, 0 0 32px ${color}42`,
          }}
        />
        <div
          style={{
            width: d,
            height: d,
            borderRadius: "50%",
            position: "absolute",
            left: 7 + on * (width - height),
            top: 7,
            backgroundColor: on ? "#ffffff" : "#a6b7ce",
            boxShadow: on ? `0 0 ${12 + hot * 26}px ${color}` : undefined,
          }}
        />
        <div
          style={{
            position: "absolute",
            inset: -32 * ping,
            border: `2px solid ${color}`,
            borderRadius: height + 36,
            opacity: hot * 0.72,
          }}
        />
      </div>
    </div>
  );
}

export function Plugins() {
  return (
    <Feature title="插件中心 · 按需开启">
      <Plugin name="飞书消息副驾" at={1} color="#65edff" />
      <Plugin name="Mac 微信通知" at={2} color="#70ffc6" />
      <Plugin name="Meego 工单分析" at={3} color="#b79cff" />
    </Feature>
  );
}
