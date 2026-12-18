"""
Headless Blender 4.5 LTS Asset Builder for HolyBoard 3D.
Generates high-detail, smoothly beveled, UV-mapped, PBR-textured .glb models
directly into public/assets/models/ using our downloaded Poly Haven CC0 textures!

Run with:
  blender --background --python scripts/blender_build_assets.py
"""
import json
import math
import os
import random
import struct
import sys
import bpy
import bmesh
from mathutils import Vector, Euler, Matrix, noise

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SCRIPT_DIR)
TEX_ROOT = os.path.join(PROJECT_ROOT, "public", "assets", "textures")
SRC_TEX_ROOT = os.path.join(PROJECT_ROOT, "assets_src", "textures")

def resolve_tex(folder_name, filename):
    p = os.path.join(TEX_ROOT, folder_name, filename)
    return p if os.path.exists(p) else os.path.join(SRC_TEX_ROOT, folder_name, filename)
OUT_DIR = os.path.join(PROJECT_ROOT, "public", "assets", "models")
os.makedirs(OUT_DIR, exist_ok=True)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def set_smooth(obj):
    if obj.type != 'MESH':
        return
    for poly in obj.data.polygons:
        poly.use_smooth = True


def add_box_uv(obj, scale=1.0):
    """Tri-planar / box-projection UVs in bmesh so PBR textures map cleanly without stretching."""
    if obj.type != 'MESH':
        return
    me = obj.data
    bm = bmesh.new()
    bm.from_mesh(me)
    uv_layer = bm.loops.layers.uv.verify()
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u, v = co.x, co.y
            elif ax >= ay and ax >= az:
                u, v = co.y, co.z
            else:
                u, v = co.x, co.z
            loop[uv_layer].uv = (u * scale, v * scale)
    bm.to_mesh(me)
    bm.free()


def make_pbr_mat(name, color=(0.8, 0.8, 0.8, 1.0), roughness=0.6, metallic=0.0,
                 tex_folder=None, uv_scale=1.0, emission=None, emission_strength=0.0,
                 coat=0.0, use_vertex_color=False):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat > 0:
        bsdf.inputs["Coat Weight"].default_value = coat
    if emission is not None and emission_strength > 0:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    if use_vertex_color and not tex_folder:
        vc = nt.nodes.new("ShaderNodeVertexColor")
        vc.layer_name = "Col"
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = 'RGBA'
        mix.blend_type = 'MULTIPLY'
        mix.inputs["Factor"].default_value = 1.0
        mix.inputs[6].default_value = color
        nt.links.new(vc.outputs["Color"], mix.inputs[7])
        nt.links.new(mix.outputs[2], bsdf.inputs["Base Color"])

    if tex_folder:
        diff_p = resolve_tex(tex_folder, "diff.jpg")
        nor_p = resolve_tex(tex_folder, "nor.jpg")
        rough_p = resolve_tex(tex_folder, "rough.jpg")

        tex_coord = nt.nodes.new("ShaderNodeTexCoord")
        mapping = nt.nodes.new("ShaderNodeMapping")
        mapping.inputs["Scale"].default_value = (uv_scale, uv_scale, uv_scale)
        nt.links.new(tex_coord.outputs["UV"], mapping.inputs["Vector"])

        if os.path.exists(diff_p):
            img_diff = bpy.data.images.load(diff_p, check_existing=True)
            t_diff = nt.nodes.new("ShaderNodeTexImage")
            t_diff.image = img_diff
            nt.links.new(mapping.outputs["Vector"], t_diff.inputs["Vector"])
            # Optional tint mix if color != white
            if color != (1.0, 1.0, 1.0, 1.0):
                mix = nt.nodes.new("ShaderNodeMix")
                mix.data_type = 'RGBA'
                mix.blend_type = 'MULTIPLY'
                mix.inputs["Factor"].default_value = 1.0
                mix.inputs[7].default_value = color
                nt.links.new(t_diff.outputs["Color"], mix.inputs[6])
                nt.links.new(mix.outputs[2], bsdf.inputs["Base Color"])
            else:
                nt.links.new(t_diff.outputs["Color"], bsdf.inputs["Base Color"])

        if os.path.exists(rough_p):
            img_r = bpy.data.images.load(rough_p, check_existing=True)
            img_r.colorspace_settings.name = 'Non-Color'
            t_r = nt.nodes.new("ShaderNodeTexImage")
            t_r.image = img_r
            nt.links.new(mapping.outputs["Vector"], t_r.inputs["Vector"])
            nt.links.new(t_r.outputs["Color"], bsdf.inputs["Roughness"])

        if os.path.exists(nor_p):
            img_n = bpy.data.images.load(nor_p, check_existing=True)
            img_n.colorspace_settings.name = 'Non-Color'
            t_n = nt.nodes.new("ShaderNodeTexImage")
            t_n.image = img_n
            nt.links.new(mapping.outputs["Vector"], t_n.inputs["Vector"])
            nmap = nt.nodes.new("ShaderNodeNormalMap")
            nmap.inputs["Strength"].default_value = 0.85
            nt.links.new(t_n.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

    return mat


def create_beveled_box(name, size, loc=(0, 0, 0), rot=(0, 0, 0), bevel=0.008, segs=2, mat=None, uv_scale=1.0, parent=None):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segs, affect='EDGES', clamp_overlap=True)
    bm.to_mesh(mesh)
    bm.free()
    obj.location = Vector(loc)
    obj.rotation_euler = Euler(rot, 'XYZ')
    add_box_uv(obj, uv_scale)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    if parent:
        obj.parent = parent
    return obj


def create_cylinder(name, radius_bottom, radius_top, depth, segs=20, loc=(0, 0, 0), rot=(0, 0, 0), mat=None, uv_scale=1.0, parent=None):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=segs,
                          radius1=radius_bottom, radius2=radius_top, depth=depth)
    bm.to_mesh(mesh)
    bm.free()
    obj.location = Vector(loc)
    obj.rotation_euler = Euler(rot, 'XYZ')
    add_box_uv(obj, uv_scale)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    if parent:
        obj.parent = parent
    return obj


