# /// script
# requires-python = "==3.11.*"
# dependencies = ["bpy==5.0.1", "fonttools[woff]==4.61.1"]
# ///
"""Render Spana's execution stack with Cycles. Run encode-mechanism.sh to publish."""

from math import cos, pi, sin
from pathlib import Path
import sys

import bpy
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

out = Path("/tmp/spana-mechanism-build")
out.mkdir(exist_ok=True)
cover = len(sys.argv) == 1
size = 1240 if cover else 900
frames = 144
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 32 if cover else 8
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
scene.cycles.denoising_use_gpu = False
scene.cycles.max_bounces = 6
scene.cycles.transmission_bounces = 5
scene.cycles.sample_clamp_indirect = 4
scene.render.use_persistent_data = True
scene.render.resolution_x = scene.render.resolution_y = size
scene.render.resolution_percentage = 100
scene.render.film_transparent = True
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGBA"
scene.render.image_settings.compression = 8
scene.view_settings.view_transform = "Standard"
scene.view_settings.look = "None"
scene.world = bpy.data.worlds.new("Softbox")
scene.world.color = (0.32, 0.34, 0.37)


def place(name, data=None, parent=None, pos=(0, 0, 0)):
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    obj.parent = parent
    obj.location = pos
    return obj


def aim(obj):
    obj.rotation_euler = (-obj.location).to_track_quat("-Z", "Y").to_euler()


camera = place("Camera", bpy.data.cameras.new("Orthographic"), pos=(6.3, -9.4, 6.55))
aim(camera)
camera.data.type = "ORTHO"
camera.data.ortho_scale = 5.42
scene.camera = camera


def softbox(pos, w, h, power, color=(1, 1, 1)):
    lamp = bpy.data.lights.new("Softbox", "AREA")
    lamp.shape = "RECTANGLE"
    lamp.size, lamp.size_y, lamp.energy, lamp.color = w, h, power, color
    aim(place("Light", lamp, pos=pos))


softbox((-5, -4, 6), 4, 5, 530)
softbox((4, 2, 4), 2, 7, 450, (0.94, 0.97, 1))
softbox((2, -4, -1), 0.45, 6, 125)
softbox((-6, 2, 1), 1.6, 6, 540)
softbox((0, 0, -6), 6, 6, 260)
softbox((-4.6, 4.9, 4.4), 1.5, 7, 61)


def finish(name, rgb, metal, rough, transmission=0, glow=0):
    material = bpy.data.materials.new(name)
    inputs = material.node_tree.nodes["Principled BSDF"].inputs
    inputs["Base Color"].default_value = (*rgb, 1)
    inputs["Metallic"].default_value = metal
    inputs["Roughness"].default_value = rough
    inputs["Transmission Weight"].default_value = transmission
    inputs["Emission Color"].default_value = (*rgb, 1)
    inputs["Emission Strength"].default_value = glow
    return material


silver = finish("Brushed aluminium", (0.65, 0.67, 0.69), 0.84, 0.30)
# Fine, unidirectional machining marks only modulate the satin reflection.
tree = silver.node_tree
mapping = tree.nodes.new("ShaderNodeMapping")
mapping.inputs["Scale"].default_value = (2, 420, 10)
grain = tree.nodes.new("ShaderNodeTexNoise")
grain.inputs["Scale"].default_value = 2.4
roughness = tree.nodes.new("ShaderNodeMapRange")
roughness.inputs["To Min"].default_value = 0.22
roughness.inputs["To Max"].default_value = 0.39
tree.links.new(tree.nodes.new("ShaderNodeTexCoord").outputs["Generated"], mapping.inputs[0])
tree.links.new(mapping.outputs[0], grain.inputs[0])
tree.links.new(grain.outputs[0], roughness.inputs[0])
tree.links.new(roughness.outputs[0], tree.nodes["Principled BSDF"].inputs["Roughness"])

ink = finish("Recess", (0.003, 0.003, 0.003), 0.5, 0.48)
ink.node_tree.nodes["Principled BSDF"].inputs["Specular IOR Level"].default_value = 0.07
carbon = finish("Obsidian", (0.025, 0.027, 0.029), 0.78, 0.29)
steel = finish("Stainless", (0.18, 0.19, 0.20), 0.97, 0.18)
chrome = finish("Polished rim", (0.73, 0.73, 0.73), 1, 0.14)
signal = (0.896, 0.053, 0.014)  # #f34120 in linear RGB
enamel = finish("Enamel", signal, 0.35, 0.29, glow=0.14)
guide = finish("Light guide", signal, 0.04, 0.115, transmission=0.80, glow=0.16)
lit = finish("Emitter", signal, 0.1, 0.2, glow=2.4)


def solid(parent, material, pos, points, height, bevel):
    n = len(points)
    mesh = bpy.data.meshes.new("Extrusion")
    mesh.from_pydata(
        [(x, y, z) for z in (-height / 2, height / 2) for x, y in points],
        [],
        [tuple(reversed(range(n))), tuple(range(n, 2 * n))]
        + [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)],
    )
    obj = place(material.name, mesh, parent, pos)
    mesh.materials.append(material)
    if bevel:
        edge = obj.modifiers.new("Edge", "BEVEL")
        edge.width, edge.segments, edge.harden_normals = bevel, 4, True
        obj.modifiers.new("Polish", "WEIGHTED_NORMAL")
    return obj


def plate(parent, material, pos, w, d, h, radius=0, bevel=0):
    points = []
    for j, (sx, sy) in enumerate([(1, 1), (-1, 1), (-1, -1), (1, -1)]):
        for i in range(13 if radius else 1):
            angle = (j + i / 12) * pi / 2
            points.append((sx * (w / 2 - radius) + radius * cos(angle),
                           sy * (d / 2 - radius) + radius * sin(angle)))
    return solid(parent, material, pos, points, h, bevel)


