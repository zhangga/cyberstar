import type { CSSProperties, ReactNode } from "react";
import {
  CanvasImage,
  Easing,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

export const sans =
  '"Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif';
export const latin = '"Segoe UI", Arial, sans-serif';
export const gradient: CSSProperties = {
  color: "transparent",
  backgroundImage:
    "linear-gradient(120deg, #c8faff 0%, #72e5ff 37%, #73b3ff 66%, #aba6ff 100%)",
  backgroundClip: "text",
  WebkitBackgroundClip: "text",
};
export const front: CSSProperties = {
  position: "absolute",
  color: "#f6faff",
  fontFamily: sans,
  whiteSpace: "nowrap",
  lineHeight: 1.2,
};
export const ease = (v: number, start: number, end: number) =>
  interpolate(v, [start, end], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.bezier(0.22, 0.68, 0.22, 1),
  });
export const useShot = () => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  return { t: frame / fps, tall: height > width, fps };
};

// A single typographic phrase is animated as a wave of independently focused glyphs.
export function Phrase({
  text,
  at,
  step = 0.046,
  duration = 0.56,
  size,
  weight = 540,
  spacing = 0,
  style,
}: {
  text: string;
  at: number;
  step?: number;
  duration?: number;
  size: number;
  weight?: number;
  spacing?: number;
  style?: CSSProperties;
}) {
  const { t } = useShot();
  return (
    <div
      style={{
        fontSize: size,
        fontWeight: weight,
        letterSpacing: spacing,
        whiteSpace: "pre",
        ...style,
      }}
    >
      {Array.from(text).map((glyph, i) => {
        const time = t - at - i * step;
        const p = ease(time, 0, duration);
        const hot = Math.sin(Math.PI * p);
        return (
          <span
            key={i}
            style={{
              display: "inline-block",
              opacity: p,
              translate: `0 ${(1 - p) * size * 0.25}px`,
              filter: p === 1 ? "none" : `blur(${(1 - p) * 9}px)`,
              textShadow:
                hot > 0.03 ? `0 0 24px rgb(123 223 255 / ${hot})` : undefined,
            }}
          >
            {glyph}
          </span>
        );
      })}
    </div>
  );
}

export function Mark({ size }: { size: number }) {
  const { fps } = useVideoConfig();
  return (
    <CanvasImage
      src={staticFile("mark.svg")}
      premountFor={fps}
      style={{ width: size, height: size, display: "block" }}
    />
  );
}
export function Signature() {
  const { t, tall } = useShot();
  return (
    <div
      style={{
        ...front,
        top: tall ? 110 : 72,
        left: tall ? 68 : 111,
        display: "flex",
        alignItems: "center",
        opacity: ease(t, 0.025, 0.65) * (1 - ease(t, 35.45, 35.95)),
        fontFamily: latin,
        fontSize: tall ? 43 : 39,
        fontWeight: 650,
        letterSpacing: -1.24,
      }}
    >
      <Mark size={tall ? 84 : 79} />
      <span style={{ marginLeft: 1 }}>
        Cyber<span style={gradient}>Star</span>
      </span>
    </div>
  );
}

const paths = {
  profile: "M9 4a4 4 0 1 1 0 8 4 4 0 1 1 0-8Z M2 20a7 6 0 0 1 14 0 M17 8v3m3-6v9m3-6v3",
  plugins: "M3 3h7v7H3zM3 14h7v7H3zM14 14h7v7h-7z M17.5 2l4.5 4.5-4.5 4.5L13 6.5z",
  message:
    "M5 16.5V20l4.7-3H18a3 3 0 003-3V6a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 002 2.5z M7.5 8h9 M7.5 12h5",
  reply: "M20 20c0-8-2.9-12-11-12V3L2 10l7 7v-5c5.8 0 9 2 11 8Z",
  code: "M7 6 1 12l6 6 M17 6l6 6-6 6 M14 3l-4 18",
  recall: "M2 11a10 10 0 111.7 7 M2 5v6h6 M12 7v5l3 2",
  check: "M3 12l6 6L21 5",
  date: "M6 5h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V7a2 2 0 012-2z M8 3v4m8-4v4M4 10h16M8 15h3",
};
export type IconName = keyof typeof paths;
export function Glyph({
  type,
  size,
  amount,
}: {
  type: IconName;
  size: number;
  amount: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={paths[type]}
        pathLength="1"
        strokeDasharray="1"
        strokeDashoffset={1 - amount}
      />
    </svg>
  );
}
export const StarLine = ({
  at,
  children,
}: {
  at: number;
  children: ReactNode;
}) => {
  const { t, tall } = useShot();
  const p = ease(t, at, at + 0.58);
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 16,
        fontSize: tall ? 40 : 35,
        marginTop: 45,
        opacity: p,
        translate: `0 ${(1 - p) * 13}px`,
        color: "#9fe8ff",
        letterSpacing: 1,
        fontWeight: 400,
      }}
    >
      {children}
    </div>
  );
};
