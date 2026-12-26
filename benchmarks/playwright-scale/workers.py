"""Re-cut v4 (e44cfa98) from its native 16-worker timeline. Requires Pillow and FFmpeg.
Usage: python3 workers.py .video/timeline.json final-v4.mp4 final-v5.mp4
"""
import bisect
import json
import subprocess as sp
import sys
import tempfile
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

timeline, source, output = map(Path, sys.argv[1:])
run = json.loads(timeline.read_text())["spana"]
shots = run["shots"]
assert len(shots) == 14640 and run["passed"] == 800 and run["wallMs"] == 4485
lanes = [[s for s in shots if s["lane"] == i] for i in range(16)]
times = [[s["t"] for s in lane] for lane in lanes]
assert all(t and sorted(t) == t for t in times)
ink, red, paper = "#080707", "#f34120", "#fff3df"
font = ImageFont.truetype("DejaVuSansMono-Bold.ttf", 20)
title = ImageFont.truetype("DejaVuSans-Bold.ttf", 34)
ff = ["ffmpeg", "-v", "error", "-xerror", "-y"]


def smooth(x):
    x = max(0, min(1, x))
    return x*x*(3-2*x)


@lru_cache(maxsize=48)
def tile(path, worker):
    with Image.open(timeline.parent / "spana" / "filmstrip" / Path(path).parent.name / Path(path).name) as im:
        im.draft("RGB", (432, 243))
        panel = im.resize((432, 243), Image.Resampling.BILINEAR)
    # Compress highlights on the occasional light pages to limit rapid flashes.
    if panel.resize((1, 1)).convert("L").getpixel((0, 0)) > 130:
        panel = Image.blend(Image.new("RGB", panel.size, ink), panel, .19)
    else:
        panel = panel.point([min(255, round(v * 1.16)) for v in range(256)] * 3)
    pen = ImageDraw.Draw(panel)
    pen.rounded_rectangle((7, 206, 80, 237), 6, fill=ink)
    pen.ellipse((17, 218, 24, 225), fill=red)
    pen.text((34, 221), f"{worker+1:02}", font=font, anchor="lm", fill=paper)
    return panel


def compose(base, f):
    # Keep the original frame counter. Reveal the windows in sequence, without
    # shifting any worker's timestamps. Pull back into the original live mosaic.
    if f >= 270:
        return base
    t = f * 1000 / 60
    zoom = smooth((f-197)/73)
    scale = 27 ** (1-zoom)
    frame = Image.new("RGB", base.size, ink)
    frame.paste(base.crop((0, 0, 1920, 104)))
    if zoom:
        wall = base.crop((0, 104, 1920, 1080))
        crop = (960-960/scale, 488-488/scale, 960+960/scale, 488+488/scale)
        scaled = wall.resize(wall.size, Image.Resampling.BILINEAR, box=crop)
        frame.paste(scaled, (0, 104), Image.new("L", wall.size, round(255*smooth(zoom*3))))
    draw = ImageDraw.Draw(frame)
    if zoom < .45:
        draw.text((648, 53), "16 WORKERS", anchor="mm", font=title,
                  fill=tuple(round(7+(x-7)*(1-smooth(zoom/.45))) for x in (243,65,32)))
    sx, sy = (448-16*zoom)*scale/27, (244-28*zoom)*scale/27
    for i, lane in enumerate(lanes):
        age = f - 2 - 3*i
        idx = bisect.bisect_right(times[i], t)-1
        if age < 0 or idx < 0:
            continue
        enter = smooth((age+1)/7)
        w = round((428-23*zoom)*scale/27*(.9+.1*enter))
        h = round((236-47*zoom)*scale/27*(.9+.1*enter))
        x = round(960+(i%4-1.5)*sx-w/2)
        y = round(592+(i//4-1.5)*sy-h/2)
        card = tile(lane[idx]["file"], i).resize((w,h), Image.Resampling.BILINEAR)
        alpha = enter*(1-smooth((zoom-.72)/.28))
        frame.paste(card, (x,y), Image.new("L",card.size,round(alpha*255)))
        if age < 12:
            draw.rectangle((x,y,x+w-1,y+h-1), outline=red, width=2)
    return frame


with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    def run_ff(*args):
        sp.run([*ff, *args], check=True)

    raw = ["-f", "rawvideo", "-pix_fmt", "rgb24"]
    decode = sp.Popen([*ff,"-ss","3.4","-i",source,"-frames:v","300",*raw,"pipe:1"],stdout=sp.PIPE)
    encode = sp.Popen([*ff,*raw,"-s","1920x1080","-r","60","-i","pipe:0","-vf",
                       "scale=out_color_matrix=bt709,format=yuv420p","-colorspace","bt709",
                       "-c:v","libx264","-threads","8","-crf","15","-preset","fast",root/"workers.mp4"],stdin=sp.PIPE)
    previous = None
    for f in range(300):
        base = Image.frombytes("RGB",(1920,1080),decode.stdout.read(1920*1080*3))
        frame = compose(base,f)
        if previous is not None and f < 198:
            current = frame.crop((0,104,1920,1080))
            frame.paste(Image.blend(previous, current, .55), (0,104))
            previous = current
        elif f == 0:
            previous = frame.crop((0,104,1920,1080))
        encode.stdin.write(frame.tobytes())
    encode.stdin.close()
    if decode.wait() or encode.wait():
        raise RuntimeError("Scene render failed")
    run_ff("-i",source,"-an","-frames:v","204","-c:v","copy",root/"intro.mp4")
    run_ff("-ss","8.4","-i",source,"-an","-c:v","copy",root/"end.mp4")
    cuts = root/"cuts.txt"
    cuts.write_text("file intro.mp4\nduration 3.4\nfile workers.mp4\nduration 5\nfile end.mp4\n")
    run_ff("-f","concat","-safe","0","-i",cuts,"-i",source,"-map","0:v","-map","1:a",
           "-c","copy","-movflags","+faststart",output)
