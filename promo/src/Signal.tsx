import {
  ease,
  front,
  Glyph,
  IconName,
  Phrase,
  StarLine,
  useShot,
} from "./Type";
import { Reaction } from "./Reaction";

type Props = {
  icon: IconName;
  feature: string;
  line1: string;
  line2: string;
  result?: string;
};

export const Signal = ({ icon, feature, line1, line2, result }: Props) => {
  const { t, tall } = useShot();
  const entering = ease(t, 0.065, 0.64);
  const wide = icon === "message";
  const leaving = wide ? ease(t, 7.64, 8) : ease(t, 3.56, 3.98);
  const recall = wide && t >= 3.15;
  const swap = wide ? 1 - ease(t, 2.86, 3.15) + ease(t, 3.15, 3.48) : 1;
  const code = icon === "code";
  const memory = icon === "recall";
  const arrival = code || icon === "reply" ? 2.03 : 1.47;
  const size = wide ? (tall ? 84 : 76) : tall ? 91 : 86;
  const step = code ? 0.067 : icon === "reply" ? 0.066 : 0.038;
  const line2Start = code ? 1.07 : icon === "reply" ? 1.05 : 0.76;
  return (
    <div
      style={{
        ...front,
        top: tall ? 296 : 322,
        left: tall ? 85 : 162,
        opacity: 1 - leaving,
        translate: `${-leaving * 32}px 0`,
        filter: leaving ? `blur(${leaving * 7}px)` : undefined,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 18,
          color: "#92e5ff",
          fontWeight: 510,
          opacity: entering * swap,
          fontSize: tall ? 43 : 38,
          letterSpacing: 2,
          marginBottom: tall ? 40 : 38,
        }}
      >
        <Glyph
          size={tall ? 53 : 46}
          type={recall ? "recall" : icon}
          amount={entering * swap}
        />
        {recall ? "表情召回 · 给已读消息贴表情" : feature}
      </div>
      <div
        style={{
          lineHeight: 1.36,
          filter: "drop-shadow(0 2px 16px rgba(2,5,22,.9))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center" }}>
          {code ? (
            <Phrase
              at={0.25}
              text="/ai "
              size={size}
              step={0.04}
              weight={650}
              style={{
                fontFamily: '"Cascadia Mono", Consolas, monospace',
                color: "#98e6ff",
              }}
            />
          ) : null}
          <Phrase
            text={line1}
            at={code ? 0.455 : 0.245}
            size={size}
            step={step}
            weight={560}
            duration={code ? 0.22 : 0.42}
          />
        </div>
        <Phrase
          text={line2}
          at={line2Start}
          size={size}
          step={step}
          weight={560}
          duration={code ? 0.22 : 0.42}
        />
      </div>
      {wide ? <Reaction /> : null}
      {result ? (
        <StarLine at={arrival}>
          <Glyph
            size={tall ? 40 : 36}
            type={memory ? "date" : "check"}
            amount={ease(t, arrival, arrival + 0.5)}
          />
          {result}
        </StarLine>
      ) : null}
    </div>
  );
};
