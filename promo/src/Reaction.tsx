import { CanvasImage, staticFile } from "remotion";
import { ease, Glyph, useShot } from "./Type";

export function Reaction() {
  const { t, tall, fps } = useShot();
  const read = ease(t, 1.97, 2.53) * (1 - ease(t, 3.35, 3.75));
  const appear = ease(t, 3.44, 3.98);
  const press = ease(t, 4.31, 4.43) - ease(t, 4.43, 4.65);
  const light = ease(t, 4.41, 4.63);
  const pulse = ease(t, 4.41, 5.13);
  const cursor = ease(t, 3.66, 4.39);
  const success = ease(t, 5.91, 6.31);
  return (
    <div
      style={{
        position: "relative",
        marginTop: tall ? 39 : 43,
        display: "flex",
        alignItems: "center",
        gap: 29,
      }}
    >
      <div
        style={{
          position: "absolute",
          opacity: read,
          display: "flex",
          alignItems: "center",
          gap: 14,
          fontSize: 38,
          color: "#b4cde5",
        }}
      >
        <Glyph type="check" size={38} amount={read} />
        已读
      </div>
      <div
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          gap: 15,
          opacity: appear,
          background: light
            ? "linear-gradient(105deg, #102f5d, #312959)"
            : "#102241",
          borderRadius: 62,
          border: "2px solid " + (light ? "#8edfff" : "#5681b9"),
          padding: "9px 28px 9px 17px",
          fontWeight: 530,
          fontSize: tall ? 42 : 38,
          scale: 0.89 + 0.11 * appear - 0.09 * press,
          translate: `0 ${(1 - appear) * 12}px`,
          boxShadow: `0 0 ${12 + 25 * light}px #399bff47`,
        }}
      >
        <CanvasImage
          src={staticFile("feishu-typing.png")}
          premountFor={fps}
          style={{
            width: 74,
            height: 74,
            filter: "drop-shadow(0 0 9px #6dcbff7a)",
          }}
        />{" "}
        敲键盘
        <span
          style={{
            overflow: "hidden",
            width: 26 * light,
            marginLeft: -12 * (1 - light),
            opacity: light,
            color: "#8cdeff",
          }}
        >
          1
        </span>
        <div
          style={{
            position: "absolute",
            opacity: light * (1 - pulse),
            inset: -38 * pulse,
            border: "3px solid #7fecff",
            borderRadius: 95,
          }}
        />
        <svg
          width="60"
          height="66"
          viewBox="0 0 48 54"
          style={{
            position: "absolute",
            top: 64 + (1 - cursor) * 97,
            right: 6 - (1 - cursor) * 153,
            opacity: ease(t, 3.69, 4.07) * (1 - ease(t, 4.57, 4.94)),
            filter: "drop-shadow(0 4px 9px #071023)",
            scale: 1 - 0.14 * press,
          }}
        >
          <path
            d="M5 4 42 27 26 30 19 46Z"
            fill="white"
            stroke="#09284c"
            strokeWidth="3.4"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          opacity: success,
          color: "#abf5f5",
          fontSize: tall ? 40 : 36,
          fontWeight: 510,
          translate: `${(1 - success) * 22}px 0`,
          textShadow: "0px 0px 14px #02051b, 0px 0px 4px #02051b",
        }}
      >
        <Glyph type="check" size={40} amount={ease(t, 6, 6.35)} />{" "}
        已召回，副驾开始排查
      </div>
    </div>
  );
}
