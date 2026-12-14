"""画面と比較試験で共有する、成人の一般向け作例と手の位置の指定。"""

EXAMPLES = {
    "cup": (832, 1216, "anime illustration, solo, waist up, a 32-year-old adult woman with long wavy "
            "brown hair, wearing a teal knit sweater, sitting at a cafe near a window. She is "
            "holding one red ceramic mug in both hands at chest height. Both hands visible, fingers "
            "wrapped around the mug, steam rising, warm morning light."),
    "gift": (1216, 832, "anime illustration, side view, two adults facing each other, waist up, "
             "a 30-year-old woman in a green coat on the left hands one small square blue gift box "
             "with a yellow ribbon to a 35-year-old man in a brown jacket on the right. "
             "Both of them hold the same box between them, hands visible, in a sunlit park."),
}


def append_guide(text, instruction):
    text = text.strip()
    if not instruction or text.endswith(instruction):
        return text
    separator = " " if text.endswith((".", "!", "?", "。", "！", "？")) else ". "
    return text + separator + instruction


def guide(scene, label, description, text):
    width, height, prompt = EXAMPLES[scene]
    return dict(label=label, description=description, text=text,
                prompt=prompt, width=width, height=height)


GUIDES = {
    "cup": guide("cup", "マグを両手で", "女性を正面向きにし、親指をマグの縁に添える指定を加えます。",
                 "She looks at the viewer, both thumbs resting near the rim."),
    "gift": guide("gift", "箱の手渡し", "2人の上半身を収め、差し出した手で1個の箱を支える指定を加えます。",
                  "Medium two-shot, one shared box resting on their outstretched hands."),
}