def create_capsule(name, radius, length, segs=18, rings=6, loc=(0, 0, 0), rot=(0, 0, 0),
                   scale=(1, 1, 1), mat=None, parent=None):
    """Smooth subdivided organic limb/finger capsule centered at origin along Z."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    half = max(0.001, length * 0.5)
    # Build UV sphere then stretch top/bottom hemispheres apart
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings * 2, radius=radius)
    for v in bm.verts:
        if v.co.z > 0:
            v.co.z += half
        elif v.co.z < 0:
            v.co.z -= half
        v.co.x *= scale[0]
        v.co.y *= scale[1]
        v.co.z *= scale[2]
    bm.to_mesh(mesh)
    bm.free()
    obj.location = Vector(loc)
    obj.rotation_euler = Euler(rot, 'XYZ')
    add_box_uv(obj, 4.0)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    if parent:
        obj.parent = parent
    return obj


def export_glb(filename, apply_modifiers=True, export_morph=False, export_attributes=False):
    path = os.path.join(OUT_DIR, filename)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format='GLB',
        export_yup=True,
        export_apply=apply_modifiers,
        export_morph=export_morph,
        export_morph_normal=export_morph,
        export_morph_tangent=False,
        export_texcoords=True,
        export_normals=True,
        export_attributes=export_attributes,
        export_materials='EXPORT',
        export_image_format='WEBP',
        export_image_quality=82,
    )
    size_kb = os.path.getsize(path) / 1024
    print(f"  [GLB] {filename} ({size_kb:.0f} KB)")
    return path


# ==============================================================================
# 1. CANADIAN LAKESIDE TIMBER COTTAGE (cottage.glb)
#    Z-up in Blender -> Y-up in Three.js! Front porch faces +X toward the beach/lake!
# ==============================================================================
def build_cottage():
    clear_scene()
    timber = make_pbr_mat("TimberWalls", (0.82, 0.68, 0.54, 1), roughness=0.84, tex_folder="wood_planks", uv_scale=0.55)
    trim_wood = make_pbr_mat("TrimWood", (0.32, 0.22, 0.14, 1), roughness=0.78, tex_folder="wood_planks", uv_scale=0.9)
    porch_deck = make_pbr_mat("PorchDeck", (0.68, 0.56, 0.44, 1), roughness=0.82, tex_folder="wood_planks", uv_scale=0.7)
    shingles = make_pbr_mat("RoofShingles", (0.65, 0.68, 0.72, 1), roughness=0.85, tex_folder="shingles", uv_scale=0.6)
    stone = make_pbr_mat("ChimneyStone", (0.85, 0.84, 0.82, 1), roughness=0.9, tex_folder="rock", uv_scale=0.8)
    window_trim = make_pbr_mat("WindowTrim", (0.92, 0.90, 0.85, 1), roughness=0.5)
    window_glow = make_pbr_mat("WindowGlow", (1.0, 0.84, 0.48, 1), roughness=0.15,
                               emission=(1.0, 0.68, 0.25, 1), emission_strength=2.8)
    door_mat = make_pbr_mat("CabinDoor", (0.38, 0.16, 0.10, 1), roughness=0.65, tex_folder="wood_planks", uv_scale=1.2)
    brass = make_pbr_mat("Brass", (0.85, 0.68, 0.28, 1), roughness=0.25, metallic=0.9)

    # Stone foundation plinth (y=0..0.45 in Three.js)
    create_beveled_box("Foundation", (5.8, 6.2, 0.48), (0.55, 0, 0.24), bevel=0.03, mat=stone, uv_scale=0.45)

    # Main timber cabin walls (horizontal interlocking log/clapboard courses!)
    courses = 10
    wall_h = 2.75
    course_h = wall_h / courses
    for c in range(courses):
        z = 0.48 + (c + 0.5) * course_h
        # Slight alternating log-end overhang for real timber-cabin relief!
        over = 0.12 if c % 2 == 0 else 0.06
        create_beveled_box(f"LogCourse_{c}", (4.2 + over, 5.8 + over, course_h * 0.96), (-0.2, 0, z),
                           bevel=0.035, segs=2, mat=timber, uv_scale=0.4)

    # Gable triangular end walls (front/back in Y)
    for side_y in (-2.86, 2.86):
        mesh = bpy.data.meshes.new(f"Gable_{side_y}")
        obj = bpy.data.objects.new(f"Gable_{side_y}", mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        v1 = bm.verts.new((-2.3, -0.1, 3.2))
        v2 = bm.verts.new((1.9, -0.1, 3.2))
        v3 = bm.verts.new((-0.2, -0.1, 5.15))
        v4 = bm.verts.new((-2.3, 0.1, 3.2))
        v5 = bm.verts.new((1.9, 0.1, 3.2))
        v6 = bm.verts.new((-0.2, 0.1, 5.15))
        bm.faces.new((v1, v2, v3))
        bm.faces.new((v6, v5, v4))
        bm.faces.new((v1, v4, v5, v2))
        bm.faces.new((v2, v5, v6, v3))
        bm.faces.new((v3, v6, v4, v1))
        bm.to_mesh(mesh)
        bm.free()
        obj.location = Vector((0, side_y, 0))
        add_box_uv(obj, 0.45)
        obj.data.materials.append(timber)

    # Overhanging shingled pitched roof (two steep slabs + ridge cap + porch roof extension!)
    roof_pitch = 0.72  # ~41 degrees
    # Rear slope (-X)
    create_beveled_box("RoofRear", (3.25, 6.75, 0.16), (-1.45, 0, 4.18), (0, -roof_pitch, 0),
                       bevel=0.02, mat=shingles, uv_scale=0.55)
    # Front slope (+X) extending smoothly over the front covered porch!
    create_beveled_box("RoofFront", (4.55, 6.75, 0.16), (1.35, 0, 3.88), (0, 0.56, 0),
                       bevel=0.02, mat=shingles, uv_scale=0.55)
    # Ridge cap beam
    create_beveled_box("RidgeCap", (0.28, 6.82, 0.18), (-0.2, 0, 5.26), bevel=0.03, mat=trim_wood, uv_scale=0.5)

    # Covered front porch deck (individual planks!), posts, railings & steps facing +X!
    for i in range(11):
        px = 1.98 + i * 0.165
        create_beveled_box(f"PorchPlank_{i}", (0.15, 6.1, 0.055), (px, 0, 0.51), bevel=0.008, mat=porch_deck, uv_scale=0.6)

    # 4 Porch timber posts
    for py in (-2.85, -0.95, 0.95, 2.85):
        create_beveled_box(f"PorchPost_{py}", (0.14, 0.14, 2.35), (3.55, py, 1.68), bevel=0.015, mat=trim_wood)

    # Porch header beam + side/front railings (leaving center entry open for stairs!)
    create_beveled_box("PorchHeader", (0.18, 6.0, 0.2), (3.55, 0, 2.88), bevel=0.015, mat=trim_wood)
    for ry in (-1.9, 1.9):
        create_beveled_box(f"FrontRailTop_{ry}", (0.09, 1.88, 0.07), (3.55, ry, 1.38), bevel=0.01, mat=trim_wood)
        create_beveled_box(f"FrontRailBot_{ry}", (0.07, 1.88, 0.06), (3.55, ry, 0.72), bevel=0.01, mat=trim_wood)
        for b in range(6):
            by = ry - 0.75 + b * 0.3
            create_beveled_box(f"Baluster_{ry}_{b}", (0.045, 0.045, 0.64), (3.55, by, 1.05), bevel=0.005, mat=trim_wood)

    # Front porch steps leading down onto the beach sand
    for st in range(3):
        create_beveled_box(f"Step_{st}", (0.34, 1.8, 0.14), (3.82 + st * 0.32, 0, 0.38 - st * 0.14),
                           bevel=0.01, mat=porch_deck)

    # River-stone fireplace chimney rising through the roof!
    create_beveled_box("ChimneyBase", (0.95, 1.15, 3.8), (-0.4, -2.95, 1.9), bevel=0.05, mat=stone, uv_scale=0.55)
    create_beveled_box("ChimneyTop", (0.76, 0.92, 2.5), (-0.4, -2.95, 4.75), bevel=0.04, mat=stone, uv_scale=0.55)
    create_beveled_box("ChimneyCap", (0.92, 1.08, 0.1), (-0.4, -2.95, 6.02), bevel=0.02, mat=stone)

    # Recessed glowing multi-pane windows on front (+X) and side (+Y) walls!
    def add_window(wx, wy, wz, rot_z=0.0, w=1.15, h=1.08):
        piv = bpy.data.objects.new(f"Win_{wx}_{wy}", None)
        bpy.context.collection.objects.link(piv)
        piv.location = Vector((wx, wy, wz))
        piv.rotation_euler = Euler((0, 0, rot_z), 'XYZ')
        # Glowing interior glass pane
        create_beveled_box("Glass", (0.05, w - 0.12, h - 0.12), (0, 0, 0), bevel=0.002, mat=window_glow, parent=piv)
        # Outer white trim frame
        create_beveled_box("FrameT", (0.14, w + 0.08, 0.09), (0.02, 0, h / 2), bevel=0.01, mat=window_trim, parent=piv)
        create_beveled_box("FrameB", (0.18, w + 0.14, 0.09), (0.04, 0, -h / 2), bevel=0.01, mat=window_trim, parent=piv)
        create_beveled_box("FrameL", (0.14, 0.09, h), (0.02, -w / 2, 0), bevel=0.01, mat=window_trim, parent=piv)
        create_beveled_box("FrameR", (0.14, 0.09, h), (0.02, w / 2, 0), bevel=0.01, mat=window_trim, parent=piv)
        # Mullion crossbars
        create_beveled_box("MulV", (0.09, 0.045, h - 0.08), (0.03, 0, 0), bevel=0.005, mat=window_trim, parent=piv)
        create_beveled_box("MulH", (0.09, w - 0.08, 0.045), (0.03, 0, 0), bevel=0.005, mat=window_trim, parent=piv)

    add_window(1.94, -1.75, 1.85, 0.0, 1.18, 1.12)
    add_window(1.94, 1.75, 1.85, 0.0, 1.18, 1.12)
    add_window(-0.2, 2.94, 1.85, math.pi / 2, 1.25, 1.12)
    add_window(-0.2, 2.94, 3.88, math.pi / 2, 0.85, 0.85)  # loft gable window!

    # Front cabin door + warm porch sconce lantern!
    create_beveled_box("DoorFrame", (0.14, 1.12, 2.22), (1.94, 0, 1.62), bevel=0.01, mat=window_trim)
    create_beveled_box("DoorLeaf", (0.1, 0.96, 2.08), (1.96, 0, 1.59), bevel=0.012, mat=door_mat)
    create_beveled_box("DoorGlass", (0.06, 0.54, 0.62), (1.99, 0, 2.05), bevel=0.004, mat=window_glow)
    create_cylinder("DoorKnob", 0.035, 0.035, 0.08, 12, (2.04, 0.36, 1.48), (0, math.pi / 2, 0), mat=brass)

    # Warm porch sconce glow next to door
    create_beveled_box("PorchLight", (0.14, 0.14, 0.24), (2.06, 0.78, 2.28), bevel=0.02, mat=window_glow)

    export_glb("cottage.glb")


# ==============================================================================
# 2. CURVED-SLAT MUSKOKA / ADIRONDACK CHAIR (muskoka_chair.glb)
# ==============================================================================
def build_muskoka_chair():
    clear_scene()
    wood = make_pbr_mat("ChairWood", (0.85, 0.82, 0.78, 1), roughness=0.72, tex_folder="wood_planks", uv_scale=1.6)

    # Two sloped main rear-to-front leg runners (grounded cleanly at z=0!)
    for sx in (-0.31, 0.31):
        # Rear angled runner touching ground at back (-0.42, 0) rising to front seat (+0.34, 0.36)
        create_beveled_box(f"Runner_{sx}", (0.045, 0.92, 0.085), (sx, -0.02, 0.22), (-0.36, 0, 0), bevel=0.008, mat=wood)
        # Vertical front leg from ground (z=0) to armrest (z=0.56)
        create_beveled_box(f"FrontLeg_{sx}", (0.055, 0.085, 0.56), (sx, 0.34, 0.28), bevel=0.008, mat=wood)
        # Wide paddle armrest!
        create_beveled_box(f"Armrest_{sx}", (0.145, 0.78, 0.028), (sx * 1.12, 0.02, 0.57), bevel=0.009, mat=wood)
        # Armrest front gusset brace
        create_beveled_box(f"Brace_{sx}", (0.035, 0.12, 0.14), (sx, 0.28, 0.49), bevel=0.006, mat=wood)

    # Curved ergonomic seat slats (6 beveled cedar slats)
    for i in range(6):
        t = i / 5.0
        sy = -0.26 + t * 0.62
        sz = 0.21 + t * 0.19 + math.sin(t * math.pi) * 0.022
        pitch = -0.34 + t * 0.22
        create_beveled_box(f"SeatSlat_{i}", (0.58, 0.085, 0.022), (0, sy, sz), (pitch, 0, 0), bevel=0.006, mat=wood)

    # Cross support bars behind backrest
    create_beveled_box("BackBarLow", (0.58, 0.04, 0.065), (0, -0.31, 0.34), (-0.42, 0, 0), bevel=0.006, mat=wood)
    create_beveled_box("BackBarHigh", (0.64, 0.04, 0.065), (0, -0.52, 0.72), (-0.42, 0, 0), bevel=0.006, mat=wood)

    # 7 Fanned Adirondack backrest slats with classic arched crown!
    for i in range(7):
        u = (i - 3) / 3.0  # -1 .. +1
        fan_angle = u * 0.13
        crown_h = 0.86 - abs(u) * 0.13
        bx = u * 0.255
        by = -0.44 + abs(u) * 0.035
        bz = 0.56 + (crown_h - 0.75) * 0.45
        create_beveled_box(f"BackSlat_{i}", (0.072, 0.022, crown_h), (bx, by, bz),
                           (-0.42, fan_angle, -u * 0.08), bevel=0.007, mat=wood)

    export_glb("muskoka_chair.glb")


# ==============================================================================
# 3. DETAILED CHARCOAL KETTLE BBQ GRILL (kettle_bbq.glb)
# ==============================================================================
def build_kettle_bbq():
    clear_scene()
    enamel = make_pbr_mat("EnamelBlack", (0.05, 0.055, 0.065, 1), roughness=0.18, metallic=0.25, coat=0.85)
    chrome = make_pbr_mat("ChromeSteel", (0.86, 0.88, 0.90, 1), roughness=0.18, metallic=0.95)
    rubber = make_pbr_mat("WheelRubber", (0.08, 0.08, 0.09, 1), roughness=0.85)
    hub_white = make_pbr_mat("WheelHub", (0.92, 0.92, 0.92, 1), roughness=0.35)
    handle_wood = make_pbr_mat("HandleWood", (0.62, 0.42, 0.24, 1), roughness=0.65)

    # Lower hemispherical kettle bowl + upper domed lid (smooth high-res UV spheres!)
    def make_dome(name, radius, top_half, z_pos):
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_uvsphere(bm, u_segments=32, v_segments=16, radius=radius)
        to_del = [v for v in bm.verts if (v.co.z < -0.01 if top_half else v.co.z > 0.01)]
        bmesh.ops.delete(bm, geom=to_del, context='VERTS')
        for v in bm.verts:
            if top_half:
                v.co.z *= 0.82
            else:
                v.co.z *= 0.88
        bm.to_mesh(mesh)
        bm.free()
        obj.location = Vector((0, 0, z_pos))
        set_smooth(obj)
        obj.data.materials.append(enamel)
        return obj

    make_dome("Bowl", 0.30, False, 0.78)
    make_dome("Lid", 0.305, True, 0.795)

    # Chrome rim seam ring
    bpy.ops.mesh.primitive_torus_add(major_radius=0.304, minor_radius=0.01, major_segments=36, minor_segments=10,
                                     location=(0, 0, 0.79))
    rim = bpy.context.active_object
    set_smooth(rim)
    rim.data.materials.append(chrome)

    # Top lid damper vent + handle
    create_cylinder("VentDisc", 0.065, 0.065, 0.012, 18, (0.09, 0.06, 1.035), (0.2, 0.28, 0), mat=chrome)
    create_beveled_box("LidHandle", (0.18, 0.032, 0.026), (0, 0, 1.095), bevel=0.008, mat=handle_wood)
    for hx in (-0.075, 0.075):
        create_cylinder(f"HandlePost_{hx}", 0.008, 0.008, 0.06, 8, (hx, 0, 1.06), mat=chrome)

    # Side bowl handle
    create_beveled_box("SideHandle", (0.032, 0.16, 0.024), (-0.34, 0, 0.76), bevel=0.008, mat=handle_wood)

    # 3 Tripod aluminum legs + ash catcher pan + 2 spoked wheels!
    leg_angles = [0, 2.25, -2.25]
    for i, ang in enumerate(leg_angles):
        lx = math.cos(ang) * 0.21
        ly = math.sin(ang) * 0.21
        is_front = i == 0
        z_bot = 0.02 if is_front else 0.085
        leg_len = 0.62 - z_bot
        create_cylinder(f"Leg_{i}", 0.013, 0.013, leg_len, 10,
                        (lx, ly, z_bot + leg_len * 0.5),
                        (-math.sin(ang) * 0.18, math.cos(ang) * 0.18, 0), mat=chrome)
        if not is_front:
            # Wheel!
            wy = ly * 1.25
            wx = lx * 1.18
            create_cylinder(f"Tire_{i}", 0.085, 0.085, 0.032, 22, (wx, wy, 0.085), (math.pi / 2, 0, 0), mat=rubber)
            create_cylinder(f"Hub_{i}", 0.055, 0.055, 0.036, 18, (wx, wy, 0.085), (math.pi / 2, 0, 0), mat=hub_white)

    # Bottom ash catcher disc
    create_cylinder("AshPan", 0.19, 0.21, 0.018, 22, (0, 0, 0.26), mat=chrome)

    export_glb("kettle_bbq.glb")


# ==============================================================================
# 4. CLASSIC RED COTTAGE CANOE WITH CEDAR GUNWALES, RIBS & PADDLE (canoe.glb)
# ==============================================================================
def build_canoe():
    clear_scene()
    hull_red = make_pbr_mat("CanoeRed", (0.58, 0.07, 0.05, 1), roughness=0.22, metallic=0.05, coat=0.75)
    cedar = make_pbr_mat("CanoeCedar", (0.78, 0.55, 0.32, 1), roughness=0.45, tex_folder="wood_planks", uv_scale=1.5)
    cane = make_pbr_mat("SeatCane", (0.76, 0.62, 0.38, 1), roughness=0.82)

    # Lofted hollow double-ended canoe hull along X (-1.9m .. +1.9m)
    mesh = bpy.data.meshes.new("CanoeHull")
    obj = bpy.data.objects.new("CanoeHull", mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()

    stations = 24
    profile_pts = 11  # gunwale left -> keel -> gunwale right
    rings = []
    for i in range(stations + 1):
        u = (i / stations) * 2.0 - 1.0  # -1..+1
        x = u * 1.85
        # Classic canoe beam taper (full midship, sharp pointed bow & stern!)
        beam = math.pow(max(0.0, 1.0 - u * u), 0.72) * 0.44
        # Graceful rocker + upturned bow/stern sheer!
        keel_z = 0.04 * (u * u)
        sheer_z = 0.34 + 0.16 * math.pow(abs(u), 2.4)
        ring = []
        for j in range(profile_pts):
            v = (j / (profile_pts - 1)) * 2.0 - 1.0  # -1 (left) .. 0 (keel) .. +1 (right)
            ang = v * (math.pi * 0.5)
            y = math.sin(ang) * beam
            z = keel_z + (1.0 - math.cos(ang)) * (sheer_z - keel_z)
            ring.append(bm.verts.new((x, y, z)))
        rings.append(ring)

    for i in range(stations):
        for j in range(profile_pts - 1):
            bm.faces.new((rings[i][j], rings[i + 1][j], rings[i + 1][j + 1], rings[i][j + 1]))

    # Solidify hull for real thickness!
    bm.to_mesh(mesh)
    bm.free()
    mod = obj.modifiers.new("Solidify", 'SOLIDIFY')
    mod.thickness = 0.022
    set_smooth(obj)
    obj.data.materials.append(hull_red)

    # Cedar gunwales along left & right rails + 3 wooden thwarts/seats!
    for side in (-1, 1):
        pts = []
        for i in range(stations + 1):
            u = (i / stations) * 2.0 - 1.0
            x = u * 1.85
            beam = math.pow(max(0.0, 1.0 - u * u), 0.72) * 0.44
            sheer_z = 0.34 + 0.16 * math.pow(abs(u), 2.4)
            pts.append(Vector((x, side * beam, sheer_z)))
        curve_data = bpy.data.curves.new(f"Gunwale_{side}", 'CURVE')
        curve_data.dimensions = '3D'
        curve_data.bevel_depth = 0.018
        curve_data.bevel_resolution = 3
        spline = curve_data.splines.new('POLY')
        spline.points.add(len(pts) - 1)
        for idx, p in enumerate(pts):
            spline.points[idx].co = (p.x, p.y, p.z, 1.0)
        g_obj = bpy.data.objects.new(f"Gunwale_{side}", curve_data)
        bpy.context.collection.objects.link(g_obj)
        g_obj.data.materials.append(cedar)

    # Bow & stern seats + center carrying yoke thwart
    create_beveled_box("Yoke", (0.11, 0.84, 0.026), (0, 0, 0.32), bevel=0.008, mat=cedar)
    for sx in (-0.98, 0.98):
        create_beveled_box(f"Seat_{sx}", (0.24, 0.62, 0.025), (sx, 0, 0.29), bevel=0.008, mat=cane)

    # Wooden canoe paddle resting diagonally inside!
    create_cylinder("PaddleShaft", 0.015, 0.015, 1.35, 10, (0.1, 0.05, 0.36), (0.18, math.pi / 2 - 0.12, 0.22), mat=cedar)
    create_beveled_box("PaddleBlade", (0.48, 0.14, 0.014), (0.78, 0.18, 0.34), (0.2, 0.1, 0.22), bevel=0.006, mat=cedar)

    export_glb("canoe.glb")


# ==============================================================================
# 5. SCULPTED ORGANIC GRANITE FIREPIT & SPLIT FIREWOOD LOGS (firepit.glb)
# ==============================================================================
def build_firepit():
    clear_scene()
    rock_mat = make_pbr_mat("GraniteRock", (0.85, 0.83, 0.80, 1), roughness=0.88, tex_folder="rock", uv_scale=1.4)
    bark_mat = make_pbr_mat("FirewoodBark", (0.42, 0.30, 0.22, 1), roughness=0.92, tex_folder="bark", uv_scale=1.8)
    charred_mat = make_pbr_mat("CharredEmber", (0.08, 0.04, 0.03, 1), roughness=0.94,
                               emission=(1.0, 0.22, 0.02, 1), emission_strength=3.6)

    rng = random.Random(4242)

    # 15 Organic displaced granite river boulders forming a natural stone fire ring!
    count = 15
    for i in range(count):
        ang = (i / count) * math.tau + rng.uniform(-0.07, 0.07)
        rad = 0.72 + rng.uniform(-0.05, 0.07)
        rx = math.cos(ang) * rad
        ry = math.sin(ang) * rad

        mesh = bpy.data.meshes.new(f"Boulder_{i}")
        obj = bpy.data.objects.new(f"Boulder_{i}", mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_icosphere(bm, subdivisions=3, radius=rng.uniform(0.16, 0.23))
        seed_off = Vector((i * 3.1, i * 1.7, i * 2.3))
        sx = rng.uniform(1.05, 1.38)
        sy = rng.uniform(0.85, 1.15)
        sz = rng.uniform(0.58, 0.82)
        for v in bm.verts:
            p = v.co * 2.8 + seed_off
            disp = 1.0 + noise.noise(p) * 0.28 + noise.noise(p * 2.3) * 0.11
            v.co.x *= sx * disp
            v.co.y *= sy * disp
            v.co.z *= sz * disp
            if v.co.z < -0.06:
                v.co.z = -0.06 + (v.co.z + 0.06) * 0.25  # naturally embedded flat bottom
        bm.to_mesh(mesh)
        bm.free()
        obj.location = Vector((rx, ry, 0.08))
        obj.rotation_euler = Euler((rng.uniform(-0.15, 0.15), rng.uniform(-0.15, 0.15), ang), 'XYZ')
        add_box_uv(obj, 1.6)
        set_smooth(obj)
        obj.data.materials.append(rock_mat)

    # Mounded glowing charcoal & ash ember bed (organic displaced dome!)
    ember_mesh = bpy.data.meshes.new("EmberBed")
    ember_obj = bpy.data.objects.new("EmberBed", ember_mesh)
    bpy.context.collection.objects.link(ember_obj)
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=3, radius=0.58)
    for v in bm.verts:
        if v.co.z < 0:
            v.co.z = 0
        else:
            n = noise.noise(v.co * 4.5) * 0.055
            v.co.z = v.co.z * 0.24 + max(0.0, n)
    bm.to_mesh(ember_mesh)
    bm.free()
    ember_obj.location = Vector((0, 0, 0.01))
    set_smooth(ember_obj)
    ember_obj.data.materials.append(charred_mat)

    # 8 Organic gnarled split firewood logs in a roaring campfire teepee!
    for i in range(8):
        ang = (i / 8.0) * math.tau + rng.uniform(-0.12, 0.12)
        log_len = rng.uniform(0.78, 1.02)
        log_r = rng.uniform(0.048, 0.068)
        mesh = bpy.data.meshes.new(f"Log_{i}")
        obj = bpy.data.objects.new(f"Log_{i}", mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_cone(bm, cap_ends=True, segments=12, radius1=log_r * 1.15, radius2=log_r * 0.85, depth=log_len)
        bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=3, use_grid_fill=True)
        for v in bm.verts:
            bend = math.sin((v.co.z / log_len) * math.pi) * 0.025
            n = noise.noise(v.co * 6.0 + Vector((i * 5.0, 0, 0))) * 0.012
            v.co.x += bend + n
            v.co.y += n
        bm.to_mesh(mesh)
        bm.free()
        dist = rng.uniform(0.20, 0.30)
        obj.location = Vector((math.cos(ang) * dist, math.sin(ang) * dist, 0.26))
        tilt = rng.uniform(0.46, 0.64)
        obj.rotation_euler = Euler((math.sin(ang) * tilt, -math.cos(ang) * tilt, ang), 'XYZ')
        add_box_uv(obj, 2.2)
        set_smooth(obj)
        obj.data.materials.append(bark_mat)

    export_glb("firepit.glb")


# ==============================================================================
# 6. PICNIC TABLE & DETAILED HARD-SHELL COOLER (picnic_table.glb, cooler.glb)
# ==============================================================================
def build_picnic_table():
    clear_scene()
    wood = make_pbr_mat("PicnicCedar", (0.92, 0.86, 0.80, 1), roughness=0.82, tex_folder="wood_planks", uv_scale=0.9)
    bolt = make_pbr_mat("BoltSteel", (0.55, 0.58, 0.62, 1), roughness=0.35, metallic=0.85)

    # 5 Beveled top planks
    for i in range(5):
        px = (i - 2) * 0.185
        create_beveled_box(f"TopPlank_{i}", (0.17, 1.95, 0.042), (px, 0, 0.74), bevel=0.007, mat=wood)
    # 2 Bench planks on each side
    for side in (-1, 1):
        for b in (0, 1):
            bx = side * (0.72 + b * 0.17)
            create_beveled_box(f"Bench_{side}_{b}", (0.155, 1.95, 0.042), (bx, 0, 0.44), bevel=0.007, mat=wood)
    # A-frame legs + horizontal cross-supports
    for ly in (-0.68, 0.68):
        create_beveled_box(f"BenchSupport_{ly}", (1.76, 0.055, 0.09), (0, ly, 0.38), bevel=0.007, mat=wood)
        create_beveled_box(f"TopCleat_{ly}", (0.86, 0.055, 0.08), (0, ly, 0.68), bevel=0.007, mat=wood)
        for s in (-1, 1):
            create_beveled_box(f"Leg_{ly}_{s}", (0.09, 0.05, 0.82), (s * 0.44, ly, 0.36), (0, s * 0.38, 0), bevel=0.008, mat=wood)
            create_cylinder(f"Bolt_{ly}_{s}", 0.012, 0.012, 0.075, 8, (s * 0.54, ly, 0.38), (math.pi / 2, 0, 0), mat=bolt)

    export_glb("picnic_table.glb")


def build_cooler():
    clear_scene()
    red_plastic = make_pbr_mat("CoolerRed", (0.72, 0.08, 0.06, 1), roughness=0.32, coat=0.45)
    white_plastic = make_pbr_mat("CoolerWhite", (0.94, 0.95, 0.96, 1), roughness=0.28, coat=0.35)
    latch_mat = make_pbr_mat("CoolerLatch", (0.16, 0.17, 0.19, 1), roughness=0.5)

    create_beveled_box("CoolerBody", (0.68, 0.40, 0.38), (0, 0, 0.19), bevel=0.025, segs=3, mat=red_plastic)
    create_beveled_box("CoolerLid", (0.71, 0.43, 0.075), (0, 0, 0.41), bevel=0.018, segs=3, mat=white_plastic)
    # Recessed cup holder rims on top of lid
    for cx in (-0.21, 0.21):
        create_cylinder(f"CupHolder_{cx}", 0.045, 0.048, 0.01, 16, (cx, 0, 0.448), mat=white_plastic)
    # Side carry handles + front rubber latch
    for sx in (-0.36, 0.36):
        create_beveled_box(f"Handle_{sx}", (0.028, 0.16, 0.032), (sx, 0, 0.30), bevel=0.008, mat=white_plastic)
    create_beveled_box("Latch", (0.06, 0.028, 0.075), (0, -0.212, 0.37), bevel=0.006, mat=latch_mat)

    export_glb("cooler.glb")


# ==============================================================================
# 7. SCULPTED ANATOMICAL FIRST-PERSON HANDS & FOREARMS (fpv_hands.glb)
#    Cinema close-up single-mesh quad-topology Subsurf forearm -> wrist -> palm
#    -> knuckle-contoured fingers + opposable thumb (ZERO wrist/knuckle gaps!),
#    true dorsal curved fingernails, warm linear-RGB sunlit skin, and woven
#    rolled-up fabric shirt sleeves!
# ==============================================================================
def build_fpv_hands():
    clear_scene()

    def make_sleeve_fabric_mat(name, color):
        """Crisp woven cotton shirt sleeve material using Poly Haven carpet normal/roughness maps."""
        mat = bpy.data.materials.new(name=name)
        mat.use_nodes = True
        nt = mat.node_tree
        bsdf = nt.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = color
        bsdf.inputs["Roughness"].default_value = 0.84
        bsdf.inputs["Metallic"].default_value = 0.0

        nor_p = resolve_tex("carpet", "nor.jpg")
        rough_p = resolve_tex("carpet", "rough.jpg")

        tex_coord = nt.nodes.new("ShaderNodeTexCoord")
        mapping = nt.nodes.new("ShaderNodeMapping")
        mapping.inputs["Scale"].default_value = (1.0, 1.0, 1.0)
        nt.links.new(tex_coord.outputs["UV"], mapping.inputs["Vector"])

        if os.path.exists(rough_p):
            img_r = bpy.data.images.load(rough_p, check_existing=True)
            img_r.colorspace_settings.name = 'Non-Color'
            t_r = nt.nodes.new("ShaderNodeTexImage")
            t_r.image = img_r
            nt.links.new(mapping.outputs["Vector"], t_r.inputs["Vector"])
            nt.links.new(t_r.outputs["Color"], bsdf.inputs["Roughness"])

        if os.path.exists(nor_p):
            img_n = bpy.data.images.load(nor_p, check_existing=True)
            img_n.colorspace_settings.name = 'Non-Color'
            t_n = nt.nodes.new("ShaderNodeTexImage")
            t_n.image = img_n
            nt.links.new(mapping.outputs["Vector"], t_n.inputs["Vector"])
            nmap = nt.nodes.new("ShaderNodeNormalMap")
            nmap.inputs["Strength"].default_value = 0.36
            nt.links.new(t_n.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

        return mat

    # Linear RGB warm sunlit outdoor skin (with vertex-color crease AO!) + subtle keratin fingernail + woven fabric sleeve
    skin = make_pbr_mat("HandSkin", (0.515, 0.272, 0.162, 1), roughness=0.52, use_vertex_color=True)
    nail_mat = make_pbr_mat("FingernailMat", (0.64, 0.40, 0.32, 1), roughness=0.22, coat=0.65)
    sleeve_mat = make_sleeve_fabric_mat("SleeveMat", (0.05, 0.20, 0.52, 1))
    sleeve_inner = make_pbr_mat("SleeveInner", (0.02, 0.04, 0.08, 1), roughness=0.95)

    def _clamp(v, lo, hi):
        return lo if v < lo else (hi if v > hi else v)

    def _smoothstep(e0, e1, x):
        if abs(e1 - e0) < 1e-8:
            return 1.0 if x >= e1 else 0.0
        t = _clamp((x - e0) / (e1 - e0), 0.0, 1.0)
        return t * t * (3.0 - 2.0 * t)

    def _rot_pt(p, pivot, axis, angle):
        if abs(angle) < 1e-7:
            return p.copy()
        ax = axis.normalized()
        v = p - pivot
        ca, sa = math.cos(angle), math.sin(angle)
        return pivot + v * ca + ax.cross(v) * sa + ax * (ax.dot(v) * (1.0 - ca))

    def _rot_vec(v, axis, angle):
        if abs(angle) < 1e-7:
            return v.copy()
        ax = axis.normalized()
        ca, sa = math.cos(angle), math.sin(angle)
        return v * ca + ax.cross(v) * sa + ax * (ax.dot(v) * (1.0 - ca))

    def make_curved_nail(name, pos, tangent, dorsal_n, binormal, width, length, parent):
        """Sculpts a thin anatomically arched fingernail nestled onto the dorsal nail bed."""
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()

        nu, nv = 6, 5
        thick = 0.0011
        top_g, bot_g = [], []
        for iv in range(nv):
            fv = iv / (nv - 1)  # 0 cuticle -> 1 free nail tip
            # Taper softly at cuticle & rounded tip!
            w_scale = math.sin(fv * math.pi) ** 0.38 * 0.94 + 0.06
            t_row, b_row = [], []
            for iu in range(nu):
                fu = (iu / (nu - 1)) * 2.0 - 1.0  # -1..+1 across nail width
                u_off = fu * (width * 0.5) * w_scale
                v_off = (fv - 0.5) * length
                # Transverse C-curve arch + gentle longitudinal dome
                arch = -(fu * fu) * (width * 0.22) - ((fv - 0.45) ** 2) * (length * 0.08)
                p_base = pos + binormal * u_off + tangent * v_off + dorsal_n * arch
                t_row.append(bm.verts.new(p_base + dorsal_n * thick))
                b_row.append(bm.verts.new(p_base - dorsal_n * (thick * 0.3)))
            top_g.append(t_row)
            bot_g.append(b_row)

        for iv in range(nv - 1):
            for iu in range(nu - 1):
                bm.faces.new((top_g[iv][iu], top_g[iv][iu + 1], top_g[iv + 1][iu + 1], top_g[iv + 1][iu]))
                bm.faces.new((bot_g[iv][iu], bot_g[iv + 1][iu], bot_g[iv + 1][iu + 1], bot_g[iv][iu + 1]))
        for iu in range(nu - 1):
            bm.faces.new((top_g[-1][iu], top_g[-1][iu + 1], bot_g[-1][iu + 1], bot_g[-1][iu]))
            bm.faces.new((bot_g[0][iu], bot_g[0][iu + 1], top_g[0][iu + 1], top_g[0][iu]))
        for iv in range(nv - 1):
            bm.faces.new((bot_g[iv][0], top_g[iv][0], top_g[iv + 1][0], bot_g[iv + 1][0]))
            bm.faces.new((top_g[iv][-1], bot_g[iv][-1], bot_g[iv + 1][-1], top_g[iv + 1][-1]))

        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(mesh)
        bm.free()
        set_smooth(obj)
        obj.data.materials.append(nail_mat)
        obj.parent = parent
        return obj

    def build_continuous_hand_arm(prefix, is_left, hand_loc, hand_rot,
                                  finger_specs, thumb_spec,
                                  palm_cup=0.005, wrist_yaw=0.0, wrist_pitch=-0.06,
                                  sleeve_shift=0.0, parent=None):
        """
        Builds ONE single watertight Catmull-Clark quad-topology anatomical mesh:
        Upper Forearm -> Mid Forearm -> Sculpted Wrist -> Metacarpal Palm + Knuckles
        -> 4 Extruded Knuckle-Contoured Fingers + Seamless Extruded Opposable Thumb!
        Canonical Right Hand coordinates before optional X-mirror & root transform:
          -X = radial (thumb) side, +X = ulnar (pinky) side
          +Y = distal (toward fingertips), -Y = proximal (toward wrist/forearm)
          +Z = dorsal (back of hand, knuckles, nails), -Z = palmar (palm hollow, pads)
        """
        hand_piv = bpy.data.objects.new(f"{prefix}_PosePivot", None)
        bpy.context.collection.objects.link(hand_piv)
        hand_piv.location = Vector(hand_loc)
        hand_piv.rotation_euler = Euler(hand_rot, 'XYZ')
        hand_piv.parent = parent

        mx = -1.0 if is_left else 1.0

        def pt(x, y, z):
            return Vector((x * mx, y, z))

        mesh = bpy.data.meshes.new(f"{prefix}_HandArm")
        obj = bpy.data.objects.new(f"{prefix}_HandArm", mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()

        # 8 dorsal + 8 palmar = 16-vert closed ring topology!
        # Finger slot X edges along knuckle line (from radial -X to ulnar +X):
        # [0..1] Index, [1..2] Web1, [2..3] Middle, [3..4] Web2, [4..5] Ring, [5..6] Web3, [6..7] Pinky
        knuckle_x = [-0.043, -0.023, -0.0195, -0.0005, 0.003, 0.021, 0.0245, 0.041]
        knuckle_y_off = [0.002, 0.003, 0.006, 0.006, 0.000, -0.002, -0.008, -0.011]
        # Transverse dorsal arch + subtle MCP knuckle prominences (peaks at finger centers, dips at webs)
        knuckle_z_top = [0.0125, 0.0145, 0.0155, 0.0160, 0.0142, 0.0130, 0.0112, 0.0090]
        knuckle_z_bot = [-0.0115, -0.0125, -0.0128, -0.0128, -0.0124, -0.0118, -0.0108, -0.0092]

        # Normalized angular positions for the 16 vertices around an ellipse (forearm / wrist stations)
        # 0..7 traverse dorsal from -X (pi - d) to +X (d); 8..15 traverse palmar from +X (-d) to -X (-pi + d)
        ring_angles = []
        for k in range(8):
            frac = k / 7.0
            ring_angles.append(math.pi * 0.91 * (1.0 - frac) + math.pi * 0.09 * frac)
        for k in range(8):
            frac = k / 7.0
            ring_angles.append(-math.pi * 0.09 * (1.0 - frac) - math.pi * 0.91 * frac)

        # Stations from upper forearm (inside rolled sleeve) -> wrist -> palm -> MCP knuckle bridge!
        # (y, rx, rz, palm_blend, cx_shift, cz_shift, knuckle_bump)
        stations = [
            (-0.350, 0.045, 0.042, 0.00, 0.000, 0.000, 0.0),  # 0: inside upper sleeve
            (-0.220, 0.041, 0.037, 0.00, 0.000, 0.000, 0.0),  # 1: rolled-up sleeve cuff zone (mid-forearm!)
            (-0.160, 0.036, 0.031, 0.00, 0.000, 0.000, 0.0),  # 2: lower forearm taper
            (-0.115, 0.031, 0.025, 0.06, 0.000, 0.000, 0.0),  # 3: distal forearm approaching wrist
            (-0.080, 0.029, 0.021, 0.24, 0.000, 0.000, 0.0),  # 4: anatomical wrist (ulnar/radial contour!)
            (-0.055, 0.033, 0.021, 0.46, -0.001, 0.000, 0.0), # 5: carpal heel of palm
            (-0.033, 0.039, 0.019, 0.68, -0.002, 0.000, 0.0), # 6: proximal palm (thumb CMC start!)
            (-0.002, 0.042, 0.017, 0.86, -0.001, 0.000, 0.0), # 7: mid palm (thumb CMC end!)
            (0.024,  0.043, 0.0155, 0.96, 0.000, 0.000, 0.28),# 8: distal metacarpals
            (0.044,  0.043, 0.0145, 1.00, 0.000, 0.000, 1.00),# 9: MCP knuckle bridge!
        ]

        # Smooth wrist-to-forearm bend helper (applies cleanly for y < -0.068 so wrist has ZERO kink!)
        def bend_forearm(v):
            if v.y < -0.068:
                d = -0.068 - v.y
                # Smooth C1 ramp over first 4 cm of wrist, then linear forearm direction
                bend_amt = d * (d / (d + 0.028))
                v = Vector((
                    v.x + bend_amt * math.sin(wrist_yaw),
                    v.y,
                    v.z + bend_amt * math.sin(wrist_pitch),
                ))
            return v

        bm_rings = []
        forearm_axis_pts = []
        for s_idx, (sy, rx, rz, p_blend, cxs, czs, kb) in enumerate(stations):
            ring_verts = []
            for k in range(16):
                # Elliptical limb coordinate
                ang = ring_angles[k]
                ex = math.cos(ang) * rx + cxs
                ez = math.sin(ang) * rz + czs
                ey = sy

                # Anatomical palm target coordinate
                if k < 8:
                    px = knuckle_x[k] * (0.90 + 0.10 * p_blend)
                    py = sy + knuckle_y_off[k] * (p_blend ** 1.4)
                    # Dorsal surface: slight arch + subtle tendon/knuckle bumps!
                    pz = knuckle_z_top[k] * (0.96 + 0.08 * kb)
                    # Subtle metacarpal knuckle prominence on finger columns vs gentle valley on webs
                    if kb > 0.0:
                        is_knuckle = (k in (0, 1, 2, 3, 4, 5, 6, 7))
                        if is_knuckle:
                            pz += 0.0014 * kb
                else:
                    pk = 15 - k  # matching dorsal index 0..7
                    px = knuckle_x[pk] * (0.88 + 0.12 * p_blend)
                    py = sy + knuckle_y_off[pk] * (p_blend ** 1.4)
                    pz = knuckle_z_bot[pk]
                    # Concave palm cup in middle of palm (indices 10..13) + fleshy thenar/hypothenar pads!
                    if 5 <= s_idx <= 8:
                        mid_w = math.sin(((s_idx - 5) / 3.5) * math.pi)
                        if pk in (2, 3, 4, 5):
                            pz += palm_cup * mid_w  # scoop palm center gently toward dorsal +Z!
                        elif pk in (0, 1) and s_idx in (5, 6, 7):
                            pz -= 0.0055 * mid_w    # fleshy thenar thumb muscle mound!
                        elif pk in (6, 7) and s_idx in (5, 6, 7):
                            pz -= 0.0032 * mid_w    # hypothenar pinky-side pad!

                # Blend smoothly from oval forearm/wrist into sculpted palm!
                t = p_blend
                lx = ex * (1.0 - t) + px * t
                ly = ey * (1.0 - t) + py * t
                lz = ez * (1.0 - t) + pz * t
                v_pos = bend_forearm(Vector((lx, ly, lz)))
                ring_verts.append(bm.verts.new(pt(v_pos.x, v_pos.y, v_pos.z)))
            bm_rings.append(ring_verts)
            # Track forearm centerline for snug rolled sleeve placement!
            c_fore = bend_forearm(Vector((cxs, sy, czs)))
            forearm_axis_pts.append(pt(c_fore.x, c_fore.y, c_fore.z))

        # Stitch forearm -> wrist -> palm rings (skipping ONE radial quad between s=6..7 for thumb socket!)
        thumb_s0, thumb_s1 = 6, 7
        for i in range(len(bm_rings) - 1):
            r0, r1 = bm_rings[i], bm_rings[i + 1]
            for k in range(16):
                # Radial side quad connecting 15 -> 0 between s=6 and s=7 is our seamless THUMB socket!
                if i == thumb_s0 and k == 15:
                    continue
                kn = (k + 1) % 16
                if is_left:
                    bm.faces.new((r0[kn], r0[k], r1[k], r1[kn]))
                else:
                    bm.faces.new((r0[k], r0[kn], r1[kn], r1[k]))

        # Cap proximal end deep inside sleeve
        c_prox = sum((v.co for v in bm_rings[0]), Vector()) / 16.0
        v_prox = bm.verts.new(c_prox)
        for k in range(16):
            kn = (k + 1) % 16
            if is_left:
                bm.faces.new((bm_rings[0][k], bm_rings[0][kn], v_prox))
            else:
                bm.faces.new((bm_rings[0][kn], bm_rings[0][k], v_prox))

        # Close 3 interdigital palm webbing quads between adjacent fingers
        last_r = bm_rings[-1]
        for w_top0, w_top1, w_bot1, w_bot0 in ((1, 2, 13, 14), (3, 4, 11, 12), (5, 6, 9, 10)):
            if is_left:
                bm.faces.new((last_r[w_top1], last_r[w_top0], last_r[w_bot0], last_r[w_bot1]))
            else:
                bm.faces.new((last_r[w_top0], last_r[w_top1], last_r[w_bot1], last_r[w_bot0]))

        # Helper to extrude a 4-vert finger/thumb loop along articulated phalanges with knuckle contours!
        # Also records exact topological joint weights (for Subsurf-interpolated morphs) & anatomical landmarks (for AO)!
        nail_placements = []
        v_joint_weights = {}   # BMVert -> dict[group_name, float]
        digit_joints = {}      # digit_name -> list[(pivot_canon, fwd_canon, up_canon, right_canon)]
        nail_beds_canon = []   # list[(pos_canon, fwd_canon, up_canon, width, length)]

        def extrude_digit(digit_name, base_loop, base_dir, base_dorsal, seg_lens, curls,
                          radii_w, radii_t, yaw_rad=0.0, roll_rad=0.0, nail_scale=1.0):
            # Build orthonormal local frame at digit root (in canonical Right space, mirrored via pt())
            fwd = base_dir.normalized()
            up = (base_dorsal - fwd * base_dorsal.dot(fwd)).normalized()
            right = fwd.cross(up).normalized()

            # Apply initial yaw (around up) and opposition roll (around fwd)
            if abs(yaw_rad) > 1e-5:
                cy, sy_ = math.cos(yaw_rad), math.sin(yaw_rad)
                fwd, right = (fwd * cy + right * sy_).normalized(), (-fwd * sy_ + right * cy).normalized()
            if abs(roll_rad) > 1e-5:
                cr, sr = math.cos(roll_rad), math.sin(roll_rad)
                up, right = (up * cr + right * sr).normalized(), (-up * sr + right * cr).normalized()

            # Starting center of the 4-vert base loop in canonical space (un-mirrored!)
            center = sum((Vector((v.co.x * mx, v.co.y, v.co.z)) for v in base_loop), Vector()) * 0.25

            # Build articulated centerline stations across phalanges (with subtle PIP/DIP knuckle contours!)
            cur_pos = center.copy()
            cur_fwd = fwd.copy()
            cur_up = up.copy()
            cur_right = right.copy()

            joints_rec = []
            prev_loop = base_loop
            n_segs = len(seg_lens)
            distal_mid_pos = None
            distal_fwd = None
            distal_up = None
            distal_right = None
            distal_w = radii_w[-1]
            distal_t = radii_t[-1]

            g_j0 = f"j0_{digit_name}"
            g_j1 = f"j1_{digit_name}"

            for si in range(n_segs):
                slen = seg_lens[si]
                curl = curls[si]
                # Rotate frame toward palmar (-up) by curl!
                cc, sc = math.cos(curl), math.sin(curl)
                cur_fwd, cur_up = (cur_fwd * cc - cur_up * sc).normalized(), (cur_fwd * sc + cur_up * cc).normalized()

                # Record anatomical joint pivot & orthonormal frame at start of each phalanx (si=0: MCP/CMC, si=1: PIP, si=2: DIP)
                joints_rec.append((cur_pos.copy(), cur_fwd.copy(), cur_up.copy(), cur_right.copy()))

                rw0 = radii_w[si]
                rt0 = radii_t[si]
                rw1 = radii_w[si + 1]
                rt1 = radii_t[si + 1]

                # Sub-stations along this phalanx: (frac, w_mul, t_mul, dorsal_bump, w_j0, w_j1)
                # Note: BOTH DIP ring (si=1, frac=1.0) AND ALL distal phalanx rings (si=2) get exact (1.0, 1.0)
                # so Subsurf Level 2 guarantees 1.0000 exact rigid weight across the entire nail bed!
                if si == 0:
                    sub_steps = [
                        (0.48, 0.94, 0.94, 0.0,    0.88, 0.00),
                        (1.00, 1.03, 1.02, 0.0014, 1.00, 0.18),
                    ]
                elif si < n_segs - 1:
                    sub_steps = [
                        (0.48, 0.94, 0.94, 0.0,    1.00, 0.92),
                        (1.00, 1.03, 1.02, 0.0014, 1.00, 1.00),
                    ]
                else:
                    sub_steps = [
                        (0.42, 0.97, 0.95, -0.0004, 1.00, 1.00),  # nail bed slightly flatter dorsally
                        (0.82, 0.86, 0.80, -0.0006, 1.00, 1.00),  # fingertip pad crown
                        (1.04, 0.46, 0.40, -0.0003, 1.00, 1.00),  # rounded dome tip cap!
                    ]

                seg_start = cur_pos.copy()
                for frac, w_mul, t_mul, dorsal_bump, w0, w1 in sub_steps:
                    p = seg_start + cur_fwd * (slen * frac)
                    rw = (rw0 * (1.0 - min(1.0, frac)) + rw1 * min(1.0, frac)) * w_mul
                    rt = (rt0 * (1.0 - min(1.0, frac)) + rt1 * min(1.0, frac)) * t_mul

                    c0 = p - cur_right * (rw * 0.95) + cur_up * (rt + dorsal_bump)
                    c1 = p + cur_right * (rw * 0.95) + cur_up * (rt + dorsal_bump)
                    c2 = p + cur_right * (rw * 1.02) - cur_up * (rt * 1.04)
                    c3 = p - cur_right * (rw * 1.02) - cur_up * (rt * 1.04)

                    new_loop = [bm.verts.new(pt(c.x, c.y, c.z)) for c in (c0, c1, c2, c3)]
                    for nv in new_loop:
                        wdict = {}
                        if w0 > 0.0:
                            wdict[g_j0] = w0
                        if w1 > 0.0:
                            wdict[g_j1] = w1
                        v_joint_weights[nv] = wdict
                    for k in range(4):
                        kn = (k + 1) % 4
                        if is_left:
                            bm.faces.new((prev_loop[kn], prev_loop[k], new_loop[k], new_loop[kn]))
                        else:
                            bm.faces.new((prev_loop[k], prev_loop[kn], new_loop[kn], new_loop[k]))
                    prev_loop = new_loop

                if si == n_segs - 1:
                    distal_mid_pos = seg_start + cur_fwd * (slen * 0.50) + cur_up * (rt1 * 0.56)
                    distal_fwd = cur_fwd.copy()
                    distal_up = cur_up.copy()
                    distal_right = cur_right.copy()
                    distal_w = rw1
                    distal_t = rt1

                cur_pos = seg_start + cur_fwd * slen

            digit_joints[digit_name] = joints_rec

            # Cap fingertip cleanly
            if is_left:
                bm.faces.new((prev_loop[3], prev_loop[2], prev_loop[1], prev_loop[0]))
            else:
                bm.faces.new((prev_loop[0], prev_loop[1], prev_loop[2], prev_loop[3]))

            if distal_mid_pos is not None:
                nail_w = distal_w * 1.14 * nail_scale
                nail_l = seg_lens[-1] * 0.54 * nail_scale
                nail_beds_canon.append((distal_mid_pos.copy(), distal_fwd.copy(), distal_up.copy(), nail_w, nail_l))
                n_pos = pt(distal_mid_pos.x, distal_mid_pos.y, distal_mid_pos.z)
                n_fwd = Vector((distal_fwd.x * mx, distal_fwd.y, distal_fwd.z)).normalized()
                n_up = Vector((distal_up.x * mx, distal_up.y, distal_up.z)).normalized()
                n_right = n_fwd.cross(n_up).normalized()
                nail_placements.append((
                    digit_name,
                    f"{prefix}_{digit_name}_Nail",
                    n_pos, n_fwd, n_up, n_right,
                    nail_w,
                    nail_l,
                ))

        # Extrude the 4 fingers seamlessly from the distal palm MCP sockets!
        finger_sockets = [
            ("Index",  [last_r[0], last_r[1], last_r[14], last_r[15]]),
            ("Middle", [last_r[2], last_r[3], last_r[12], last_r[13]]),
            ("Ring",   [last_r[4], last_r[5], last_r[10], last_r[11]]),
            ("Pinky",  [last_r[6], last_r[7], last_r[8],  last_r[9]]),
        ]
        for (fname, sock), fspec in zip(finger_sockets, finger_specs):
            extrude_digit(
                fname,
                sock,
                base_dir=Vector((0.0, 1.0, 0.0)),
                base_dorsal=Vector((0.0, 0.0, 1.0)),
                seg_lens=fspec["lens"],
                curls=fspec["curls"],
                radii_w=fspec["rw"],
                radii_t=fspec["rt"],
                yaw_rad=fspec["yaw"],
                roll_rad=fspec.get("roll", 0.0),
            )

        # Extrude the OPPOSABLE THUMB seamlessly from the radial palm socket [s6[15], s6[0], s7[0], s7[15]]!
        # Re-order socket so corners align cleanly with extrude_digit's (dorsal_rad, dorsal_uln, palmar_uln, palmar_rad)
        # On thumb pointing outward-forward (-X, +Y):
        #   - Dorsal side is +Z: verts s6[0] (proximal-dorsal) & s7[0] (distal-dorsal)
        #   - Palmar side is -Z: verts s7[15] (distal-palmar) & s6[15] (proximal-palmar)
        # Check winding: base_dir ~ (-0.75, 0.65, -0.15), base_dorsal ~ (0, 0, 1) -> right = fwd x up ~ (+0.65, +0.75, 0) (distal!)
        # So -right is proximal (s6), +right is distal (s7)!
        # Therefore (dorsal_-right, dorsal_+right, palmar_+right, palmar_-right) = [s6[0], s7[0], s7[15], s6[15]]!
        # Wait: check quad winding against palm cutout!
        # In palm, the skipped quad was (r0[15], r0[0], r1[0], r1[15]) = (s6[15], s6[0], s7[0], s7[15]).
        # That's the EXACT SAME cyclic order [s6[0], s7[0], s7[15], s6[15]]!
        thumb_sock = [bm_rings[thumb_s0][0], bm_rings[thumb_s1][0], bm_rings[thumb_s1][15], bm_rings[thumb_s0][15]]
        extrude_digit(
            "Thumb",
            thumb_sock,
            base_dir=Vector(thumb_spec["dir"]).normalized(),
            base_dorsal=Vector(thumb_spec["dorsal"]).normalized(),
            seg_lens=thumb_spec["lens"],
            curls=thumb_spec["curls"],
            radii_w=thumb_spec["rw"],
            radii_t=thumb_spec["rt"],
            yaw_rad=thumb_spec.get("yaw", 0.0),
            roll_rad=thumb_spec.get("roll", 0.0),
            nail_scale=1.08,
        )

        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.verts.ensure_lookup_table()
        ordered_jw = [v_joint_weights.get(v, {}) for v in bm.verts]
        bm.to_mesh(mesh)
        bm.free()

        # Assign topological digit-joint vertex groups on base cage BEFORE Subsurf so Catmull-Clark
        # smoothly interpolates weights across knuckles & guarantees exact 1.0 on distal nail beds!
        vgroups = {}
        for vi, wdict in enumerate(ordered_jw):
            for gname, w in wdict.items():
                if gname not in vgroups:
                    vgroups[gname] = obj.vertex_groups.new(name=gname)
                vgroups[gname].add([vi], w, 'REPLACE')

        # Apply Catmull-Clark Subdivision Surface Level 2 BEFORE vertex colors & shape keys!
        sub = obj.modifiers.new("Subsurf", 'SUBSURF')
        sub.levels = 2
        sub.render_levels = 2
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=sub.name)

        add_box_uv(obj, 4.5)
        set_smooth(obj)
        obj.data.materials.append(skin)
        obj.parent = hand_piv

        # --- BAKED ANATOMICAL VERTEX-COLOR AO (`COLOR_0`) ON BOTH RIGHT & LEFT HANDS ---
        # Deep warm shadows in finger webs, palm cup, thumb saddle, inner wrist folds, flexor creases & cuticles,
        # bright warm highlights across dorsal knuckles & tactile finger pads!
        me_h = obj.data
        if "Col" in me_h.color_attributes:
            me_h.color_attributes.remove(me_h.color_attributes["Col"])
        ca_h = me_h.color_attributes.new(name="Col", type='BYTE_COLOR', domain='CORNER')
        v_cols = []
        for v in me_h.vertices:
            cx, cy, cz = v.co.x * mx, v.co.y, v.co.z
            cn = Vector((v.normal.x * mx, v.normal.y, v.normal.z))
            cpos = Vector((cx, cy, cz))

            ao = 0.965

            # 1. Deep interdigital finger webs (between Index/Middle, Middle/Ring, Ring/Pinky!)
            for wx in (-0.0212, 0.0012, 0.0228):
                web_g = (math.exp(-((cx - wx) / 0.0068) ** 2)
                         * math.exp(-((cy - 0.044) / 0.017) ** 2)
                         * math.exp(-(cz / 0.017) ** 2))
                ao -= 0.21 * web_g
            # Facing side walls between adjacent proximal fingers (cy in 0.040..0.095)
            if 0.036 < cy < 0.105 and -0.036 < cx < 0.034 and abs(cn.x) > 0.35:
                side_occ = abs(cn.x) * _smoothstep(0.105, 0.045, cy)
                ao -= 0.11 * side_occ

            # 2. Thumb saddle / first web space crease (radial palm-to-thumb cleft!)
            saddle_g = (math.exp(-((cx + 0.044) / 0.015) ** 2)
                        * math.exp(-((cy - 0.016) / 0.024) ** 2)
                        * math.exp(-((cz + 0.002) / 0.018) ** 2))
            ao -= 0.18 * saddle_g

            # 3. Concave palm cup hollow + anatomical life/heart palmar creases vs warm thenar/hypothenar pads!
            if -0.056 < cy < 0.044 and abs(cx) < 0.042 and cn.z < 0.05:
                palm_mask = _smoothstep(0.05, -0.45, cn.z)
                cup_g = math.exp(-(cx / 0.026) ** 2) * math.exp(-((cy + 0.002) / 0.030) ** 2)
                ao -= 0.14 * cup_g * palm_mask
                # Curved thenar crease (life line) & distal palmar crease (heart/head line)
                life_d = abs((cx + 0.018) - 0.35 * ((cy + 0.016) ** 2) * 18.0)
                life_cr = math.exp(-(life_d / 0.0042) ** 2) * _smoothstep(0.032, 0.002, abs(cy + 0.010))
                heart_d = abs((cy - 0.022) - cx * 0.18)
                heart_cr = math.exp(-(heart_d / 0.0040) ** 2) * math.exp(-(cx / 0.030) ** 2)
                ao -= (0.09 * life_cr + 0.08 * heart_cr) * palm_mask
                # Soft warm lift on fleshy thenar & hypothenar palm pads
                thenar_hi = math.exp(-((cx + 0.026) / 0.015) ** 2) * math.exp(-((cy + 0.026) / 0.018) ** 2)
                ao += 0.035 * thenar_hi * palm_mask

            # 4. Inner wrist flexion folds & rolled-up sleeve cuff occlusion shadow!
            if -0.102 < cy < -0.062 and cn.z < 0.20:
                w_mask = _smoothstep(0.20, -0.40, cn.z)
                w1 = math.exp(-((cy + 0.074) / 0.0045) ** 2)
                w2 = math.exp(-((cy + 0.086) / 0.0045) ** 2)
                ao -= 0.12 * (w1 + 0.85 * w2) * w_mask
            # Rolled shirt sleeve cuff ambient shadow on upper forearm
            if cy < -0.150:
                ao -= 0.19 * _smoothstep(-0.150, -0.215, cy)

            # 5. Dorsal MCP knuckle highlights + subtle extensor tendon valley shading!
            if 0.022 < cy < 0.056 and cn.z > 0.25:
                dors_m = _smoothstep(0.25, 0.72, cn.z)
                knuck_hi = 0.0
                for kx in (-0.033, -0.010, 0.012, 0.033):
                    knuck_hi = max(knuck_hi, math.exp(-((cx - kx) / 0.0085) ** 2) * math.exp(-((cy - 0.041) / 0.011) ** 2))
                ao += 0.055 * knuck_hi * dors_m
                # Subtle valley between dorsal metacarpal tendons
                for vx in (-0.021, 0.001, 0.022):
                    val_g = math.exp(-((cx - vx) / 0.0055) ** 2) * math.exp(-((cy - 0.015) / 0.022) ** 2)
                    ao -= 0.055 * val_g * dors_m

            # 6. Articulated finger joint creases (palmar dark, dorsal knuckle bright) & warm fingertip pads!
            for dname, jlist in digit_joints.items():
                for ji, (jp, jfwd, jup, jright) in enumerate(jlist):
                    dj = (cpos - jp).length
                    if dj < 0.019:
                        jg = math.exp(-(dj / 0.0095) ** 2)
                        palmar_side = _smoothstep(-0.05, -0.65, cn.dot(jup))
                        dorsal_side = _smoothstep(0.20, 0.75, cn.dot(jup))
                        ao -= (0.14 if ji >= 1 else 0.11) * jg * palmar_side
                        ao += 0.045 * jg * dorsal_side

            # 7. Under-fingernail / cuticle perimeter crease shadow & bright warm tactile finger pads!
            for npos_c, nfwd_c, nup_c, nw_c, nl_c in nail_beds_canon:
                dv_n = cpos - npos_c
                dn_len = dv_n.length
                if dn_len < 0.018:
                    # Cuticle & lateral nail fold shadow on dorsal side right around nail margin
                    d_along = dv_n.dot(nfwd_c)
                    d_up = dv_n.dot(nup_c)
                    cuticle_g = math.exp(-((d_along + nl_c * 0.45) / 0.0038) ** 2) * math.exp(-(dn_len / 0.0095) ** 2)
                    under_nail = math.exp(-(dn_len / 0.0075) ** 2) * _smoothstep(0.15, 0.65, cn.dot(nup_c))
                    ao -= 0.13 * max(cuticle_g, under_nail * 0.75)
                    # Bright warm tactile finger pad opposite the nail!
                    pad_hi = math.exp(-(dn_len / 0.013) ** 2) * _smoothstep(-0.15, -0.70, cn.dot(nup_c))
                    ao += 0.05 * pad_hi

            # Warm organic skin micro-variation (subsurface shadow shifts slightly warm terracotta, never cold grey!)
            micro = noise.noise(cpos * 46.0) * 0.014
            sh = max(0.0, 1.0 - ao)
            r_c = _clamp(ao + micro + sh * 0.07, 0.72, 1.00)
            g_c = _clamp(ao + micro - sh * 0.05, 0.66, 1.00)
            b_c = _clamp(ao + micro - sh * 0.11, 0.62, 1.00)
            v_cols.append((r_c, g_c, b_c, 1.0))

        for poly in me_h.polygons:
            for li in poly.loop_indices:
                ca_h.data[li].color = v_cols[me_h.loops[li].vertex_index]

        # Build anatomically curved dorsal fingernails & join cleanly into ONE mesh (`R_Fingernails` / `L_Fingernails`)!
        nail_objs = []
        nail_vert_digit = []  # parallel list: digit_name per vertex in joined fingernails mesh
        for dname, n_name, n_pos, n_fwd, n_up, n_right, nw, nl in nail_placements:
            n_obj = make_curved_nail(n_name, n_pos, n_fwd, n_up, n_right, nw, nl, parent=hand_piv)
            nail_vert_digit.extend([dname] * len(n_obj.data.vertices))
            nail_objs.append(n_obj)

        nails_mesh_obj = nail_objs[0]
        if len(nail_objs) > 1:
            bpy.ops.object.select_all(action='DESELECT')
            nails_mesh_obj.select_set(True)
            for no in nail_objs[1:]:
                no.select_set(True)
            bpy.context.view_layer.objects.active = nails_mesh_obj
            bpy.ops.object.join()
        nails_mesh_obj.name = f"{prefix}_Fingernails"
        nails_mesh_obj.data.name = f"{prefix}_Fingernails"
        nails_mesh_obj.parent = hand_piv

        # --- 2 GLTF SHAPE KEYS ON RIGHT THROWING HAND (`R_HandArm` AND `R_Fingernails` LOCKED 1:1!) ---
        # Exact same chained rigid finger-joint rotation function runs on BOTH meshes -> ZERO nail detachment!
        if not is_left:
            # ReleaseOpen angles (radians): positive around +right = dorsal OPEN/EXTENSION!
            #   Thumb: lifts ~24 deg UP & OUT (+14 deg CMC + 10 deg MCP, +6 deg radial abduction)
            #   Index: unfurls ~27 deg OPEN/OUT (+14 deg MCP + 13 deg PIP, -5 deg radial splay)
            #   Middle: unfurls ~32 deg OPEN/OUT (+16 deg MCP + 16 deg PIP)
            #   Ring/Pinky: subtle natural release relaxation (+11/+11 and +9/+9 deg)
            release_spec = {
                "Thumb":  (math.radians(14.0), math.radians(6.0),  math.radians(10.0)),
                "Index":  (math.radians(14.0), math.radians(-5.0), math.radians(13.0)),
                "Middle": (math.radians(16.0), math.radians(0.0),  math.radians(16.0)),
                "Ring":   (math.radians(11.0), math.radians(1.5),  math.radians(11.0)),
                "Pinky":  (math.radians(9.0),  math.radians(2.5),  math.radians(9.0)),
            }
            # WristFlatnessFlex: smooth +11 deg pronation/supination wrist roll + differential fingertip micro-flex!
            flat_flex_spec = {
                "Thumb":  (math.radians(-3.0), math.radians(-1.5), math.radians(-2.5)),
                "Index":  (math.radians(3.5),  math.radians(-1.5), math.radians(3.0)),
                "Middle": (math.radians(-2.2), math.radians(0.0),  math.radians(-2.0)),
                "Ring":   (math.radians(-1.8), math.radians(0.0),  math.radians(-1.5)),
                "Pinky":  (math.radians(-1.5), math.radians(0.0),  math.radians(-1.2)),
            }

            def eval_digit_chain(p_in, w_lookup, spec_dict):
                p = p_in.copy()
                for dname, (ang0, splay0, ang1) in spec_dict.items():
                    w0 = w_lookup.get(f"j0_{dname}", 0.0)
                    w1 = w_lookup.get(f"j1_{dname}", 0.0)
                    if w0 < 1e-5 and w1 < 1e-5:
                        continue
                    j0_p, j0_f, j0_u, j0_r = digit_joints[dname][0]
                    j1_p, j1_f, j1_u, j1_r = digit_joints[dname][1]
                    # 1. Proximal joint rotation (CMC / MCP)
                    a0 = ang0 * w0
                    sp0 = splay0 * w0
                    p = _rot_pt(p, j0_p, j0_r, a0)
                    p = _rot_pt(p, j0_p, j0_u, sp0)
                    # Carry distal joint pivot & axis rigidly by full proximal joint angle when w1 > 0!
                    if w1 > 1e-5:
                        j1_p_rot = _rot_pt(j1_p, j0_p, j0_r, ang0)
                        j1_p_rot = _rot_pt(j1_p_rot, j0_p, j0_u, splay0)
                        j1_r_rot = _rot_vec(j1_r, j0_r, ang0)
                        j1_r_rot = _rot_vec(j1_r_rot, j0_u, splay0)
                        p = _rot_pt(p, j1_p_rot, j1_r_rot, ang1 * w1)
                return p

            def eval_wrist_flatness(p_in, w_lookup):
                # First apply finger-tip micro-flex in local palm space, THEN smooth pronation/supination wrist roll!
                p = eval_digit_chain(p_in, w_lookup, flat_flex_spec)
                # Smooth forearm-to-hand roll around +Y axis pivoted at wrist (0, -0.080, 0)
                w_roll = _smoothstep(-0.155, -0.055, p_in.y)
                if w_roll > 1e-5:
                    p = _rot_pt(p, Vector((0.0, -0.080, 0.0)), Vector((0.0, 1.0, 0.0)), math.radians(11.0) * w_roll)
                return p

            # 1. Bake shape keys on `R_HandArm`
            vg_idx_to_name = {vg.index: vg.name for vg in obj.vertex_groups}
            sk_r_basis = obj.shape_key_add(name="Basis", from_mix=False)
            sk_r_rel = obj.shape_key_add(name="ReleaseOpen", from_mix=False)
            sk_r_flat = obj.shape_key_add(name="WristFlatnessFlex", from_mix=False)
            sk_r_rel.value = 0.0
            sk_r_flat.value = 0.0

            for vi, vert in enumerate(obj.data.vertices):
                w_map = {vg_idx_to_name[g.group]: g.weight for g in vert.groups if g.weight > 1e-5}
                p0 = sk_r_basis.data[vi].co
                sk_r_rel.data[vi].co = eval_digit_chain(p0, w_map, release_spec)
                sk_r_flat.data[vi].co = eval_wrist_flatness(p0, w_map)

            # 2. Bake IDENTICAL locked shape keys on `R_Fingernails` (exact 1.0 joint weights per digit!)
            sk_n_basis = nails_mesh_obj.shape_key_add(name="Basis", from_mix=False)
            sk_n_rel = nails_mesh_obj.shape_key_add(name="ReleaseOpen", from_mix=False)
            sk_n_flat = nails_mesh_obj.shape_key_add(name="WristFlatnessFlex", from_mix=False)
            sk_n_rel.value = 0.0
            sk_n_flat.value = 0.0

            for vi, dname in enumerate(nail_vert_digit):
                w_map = {f"j0_{dname}": 1.0, f"j1_{dname}": 1.0}
                p0 = sk_n_basis.data[vi].co
                sk_n_rel.data[vi].co = eval_digit_chain(p0, w_map, release_spec)
                sk_n_flat.data[vi].co = eval_wrist_flatness(p0, w_map)

        # Clean up temporary helper vertex groups so exported GLB stays lightweight & spotless
        obj.vertex_groups.clear()

        # --- TAILORED ROLLED-UP WOVEN FABRIC SHIRT SLEEVE + THICK FOLDED CUFF! ---
        # Aligned directly along the actual forearm centerline stations [0..1] so zero gaps or clipping!
        p_far = forearm_axis_pts[0]
        p_cuff = forearm_axis_pts[1]
        s_dir = (p_cuff - p_far).normalized()
        p_cuff = p_cuff + s_dir * sleeve_shift
        up_ref = Vector((0, 0, 1))
        s_right = s_dir.cross(up_ref).normalized()
        s_up = s_right.cross(s_dir).normalized()

        sl_mesh = bpy.data.meshes.new(f"{prefix}_Sleeve")
        sl_obj = bpy.data.objects.new(f"{prefix}_Sleeve", sl_mesh)
        bpy.context.collection.objects.link(sl_obj)
        bm_s = bmesh.new()
        n_sl = 24
        # Profile along sleeve from upper arm (-0.16 behind p_far) to thick folded rolled cuff (+0.04 ahead of p_cuff)!
        # (offset_from_p_cuff, rx, rz)
        sl_prof = [
            (-0.240, 0.062, 0.058),
            (-0.140, 0.056, 0.053),
            (-0.045, 0.051, 0.047),
            (-0.015, 0.049, 0.045),  # tucked right behind rolled cuff
            (-0.012, 0.055, 0.051),  # outer rolled-up cuff fold ridge!
            (0.014,  0.056, 0.052),  # thick rolled fabric cuff body
            (0.036,  0.054, 0.050),  # front rounded edge of rolled cuff
            (0.040,  0.047, 0.043),  # cuff lip turning cleanly inward toward skin
            (0.032,  0.044, 0.040),  # tucked neatly inside cuff against forearm!
        ]
        sl_rings = []
        for off, srx, srz in sl_prof:
            c = p_cuff + s_dir * off
            r = []
            for k in range(n_sl):
                a = (k / n_sl) * math.tau
                # Subtle organic cloth ripple on upper sleeve!
                ripple = 1.0 + 0.025 * math.sin(a * 3.0 + off * 18.0) * (1.0 if off < -0.02 else 0.35)
                vpos = c + s_right * (math.cos(a) * srx * ripple) + s_up * (math.sin(a) * srz * ripple)
                r.append(bm_s.verts.new(vpos))
            sl_rings.append(r)
        for i in range(len(sl_rings) - 1):
            for k in range(n_sl):
                kn = (k + 1) % n_sl
                bm_s.faces.new((sl_rings[i][k], sl_rings[i][kn], sl_rings[i + 1][kn], sl_rings[i + 1][k]))
        bmesh.ops.recalc_face_normals(bm_s, faces=bm_s.faces)
        bm_s.to_mesh(sl_mesh)
        bm_s.free()
        sub_s = sl_obj.modifiers.new("Subsurf", 'SUBSURF')
        sub_s.levels = 1
        sub_s.render_levels = 1
        bpy.context.view_layer.objects.active = sl_obj
        bpy.ops.object.modifier_apply(modifier=sub_s.name)
        add_box_uv(sl_obj, 5.5)
        set_smooth(sl_obj)
        sl_obj.data.materials.append(sleeve_mat)
        sl_obj.parent = hand_piv

        # Subtle dark cuff inner shadow ring inside the rolled sleeve opening
        c_sh = p_cuff + s_dir * 0.020
        sh_mesh = bpy.data.meshes.new(f"{prefix}_SleeveShadow")
        sh_obj = bpy.data.objects.new(f"{prefix}_SleeveShadow", sh_mesh)
        bpy.context.collection.objects.link(sh_obj)
        bm_sh = bmesh.new()
        r_a, r_b = [], []
        for k in range(18):
            a = (k / 18) * math.tau
            p0 = c_sh + s_right * (math.cos(a) * 0.044) + s_up * (math.sin(a) * 0.040)
            p1 = p0 - s_dir * 0.018
            r_a.append(bm_sh.verts.new(p0))
            r_b.append(bm_sh.verts.new(p1))
        for k in range(18):
            kn = (k + 1) % 18
            bm_sh.faces.new((r_a[k], r_b[k], r_b[kn], r_a[kn]))
        bm_sh.to_mesh(sh_mesh)
        bm_sh.free()
        set_smooth(sh_obj)
        sh_obj.data.materials.append(sleeve_inner)
        sh_obj.parent = hand_piv

        return hand_piv

    # ==========================================================================
    # RIGHT THROWING HAND (pinching thin 5.6 mm flat steel washer cleanly!)
    # Washer in RightHandRig local Blender space sits at (-0.008, -0.005, 0.003),
    # radius = 0.0382m (x: -0.046..+0.030, y: -0.043..+0.033, z: 0.000..+0.006).
    # Palm & knuckles sit cleanly BELOW/OUTSIDE the rim (z ~ -0.012, x ~ +0.040),
    # thumb arches OVER top face (z >= +0.006), index & middle cradle UNDERNEATH!
    # ==========================================================================
    r_root = bpy.data.objects.new("RightHandRig", None)
    bpy.context.collection.objects.link(r_root)

    right_fingers = [
        # Index: curls smoothly along the outer front-right rim & underside of the 5.6 mm disc (ZERO slicing!)
        {"lens": [0.041, 0.026, 0.021], "curls": [0.04, 0.34, 0.44],
         "rw": [0.0108, 0.0094, 0.0084, 0.0074], "rt": [0.0102, 0.0088, 0.0078, 0.0068],
         "yaw": -0.12, "roll": 0.16},
        # Middle: curves smoothly underneath the washer supporting its bottom face directly opposite thumb!
        {"lens": [0.045, 0.028, 0.021], "curls": [0.34, 0.64, 0.56],
         "rw": [0.0110, 0.0096, 0.0085, 0.0074], "rt": [0.0104, 0.0090, 0.0078, 0.0068],
         "yaw": -0.06, "roll": 0.08},
        # Ring: naturally tucked cleanly into palm next to middle finger
        {"lens": [0.040, 0.025, 0.019], "curls": [0.74, 0.98, 0.68],
         "rw": [0.0104, 0.0090, 0.0080, 0.0070], "rt": [0.0098, 0.0084, 0.0074, 0.0064],
         "yaw": -0.04},
        # Pinky: softly curled in tight harmony beside ring finger
        {"lens": [0.031, 0.020, 0.017], "curls": [0.86, 1.08, 0.74],
         "rw": [0.0092, 0.0080, 0.0072, 0.0062], "rt": [0.0088, 0.0076, 0.0068, 0.0058],
         "yaw": -0.02},
    ]
    right_thumb = {
        # Thumb arches UP & OVER the right rim and presses its pad cleanly ON TOP of the flat steel washer!
        "dir": (-0.60, 0.66, 0.44),
        "dorsal": (-0.08, -0.08, 0.99),
        "lens": [0.034, 0.030, 0.025],
        "curls": [0.22, 0.24, 0.10],
        "rw": [0.0145, 0.0120, 0.0106, 0.0095],
        "rt": [0.0130, 0.0108, 0.0095, 0.0080],
        "yaw": 0.10,
        "roll": -0.20,
    }
    build_continuous_hand_arm(
        "R", is_left=False,
        hand_loc=(0.060, -0.044, -0.026),
        hand_rot=(0.04, 0.46, 0.36),
        finger_specs=right_fingers,
        thumb_spec=right_thumb,
        palm_cup=0.0045,
        wrist_yaw=0.14,
        wrist_pitch=-0.16,
        sleeve_shift=0.038,
        parent=r_root,
    )

    # ==========================================================================
    # LEFT OFF-HAND (true anatomical mirrored left hand, supinated palm-up
    # gently cradling the 1-2 remaining flat stacked washers!)
    # Reserve stack in LeftHandRig local Blender space sits around (-0.004, 0.008, -0.003).
    # ==========================================================================
    l_root = bpy.data.objects.new("LeftHandRig", None)
    bpy.context.collection.objects.link(l_root)

    left_fingers = [
        # Index -> Pinky curl gently upward (palmar) cradling front edge of stacked washers!
        {"lens": [0.041, 0.025, 0.021], "curls": [0.34, 0.44, 0.34],
         "rw": [0.0106, 0.0092, 0.0082, 0.0072], "rt": [0.0100, 0.0086, 0.0076, 0.0066],
         "yaw": -0.08},
        {"lens": [0.045, 0.027, 0.022], "curls": [0.38, 0.48, 0.38],
         "rw": [0.0108, 0.0094, 0.0084, 0.0074], "rt": [0.0102, 0.0088, 0.0078, 0.0068],
         "yaw": -0.01},
        {"lens": [0.041, 0.025, 0.020], "curls": [0.42, 0.52, 0.42],
         "rw": [0.0102, 0.0088, 0.0078, 0.0068], "rt": [0.0096, 0.0082, 0.0072, 0.0062],
         "yaw": 0.05},
        {"lens": [0.032, 0.020, 0.017], "curls": [0.48, 0.56, 0.46],
         "rw": [0.0090, 0.0078, 0.0070, 0.0060], "rt": [0.0086, 0.0074, 0.0066, 0.0056],
         "yaw": 0.12},
    ]
    left_thumb = {
        # True Left Thumb sits on outer-left side of cupped palm, cradling outer rim of washers!
        "dir": (-0.62, 0.72, -0.30),
        "dorsal": (-0.30, 0.10, 0.94),
        "lens": [0.032, 0.028, 0.024],
        "curls": [0.16, 0.28, 0.14],
        "rw": [0.0142, 0.0118, 0.0104, 0.0094],
        "rt": [0.0128, 0.0106, 0.0094, 0.0080],
        "yaw": 0.08,
        "roll": -0.35,
    }
    build_continuous_hand_arm(
        "L", is_left=True,
        hand_loc=(-0.004, -0.012, -0.021),
        hand_rot=(0.14, math.pi - 0.30, -0.22),
        finger_specs=left_fingers,
        thumb_spec=left_thumb,
        palm_cup=0.0075,
        wrist_yaw=0.14,
        wrist_pitch=0.18,
        parent=l_root,
    )

    out_path = export_glb("fpv_hands.glb", apply_modifiers=False, export_morph=True, export_attributes=True)
    verify_hands_glb(out_path)
    return out_path


def verify_hands_glb(glb_path):
    with open(glb_path, "rb") as f:
        f.read(12)
        chunk_len, _ = struct.unpack("<II", f.read(8))
        gltf = json.loads(f.read(chunk_len).decode("utf-8"))
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    mats = gltf.get("materials", [])
    print(f"  [GLB CHECK] {len(nodes)} nodes, {len(meshes)} mesh(es), {len(mats)} material(s)")
    for idx, n in enumerate(nodes):
        name = n.get("name", "")
        if name in ("RightHandRig", "LeftHandRig", "R_PosePivot", "L_PosePivot",
                    "R_HandArm", "L_HandArm", "R_Fingernails", "L_Fingernails"):
            print(f"    node[{idx:2d}] {name:16s} children={n.get('children', [])} mesh={n.get('mesh')}")
    for m in meshes:
        mname = m.get("name", "")
        tnames = m.get("extras", {}).get("targetNames", [])
        n_targs = len(m.get("primitives", [{}])[0].get("targets", []))
        attrs = sorted(m.get("primitives", [{}])[0].get("attributes", {}).keys())
        print(f"    mesh {mname:16s} attrs={attrs} morphTargets({n_targs})={tnames}")
    print(f"    materials={[m.get('name', '') for m in mats]}")


def render_fpv_hands_previews(preview_dir):
    """Renders close-up studio verification images of fpv_hands (Basis pinch, ReleaseOpen=1.0,
    palmar AO & left hand AO) AFTER fpv_hands.glb has already been exported."""
    os.makedirs(preview_dir, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE_NEXT'
    scene.render.resolution_x = 768
    scene.render.resolution_y = 768
    scene.render.image_settings.file_format = 'PNG'
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.exposure = 0.25

    world = bpy.data.worlds.new("HandsPreviewWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.28, 0.32, 0.38, 1.0)
    bg.inputs["Strength"].default_value = 0.90

    def add_light(lname, energy, loc, rot, color=(1, 1, 1), size=0.8):
        ld = bpy.data.lights.new(lname, 'AREA')
        ld.energy = energy
        ld.color = color
        ld.size = size
        lo = bpy.data.objects.new(lname, ld)
        bpy.context.collection.objects.link(lo)
        lo.location = Vector(loc)
        lo.rotation_euler = Euler(rot, 'XYZ')

    add_light("KeyLight",  120, (-0.55, -0.55, 0.70), (math.radians(48), 0, math.radians(-42)), (1.0, 0.96, 0.90), 0.7)
    add_light("FillLight",  65, ( 0.65, -0.45, 0.40), (math.radians(66), 0, math.radians(52)),  (0.82, 0.90, 1.0), 1.0)
    add_light("RimLight",   85, ( 0.15,  0.65, 0.50), (math.radians(-58), 0, math.radians(10)), (1.0, 0.94, 0.85), 0.7)
    add_light("UnderFill",  45, (-0.15, -0.35, -0.55),(math.radians(135), 0, math.radians(-20)),(0.95, 0.92, 0.88), 0.8)

    cam_data = bpy.data.cameras.new("HandsCam")
    cam_obj = bpy.data.objects.new("HandsCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    def shoot(filename, cam_loc, target_loc, lens=70):
        cam_data.lens = lens
        cam_obj.location = Vector(cam_loc)
        direction = Vector(target_loc) - cam_obj.location
        cam_obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(preview_dir, filename)
        bpy.ops.render.render(write_still=True)
        print(f"  [RENDER] {filename}")

    r_root = bpy.data.objects.get("RightHandRig")
    l_root = bpy.data.objects.get("LeftHandRig")
    r_hand = bpy.data.objects.get("R_HandArm")
    r_nails = bpy.data.objects.get("R_Fingernails")

    # Add a reference steel washer disc at exact Three.js rightWasherPivot position (-0.008, -0.005, 0.003)
    steel_mat = make_pbr_mat("RefWasherSteel", (0.14, 0.42, 0.82, 1.0), roughness=0.28, metallic=0.82)
    ref_washer = create_cylinder("RefWasher", 0.0382, 0.0382, 0.0056, 32, (-0.008, -0.005, 0.003), mat=steel_mat)

    def set_r_morph(mname, val):
        for mo in (r_hand, r_nails):
            if mo and mo.data.shape_keys:
                for kb in mo.data.shape_keys.key_blocks:
                    if kb.name != "Basis":
                        kb.value = val if kb.name == mname else 0.0

    # Hide Left hand while photographing Right hand!
    def set_tree_hidden(root_obj, hide):
        if not root_obj:
            return
        root_obj.hide_render = hide
        for ch in root_obj.children_recursive:
            ch.hide_render = hide

    set_tree_hidden(l_root, True)
    set_tree_hidden(r_root, False)

    # 1. Right hand Basis pinch holding steel washer (dorsal 3/4 close-up showing fingernails & knuckle AO!)
    ref_washer.hide_render = False
    set_r_morph("", 0.0)
    shoot("fpv_right_basis_pinch.png", (-0.16, -0.22, 0.20), (0.01, -0.02, -0.01), lens=65)

    # 2. Right hand ReleaseOpen = 1.0 (unfurled thumb & index/middle flicking washer forward — verify ZERO nail detachment!)
    ref_washer.hide_render = True
    set_r_morph("ReleaseOpen", 1.0)
    shoot("fpv_right_release_open.png", (-0.16, -0.22, 0.20), (0.01, -0.02, -0.01), lens=65)

    # 3. Right hand close-up fingertip & fingernail zoom at ReleaseOpen = 1.0!
    shoot("fpv_right_release_nails_zoom.png", (-0.10, 0.14, 0.12), (0.01, 0.02, 0.00), lens=85)

    # 4. Right hand Palmar / Web / Thumb-Saddle AO close-up!
    set_r_morph("ReleaseOpen", 0.75)
    shoot("fpv_right_palmar_ao.png", (-0.20, 0.10, -0.14), (0.02, -0.02, -0.01), lens=68)

    # 5. Right hand WristFlatnessFlex = 1.0 verification
    ref_washer.hide_render = False
    set_r_morph("WristFlatnessFlex", 1.0)
    shoot("fpv_right_flatness_flex.png", (-0.16, -0.22, 0.20), (0.01, -0.02, -0.01), lens=65)

    # 6. Left cupped hand AO & fingernails close-up!
    ref_washer.hide_render = True
    set_tree_hidden(r_root, True)
    set_tree_hidden(l_root, False)
    shoot("fpv_left_cupped_ao.png", (0.14, -0.20, 0.20), (0.0, 0.01, -0.01), lens=65)


if __name__ == "__main__":
    extra = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    hands_only = "--hands-only" in extra

    if hands_only:
        print("=== Building Upgraded Articulated FPV Hands GLB in Blender 4.5 (--hands-only) ===")
        build_fpv_hands()
        if "--preview-hands" in extra:
            p_idx = extra.index("--preview-hands")
            if p_idx + 1 < len(extra):
                print("=== Rendering FPV Hands Close-Up Previews ===")
                render_fpv_hands_previews(extra[p_idx + 1])
        print("=== FPV Hands Build Complete (outdoor props & rigged character untouched!) ===")
    else:
        print("=== Building Photorealistic HolyBoard GLB Assets in Blender 4.5 ===")
        build_cottage()
        build_muskoka_chair()
        build_kettle_bbq()
        build_canoe()
        build_firepit()
        build_picnic_table()
        build_cooler()
        build_fpv_hands()
        print("=== All 8 environment & FPV hand GLBs exported (player_character.glb is built by scripts/blender_build_characters.py) ===")
