"""Render a custom synthetic narrator, using local Qwen3-TTS weights only."""
import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "out" / "voice"
OUT.mkdir(parents=True, exist_ok=True)
HOME = Path(os.getenv("QWEN_TTS_HOME", "D:/ai/qwen3-tts"))
sys.path.insert(0, str(HOME))
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["NUMBA_CACHE_DIR"] = str(OUT / "numba")

import torch
import soundfile as sf
from qwen_tts import Qwen3TTSModel

HERO = "每个人，都是自己的，Superstar！当每颗星都亮起，我们就汇成了一个星系。"
VOICES = [
    "一位三十岁的女性，标准普通话，音色透亮有磁性，有温度的中低音。近距离录音棚的科幻电影旁白，开口坚定有力量，饱含感情地说出每个人都是自己的Superstar，念到星系时变得辽阔，充满希望。英文地道流畅。",
    "年轻成熟的男中音，标准普通话，浑厚温暖，带有电影感的科技品牌广告配音。前半句蓄力，重音落在自己的Superstar，昂扬自信，后半句开阔，逐渐舒展，有感染力。纯净录音棚，无伴奏。",
    "二十八岁的女声，温暖又有力量，有细腻的气息和明亮的共鸣，标准普通话，英语发音标准。未来科技发布会的压轴旁白，节奏沉稳，真挚、充满鼓舞，带着微笑和对未来的憧憬，语速略慢，字字清晰。",
    "成熟青年男性充满张力的声音，清澈磁性，中英双语标准发音，普通话。科幻电影结尾，饱含热情而真挚，抑扬顿挫，前半句慢下来，强调每个人，停顿，后半句逐渐推向高潮，振奋人心，干净人声。",
    "成熟女中音，声线醇厚温柔、通透明亮。双语配音演员，标准普通话。以缓慢的速度、真挚而充沛的情感诉说，字与字之间适当留白，坚定自信，英文Superstar拉长，声音有起伏，有故事感。这是极具感染力的科幻电影独白。",
    "成熟女声，极富有磁性，清亮柔和的中低音，轻微气声，声音很近。标准普通话，轻声地、缓慢地、娓娓道来，像在深夜的星空下对一个人说话，充满温暖、信念和鼓舞，在Superstar上强调。高清电影配音。",
    "A woman aged 34, Mandarin Chinese, studio quality documentary narration. Low, rich and resonant. Her delivery is slow and intimate. With a moving cinematic crescendo on the English word Superstar, she conveys deep conviction and wonder. Clear, warm, confident, beautiful voice.",
    "女中音，声音清澈饱满。标准普通话，慢速朗诵，深情昂扬，很有感染力，有气息停顿。电影感，气势恢宏，充满希望，英文发音纯正。高级科技品牌广告旁白。",
]
LINES = [
    "如果记忆会发光，你会是什么模样？",
    "飞书消息再多，也能一眼看到重点。",
    "贴个敲键盘的表情，已读消息也能召回。",
    "私聊，还是群聊？它从你的回复里，学会你的语气。",
    "它帮你写好草稿。发不发，你决定。",
    "改代码，跑测试，等你确认再提交。",
    "那句「明早一起过」，变成了本地待办。",
    "从微信通知，到工单分析。在插件中心，按需开启。",
    "每个人，都是自己的，Superstar！",
    "当每颗星都亮起，",
    "我们，就汇成了一个星系。",
    "CyberStar，点亮你的星。",
    "每个人……都是自己的，Superstar！",
    "当每一颗星，都被点亮。",
    "我们……就汇成了，一个星系。",
    "CyberStar。点亮，你的星。",
]

def network(kind):
    return Qwen3TTSModel.from_pretrained(
        str(HOME / "models" / ("Qwen3-TTS-12Hz-1.7B-" + kind)),
        device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa",
    )

def save(waves, rate, ids, prefix):
    for wave, index in zip(waves, ids):
        path = OUT / f"{prefix}{index:02d}.wav"
        sf.write(path, wave, rate)
        print(path.name, round(len(wave) / rate, 2), flush=True)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", type=int)
    ap.add_argument("--seed", type=int, default=429)
    ap.add_argument("--prefix", default="v")
    ap.add_argument("ids", type=int, nargs="*")
    args = ap.parse_args()
    torch.manual_seed(args.seed)
    if args.ref is None:
        model = network("VoiceDesign")
        ids = args.ids or list(range(len(VOICES)))
        samples, sr = model.generate_voice_design(
            text=[HERO] * len(ids), language=["Chinese"] * len(ids),
            instruct=[VOICES[i] for i in ids], max_new_tokens=176,
        )
        save(samples, sr, ids, "design")
    else:
        model = network("Base")
        voice = model.create_voice_clone_prompt(
            ref_audio=str(OUT / f"design{args.ref:02d}.wav"), ref_text=HERO,
        )
        ids = args.ids or list(range(len(LINES)))
        for j in range(0, len(ids), 6):
            batch = ids[j:j+6]
            samples, sr = model.generate_voice_clone(
                text=[LINES[i] for i in batch], language=["Chinese"] * len(batch),
                voice_clone_prompt=voice, max_new_tokens=132,
            )
            save(samples, sr, batch, args.prefix)
