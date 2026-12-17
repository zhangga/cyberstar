import { ease, front, gradient, latin, Mark, Phrase, useShot } from "./Type";

export function Opening() {
  const { t, tall } = useShot();
  const exit = ease(t, 3.37, 3.91);
  return (
    <div
      style={{
        ...front,
        top: tall ? 322 : 363,
        left: tall ? 85 : 164,
        opacity: 1 - exit,
        filter: exit ? `blur(${exit * 8}px)` : undefined,
        scale: 1 + 0.015 * t,
        transformOrigin: "center left",
        lineHeight: 1.4,
      }}
    >
      <Phrase
        text="如果记忆会发光"
        at={0.18}
        size={tall ? 80 : 78}
        weight={365}
        spacing={5}
        step={0.065}
        style={{ color: "#c4dffc" }}
      />
      <Phrase
        text="你会是什么模样？"
        at={1.06}
        size={tall ? 103 : 105}
        step={0.061}
        weight={610}
        spacing={1}
      />
    </div>
  );
}

export function Superstar() {
  const { t, tall } = useShot();
  const p = ease(t, 0.825, 2.15);
  const exit = ease(t, 3.8, 4.58);
  return (
    <div
      style={{
        ...front,
        top: tall ? 254 : 386,
        left: tall ? 0 : 145,
        width: tall ? 1080 : 920,
        opacity: 1 - exit,
        textAlign: tall ? "center" : "left",
        filter: exit ? `blur(${exit * 11}px)` : undefined,
      }}
    >
      <Phrase
        text="每个人都是自己的"
        at={0.27}
        size={tall ? 70 : 68}
        weight={430}
        spacing={5}
        step={0.061}
        style={{ paddingLeft: tall ? 0 : 9 }}
      />
      <div
        style={{
          fontFamily: latin,
          fontWeight: 730,
          letterSpacing: -6,
          marginTop: 10,
          fontSize: tall ? 184 : 181,
          lineHeight: 1.18,
          opacity: p,
          translate: `0 ${(1 - p) * 25}px`,
          filter: `drop-shadow(0px 2px 28px #378dff50) blur(${(1 - p) * 12}px)`,
        }}
      >
        <span
          style={{
            ...gradient,
            backgroundSize: "230% 100%",
            paddingRight: 8,
            backgroundPosition: `${100 - 100 * ease(t, 0.95, 3.7)}% 50%`,
            backgroundImage:
              "linear-gradient(110deg,#d9feff 3%,#78e7ff 17%,#8aa9ff 39%,#fafcff 52%,#72deff 62%,#a796ff 95%)",
          }}
        >
          Superstar
        </span>
      </div>
    </div>
  );
}

export function GalaxyLine({
  text,
  seconds,
}: {
  text: string;
  seconds: number;
}) {
  const { t, tall } = useShot();
  const exit = ease(t, seconds - 0.64, seconds);
  return (
    <div
      style={{
        ...front,
        bottom: tall ? 322 : 104,
        left: 0,
        width: "100%",
        textAlign: "center",
        opacity: 1 - exit,
        filter:
          "drop-shadow(0px 1px 16px #020619) drop-shadow(0px 1px 6px #020619)",
        translate: `0 ${exit * -18}px`,
      }}
    >
      <Phrase
        text={text}
        at={0}
        step={0.071}
        size={tall ? 76 : 69}
        weight={475}
        spacing={tall ? 7 : 9}
      />
    </div>
  );
}

export function SignatureEnd() {
  const { t, tall } = useShot();
  const onset = ease(t, 0.08, 0.965);
  const title = ease(t, 0.25, 1.08);
  const invitation = ease(t, 1.1, 1.65);
  return (
    <div
      style={{
        ...front,
        inset: 0,
        textAlign: "center",
        opacity: 1 - ease(t, 4.2, 4.55),
        display: "flex",
        alignItems: "center",
        flexDirection: "column",
        justifyContent: "center",
        paddingBottom: tall ? 100 : 0,
      }}
    >
      <div
        style={{
          filter: "drop-shadow(0 0 32px #478eff66)",
          scale: 1.4 - 0.4 * onset,
          opacity: onset,
          rotate: `${-65 * (1 - onset)}deg`,
          marginBottom: -34,
        }}
      >
        <Mark size={tall ? 374 : 302} />
      </div>
      <div
        style={{
          opacity: title,
          fontFamily: latin,
          fontSize: tall ? 161 : 158,
          fontWeight: 735,
          letterSpacing: -5,
          translate: `0 ${(1 - title) * 24}px`,
          lineHeight: 1.26,
        }}
      >
        Cyber<span style={gradient}>Star</span>
      </div>
      <Phrase
        text="本地优先的个人 AI 助理"
        at={0.65}
        size={tall ? 51 : 48}
        spacing={4}
        step={0.038}
        weight={410}
        style={{ color: "#d6e5fa", marginTop: 27 }}
      />
      <div
        style={{
          opacity: invitation,
          marginTop: tall ? 131 : 99,
          display: "flex",
          alignItems: "center",
          flexDirection: "column",
          translate: `0 ${(1 - invitation) * 18}px`,
          gap: 15,
        }}
      >
        <div
          style={{
            fontSize: tall ? 41 : 36,
            letterSpacing: 5,
            fontWeight: 530,
            color: "#96e8ff",
          }}
        >
          点亮你的星
        </div>
        <div
          style={{
            fontFamily: latin,
            fontSize: tall ? 47 : 42,
            letterSpacing: 0.8,
            fontWeight: 500,
          }}
        >
          github.com/zhangga/cyberstar
        </div>
      </div>
    </div>
  );
}
