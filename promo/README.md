# CyberStar《点亮你的星》

56 秒 CG 宣传片，30 fps，中文合成女声、原创电子配乐与音效。横屏用于项目主页和发布演示，竖屏为手机重新构图。两版共用一份[可选中文字幕](cg/zh-CN.srt)，便于在发布平台单独上传。

**随项目发布的版本**　[横屏 MP4](https://zhangga.github.io/cyberstar/intro/media/cyberstar-wide.mp4) · [竖屏 MP4](https://zhangga.github.io/cyberstar/intro/media/cyberstar-tall.mp4) · [产品介绍与真实案例](../docs/intro/README.md)

下面的 `out/` 路径指向本地渲染产物，克隆仓库后需重新生成。直接观看请使用上面的链接。

| 用途 | 视频 | 封面 |
| --- | --- | --- |
| 16∶9 | `out/CyberStar-56/CyberStar-56s-1920x1080.mp4` | `out/CyberStar-56/CyberStar-56s-1920x1080.png` |
| 9∶16 | `out/CyberStar-56/CyberStar-56s-1080x1920.mp4` | `out/CyberStar-56/CyberStar-56s-1080x1920.png` |

转发可用轻量版 `out/CyberStar-56/CyberStar-56s-1280x720.mp4` 或 `out/CyberStar-56/CyberStar-56s-720x1280.mp4`。成片、封面与中间帧均在本地生成。原来的 44 秒无旁白版保留在 `out/CyberStar/`。

## 发布文案

> CyberStar，一个有记忆的 AI 个人助理。
>
> 早上，它帮你理清一天的安排。有人问起进度，它记得你们上次的约定，也会参考你平时的说法。
>
> “放心，今晚搞定！”换到项目群，你可能会说“预计今晚完成修复。”
>
> CyberStar 从你发过的回复里学习说话的习惯，用你的语气拟好草稿。发不发，你决定。答应同事的那句“明早一起过”，它也帮你记在本机。
>
> 在插件中心按需开启飞书消息副驾、Mac 微信通知或 Meego 工单分析。试试给读过的飞书消息贴个「敲键盘」表情，让副驾接手排查。
>
> 每个人都是自己的 Superstar。当每颗星都亮起，我们就汇成了一个星系。
>
> 点亮你的星 ✦ [github.com/zhangga/cyberstar](https://github.com/zhangga/cyberstar)

## 镜头

| 时间 | 画面与动作 |
| --- | --- |
| 00–04 秒 | 数字人仰望微光，身上的星形呼应片尾标志。 |
| 04–12 秒 | 飞书消息显示已读。贴上默认的「敲键盘」表情后，消息回到副驾排查。 |
| 12–18 秒 | 数字记忆与风格画像。粒子侧脸由蓝变金，对照私聊和群聊中两种不同的表达。 |
| 18–26 秒 | AI 用你的语气起草，等你确认发送。`/ai` 修复登录超时、运行测试，等你确认提交。 |
| 26–30 秒 | “明早一起过一遍”变成保存在本机的待办。 |
| 30–36 秒 | 插件中心。飞书消息副驾、Mac 微信通知、Meego 工单分析依次点亮。 |
| 36–42 秒 | “每个人，都是自己的 Superstar！”光点汇成四角星与 C 形轨道。 |
| 42–51.5 秒 | 更多人的星星依次点亮，镜头拉远，显出旋涡星系。 |
| 51.5–56 秒 | 品牌、定位和 GitHub 地址。 |

聊天、修复和测试结果都是为影片编写的示例。风格画像和插件开关以 CG 表现，微信通知监听适用于 macOS。星系表达共同愿景。制作过程无需飞书账号或项目里的个人数据。

## 表情与动效

消息旁的 `public/feishu-typing.png` 使用[飞书表情表](https://feishu.apifox.cn/doc-398404)中 Typing 对应的[96 像素原图](https://sf3-ttcdn-tos.pstatp.com/obj/lark-reaction-cn/emoji_typing.png?height=96&lazyload=true&width=96)。该表情由飞书提供。放大的表情采用独立编写的三维着色器，双手按六个按键音的时间点落下，召回成功时抬眼微笑。

## 预览和重新生成

在本目录运行。制作环境为 Node.js 22、Python 3.13、OpenGL 4.3、FFmpeg、Chrome 和 Windows 上的 Noto Sans SC、Segoe UI、Cascadia Mono 字体。自定义浏览器路径可通过 `CHROME_PATH` 指定。

```powershell
npm ci
python -m venv .venv
.venv/Scripts/python -m pip install -r cg/requirements.txt
.venv/Scripts/python cg/score.py
.venv/Scripts/python cg/dub.py
.venv/Scripts/python cg/film.py
.venv/Scripts/python cg/film.py --tall
npm run dev
```

没有 NVENC 编码器时，在两条 `film.py` 命令末尾分别添加 `--software`，使用 CPU 进行 H.264 编码。CG 绘制仍需支持 OpenGL 4.3 的显卡。生成的底片和原声在 `public/` 下，文件名包含 `-56`。

- 在 Studio 选择 `CyberStar` 或 `CyberStar-Vertical`。文案和镜头时序在 `src/Composition.tsx`，表情交互在 `src/Reaction.tsx`，星系与片尾文字在 `src/Starlight.tsx`。
- 修改文字后运行 `npm run proof` 查看横竖版关键帧，再运行 `npm run finish` 在 `out/CyberStar-56/` 输出四个 MP4 和两张封面。仅改混音时，可在已经完整渲染文字的基础上执行 `node finish.mjs --encode-only`。
- `cg/film.py` 控制镜头与粒子绘制，`cg/recall.glsl` 负责立体表情和键盘。`src/Features.tsx` 控制风格画像和开关动效，分别与 `cg/portrait.vert` 和 `cg/hub.glsl` 对齐。
- `cg/score.py` 合成配乐和音效。`cg/dub.py` 读取已剪辑的原始旁白 `cg/zh-CN.flac`，生成 48 kHz 立体声混音、单独的人声 `out/voice-56.wav` 和发布目录中的字幕副本。重新混音无需语音模型。
- 品牌图形取自 [项目标志](../assets/brand/cyberstar-mark.svg)。制作工具的许可条款见 [Remotion License](https://www.remotion.dev/license)。

## 可选的旁白重录

本片在本机使用 Qwen3-TTS VoiceDesign 创作合成声线，再用同系列 Base 模型和这段合成参考音生成各句。没有使用真人录音。以下命令需在装好 Qwen3-TTS 和 CUDA 的独立 Python 环境中运行。将 `QWEN_TTS_HOME` 指向其目录，两个 12Hz 1.7B 模型须位于其中的 `models/` 下。

```powershell
python cg/narrate.py --seed 9004 4 5 6 7
python cg/narrate.py --ref 6 --prefix w --seed 314 0 1 2 3 4 5 6 7 8 9 10 11
python cg/narrate.py --ref 6 --prefix alt --seed 1217 12 13 14 15
```

先试听 `out/voice/` 的分句。不同环境下合成节奏可能变化，按实际录音调整 `cg/assemble.py` 中的剪辑点和 `cg/zh-CN.srt` 的时间码。用制作环境运行 `.venv/Scripts/python cg/assemble.py` 更新旁白文件后重新混音。