def pin(parent, material, pos, radius, height, bevel=0.003, sides=48):
    angles = [i * 2 * pi / sides for i in range(sides)]
    points = [(radius * cos(a), radius * sin(a)) for a in angles]
    return solid(parent, material, pos, points, height, bevel)


stack = place("Dual-channel engine")
base, core, chassis, lid = [place(name, parent=stack) for name in
                            ("Foundation", "Signal", "Chassis", "Deck")]
plate(base, carbon, (0, 0, 0), 3.60, 3.60, 0.32, 0.30, 0.045)
plate(base, steel, (0, 0, 0.18), 3.45, 3.45, 0.06, 0.26, 0.018)
plate(base, steel, (0, 0, -0.176), 3.46, 3.46, 0.045, 0.27, 0.012)
plate(core, guide, (0, 0, 0), 3.54, 3.54, 0.29, 0.29, 0.043)
plate(core, lit, (0, 0, -0.073), 3.40, 3.40, 0.021, 0.24, 0.007)
plate(core, enamel, (0, 0, -0.155), 3.42, 3.42, 0.04, 0.26, 0.01)
plate(chassis, carbon, (0, 0, 0), 3.59, 3.59, 0.23, 0.30, 0.036)
plate(chassis, carbon, (0, 0, 0.144), 3.42, 3.42, 0.067, 0.26, 0.021)
plate(chassis, steel, (0, 0, -0.128), 3.49, 3.49, 0.038, 0.27, 0.01)
plate(lid, silver, (0, 0, 0), 3.60, 3.60, 0.25, 0.31, 0.047)
plate(lid, steel, (0, 0, -0.14), 3.46, 3.46, 0.046, 0.27, 0.013)

for x in (-1.43, 1.43):
    for y in (-1.43, 1.43):
        for part, z in [(base, 0.21), (chassis, 0.178)]:
            pin(part, ink, (x, y, z), 0.113, 0.014)
            pin(part, chrome, (x, y, z + 0.068), 0.082, 0.142, 0.009)
        pin(lid, steel, (x, y, 0.125), 0.069, 0.013)
        pin(lid, silver, (x, y, 0.133), 0.055, 0.013)
        pin(lid, ink, (x, y, 0.140), 0.03, 0.004, 0, 6)

for side in range(2):
    # Recessed cooling slots, two rows of contacts and the illuminated status strip.
    for part, y, count, h in [(base, -1.80, 31, 0.16), (chassis, -1.795, 43, 0.118)]:
        rail = place("Vent", parent=part)
        rail.rotation_euler.z = side * pi / 2
        for i in range(count):
            plate(rail, ink, (-1.38 + i * 0.065, y, 0), 0.029, 0.009, h, 0, 0.003)
        if part == base:
            for i in range(3):
                pin(rail, lit if i == 0 else silver, (1.05 + i * 0.135, y, 0),
                    0.028, 0.014).rotation_euler.x = pi / 2
    rail = place("Optics", parent=core)
    rail.rotation_euler.z = side * pi / 2
    for i in range(42):
        plate(rail, enamel, (-1.42 + i * 0.069, -1.723, 0), 0.026, 0.045, 0.20, 0, 0.006)

for i in range(16):
    plate(lid, steel, (1.80, -1.25 + 0.061 * i, 0), 0.008, 0.025, 0.095)
plate(lid, ink, (-0.96, -1.80, 0), 0.81, 0.012, 0.072, 0, 0.004)
for x in (-1.20, -0.89):
    plate(lid, lit, (x, -1.809, 0), 0.24, 0.012, 0.025, 0, 0.004)

# The favicon polygon in absolute SVG coordinates. Rotate the die toward the lens.
mark = [(1, 10), (18, 1), (35, 10), (28, 14), (18, 9), (15, 10.6), (35, 21.1),
        (35, 26.1), (18, 35), (1, 26), (8, 22), (18, 27), (21, 25.4), (1, 15)]
die = place("Spana", parent=lid)
die.rotation_euler.z = 0.53
for material, height, scale in [(ink, 0.012, 1.018), (enamel, 0.034, 1)]:
    points = [((x - 18) * 0.043 * scale, (18 - y) * 0.054 * scale) for x, y in reversed(mark)]
    solid(die, material, (0, 0, 0.125 + height / 2), points, height, 0.004)

font = TTFont(Path(__file__).resolve().parents[1] / "public/fonts/jetbrains-mono.woff2")
font = instantiateVariableFont(font, {"wght": 650})
font.flavor = None
font.save(out / "type.ttf")
label = bpy.data.curves.new("Legend", "FONT")
label.font = bpy.data.fonts.load(str(out / "type.ttf"))
label.body = "SPANA   /   ENGINE 01"
label.align_x = label.align_y = "CENTER"
label.size, label.space_character = 0.156, 1.26
label.materials.append(ink)
place("Legend", label, lid, (0, -1.44, 0.127))

# Open at the cover pose. Each plate travels along the same alignment axis.
for frame in ([0] if cover else range(frames)):
    angle = 2 * pi * frame / frames
    lift = (1 + cos(angle)) / 2
    stack.rotation_euler.z = 0.19 * sin(angle)
    for part, seated, open_z in [(base, -0.67, -1.19), (core, -0.21, -0.38),
                                 (chassis, 0.15, 0.38), (lid, 0.57, 1.20)]:
        part.location.z = seated + (open_z - seated) * lift
    filename = "cover.png" if cover else f"{frame:04d}.png"
    scene.render.filepath = str(out / filename)
    bpy.ops.render.render(write_still=True)
    print(filename, flush=True)
