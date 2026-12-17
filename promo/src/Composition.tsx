import { Audio, Video } from "@remotion/media";
import {
  AbsoluteFill,
  Sequence,
  getStaticFiles,
  staticFile,
  useVideoConfig,
} from "remotion";
import { Signal } from "./Signal";
import { Plugins, StyleProfile } from "./Features";
import { Opening, Superstar, GalaxyLine, SignatureEnd } from "./Starlight";
import { Signature } from "./Type";

export function Titles() {
  const { fps } = useVideoConfig();
  return (
    <AbsoluteFill>
      <Sequence name="CyberStar" durationInFrames={36 * fps} premountFor={fps}>
        <Signature />
      </Sequence>
      <Sequence name="记忆的光" durationInFrames={4 * fps} premountFor={fps}>
        <Opening />
      </Sequence>
      <Sequence
        name="飞书消息与表情召回"
        from={4 * fps}
        durationInFrames={8 * fps}
        premountFor={fps}
      >
        <Signal
          icon="message"
          feature="飞书副驾 · 筛出重要消息"
          line1="明早演示前，"
          line2="能修好登录超时吗？"
        />
      </Sequence>
      <Sequence
        name="数字记忆 · 风格画像"
        from={12 * fps}
        durationInFrames={6 * fps}
        premountFor={fps}
      >
        <StyleProfile />
      </Sequence>
      <Sequence
        name="起草回复"
        from={18 * fps}
        durationInFrames={4 * fps}
        premountFor={fps}
      >
        <Signal
          icon="reply"
          feature="AI 用你的语气起草回复"
          line1="好，我今晚修好，"
          line2="明早一起过一遍。"
          result="草稿已备好 · 由你确认发送"
        />
      </Sequence>
      <Sequence
        name="代码助手"
        from={22 * fps}
        durationInFrames={4 * fps}
        premountFor={fps}
      >
        <Signal
          icon="code"
          feature="在飞书里改代码"
          line1="修复登录超时"
          line2="并运行测试"
          result="测试通过 · 等你确认提交"
        />
      </Sequence>
      <Sequence
        name="本地记忆"
        from={26 * fps}
        durationInFrames={4 * fps}
        premountFor={fps}
      >
        <Signal
          icon="recall"
          feature="数字记忆 · 保存在本机"
          line1="你说的「明早」，"
          line2="它记住了。"
          result="明早 · 和团队预演"
        />
      </Sequence>
      <Sequence
        name="插件中心"
        from={30 * fps}
        durationInFrames={6 * fps}
        premountFor={fps}
      >
        <Plugins />
      </Sequence>
      <Sequence
        name="Superstar"
        from={36 * fps}
        durationInFrames={5 * fps}
        premountFor={fps}
      >
        <Superstar />
      </Sequence>
      <Sequence
        name="点亮"
        from={42 * fps}
        durationInFrames={4 * fps}
        premountFor={fps}
      >
        <GalaxyLine text="当每颗星都亮起" seconds={4} />
      </Sequence>
      <Sequence
        name="星系"
        from={47 * fps}
        durationInFrames={4 * fps}
        premountFor={fps}
      >
        <GalaxyLine text="我们就汇成了一个星系" seconds={4} />
      </Sequence>
      <Sequence
        name="片尾"
        from={Math.round(51.5 * fps)}
        durationInFrames={Math.round(4.5 * fps)}
        premountFor={fps}
      >
        <SignatureEnd />
      </Sequence>
    </AbsoluteFill>
  );
}

export function Film() {
  const { width, height, fps } = useVideoConfig();
  const file = width > height ? "wide-56.mp4" : "tall-56.mp4";
  const files = getStaticFiles().map(({ name }) => name);
  return (
    <AbsoluteFill style={{ backgroundColor: "#05091a" }}>
      {files.includes(file) ? (
        <Video name="CG" src={staticFile(file)} muted premountFor={fps} />
      ) : null}
      {files.includes("mix-56.wav") ? (
        <Audio
          name="中文旁白与配乐"
          src={staticFile("mix-56.wav")}
          premountFor={fps}
        />
      ) : null}
      <Titles />
    </AbsoluteFill>
  );
}
