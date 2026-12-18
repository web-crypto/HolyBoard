"""
Standalone Headless Blender 4.5 LTS Photorealistic Garage Man Cave Builder & Cycles Lightmap Baker.

Strictly generates:
  - public/assets/garage/garage_room.glb        (full 3D geometry with UVMap + UVMap_Light)
  - public/assets/garage/garage_lightmap.webp   (2048x2048 pure GI irradiance, K=4.0 soft-knee sRGB)
  - public/assets/garage/garage_ao.webp         (1024x1024 0.45m room-crevice Ambient Occlusion)
  - public/assets/garage/garage_env.hdr         (1024x512 360-deg equirectangular Cycles HDR probe)
  - public/assets/garage/garage_bake_meta.json  (exact calibration metadata for Three.js integrator)

Coordinate convention (Three.js Y-up <-> Blender Z-up with glTF export_yup=True):
  Three.js (tx, ty, tz) -> Blender (bx = tx, by = -tz, bz = ty)
  Three.js Euler (rx, ry, rz) -> Blender Euler (rx, -rz, ry)
  Room interior bounds: X in [-2.85, +3.55], Z in [-4.25, +4.25], Y in [0.00, 2.88]

Usage:
  & "C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe" --background --factory-startup --python scripts/blender_build_garage.py
  ... -- --previews <dir> --samples 160 --skip-bake
"""

import json
import math
import os
import subprocess
import sys
import time
import bpy
import bmesh
import numpy as np
from mathutils import Vector, Euler, Matrix
from mathutils.bvhtree import BVHTree
from mathutils.geometry import barycentric_transform

# ---------------------------------------------------------------------------
# Paths & CLI arguments
# ---------------------------------------------------------------------------
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SCRIPT_DIR)
GARAGE_OUT_DIR = os.path.join(PROJECT_ROOT, "public", "assets", "garage")
GARAGE_TEX_DIR = os.path.join(PROJECT_ROOT, "assets_src", "garage_textures")
SHARED_TEX_DIR = os.path.join(PROJECT_ROOT, "public", "assets", "textures")
SHARED_SRC_TEX_DIR = os.path.join(PROJECT_ROOT, "assets_src", "textures")
PYTHON314_EXE = r"C:\Python314\python.exe"

os.makedirs(GARAGE_OUT_DIR, exist_ok=True)

# Exact interior room dimensions from blueprint #22 (Three.js coordinates, meters)
X_MIN = -2.85   # West wall (Mario/Luigi & Simpsons murals, couch, arcade)
X_MAX = 3.55    # East wall (reclaimed wood planks, cyan fridge, pong table, dartboard)
Z_MIN = -4.25   # North back wall (entry door, steps, Coors Light bottle, CRT TV)
Z_MAX = 4.25    # South wall (white sectional roll-up garage door)
FLOOR_Y = 0.00
CEILING_Y = 2.88

ROOM_W = X_MAX - X_MIN      # 6.40 m
ROOM_D = Z_MAX - Z_MIN      # 8.50 m
ROOM_CX = 0.5 * (X_MIN + X_MAX)  # +0.35 m
ROOM_CZ = 0.5 * (Z_MIN + Z_MAX)  #  0.00 m

# Soft-knee HDR lightmap encoding parameters (#23)
LIGHTMAP_K = 4.0
LIGHTMAP_KNEE = 3.4
AO_DISTANCE = 0.45


def parse_cli():
    opts = {
        "previews": None,
        "samples": 224,
        "ao_samples": 32,
        "hdr_samples": 96,
        "pong_hdr_samples": 64,
        "sh_samples": 32,
        "preview_samples": 64,
        "lm_res": 2048,
        "ao_res": 1024,
        "skip_bake": False,
        "skip_ao": False,
        "only_previews": False,
    }
    if "--" in sys.argv:
        args = sys.argv[sys.argv.index("--") + 1:]
        i = 0
        while i < len(args):
            a = args[i]
            if a == "--previews" and i + 1 < len(args):
                opts["previews"] = args[i + 1]
                os.makedirs(opts["previews"], exist_ok=True)
                i += 2
            elif a == "--samples" and i + 1 < len(args):
                opts["samples"] = int(args[i + 1])
                i += 2
            elif a == "--preview-samples" and i + 1 < len(args):
                opts["preview_samples"] = int(args[i + 1])
                i += 2
            elif a == "--lm-res" and i + 1 < len(args):
                opts["lm_res"] = int(args[i + 1])
                i += 2
            elif a == "--skip-bake":
                opts["skip_bake"] = True
                i += 1
            elif a == "--skip-ao":
                opts["skip_ao"] = True
                i += 1
            elif a == "--only-previews":
                opts["only_previews"] = True
                i += 1
            elif a == "--fast":
                opts["samples"] = 48
                opts["ao_samples"] = 32
                opts["hdr_samples"] = 32
                opts["sh_samples"] = 16
                opts["preview_samples"] = 40
                opts["lm_res"] = 1024
                opts["ao_res"] = 512
                i += 1
            else:
                i += 1
    return opts


# ---------------------------------------------------------------------------
# Coordinate & Tracking Helpers
# ---------------------------------------------------------------------------
STATIC_BAKE_OBJS = []     # Receive UVMap_Light (uv1) & Cycles GI/AO bake
FLOOR_DECAL_OBJS = []     # Floor decals receiving exact projected UVMap_Light from RoomFloor_Carpet (zero GI/AO occlusion!)
EXCLUDED_OBJS = []        # Emissive / clear glass (NO uv1 -> skipped by Three.js lightMap hook)
TEMP_CYCLES_OBJS = []     # Outer light-blocker & temp lights (deleted before GLB export)
MISSING_TEXTURES = []
LOADED_IMAGES = {}


def t2b(tx, ty, tz):
    """Three.js (X East, Y Up, Z South) -> Blender (X East, Y North, Z Up)."""
    return Vector((tx, -tz, ty))


def register_obj(obj, baked=True, temp=False, floor_decal=False):
    if temp:
        TEMP_CYCLES_OBJS.append(obj)
    elif floor_decal:
        FLOOR_DECAL_OBJS.append(obj)
    elif baked:
        STATIC_BAKE_OBJS.append(obj)
    else:
        EXCLUDED_OBJS.append(obj)
    return obj


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    STATIC_BAKE_OBJS.clear()
    FLOOR_DECAL_OBJS.clear()
    EXCLUDED_OBJS.clear()
    TEMP_CYCLES_OBJS.clear()
    MISSING_TEXTURES.clear()
    LOADED_IMAGES.clear()


def set_smooth(obj, smooth=True):
    if obj.type != 'MESH':
        return
    for poly in obj.data.polygons:
        poly.use_smooth = smooth


def apply_weighted_normal(obj, weight=50, mode='FACE_AREA', keep_sharp=True):
    """Applies Blender WEIGHTED_NORMAL modifier so beveled flat faces get crisp planar speculars with zero pillow shading."""
    if obj.type != 'MESH' or len(obj.data.polygons) == 0:
        return
    wn = obj.modifiers.new("WeightedNormal", 'WEIGHTED_NORMAL')
    wn.mode = mode
    wn.weight = weight
    wn.keep_sharp = keep_sharp
    with bpy.context.temp_override(object=obj, active_object=obj, selected_objects=[obj]):
        bpy.ops.object.modifier_apply(modifier=wn.name)


def ensure_uv_layer(me, name="UVMap"):
    uvs = me.uv_layers
    if not uvs:
        layer = uvs.new(name=name)
    else:
        layer = uvs[0]
        layer.name = name
    uvs.active = layer
    layer.active_render = True
    return layer


def add_box_uv(obj, scale_u=1.0, scale_v=None, offset=(0.0, 0.0), grain_axis=None):
    """Assigns clean box-projected UVs onto UVMap in bmesh."""
    if scale_v is None:
        scale_v = scale_u
    me = obj.data
    bm = bmesh.new()
    bm.from_mesh(me)
    uv_layer = bm.loops.layers.uv.verify()
    ou, ov = offset
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if grain_axis == 'X':
                u = co.x
                v = co.y if az >= ay else co.z
            elif grain_axis == 'Y':
                u = co.y
                v = co.x if az >= ax else co.z
            elif grain_axis == 'Z':
                u = co.z
                v = co.y if ax >= ay else co.x
            else:
                if az >= ax and az >= ay:
                    u, v = co.x, co.y
                elif ax >= ay and ax >= az:
                    u, v = co.y, co.z
                else:
                    u, v = co.x, co.z
            loop[uv_layer].uv = (u * scale_u + ou, v * scale_v + ov)
    bm.to_mesh(me)
    bm.free()
    ensure_uv_layer(me, "UVMap")


# ---------------------------------------------------------------------------
# Image Loading & Material Builders
# ---------------------------------------------------------------------------
def load_tex(rel_path, colorspace='sRGB', from_shared=False):
    base = SHARED_TEX_DIR if from_shared else GARAGE_TEX_DIR
    full_path = os.path.join(base, rel_path)
    if from_shared and not os.path.exists(full_path):
        alt_path = os.path.join(SHARED_SRC_TEX_DIR, rel_path)
        if os.path.exists(alt_path):
            full_path = alt_path
    key = (full_path, colorspace)
    if key in LOADED_IMAGES:
        return LOADED_IMAGES[key]
    if not os.path.exists(full_path):
        if rel_path not in MISSING_TEXTURES:
            MISSING_TEXTURES.append(rel_path)
        return None
    img = bpy.data.images.load(full_path, check_existing=True)
    img.colorspace_settings.name = colorspace
    LOADED_IMAGES[key] = img
    return img


def make_mat(
    name,
    color=(0.8, 0.8, 0.8, 1.0),
    roughness=0.7,
    metallic=0.0,
    coat=0.0,
    coat_roughness=0.05,
    sheen=0.0,
    sheen_roughness=0.8,
    sheen_tint=(0.5, 0.4, 0.35, 1.0),
    emission=None,
    emission_strength=0.0,
    diff_tex=None,
    nor_tex=None,
    rough_tex=None,
    from_shared=False,
    nor_strength=0.8,
    uv_scale=(1.0, 1.0),
    uv_offset=(0.0, 0.0),
    alpha=1.0,
    use_tex_alpha=False,
    alpha_clip=False,
    double_sided=False,
    emissive_from_tex=False,
    cycles_shadow_transparent=False,
):
    """Creates a clean glTF-compatible Principled BSDF material pinned to UVMap."""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.use_backface_culling = not double_sided
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    out_node = nt.nodes.get("Material Output")

    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat
    if "Coat Roughness" in bsdf.inputs and coat > 0.0:
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if "Sheen Weight" in bsdf.inputs and sheen > 0.0:
        bsdf.inputs["Sheen Weight"].default_value = sheen
    if "Sheen Roughness" in bsdf.inputs and sheen > 0.0:
        bsdf.inputs["Sheen Roughness"].default_value = sheen_roughness
    if "Sheen Tint" in bsdf.inputs and sheen > 0.0:
        bsdf.inputs["Sheen Tint"].default_value = sheen_tint
    if alpha < 1.0:
        bsdf.inputs["Alpha"].default_value = alpha
        if hasattr(mat, "blend_method"):
            mat.blend_method = 'BLEND'

    if emission is not None and emission_strength > 0.0 and not emissive_from_tex:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    # Explicit UVMap node -> Mapping node (guarantees TEXCOORD_0 in Cycles & glTF!)
    uv_node = None
    map_node = None
    if diff_tex or nor_tex or rough_tex:
        uv_node = nt.nodes.new("ShaderNodeUVMap")
        uv_node.uv_map = "UVMap"
        map_node = nt.nodes.new("ShaderNodeMapping")
        map_node.inputs["Scale"].default_value = (uv_scale[0], uv_scale[1], 1.0)
        map_node.inputs["Location"].default_value = (uv_offset[0], uv_offset[1], 0.0)
        nt.links.new(uv_node.outputs["UV"], map_node.inputs["Vector"])

    diff_img = load_tex(diff_tex, 'sRGB', from_shared=from_shared) if diff_tex else None
    if diff_img is not None:
        t_diff = nt.nodes.new("ShaderNodeTexImage")
        t_diff.image = diff_img
        t_diff.extension = 'REPEAT'
        nt.links.new(map_node.outputs["Vector"], t_diff.inputs["Vector"])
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

        if emissive_from_tex and emission_strength > 0.0:
            nt.links.new(t_diff.outputs["Color"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = emission_strength

        if use_tex_alpha:
            if alpha_clip:
                gt = nt.nodes.new("ShaderNodeMath")
                gt.operation = 'GREATER_THAN'
                gt.inputs[1].default_value = 0.45
                nt.links.new(t_diff.outputs["Alpha"], gt.inputs[0])
                nt.links.new(gt.outputs["Value"], bsdf.inputs["Alpha"])
                if hasattr(mat, "blend_method"):
                    mat.blend_method = 'CLIP'
                if hasattr(mat, "alpha_threshold"):
                    mat.alpha_threshold = 0.45
            else:
                nt.links.new(t_diff.outputs["Alpha"], bsdf.inputs["Alpha"])
                if hasattr(mat, "blend_method"):
                    mat.blend_method = 'BLEND'

    rough_img = load_tex(rough_tex, 'Non-Color', from_shared=from_shared) if rough_tex else None
    if rough_img is not None:
        t_r = nt.nodes.new("ShaderNodeTexImage")
        t_r.image = rough_img
        nt.links.new(map_node.outputs["Vector"], t_r.inputs["Vector"])
        nt.links.new(t_r.outputs["Color"], bsdf.inputs["Roughness"])

    nor_img = load_tex(nor_tex, 'Non-Color', from_shared=from_shared) if nor_tex else None
    if nor_img is not None:
        t_n = nt.nodes.new("ShaderNodeTexImage")
        t_n.image = nor_img
        nt.links.new(map_node.outputs["Vector"], t_n.inputs["Vector"])
        nmap = nt.nodes.new("ShaderNodeNormalMap")
        nmap.inputs["Strength"].default_value = nor_strength
        nt.links.new(t_n.outputs["Color"], nmap.inputs["Color"])
        nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

    # For FridgeGlass during Cycles bake: let cyan light pass through without shadow casting!
    if cycles_shadow_transparent:
        lp = nt.nodes.new("ShaderNodeLightPath")
        transp = nt.nodes.new("ShaderNodeBsdfTransparent")
        mix_sh = nt.nodes.new("ShaderNodeMixShader")
        mix_sh.name = "_CYCLES_GLASS_MIX"
        nt.links.new(lp.outputs["Is Shadow Ray"], mix_sh.inputs["Fac"])
        nt.links.new(bsdf.outputs["BSDF"], mix_sh.inputs[1])
        nt.links.new(transp.outputs["BSDF"], mix_sh.inputs[2])
        nt.links.new(mix_sh.outputs["Shader"], out_node.inputs["Surface"])

    return mat


# ---------------------------------------------------------------------------
# Core 3D Geometry Builders (Three.js coordinate inputs!)
# ---------------------------------------------------------------------------
def create_box_t(
    name,
    size_t,
    loc_t,
    rot_t=(0.0, 0.0, 0.0),
    bevel=0.004,
    segs=2,
    mat=None,
    uv_scale=1.0,
    uv_offset=(0.0, 0.0),
    grain_axis=None,
    smooth=True,
    weighted_normal=True,
    baked=True,
    temp=False,
):
    """Creates a beveled box from Three.js (sx, sy, sz), (tx, ty, tz), (rx, ry, rz) with WEIGHTED_NORMAL planar shading."""
    sx, sy, sz = size_t
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    # Three.js (X, Y-up, Z-south) -> Blender local (X, Z-depth->Y, Y-height->Z)
    bmesh.ops.scale(bm, vec=Vector((sx, sz, sy)), verts=bm.verts)
    if bevel > 0.0:
        max_b = min(sx, sy, sz) * 0.35
        bmesh.ops.bevel(
            bm,
            geom=list(bm.edges),
            offset=min(bevel, max_b),
            segments=segs,
            affect='EDGES',
            clamp_overlap=True,
        )
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    obj.location = t2b(*loc_t)
    rx, ry, rz = rot_t
    obj.rotation_euler = Euler((rx, -rz, ry), 'XYZ')
    add_box_uv(obj, uv_scale, offset=uv_offset, grain_axis=grain_axis)
    set_smooth(obj, smooth)
    if bevel > 0.0 and smooth and weighted_normal and not temp:
        apply_weighted_normal(obj, weight=50, mode='FACE_AREA', keep_sharp=True)
    if mat:
        obj.data.materials.append(mat)
    return register_obj(obj, baked=baked, temp=temp)


def create_cyl_t(
    name,
    r_bot,
    r_top,
    height,
    loc_t,
    rot_t=(0.0, 0.0, 0.0),
    segs=20,
    mat=None,
    uv_scale=1.0,
    smooth=True,
    baked=True,
    cap_ends=True,
):
    """Creates a cylinder/cone centered at loc_t (vertical along Y in Three.js)."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=cap_ends,
        cap_tris=False,
        segments=segs,
        radius1=r_bot,
        radius2=r_top,
        depth=height,
    )
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    obj.location = t2b(*loc_t)
    rx, ry, rz = rot_t
    obj.rotation_euler = Euler((rx, -rz, ry), 'XYZ')
    add_box_uv(obj, uv_scale)
    set_smooth(obj, smooth)
    if mat:
        obj.data.materials.append(mat)
    return register_obj(obj, baked=baked)


def create_uv_quad_t(
    name,
    p_bl,
    p_br,
    p_tr,
    p_tl,
    mat,
    uv_rect=(0.0, 0.0, 1.0, 1.0),
    subdiv=0,
    baked=True,
    smooth=False,
    floor_decal=False,
):
    """Creates a single-sided UV-mapped quad from 4 Three.js points (BL, BR, TR, TL)."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    v0 = bm.verts.new(t2b(*p_bl))
    v1 = bm.verts.new(t2b(*p_br))
    v2 = bm.verts.new(t2b(*p_tr))
    v3 = bm.verts.new(t2b(*p_tl))
    f = bm.faces.new((v0, v1, v2, v3))

    u0, v0_uv, u1, v1_uv = uv_rect
    uv_layer = bm.loops.layers.uv.verify()
    uvs = [(u0, v0_uv), (u1, v0_uv), (u1, v1_uv), (u0, v1_uv)]
    for loop, uv in zip(f.loops, uvs):
        loop[uv_layer].uv = uv

    if subdiv > 0:
        bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=subdiv, use_grid_fill=True)

    bm.to_mesh(mesh)
    bm.free()
    ensure_uv_layer(mesh, "UVMap")
    set_smooth(obj, smooth)
    if mat:
        obj.data.materials.append(mat)
    return register_obj(obj, baked=baked, floor_decal=floor_decal)


def create_sphere_t(name, radius, loc_t, segs=16, rings=10, mat=None, smooth=True, baked=True):
    """Creates a smooth UV sphere centered at loc_t (Three.js coordinates)."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=radius)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    obj.location = t2b(*loc_t)
    add_box_uv(obj, 1.0)
    set_smooth(obj, smooth)
    if mat:
        obj.data.materials.append(mat)
    return register_obj(obj, baked=baked)


def create_cable_tube_t(name, pts_t, radius=0.0055, segs=8, mat=None, baked=True):
    """Sweeps a smooth cylindrical cable/cord along a polyline of Three.js world points."""
    pts_b = [t2b(*p) for p in pts_t]
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)

    bm = bmesh.new()
    rings = []
    n_pts = len(pts_b)
    for i, pt in enumerate(pts_b):
        if i == 0:
            tang = (pts_b[1] - pts_b[0]).normalized()
        elif i == n_pts - 1:
            tang = (pts_b[-1] - pts_b[-2]).normalized()
        else:
            tang = (pts_b[i + 1] - pts_b[i - 1]).normalized()
        up_ref = Vector((0.0, 0.0, 1.0)) if abs(tang.z) < 0.92 else Vector((1.0, 0.0, 0.0))
        b1 = tang.cross(up_ref).normalized()
        b2 = tang.cross(b1).normalized()
        ring = []
        for k in range(segs):
            a = (2.0 * math.pi * k) / segs
            ring.append(bm.verts.new(pt + (b1 * math.cos(a) + b2 * math.sin(a)) * radius))
        rings.append(ring)

    for i in range(n_pts - 1):
        for k in range(segs):
            kn = (k + 1) % segs
            bm.faces.new((rings[i][k], rings[i][kn], rings[i + 1][kn], rings[i + 1][k]))
    bm.faces.new(list(reversed(rings[0])))
    bm.faces.new(rings[-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    add_box_uv(obj, 4.0)
    set_smooth(obj, True)
    if mat:
        obj.data.materials.append(mat)
    return register_obj(obj, baked=baked)


def create_wall_art(
    name,
    wall,
    center_t,
    width,
    height,
    art_mat,
    frame_mat=None,
    style='poster',
    depth=None,
    uv_rect=(0.0, 0.0, 1.0, 1.0),
    tilt_rad=0.0,
    baked=True,
):
    """
    Creates genuine 3D wall art on 'north' (+Z face), 'south' (-Z face),
    'east' (-X face), or 'west' (+X face), with exact un-mirrored viewer UVs:
      u=0 left, u=1 right, v=0 bottom, v=1 top when standing inside looking at the wall!

    style:
      - 'frame':  18mm beveled mitered frame + recessed art face proud of drywall
      - 'tin':     5mm beveled metallic rolled-edge plaque + proud art face
      - 'poster':  4mm foam-mounted satin poster proud of drywall
      - 'decal':   2.5mm ultra-flush painted drywall mural quad (no border box!)
      - 'cutout':  6mm proud alpha-clipped plaque (no rectangular solid backing!)
    """
    cx, cy, cz = center_t
    if depth is None:
        depth = {'frame': 0.020, 'tin': 0.006, 'poster': 0.005, 'decal': 0.0025, 'cutout': 0.008}[style]

    # Basis vectors in Three.js space when viewer looks AT the wall:
    # right_v = viewer's right, up_v = (0, 1, 0), out_v = outward into room
    if wall == 'north':
        right_v = Vector((1.0, 0.0, 0.0))
        out_v = Vector((0.0, 0.0, 1.0))
    elif wall == 'south':
        right_v = Vector((-1.0, 0.0, 0.0))
        out_v = Vector((0.0, 0.0, -1.0))
    elif wall == 'east':
        right_v = Vector((0.0, 0.0, 1.0))   # Looking +X: Left is -Z (North), Right is +Z (South)
        out_v = Vector((-1.0, 0.0, 0.0))
    elif wall == 'west':
        right_v = Vector((0.0, 0.0, -1.0))  # Looking -X: Left is +Z (South), Right is -Z (North)
        out_v = Vector((1.0, 0.0, 0.0))
    else:
        raise ValueError(f"Unknown wall: {wall}")

    up_v = Vector((0.0, 1.0, 0.0))
    # Apply optional in-plane tilt around out_v (positive = CCW when looking at wall)
    if abs(tilt_rad) > 1e-6:
        ct, st = math.cos(tilt_rad), math.sin(tilt_rad)
        r_new = right_v * ct + up_v * st
        u_new = -right_v * st + up_v * ct
        right_v, up_v = r_new, u_new

    center_v = Vector((cx, cy, cz))

    def quad_pts(w_span, h_span, out_offset):
        c = center_v + out_v * out_offset
        hw, hh = 0.5 * w_span, 0.5 * h_span
        p_bl = c - right_v * hw - up_v * hh
        p_br = c + right_v * hw - up_v * hh
        p_tr = c + right_v * hw + up_v * hh
        p_tl = c - right_v * hw + up_v * hh
        return (
            (p_bl.x, p_bl.y, p_bl.z),
            (p_br.x, p_br.y, p_br.z),
            (p_tr.x, p_tr.y, p_tr.z),
            (p_tl.x, p_tl.y, p_tl.z),
        )

    if style in ('decal', 'cutout'):
        pts = quad_pts(width, height, depth)
        return create_uv_quad_t(f"{name}_Art", *pts, mat=art_mat, uv_rect=uv_rect, baked=baked)

    # Create solid 3D backing / beveled plaque or mitered 4-bar frame
    # Build box in local coordinates (right, out, up) -> world Blender
    def add_oriented_bar(bar_name, r_off, u_off, o_off, w_r, h_u, d_o, mat, bevel=0.002):
        mesh = bpy.data.meshes.new(bar_name)
        obj = bpy.data.objects.new(bar_name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.scale(bm, vec=Vector((w_r, d_o, h_u)), verts=bm.verts)
        if bevel > 0.0:
            bmesh.ops.bevel(
                bm,
                geom=list(bm.edges),
                offset=min(bevel, min(w_r, d_o, h_u) * 0.3),
                segments=2,
                affect='EDGES',
                clamp_overlap=True,
            )
        # Transform local verts into Blender world coords
        c_t = center_v + right_v * r_off + up_v * u_off + out_v * o_off
        r_b = t2b(right_v.x, right_v.y, right_v.z)
        o_b = t2b(out_v.x, out_v.y, out_v.z)
        u_b = t2b(up_v.x, up_v.y, up_v.z)
        c_b = t2b(c_t.x, c_t.y, c_t.z)
        for v in bm.verts:
            lx, ly, lz = v.co.x, v.co.y, v.co.z
            v.co = c_b + r_b * lx + o_b * ly + u_b * lz
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(mesh)
        bm.free()
        add_box_uv(obj, 1.5)
        set_smooth(obj, True)
        if bevel > 0.0:
            apply_weighted_normal(obj, weight=50, mode='FACE_AREA', keep_sharp=True)
        if mat:
            obj.data.materials.append(mat)
        return register_obj(obj, baked=baked)

    if style == 'frame':
        fw = max(0.018, min(0.032, min(width, height) * 0.055))
        fmat = frame_mat
        # Back panel + 4 proud perimeter molding rails
        add_oriented_bar(f"{name}_Back", 0.0, 0.0, depth * 0.35, width - fw * 0.4, height - fw * 0.4, depth * 0.7, fmat, bevel=0.001)
        add_oriented_bar(f"{name}_Top", 0.0, 0.5 * (height - fw), depth * 0.55, width, fw, depth, fmat, bevel=0.003)
        add_oriented_bar(f"{name}_Bot", 0.0, -0.5 * (height - fw), depth * 0.55, width, fw, depth, fmat, bevel=0.003)
        add_oriented_bar(f"{name}_L", -0.5 * (width - fw), 0.0, depth * 0.55, fw, height - 2 * fw, depth, fmat, bevel=0.003)
        add_oriented_bar(f"{name}_R", 0.5 * (width - fw), 0.0, depth * 0.55, fw, height - 2 * fw, depth, fmat, bevel=0.003)
        pts = quad_pts(width - 1.9 * fw, height - 1.9 * fw, depth * 0.78)
        return create_uv_quad_t(f"{name}_Art", *pts, mat=art_mat, uv_rect=uv_rect, baked=baked)

    # 'tin' or 'poster'
    add_oriented_bar(f"{name}_Body", 0.0, 0.0, depth * 0.5, width, height, depth, frame_mat or art_mat, bevel=0.002 if style == 'tin' else 0.001)
    inset = 0.004 if style == 'tin' else 0.001
    pts = quad_pts(width - 2 * inset, height - 2 * inset, depth + 0.0008)
    return create_uv_quad_t(f"{name}_Art", *pts, mat=art_mat, uv_rect=uv_rect, baked=baked)


# ---------------------------------------------------------------------------
# Material Library Creation
# ---------------------------------------------------------------------------
def build_materials():
    """Creates all named materials, matching Three.js integrator contract (#25, #26)."""
    mats = {}

    # === 1. HERO NAMED MATERIALS (STRICT CONTRACT WITH @garage_integrator!) ===
    mats["BulbEmissive"] = make_mat(
        "BulbEmissive",
        color=(1.0, 0.90, 0.72, 1.0),
        roughness=0.15,
        emission=(1.0, 0.66, 0.30, 1.0),
        emission_strength=16.0,
    )
    mats["FridgeGlow"] = make_mat(
        "FridgeGlow",
        color=(0.48, 0.96, 1.0, 1.0),
        roughness=0.22,
        emission=(0.14, 0.92, 1.0, 1.0),
        emission_strength=13.0,
    )
    mats["FridgeLedBar"] = make_mat(
        "FridgeGlow_LED",
        color=(0.76, 0.99, 1.0, 1.0),
        roughness=0.14,
        emission=(0.24, 0.95, 1.0, 1.0),
        emission_strength=22.0,
    )

    mats["FridgeGlass"] = make_mat(
        "FridgeGlass",
        color=(0.86, 0.97, 1.0, 1.0),
        roughness=0.04,
        metallic=0.0,
        coat=1.0,
        coat_roughness=0.03,
        alpha=0.18,
        double_sided=True,
        cycles_shadow_transparent=True,
    )
    mats["CrtGlass"] = make_mat(
        "CrtGlass",
        color=(0.04, 0.055, 0.07, 1.0),
        roughness=0.06,
        metallic=0.0,
        coat=1.0,
        coat_roughness=0.04,
    )
    mats["PongTableGloss"] = make_mat(
        "PongTableGloss",
        color=(1.0, 1.0, 1.0, 1.0),
        roughness=0.06,
        metallic=0.0,
        coat=1.0,
        coat_roughness=0.025,
        diff_tex="pong_tabletop.png",
        rough_tex="pong_tabletop_rough.png",
    )
    mats["ArcadeScreenGlow"] = make_mat(
        "ArcadeScreenGlow",
        color=(1.0, 1.0, 1.0, 1.0),
        roughness=0.08,
        coat=1.0,
        coat_roughness=0.05,
        diff_tex="arcade_screen.png",
        emission=(0.55, 0.78, 1.0, 1.0),
        emission_strength=3.6,
        emissive_from_tex=True,
    )
    mats["ArcadeMarqueeGlow"] = make_mat(
        "ArcadeMarqueeGlow",
        color=(1.0, 1.0, 1.0, 1.0),
        roughness=0.14,
        diff_tex="arcade_marquee.png",
        emission=(1.0, 0.72, 0.32, 1.0),
        emission_strength=5.2,
        emissive_from_tex=True,
    )

    # === 2. ARCHITECTURAL ROOM SHELL MATERIALS ===
    carpet_nor = "beige_carpet_nor.png" if os.path.exists(os.path.join(GARAGE_TEX_DIR, "beige_carpet_nor.png")) else None
    carpet_rough = "beige_carpet_rough.png" if os.path.exists(os.path.join(GARAGE_TEX_DIR, "beige_carpet_rough.png")) else None
    mats["CarpetFloor"] = make_mat(
        "CarpetFloor",
        color=(0.94, 0.90, 0.85, 1.0),
        roughness=0.94,
        diff_tex="beige_carpet_diff.png",
        nor_tex=carpet_nor,
        rough_tex=carpet_rough,
        nor_strength=0.65,
        uv_scale=(5.0, 6.5),
    )
    if carpet_nor is None:
        # Fallback to existing repo carpet normal/roughness maps
        mats["CarpetFloor"] = make_mat(
            "CarpetFloor",
            color=(0.72, 0.63, 0.53, 1.0),
            roughness=0.94,
            nor_tex="carpet/nor.jpg",
            rough_tex="carpet/rough.jpg",
            from_shared=True,
            nor_strength=0.55,
            uv_scale=(6.0, 8.0),
        )

    mats["DrywallWall"] = make_mat(
        "DrywallWall",
        color=(1.0, 1.0, 1.0, 1.0),  # Exact #dcd6cc match to mural feather edges!
        roughness=0.88,
        diff_tex="drywall_diff.png",
        nor_tex="drywall_nor.png",
        nor_strength=0.35,
        uv_scale=(4.0, 2.0),
    )
    mats["DrywallCeiling"] = make_mat(
        "DrywallCeiling",
        color=(0.98, 0.97, 0.95, 1.0),
        roughness=0.90,
        diff_tex="drywall_diff.png",
        nor_tex="drywall_nor.png",
        nor_strength=0.30,
        uv_scale=(3.5, 4.5),
    )
    mats["ConcreteCurb"] = make_mat(
        "ConcreteCurb",
        color=(0.86, 0.85, 0.82, 1.0),
        roughness=0.84,
        diff_tex="concrete_curb_diff.png",
        nor_tex="concrete_curb_nor.png",
        nor_strength=0.70,
        uv_scale=(1.2, 1.2),
    )
    mats["ConcreteStep"] = make_mat(
        "ConcreteStep",
        color=(0.82, 0.81, 0.78, 1.0),
        roughness=0.78,
        diff_tex="concrete_curb_diff.png",
        nor_tex="concrete_curb_nor.png",
        nor_strength=0.65,
        uv_scale=(1.4, 1.4),
    )
    mats["BlackRubberMat"] = make_mat(
        "BlackRubberMat",
        color=(0.055, 0.058, 0.065, 1.0),
        roughness=0.88,
    )

    # === 3. RECLAIMED WOOD PLANKS (4 VARIED STAINS) & WOOD / METAL ===
    wood_stains = [
        ("WoodPlank_Walnut", (0.42, 0.24, 0.13, 1.0), (0.0, 0.0)),
        ("WoodPlank_Cedar", (0.58, 0.34, 0.17, 1.0), (0.27, 0.19)),
        ("WoodPlank_DarkOak", (0.28, 0.16, 0.09, 1.0), (0.53, 0.41)),
        ("WoodPlank_Honey", (0.68, 0.44, 0.23, 1.0), (0.71, 0.67)),
    ]
    for wname, wcol, woff in wood_stains:
        mats[wname] = make_mat(
            wname,
            color=wcol,
            roughness=0.68,
            diff_tex="wood_planks/diff.jpg",
            nor_tex="wood_planks/nor.jpg",
            rough_tex="wood_planks/rough.jpg",
            from_shared=True,
            nor_strength=0.75,
            uv_scale=(0.85, 0.85),
            uv_offset=woff,
        )

    mats["PlywoodRim"] = make_mat(
        "PlywoodRim",
        color=(0.84, 0.68, 0.46, 1.0),
        roughness=0.62,
        diff_tex="plywood/diff.jpg",
        nor_tex="plywood/nor.jpg",
        rough_tex="plywood/rough.jpg",
        from_shared=True,
        nor_strength=0.45,
        uv_scale=(1.2, 1.2),
    )
    mats["DarkWoodStand"] = make_mat(
        "DarkWoodStand",
        color=(0.24, 0.14, 0.08, 1.0),
        roughness=0.46,
        diff_tex="wood_planks/diff.jpg",
        nor_tex="wood_planks/nor.jpg",
        from_shared=True,
        nor_strength=0.40,
    )
    mats["LowTableWood"] = make_mat(
        "LowTableWood",
        color=(0.56, 0.36, 0.20, 1.0),
        roughness=0.52,
        diff_tex="wood_planks/diff.jpg",
        nor_tex="wood_planks/nor.jpg",
        from_shared=True,
        nor_strength=0.45,
    )
    mats["CorkBoard"] = make_mat(
        "CorkBoard",
        color=(0.56, 0.38, 0.22, 1.0),
        roughness=0.90,
        nor_tex="plywood/nor.jpg",
        from_shared=True,
        nor_strength=0.35,
    )

    # Metals & Plastics
    mats["GalvanizedSteel"] = make_mat(
        "GalvanizedSteel",
        color=(0.74, 0.77, 0.80, 1.0),
        roughness=0.28,
        metallic=0.88,
    )
    mats["ChromeMetal"] = make_mat(
        "ChromeMetal",
        color=(0.88, 0.90, 0.92, 1.0),
        roughness=0.14,
        metallic=0.95,
    )
    mats["BrassMetal"] = make_mat(
        "BrassMetal",
        color=(0.84, 0.65, 0.28, 1.0),
        roughness=0.24,
        metallic=0.92,
    )
    mats["TinEdgeMetal"] = make_mat(
        "TinEdgeMetal",
        color=(0.55, 0.56, 0.58, 1.0),
        roughness=0.32,
        metallic=0.68,
    )
    mats["WhitePaintDoor"] = make_mat(
        "WhitePaintDoor",
        color=(0.89, 0.88, 0.85, 1.0),
        roughness=0.42,
    )
    mats["GarageDoorPanel"] = make_mat(
        "GarageDoorPanel",
        color=(0.87, 0.86, 0.83, 1.0),
        roughness=0.46,
    )
    mats["GarageDoorWindow"] = make_mat(
        "GarageDoorWindow",
        color=(0.24, 0.30, 0.42, 1.0),
        roughness=0.26,
        emission=(0.18, 0.25, 0.40, 1.0),
        emission_strength=0.55,
    )
    mats["MatteBlack"] = make_mat(
        "MatteBlack",
        color=(0.05, 0.052, 0.058, 1.0),
        roughness=0.55,
        metallic=0.12,
    )
    mats["BlackMetalCab"] = make_mat(
        "BlackMetalCab",
        color=(0.06, 0.065, 0.072, 1.0),
        roughness=0.36,
        metallic=0.35,
    )
    mats["BlackFrame"] = make_mat(
        "BlackFrame",
        color=(0.055, 0.055, 0.06, 1.0),
        roughness=0.34,
        metallic=0.15,
    )
    mats["WoodFrame"] = make_mat(
        "WoodFrame",
        color=(0.26, 0.16, 0.10, 1.0),
        roughness=0.44,
    )
    mats["SilverCrtPlastic"] = make_mat(
        "SilverCrtPlastic",
        color=(0.64, 0.66, 0.69, 1.0),
        roughness=0.34,
        metallic=0.32,
    )
    mats["SpeakerCone"] = make_mat(
        "SpeakerCone",
        color=(0.08, 0.082, 0.088, 1.0),
        roughness=0.72,
    )
    mats["RidgidOrange"] = make_mat(
        "RidgidOrange",
        color=(0.88, 0.24, 0.04, 1.0),
        roughness=0.34,
    )
    mats["RedSoloPlastic"] = make_mat(
        "RedSoloPlastic",
        color=(0.78, 0.08, 0.09, 1.0),
        roughness=0.24,
        coat=0.35,
    )
    mats["RedCupShade"] = make_mat(
        "RedCupShade",
        color=(0.52, 0.025, 0.022, 1.0),
        roughness=0.22,
        coat=0.55,
        emission=(0.86, 0.075, 0.028, 1.0),
        emission_strength=0.78,  # Deep saturated cherry-crimson backlit Solo-cup shades (never pale pink!)
        double_sided=True,
    )
    mats["WhiteCupShade"] = make_mat(
        "WhiteCupShade",
        color=(0.90, 0.84, 0.76, 1.0),
        roughness=0.26,
        emission=(1.0, 0.70, 0.36, 1.0),
        emission_strength=0.80,
        double_sided=True,
    )
    mats["StringCord"] = make_mat(
        "StringCord",
        color=(0.76, 0.74, 0.70, 1.0),
        roughness=0.68,
    )
    mats["StringSocket"] = make_mat(
        "StringSocket",
        color=(0.86, 0.84, 0.80, 1.0),
        roughness=0.52,
    )
    mats["BlueCratePlastic"] = make_mat(
        "BlueCratePlastic",
        color=(0.06, 0.20, 0.62, 1.0),
        roughness=0.44,
    )
    mats["UtilityGrey"] = make_mat(
        "UtilityGrey",
        color=(0.30, 0.32, 0.35, 1.0),
        roughness=0.52,
    )
    mats["ArcadeCreamSide"] = make_mat(
        "ArcadeCreamSide",
        color=(0.84, 0.80, 0.72, 1.0),
        roughness=0.36,
    )
    mats["ArcadeRedTrim"] = make_mat(
        "ArcadeRedTrim",
        color=(0.78, 0.09, 0.10, 1.0),
        roughness=0.28,
    )
    mats["ArcadeControlBlue"] = make_mat(
        "ArcadeControlBlue",
        color=(0.07, 0.12, 0.28, 1.0),
        roughness=0.34,
    )
    mats["YellowAccent"] = make_mat(
        "YellowAccent",
        color=(0.92, 0.72, 0.08, 1.0),
        roughness=0.32,
    )
    mats["WhiteBox"] = make_mat(
        "WhiteBox",
        color=(0.86, 0.84, 0.80, 1.0),
        roughness=0.72,
    )
    mats["RedBoxAccent"] = make_mat(
        "RedBoxAccent",
        color=(0.74, 0.11, 0.11, 1.0),
        roughness=0.68,
    )
    mats["CoorsMdfEdge"] = make_mat(
        "CoorsMdfEdge",
        color=(0.14, 0.11, 0.09, 1.0),
        roughness=0.52,
    )

    # Beverage Cans inside Mini-Fridge
    mats["CanSilver"] = make_mat("CanSilver", (0.82, 0.85, 0.88, 1.0), roughness=0.22, metallic=0.88)
    mats["CanBlue"] = make_mat("CanBlue", (0.10, 0.34, 0.78, 1.0), roughness=0.25, metallic=0.75)
    mats["CanRed"] = make_mat("CanRed", (0.78, 0.10, 0.12, 1.0), roughness=0.25, metallic=0.75)
    mats["CanGreen"] = make_mat("CanGreen", (0.10, 0.56, 0.22, 1.0), roughness=0.26, metallic=0.72)
    mats["BottleBrown"] = make_mat("BottleBrown", (0.24, 0.11, 0.04, 1.0), roughness=0.10, coat=0.9)

    # Couch & Pillows
    mats["CouchFabric"] = make_mat(
        "CouchFabric",
        color=(0.92, 0.88, 0.84, 1.0),
        roughness=0.92,
        sheen=0.45,
        sheen_roughness=0.84,
        sheen_tint=(0.46, 0.36, 0.28, 1.0),
        diff_tex="couch_stripe.png",
        nor_tex="couch_stripe_nor.png",
        nor_strength=0.65,
        uv_scale=(2.2, 2.2),
    )
    mats["CouchPillow"] = make_mat(
        "CouchPillow",
        color=(0.11, 0.068, 0.048, 1.0),
        roughness=0.90,
        sheen=0.55,
        sheen_roughness=0.82,
        sheen_tint=(0.34, 0.24, 0.18, 1.0),
        nor_tex="couch_stripe_nor.png",
        nor_strength=0.35,
        uv_scale=(1.8, 1.8),
    )

    # === 4. WALL ART, MURALS, SIGNS & POSTER MATERIALS ===
    def art(key, tex, rough=0.28, metallic=0.0, coat=0.0, alpha_clip=False, use_alpha=False, drywall_nor=False):
        mats[key] = make_mat(
            f"Art_{key}",
            color=(1.0, 1.0, 1.0, 1.0),
            roughness=rough,
            metallic=metallic,
            coat=coat,
            diff_tex=tex,
            nor_tex="drywall_nor.png" if drywall_nor else None,
            nor_strength=0.25 if drywall_nor else 0.0,
            use_tex_alpha=use_alpha,
            alpha_clip=alpha_clip,
        )

    # Murals painted directly on West stippled matte drywall
    art("WestMarioMural", "west_mario_mural.png", rough=0.86, drywall_nor=True)
    art("WestSimpsonsMural", "west_simpsons_mural.png", rough=0.86, drywall_nor=True)

    # Hero North Wall pieces
    art("CoorsBottle", "coors_bottle_cutout.png", rough=0.24, metallic=0.18, coat=0.45, use_alpha=True, alpha_clip=True)
    art("CoorsSplash", "coors_beer_splash.png", rough=0.82, use_alpha=True, alpha_clip=True, drywall_nor=True)
    art("DoorPurplePlaque", "door_purple_plaque.png", rough=0.38, use_alpha=True, alpha_clip=True)
    art("DoorRedSign", "door_red_sign.png", rough=0.30, metallic=0.35)
    art("LemieuxPrint", "lemieux_print.png", rough=0.12, coat=0.85)
    art("NwCokeFramed", "nw_coke_framed.png", rough=0.14, coat=0.75)
    art("NwHockeyPoster", "nw_hockey_poster.png", rough=0.20, coat=0.35)
    art("Coke5cHeader", "coke_5c_header.png", rough=0.28, metallic=0.35)
    art("CokeSoldHere", "coke_sold_here.png", rough=0.28, metallic=0.55)
    art("WhiteboardHockey", "whiteboard_hockey.png", rough=0.14, coat=0.85)
    art("PuckStopsHere", "puck_stops_here.png", rough=0.28, metallic=0.55)
    art("PenguinsStreet", "penguins_street.png", rough=0.26, metallic=0.60)
    art("NorthTinsLeft", "north_tins_left.png", rough=0.28, metallic=0.45)
    art("NorthTinsUpper", "north_tins_upper.png", rough=0.30, metallic=0.52)
    art("NorthTinsRight", "north_tins_right.png", rough=0.30, metallic=0.45)
    art("CardboardBox", "cardboard_box.png", rough=0.86)
    art("StickerCabinet", "sticker_cabinet.png", rough=0.32)

    # East Wall posters & signs
    art("EastPostersLeft", "east_posters_left.png", rough=0.22)
    art("EastScarface", "east_scarface.png", rough=0.22)
    art("EastAnchorman", "east_anchorman.png", rough=0.22)
    art("EastBorat", "east_borat.png", rough=0.22)
    art("PongHouseRules", "pong_house_rules.png", rough=0.30, metallic=0.30)
    art("PongCupSign", "pong_cup_sign.png", rough=0.32, metallic=0.25)
    art("PongRacks", "pong_racks.png", rough=0.28, metallic=0.30)
    art("PepsiChalkboard", "pepsi_chalkboard.png", rough=0.62)
    art("CokeRedStrip", "coke_red_strip.png", rough=0.28, metallic=0.58)
    art("Dartboard", "dartboard.png", rough=0.82, use_alpha=False, alpha_clip=False)

    # Textured bronze-embossed Coca-Cola plaque under Scarface + straw broom material
    mats["DoorCreamSign"] = make_mat("DoorCreamSign", (0.86, 0.80, 0.68, 1.0), roughness=0.52, diff_tex="north_tins_left.png")
    mats["BudweiserRed"] = make_mat("BudweiserRed", (0.86, 0.18, 0.16, 1.0), roughness=0.28, metallic=0.45, diff_tex="coke_red_strip.png")
    mats["BrownCokePlaque"] = make_mat("BrownCokePlaque", (0.48, 0.24, 0.14, 1.0), roughness=0.38, metallic=0.30, diff_tex="coke_red_strip.png")
    mats["BeerMugArt"] = make_mat("BeerMugArt", (0.95, 0.95, 0.95, 1.0), roughness=0.38, metallic=0.25, diff_tex="north_tins_right.png")
    mats["BroomStraw"] = make_mat("BroomStraw", (0.58, 0.45, 0.24, 1.0), roughness=0.88)
    mats["AmberBottleSign"] = make_mat("AmberBottleSign", (0.42, 0.20, 0.06, 1.0), roughness=0.20, metallic=0.18, coat=0.7)

    # === 5. V3 STORYTELLING MICRO-CLUTTER & GROUNDING DECAL MATERIALS ===
    mats["PingPongBall"] = make_mat(
        "PingPongBall",
        color=(0.95, 0.93, 0.88, 1.0),
        roughness=0.36,
        coat=0.15,
    )
    mats["SoloCupWhite"] = make_mat(
        "SoloCupWhite",
        color=(0.92, 0.91, 0.88, 1.0),
        roughness=0.30,
        coat=0.22,
    )
    mats["PowerCordRubber"] = make_mat(
        "PowerCordRubber",
        color=(0.032, 0.034, 0.038, 1.0),
        roughness=0.44,
        metallic=0.04,
    )
    mats["WallPlateWhite"] = make_mat(
        "WallPlateWhite",
        color=(0.91, 0.90, 0.86, 1.0),
        roughness=0.32,
        coat=0.18,
    )
    mats["PainterTapeBlue"] = build_painter_tape_material()
    mats["CarpetWearDecal"] = build_carpet_wear_material()

    return mats


def _make_packed_image_mat(name, img, roughness=0.90, use_alpha=False, double_sided=False):
    """Creates a clean glTF-ready Principled BSDF material from an in-memory packed Blender image."""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.use_backface_culling = not double_sided
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = 0.0

    uv_node = nt.nodes.new("ShaderNodeUVMap")
    uv_node.uv_map = "UVMap"
    t_diff = nt.nodes.new("ShaderNodeTexImage")
    t_diff.image = img
    t_diff.extension = 'CLIP'
    nt.links.new(uv_node.outputs["UV"], t_diff.inputs["Vector"])
    nt.links.new(t_diff.outputs["Color"], bsdf.inputs["Base Color"])
    if use_alpha:
        nt.links.new(t_diff.outputs["Alpha"], bsdf.inputs["Alpha"])
        if hasattr(mat, "blend_method"):
            mat.blend_method = 'BLEND'
    return mat


def build_painter_tape_material():
    """Generates a packed 128x64 matte crepe-paper ScotchBlue painter's tape texture."""
    w, h = 128, 64
    rng = np.random.default_rng(4207)
    y_g, x_g = np.mgrid[0:h, 0:w].astype(np.float32)
    u = x_g / float(w - 1)
    v = y_g / float(h - 1)
    # Fine crepe-paper cross-ripples + gentle worn scuffing along strip center
    crepe = 0.045 * np.sin(u * 95.0 + 0.5 * np.sin(v * 14.0)) + rng.normal(0.0, 0.022, (h, w)).astype(np.float32)
    edge_darken = 1.0 - 0.14 * np.power(np.abs(v - 0.5) * 2.0, 3.0)
    scuff = 1.0 - 0.09 * np.exp(-((u - 0.5) / 0.34) ** 2) * (0.5 + 0.5 * np.sin(u * 23.0 + v * 17.0))
    mod = np.clip(edge_darken * scuff + crepe, 0.72, 1.12)

    # Rich matte ScotchBlue (sRGB values, packed as sRGB image)
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[:, :, 0] = np.clip(0.14 * mod, 0.0, 1.0)
    rgba[:, :, 1] = np.clip(0.36 * mod, 0.0, 1.0)
    rgba[:, :, 2] = np.clip(0.68 * mod, 0.0, 1.0)
    img = bpy.data.images.new("PainterTapeBlue_Tex", w, h, alpha=False)
    img.colorspace_settings.name = 'sRGB'
    img.pixels.foreach_set(rgba.ravel())
    img.pack()
    return _make_packed_image_mat("PainterTapeBlue", img, roughness=0.80, use_alpha=False)


def build_carpet_wear_material():
    """Generates a packed 512x512 soft-edged darkened carpet traffic-wear decal texture."""
    res = 512
    rng = np.random.default_rng(1337)
    iy, ix = np.mgrid[0:res, 0:res].astype(np.float32)
    u = (ix + 0.5) / float(res)
    v = (iy + 0.5) / float(res)

    # Decal quad maps X in [-1.65, +2.85], Z in [-3.55, +3.65] (v=0 -> South +3.65, v=1 -> North -3.55)
    wx = -1.65 + u * 4.50
    wz = +3.65 - v * 7.20

    def capsule_lobe(x0, z0, x1, z1, sx, sz_pad, strength):
        dx, dz = x1 - x0, z1 - z0
        l2 = dx * dx + dz * dz + 1e-6
        t = np.clip(((wx - x0) * dx + (wz - z0) * dz) / l2, 0.0, 1.0)
        px = x0 + t * dx
        pz = z0 + t * dz
        d2 = ((wx - px) / sx) ** 2 + ((wz - pz) / sz_pad) ** 2
        return strength * np.exp(-0.5 * d2)

    def gauss_lobe(cx, cz, sx, sz, strength):
        return strength * np.exp(-0.5 * (((wx - cx) / sx) ** 2 + ((wz - cz) / sz) ** 2))

    # 1. Center HolyBoard play lane + South/North thrower standing zones
    l_lane = capsule_lobe(0.0, -2.95, 0.0, +2.95, 0.44, 0.46, 0.25)
    l_south = gauss_lobe(0.0, +2.78, 0.56, 0.56, 0.24)
    l_north = gauss_lobe(0.0, -2.78, 0.56, 0.56, 0.24)
    # 2. Entry steps -> court lane traffic path
    l_entry = capsule_lobe(-1.02, -3.28, -0.05, -2.05, 0.42, 0.42, 0.22)
    # 3. Beer Pong table west-side play corridor + south turn-around
    l_pong = capsule_lobe(1.18, -2.05, 1.24, +0.25, 0.42, 0.44, 0.27)
    l_pong_link = capsule_lobe(0.18, -0.85, 1.22, -0.95, 0.48, 0.48, 0.18)
    # 4. Mini-fridge aisle standing pool (in front of cyan fridge x~2.68, z~-0.95)
    l_fridge = gauss_lobe(2.58, -0.95, 0.34, 0.56, 0.26)
    l_fridge_turn = capsule_lobe(1.45, +0.42, 2.52, -0.25, 0.38, 0.38, 0.19)

    alpha = 1.0 - (
        (1.0 - l_lane) * (1.0 - l_south) * (1.0 - l_north)
        * (1.0 - l_entry) * (1.0 - l_pong) * (1.0 - l_pong_link)
        * (1.0 - l_fridge) * (1.0 - l_fridge_turn)
    )

    # Organic low/mid-frequency footstep mottle + fine carpet pile grain
    mottle = (
        0.84
        + 0.08 * np.sin(wx * 4.3 + wz * 2.7) * np.cos(wx * 2.1 - wz * 3.9)
        + 0.06 * np.sin(wx * 9.7 - wz * 7.3)
        + rng.normal(0.0, 0.035, (res, res)).astype(np.float32)
    )
    alpha = np.clip(alpha * mottle, 0.0, 0.36)

    # Smooth zero-alpha border fade so decal edges are 100% invisible
    def smooth01(x):
        c = np.clip(x, 0.0, 1.0)
        return c * c * (3.0 - 2.0 * c)

    border = smooth01(u / 0.09) * smooth01((1.0 - u) / 0.09) * smooth01(v / 0.09) * smooth01((1.0 - v) / 0.09)
    alpha = alpha * border

    # Darkened compressed warm-taupe carpet pile RGB (sRGB)
    grain = np.clip(1.0 + rng.normal(0.0, 0.06, (res, res)).astype(np.float32), 0.84, 1.16)
    rgba = np.zeros((res, res, 4), dtype=np.float32)
    rgba[:, :, 0] = np.clip(0.31 * grain, 0.0, 1.0)
    rgba[:, :, 1] = np.clip(0.24 * grain, 0.0, 1.0)
    rgba[:, :, 2] = np.clip(0.18 * grain, 0.0, 1.0)
    rgba[:, :, 3] = alpha

    img = bpy.data.images.new("CarpetWearDecal_Tex", res, res, alpha=True)
    img.colorspace_settings.name = 'sRGB'
    img.pixels.foreach_set(rgba.ravel())
    img.pack()
    return _make_packed_image_mat("CarpetWearDecal", img, roughness=0.94, use_alpha=True)


# ---------------------------------------------------------------------------
# 1. Room Shell & Perimeter Stem-Wall Concrete Curbs
# ---------------------------------------------------------------------------
def build_room_shell(mats):
    """Builds exact interior garage shell + curbs + temporary Cycles outer light-blocker."""
    # Floor (Plush beige carpet, subdivided 12x16 for crisp lightmap/shading)
    create_uv_quad_t(
        "RoomFloor_Carpet",
        p_bl=(X_MIN, FLOOR_Y, Z_MAX),
        p_br=(X_MAX, FLOOR_Y, Z_MAX),
        p_tr=(X_MAX, FLOOR_Y, Z_MIN),
        p_tl=(X_MIN, FLOOR_Y, Z_MIN),
        mat=mats["CarpetFloor"],
        subdiv=10,
        baked=True,
    )

    # Ceiling (Taped & mudded off-white drywall at y = 2.88, facing -Y down)
    create_uv_quad_t(
        "RoomCeiling_Drywall",
        p_bl=(X_MIN, CEILING_Y, Z_MIN),
        p_br=(X_MAX, CEILING_Y, Z_MIN),
        p_tr=(X_MAX, CEILING_Y, Z_MAX),
        p_tl=(X_MIN, CEILING_Y, Z_MAX),
        mat=mats["DrywallCeiling"],
        subdiv=8,
        baked=True,
    )

    # North Wall (z = -4.25, facing +Z)
    create_uv_quad_t(
        "Wall_North",
        p_bl=(X_MIN, FLOOR_Y, Z_MIN),
        p_br=(X_MAX, FLOOR_Y, Z_MIN),
        p_tr=(X_MAX, CEILING_Y, Z_MIN),
        p_tl=(X_MIN, CEILING_Y, Z_MIN),
        mat=mats["DrywallWall"],
        subdiv=8,
        baked=True,
    )

    # South Wall (z = +4.25, facing -Z) — frames the 5.60 x 2.28 m roll-up garage door
    create_uv_quad_t(
        "Wall_South",
        p_bl=(X_MAX, FLOOR_Y, Z_MAX),
        p_br=(X_MIN, FLOOR_Y, Z_MAX),
        p_tr=(X_MIN, CEILING_Y, Z_MAX),
        p_tl=(X_MAX, CEILING_Y, Z_MAX),
        mat=mats["DrywallWall"],
        subdiv=6,
        baked=True,
    )

    # East Wall (x = +3.55, facing -X)
    create_uv_quad_t(
        "Wall_East",
        p_bl=(X_MAX, FLOOR_Y, Z_MIN),
        p_br=(X_MAX, FLOOR_Y, Z_MAX),
        p_tr=(X_MAX, CEILING_Y, Z_MAX),
        p_tl=(X_MAX, CEILING_Y, Z_MIN),
        mat=mats["DrywallWall"],
        subdiv=8,
        baked=True,
    )

    # West Wall (x = -2.85, facing +X)
    create_uv_quad_t(
        "Wall_West",
        p_bl=(X_MIN, FLOOR_Y, Z_MAX),
        p_br=(X_MIN, FLOOR_Y, Z_MIN),
        p_tr=(X_MIN, CEILING_Y, Z_MIN),
        p_tl=(X_MIN, CEILING_Y, Z_MAX),
        mat=mats["DrywallWall"],
        subdiv=8,
        baked=True,
    )

    # Concrete Perimeter Stem-Wall Curbs (#22)
    # North curb: h = 0.34 m, d = 0.08 m (z in [-4.25, -4.17])
    create_box_t(
        "Curb_North",
        (ROOM_W, 0.34, 0.08),
        (ROOM_CX, 0.17, Z_MIN + 0.04),
        bevel=0.005,
        mat=mats["ConcreteCurb"],
        uv_scale=0.6,
    )
    # West curb: h = 0.24 m, d = 0.06 m (x in [-2.85, -2.79])
    create_box_t(
        "Curb_West",
        (0.06, 0.24, ROOM_D - 0.08),
        (X_MIN + 0.03, 0.12, 0.04),
        bevel=0.004,
        mat=mats["ConcreteCurb"],
        uv_scale=0.6,
    )
    # East curb: h = 0.24 m, d = 0.06 m (x in [+3.49, +3.55])
    create_box_t(
        "Curb_East",
        (0.06, 0.24, ROOM_D - 0.08),
        (X_MAX - 0.03, 0.12, 0.04),
        bevel=0.004,
        mat=mats["ConcreteCurb"],
        uv_scale=0.6,
    )
    # Subtle drywall trim / baseboard corner strips along South jambs
    create_box_t(
        "SouthJamb_L",
        (0.10, 2.34, 0.08),
        (-2.48, 1.17, Z_MAX - 0.04),
        bevel=0.004,
        mat=mats["WhitePaintDoor"],
    )
    create_box_t(
        "SouthJamb_R",
        (0.10, 2.34, 0.08),
        (3.18, 1.17, Z_MAX - 0.04),
        bevel=0.004,
        mat=mats["WhitePaintDoor"],
    )

    # Temporary Cycles Outer Light-Blocker Shell (prevents ANY external ray leakage; deleted before GLB!)
    blocker_mat = mats["MatteBlack"]
    pad = 0.14
    create_box_t("TempBlocker_N", (ROOM_W + 0.6, CEILING_Y + 0.6, 0.08), (ROOM_CX, CEILING_Y * 0.5, Z_MIN - pad), bevel=0, mat=blocker_mat, baked=False, temp=True)
    create_box_t("TempBlocker_S", (ROOM_W + 0.6, CEILING_Y + 0.6, 0.08), (ROOM_CX, CEILING_Y * 0.5, Z_MAX + pad), bevel=0, mat=blocker_mat, baked=False, temp=True)
    create_box_t("TempBlocker_W", (0.08, CEILING_Y + 0.6, ROOM_D + 0.6), (X_MIN - pad, CEILING_Y * 0.5, ROOM_CZ), bevel=0, mat=blocker_mat, baked=False, temp=True)
    create_box_t("TempBlocker_E", (0.08, CEILING_Y + 0.6, ROOM_D + 0.6), (X_MAX + pad, CEILING_Y * 0.5, ROOM_CZ), bevel=0, mat=blocker_mat, baked=False, temp=True)
    create_box_t("TempBlocker_T", (ROOM_W + 0.6, 0.08, ROOM_D + 0.6), (ROOM_CX, CEILING_Y + pad, ROOM_CZ), bevel=0, mat=blocker_mat, baked=False, temp=True)
    create_box_t("TempBlocker_B", (ROOM_W + 0.6, 0.08, ROOM_D + 0.6), (ROOM_CX, FLOOR_Y - pad, ROOM_CZ), bevel=0, mat=blocker_mat, baked=False, temp=True)


# ---------------------------------------------------------------------------
# 2. North Wall (Photo 1 Hero Wall: Door, Steps, Coors Bottle, Tin Gallery, CRT TV)
# ---------------------------------------------------------------------------
def create_coors_bottle_3d(mats):
    """
    HERO 12mm thick beveled 3D Coors Light Blue Jays bottle cutout!
    Center (+1.12, 1.78, -4.232), 2.45m x 0.92m x 0.012m (exact 1024x384 aspect!), rotZ = +31 deg,
    mounted 15mm proud of North drywall. Traces exact alpha silhouette of coors_bottle_cutout.png
    so the 3D beveled MDF silhouette hugs the bottle + crinkled cap to sub-millimeter precision!
    """
    cx, cy, cz = 1.14, 1.85, Z_MIN + 0.016
    L = 2.42
    H = 0.90
    thick = 0.012
    tilt = 0.54  # +31 deg CCW looking at North wall (lower-left -> upper-right!)

    # Sample exact alpha envelope from coors_bottle_cutout.png if loaded!
    pts_top = []
    pts_bot = []
    img = load_tex("coors_bottle_cutout.png", 'sRGB')
    if img is not None and img.size[0] > 0 and img.size[1] > 0:
        iw, ih = img.size[0], img.size[1]
        px = np.empty(iw * ih * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        alpha = px.reshape(ih, iw, 4)[:, :, 3]  # row 0 = bottom (v=0), row ih-1 = top (v=1)
        # Find opaque column range
        col_has = np.where((alpha > 0.35).any(axis=0))[0]
        if col_has.size > 10:
            x_min, x_max = int(col_has[0]), int(col_has[-1])
            n_samp = 44
            xs = np.linspace(x_min, x_max, n_samp).astype(int)
            for xi in xs:
                ys = np.where(alpha[:, xi] > 0.35)[0]
                if ys.size < 2:
                    continue
                u = (xi + 0.5) / iw
                v_bot = (ys[0] + 0.5) / ih
                v_top = (ys[-1] + 0.5) / ih
                pts_top.append(((u - 0.5) * L, (v_top - 0.5) * H))
                pts_bot.append(((u - 0.5) * L, (v_bot - 0.5) * H))

    if len(pts_top) >= 8:
        pts_2d = pts_top + list(reversed(pts_bot))
    else:
        profile_u_r = [
            (0.025, 0.34), (0.06, 0.38), (0.48, 0.38), (0.56, 0.35),
            (0.64, 0.25), (0.76, 0.21), (0.84, 0.21), (0.89, 0.28),
            (0.95, 0.25), (0.985, 0.14),
        ]
        pts_2d = [((u - 0.5) * L, r * H) for u, r in profile_u_r] + [((u - 0.5) * L, -r * H) for u, r in reversed(profile_u_r)]

    mesh = bpy.data.meshes.new("CoorsBottleCutout3D")
    obj = bpy.data.objects.new("CoorsBottleCutout3D", mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mats["CoorsBottle"])
    obj.data.materials.append(mats["CoorsMdfEdge"])

    bm = bmesh.new()
    # Build in local (x=along bottle, y=outward thickness, z=height)
    # Back face at y=0, Front face at y=-thick (in Blender -Y is South/+Z into room!)
    v_back = [bm.verts.new(Vector((px, 0.0, pz))) for (px, pz) in pts_2d]
    v_front = [bm.verts.new(Vector((px, -thick, pz))) for (px, pz) in pts_2d]
    n = len(pts_2d)

    f_front = bm.faces.new(list(reversed(v_front)))
    f_front.material_index = 0
    f_back = bm.faces.new(v_back)
    f_back.material_index = 1

    side_faces = []
    for i in range(n):
        j = (i + 1) % n
        sf = bm.faces.new((v_front[i], v_back[i], v_back[j], v_front[j]))
        sf.material_index = 1
        side_faces.append(sf)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    # Subtle 2.2mm bevel around the front perimeter edge so it catches warm specular glints!
    front_edges = list(f_front.edges)
    bmesh.ops.bevel(bm, geom=front_edges, offset=0.0022, segments=2, affect='EDGES', clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    # Exact planar front-face UV mapping matching coors_bottle_cutout.png
    uv_layer = bm.loops.layers.uv.verify()
    for face in bm.faces:
        for loop in face.loops:
            co = loop.vert.co
            u = (co.x / L) + 0.5
            v = (co.z / H) + 0.5
            loop[uv_layer].uv = (max(0.0, min(1.0, u)), max(0.0, min(1.0, v)))

    bm.to_mesh(mesh)
    bm.free()
    ensure_uv_layer(mesh, "UVMap")
    set_smooth(obj, True)
    apply_weighted_normal(obj, weight=50, mode='FACE_AREA', keep_sharp=True)

    obj.location = t2b(cx, cy, cz)
    # In-plane North wall tilt +31 deg CCW -> Blender rotY = -0.54 rad
    obj.rotation_euler = Euler((0.0, -tilt, 0.0), 'XYZ')
    return register_obj(obj, baked=True)


def build_north_wall(mats):
    """Builds every North wall architectural & prop detail matching Photo 1 & #22."""
    nz = Z_MIN  # -4.25

    # --- 1. White Recessed Entry Door + Casing + Brass Knob + Door Plaques ---
    dx = -1.11
    door_bottom = 0.34  # Sits atop the 0.34m North concrete curb / top step!
    door_h = 2.02
    door_w = 0.84
    door_cy = door_bottom + door_h * 0.5  # 1.35

    # Outer mitered white door casing (0.06m wide, proud 0.045m)
    create_box_t("EntryDoor_CasingL", (0.065, door_h + 0.06, 0.045), (dx - door_w * 0.5 - 0.032, door_cy + 0.03, nz + 0.022), bevel=0.005, mat=mats["WhitePaintDoor"])
    create_box_t("EntryDoor_CasingR", (0.065, door_h + 0.06, 0.045), (dx + door_w * 0.5 + 0.032, door_cy + 0.03, nz + 0.022), bevel=0.005, mat=mats["WhitePaintDoor"])
    create_box_t("EntryDoor_CasingTop", (door_w + 0.13, 0.070, 0.050), (dx, door_bottom + door_h + 0.035, nz + 0.025), bevel=0.005, mat=mats["WhitePaintDoor"])
    # Door leaf recessed slightly inside casing
    create_box_t("EntryDoor_Leaf", (door_w, door_h, 0.032), (dx, door_cy, nz + 0.016), bevel=0.004, mat=mats["WhitePaintDoor"])
    # Molded raised 6-panel reliefs on door leaf
    for row_y, ph in [(0.74, 0.54), (1.36, 0.44), (1.92, 0.48)]:
        for side_x in (-0.20, +0.20):
            create_box_t(f"EntryDoor_Panel_{row_y:.2f}_{side_x:+.2f}", (0.28, ph, 0.008), (dx + side_x, row_y, nz + 0.034), bevel=0.003, mat=mats["WhitePaintDoor"])
    # Brass doorknob + deadbolt + rosette on right edge
    knob_x = dx + 0.35  # -0.76
    create_cyl_t("DoorKnob_Rosette", 0.032, 0.032, 0.010, (knob_x, 1.28, nz + 0.038), rot_t=(math.pi / 2, 0, 0), segs=16, mat=mats["BrassMetal"])
    create_cyl_t("DoorKnob_Stem", 0.011, 0.011, 0.042, (knob_x, 1.28, nz + 0.058), rot_t=(math.pi / 2, 0, 0), segs=12, mat=mats["BrassMetal"])
    create_cyl_t("DoorKnob_Ball", 0.026, 0.024, 0.032, (knob_x, 1.28, nz + 0.078), rot_t=(math.pi / 2, 0, 0), segs=16, mat=mats["BrassMetal"])
    create_cyl_t("DoorDeadbolt", 0.024, 0.024, 0.022, (knob_x, 1.40, nz + 0.042), rot_t=(math.pi / 2, 0, 0), segs=16, mat=mats["BrassMetal"])

    # Door art: Purple ornate scalloped Man Cave plaque + cream notice + red WARNING sign
    create_wall_art("Door_PurplePlaque", 'north', (dx, 1.72, nz + 0.038), 0.54, 0.72, mats["DoorPurplePlaque"], style='cutout', depth=0.008)
    create_wall_art("Door_CreamNotice", 'north', (dx, 1.15, nz + 0.038), 0.28, 0.16, mats["DoorCreamSign"], frame_mat=mats["WoodFrame"], style='frame', depth=0.012, uv_rect=(0.05, 0.78, 0.95, 0.97))
    create_wall_art("Door_RedSign", 'north', (dx, 0.88, nz + 0.038), 0.42, 0.28, mats["DoorRedSign"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.006)

    # --- 1b. White Wall Light-Switch Plate beside North Entry Door (Photo 1 detail!) ---
    # Cleanly positioned at x = -1.68, y = 1.24 (standard 48" switch height, clear of door casing & signs!)
    sw_x, sw_y = -1.68, 1.24
    create_box_t("North_LightSwitchPlate", (0.078, 0.120, 0.008), (sw_x, sw_y, nz + 0.004), bevel=0.0022, mat=mats["WallPlateWhite"])
    create_box_t("North_LightSwitchSlot", (0.011, 0.024, 0.005), (sw_x, sw_y, nz + 0.007), bevel=0.001, mat=mats["MatteBlack"])
    create_box_t("North_LightSwitchToggle", (0.009, 0.020, 0.018), (sw_x, sw_y + 0.003, nz + 0.014), rot_t=(-0.38, 0.0, 0.0), bevel=0.0018, mat=mats["WallPlateWhite"])
    for sy_off in (-0.032, +0.032):
        create_cyl_t(f"North_LightSwitchScrew_{sy_off:+.3f}", 0.0028, 0.0028, 0.004, (sw_x, sw_y + sy_off, nz + 0.0085), rot_t=(math.pi / 2, 0, 0), segs=8, mat=mats["WallPlateWhite"])

    # --- 2. 2 Cantilevered Concrete Entry Steps + Red Solo Cup ---
    # Upper step: x in [-1.67, -0.55], y=0.17..0.34, z=-4.17..-3.91
    create_box_t("Step_UpperBody", (1.10, 0.145, 0.24), (dx, 0.242, -4.05), bevel=0.005, mat=mats["ConcreteStep"])
    create_box_t("Step_UpperTread", (1.14, 0.032, 0.28), (dx, 0.324, -4.035), bevel=0.008, mat=mats["ConcreteStep"])
    # Lower step: y=0.00..0.17, z=-4.17..-3.65
    create_box_t("Step_LowerBody", (1.10, 0.140, 0.50), (dx, 0.070, -3.92), bevel=0.005, mat=mats["ConcreteStep"])
    create_box_t("Step_LowerTread", (1.14, 0.032, 0.54), (dx, 0.154, -3.905), bevel=0.008, mat=mats["ConcreteStep"])

    # Red Solo Cup sitting on upper step left corner (-1.55, 0.34..0.46, -3.96)
    create_cyl_t("SoloCup_StepBody", 0.031, 0.045, 0.118, (-1.55, 0.34 + 0.059, -3.96), segs=20, mat=mats["RedSoloPlastic"])
    create_cyl_t("SoloCup_StepRim", 0.047, 0.047, 0.009, (-1.55, 0.34 + 0.118, -3.96), segs=20, mat=mats["WhiteBox"])

    # --- 3. Blue Plastic Milk Crate (-1.92, 0.14, -3.94, rotY=0.08) ---
    mc_x, mc_z = -1.92, -3.94
    mc_rot = (0.0, 0.08, 0.0)
    # Bottom tray + 4 corner posts + top rim + slatted ribs for realistic open milk crate
    create_box_t("MilkCrate_Base", (0.34, 0.03, 0.34), (mc_x, 0.015, mc_z), rot_t=mc_rot, bevel=0.004, mat=mats["BlueCratePlastic"])
    create_box_t("MilkCrate_TopRim", (0.35, 0.038, 0.35), (mc_x, 0.262, mc_z), rot_t=mc_rot, bevel=0.004, mat=mats["BlueCratePlastic"])
    for cx_off in (-0.155, +0.155):
        for cz_off in (-0.155, +0.155):
            # Rotate offset by +0.08 around Y
            rx_o = cx_off * math.cos(0.08) + cz_off * math.sin(0.08)
            rz_o = -cx_off * math.sin(0.08) + cz_off * math.cos(0.08)
            create_box_t(f"MilkCrate_Post_{cx_off:+.2f}_{cz_off:+.2f}", (0.032, 0.25, 0.032), (mc_x + rx_o, 0.14, mc_z + rz_o), rot_t=mc_rot, bevel=0.003, mat=mats["BlueCratePlastic"])
    create_box_t("MilkCrate_MidBand", (0.34, 0.12, 0.34), (mc_x, 0.11, mc_z), rot_t=mc_rot, bevel=0.004, mat=mats["BlueCratePlastic"])

    # --- 4. Black Rectangular Rubber Floor Mat (-1.03, 0.006, -2.40) ---
    create_box_t("FloorMat_BlackRubber", (0.78, 0.012, 1.28), (-1.03, 0.006, -2.40), bevel=0.004, mat=mats["BlackRubberMat"])

    # --- 5. Above Door — Coca-Cola 5c Header ---
    create_wall_art("Sign_Coke5cHeader", 'north', (-1.11, 2.62, nz), 1.04, 0.34, mats["Coke5cHeader"], frame_mat=mats["BlackFrame"], style='frame', depth=0.026)

    # --- 6. NW Wall Left of Door (x = -2.85..-1.60) ---
    create_wall_art("NW_CokeVintageFrame", 'north', (-2.24, 2.40, nz), 0.88, 0.54, mats["NwCokeFramed"], frame_mat=mats["WoodFrame"], style='frame', depth=0.024)
    create_wall_art("NW_CokeSoldHere", 'north', (-2.24, 1.98, nz), 0.80, 0.14, mats["CokeSoldHere"], frame_mat=mats["TinEdgeMetal"], style='tin')
    # Black-framed "Hockey / Cold One" 4-bottle dry-erase board + marker tray lip
    create_wall_art("NW_HockeyWhiteboard", 'north', (-2.20, 1.62, nz), 1.10, 0.46, mats["WhiteboardHockey"], frame_mat=mats["BlackFrame"], style='frame', depth=0.022)
    create_box_t("NW_WhiteboardTray", (0.38, 0.016, 0.042), (-2.20, 1.385, nz + 0.025), bevel=0.003, mat=mats["BlackFrame"])
    create_wall_art("NW_PuckStopsHere", 'north', (-2.24, 1.28, nz), 0.80, 0.12, mats["PuckStopsHere"], frame_mat=mats["TinEdgeMetal"], style='tin')
    # Glossy red/orange hockey poster + small blue vertical sign
    create_wall_art("NW_RedHockeyPoster", 'north', (-2.24, 0.84, nz), 0.56, 0.68, mats["NwHockeyPoster"], frame_mat=mats["BlackFrame"], style='poster')
    create_wall_art("NW_SmallBlueSign", 'north', (-1.76, 0.96, nz), 0.22, 0.34, mats["NorthTinsUpper"], frame_mat=mats["TinEdgeMetal"], style='tin', uv_rect=(0.63, 0.46, 0.80, 0.98))

    # --- 7. Mario Lemieux #66 Portrait + 4-Tin Vertical Stack Below (x = -0.34) ---
    create_wall_art("N_Lemieux66", 'north', (-0.34, 2.44, nz), 0.42, 0.60, mats["LemieuxPrint"], frame_mat=mats["BlackFrame"], style='frame', depth=0.020)
    # Exact 4-tin stack from north_tins_left.png!
    create_wall_art("N_ColTin1", 'north', (-0.34, 1.98, nz), 0.36, 0.26, mats["NorthTinsLeft"], frame_mat=mats["TinEdgeMetal"], style='tin', uv_rect=(0.02, 0.74, 0.98, 0.99))
    create_wall_art("N_ColTin2", 'north', (-0.34, 1.69, nz), 0.36, 0.24, mats["NorthTinsLeft"], frame_mat=mats["TinEdgeMetal"], style='tin', uv_rect=(0.02, 0.49, 0.98, 0.72))
    create_wall_art("N_ColTin3", 'north', (-0.34, 1.42, nz), 0.36, 0.22, mats["NorthTinsLeft"], frame_mat=mats["TinEdgeMetal"], style='tin', uv_rect=(0.02, 0.25, 0.98, 0.47))
    create_wall_art("N_ColTin4", 'north', (-0.34, 1.15, nz), 0.34, 0.26, mats["NorthTinsLeft"], frame_mat=mats["TinEdgeMetal"], style='tin', uv_rect=(0.04, 0.01, 0.96, 0.23))

    # --- 8. HERO Giant Diagonal Coors Light Bottle Cutout + Beer Pour Splash ---
    create_coors_bottle_3d(mats)
    create_wall_art("N_CoorsBeerSplash", 'north', (2.18, 1.78, nz), 0.56, 0.68, mats["CoorsSplash"], style='cutout', depth=0.004)
    # Green/amber pouring mug cutout from bottom-left of north_tins_right.png
    create_wall_art("N_BeerMugTarget", 'north', (2.18, 1.24, nz), 0.26, 0.36, mats["BeerMugArt"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008, uv_rect=(0.00, 0.00, 0.15, 0.28))

    # --- 9. Penguins Yellow Street Sign + Horizontal Budweiser Bottle Cutout ---
    create_wall_art("N_PenguinsAve", 'north', (0.38, 1.07, nz), 0.92, 0.13, mats["PenguinsStreet"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.007)
    # Sculpted 3D horizontal bottle silhouette plaque (red label + gold cap)
    create_wall_art("N_BudweiserBottle", 'north', (1.36, 1.10, nz), 0.76, 0.15, mats["BudweiserRed"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008)
    create_box_t("N_BudweiserNeck", (0.14, 0.075, 0.010), (1.79, 1.10, nz + 0.006), bevel=0.003, mat=mats["BrassMetal"])

    # --- 10. Leaning Corrugated Brown Cardboard Box (+0.58, 0.47, -4.05, rotX=-9 deg) ---
    # 1.98m wide x 0.95m high x 0.08m thick, leaning cleanly below Penguins Ave street sign!
    cb_box = create_box_t(
        "CardboardBox_Body",
        (1.98, 0.95, 0.08),
        (0.58, 0.475, -4.05),
        rot_t=(-0.157, 0.0, 0.0),
        bevel=0.004,
        mat=mats["CardboardBox"],
    )
    # Override front (+Z in Three.js -> -Y in Blender) face UVs so cardboard_box.png maps 1:1 cleanly!
    bm = bmesh.new()
    bm.from_mesh(cb_box.data)
    uv_layer = bm.loops.layers.uv.verify()
    for f in bm.faces:
        if f.normal.y < -0.7:  # Front face facing South into the room
            for lp in f.loops:
                u = (lp.vert.co.x / 1.98) + 0.5
                v = (lp.vert.co.z / 0.95) + 0.5
                lp[uv_layer].uv = (max(0.0, min(1.0, u)), max(0.0, min(1.0, v)))
    bm.to_mesh(cb_box.data)
    bm.free()
    set_smooth(cb_box, True)
    apply_weighted_normal(cb_box, weight=50, mode='FACE_AREA', keep_sharp=True)

    # --- 11. Upper / Right Tin Gallery Matrix (pixel-verified UV slices from north_tins_upper & right!) ---
    upper_tins = [
        ("N_SepiaUpper",    0.12, 2.52, 0.42, 0.44, 'frame', "NorthTinsUpper", (0.01, 0.45, 0.19, 0.99)),
        ("N_SepiaLower",    0.12, 2.08, 0.34, 0.34, 'frame', "NorthTinsUpper", (0.01, 0.01, 0.17, 0.34)),
        ("N_JackDaniels",   0.60, 2.56, 0.38, 0.42, 'tin',   "NorthTinsUpper", (0.24, 0.47, 0.41, 0.99)),
        ("N_DarkRectMid",   0.58, 2.12, 0.30, 0.36, 'tin',   "NorthTinsUpper", (0.21, 0.02, 0.35, 0.43)),
        ("N_JimBeamTop",    1.04, 2.56, 0.38, 0.42, 'tin',   "NorthTinsUpper", (0.44, 0.47, 0.60, 0.99)),
        ("N_CoorsRedBlue",  1.02, 2.18, 0.46, 0.22, 'tin',   "NorthTinsUpper", (0.37, 0.13, 0.61, 0.42)),
        ("N_JaysBlueTin",   1.52, 2.56, 0.40, 0.42, 'tin',   "NorthTinsUpper", (0.63, 0.47, 0.80, 0.99)),
        ("N_BudweiserTop",  1.98, 2.56, 0.40, 0.42, 'tin',   "NorthTinsUpper", (0.82, 0.47, 0.99, 0.99)),
        ("N_JimBeamMid",    1.76, 1.44, 0.38, 0.24, 'tin',   "NorthTinsUpper", (0.64, 0.18, 0.84, 0.43)),
        ("N_TallBottleTin", 2.40, 2.56, 0.28, 0.42, 'tin',   "NorthTinsRight", (0.00, 0.80, 0.16, 1.00)),
        ("N_YellowBeerTin", 2.82, 2.56, 0.38, 0.42, 'tin',   "NorthTinsRight", (0.21, 0.80, 0.50, 1.00)),
        ("N_DarkWoodPlaque", 3.24, 2.56, 0.40, 0.42, 'frame', "NorthTinsRight", (0.57, 0.84, 0.93, 1.00)),
    ]
    for tname, tx, ty, tw, th, tstyle, mat_k, uv_r in upper_tins:
        f_mat = mats["WoodFrame"] if tstyle == 'frame' else mats["TinEdgeMetal"]
        create_wall_art(tname, 'north', (tx, ty, nz), tw, th, mats[mat_k], frame_mat=f_mat, style=tstyle, uv_rect=uv_r)

    # Right column (north_tins_right.png): round/red/arched tins + tall vintage "ICE" pin-up poster!
    create_wall_art("N_RightTin1",      'north', (2.74, 2.14, nz), 0.36, 0.34, mats["NorthTinsRight"], frame_mat=mats["TinEdgeMetal"], style='tin',    uv_rect=(0.18, 0.55, 0.48, 0.78))
    create_wall_art("N_RightTin2",      'north', (2.74, 1.74, nz), 0.36, 0.34, mats["NorthTinsRight"], frame_mat=mats["TinEdgeMetal"], style='tin',    uv_rect=(0.18, 0.31, 0.48, 0.54))
    create_wall_art("N_RightTin3",      'north', (2.74, 1.34, nz), 0.38, 0.34, mats["NorthTinsRight"], frame_mat=mats["TinEdgeMetal"], style='tin',    uv_rect=(0.21, 0.01, 0.53, 0.26))
    create_wall_art("N_IcePinupPoster", 'north', (3.24, 1.98, nz), 0.52, 0.78, mats["NorthTinsRight"], frame_mat=mats["BlackFrame"],   style='poster', uv_rect=(0.48, 0.37, 0.98, 0.83))
    create_wall_art("N_RightLowerSign", 'north', (3.24, 1.38, nz), 0.44, 0.32, mats["NorthTinsRight"], frame_mat=mats["WoodFrame"],    style='frame',  uv_rect=(0.56, 0.18, 0.93, 0.36))

    # --- 12. NE Corner Vintage 27" Silver CRT TV + Wooden Stand + Black 3-Way Floor Speaker ---
    tv_x, tv_z, tv_ry = 2.50, -3.84, -0.22
    # Wooden Corner TV Stand (0.76 x 0.46 x 0.48)
    create_box_t("TvStand_Top", (0.78, 0.036, 0.50), (tv_x, 0.442, tv_z), rot_t=(0, tv_ry, 0), bevel=0.005, mat=mats["DarkWoodStand"])
    create_box_t("TvStand_MidShelf", (0.72, 0.024, 0.44), (tv_x, 0.22, tv_z), rot_t=(0, tv_ry, 0), bevel=0.003, mat=mats["DarkWoodStand"])
    create_box_t("TvStand_Base", (0.74, 0.030, 0.46), (tv_x, 0.015, tv_z), rot_t=(0, tv_ry, 0), bevel=0.004, mat=mats["DarkWoodStand"])
    for sx_o in (-0.34, +0.34):
        rx_o = sx_o * math.cos(tv_ry)
        rz_o = -sx_o * math.sin(tv_ry)
        create_box_t(f"TvStand_Side_{sx_o:+.2f}", (0.032, 0.42, 0.44), (tv_x + rx_o, 0.225, tv_z + rz_o), rot_t=(0, tv_ry, 0), bevel=0.003, mat=mats["DarkWoodStand"])
    # Black VCR/DVD box tucked on shelf
    create_box_t("TvStand_VCR", (0.42, 0.085, 0.28), (tv_x, 0.275, tv_z + 0.02), rot_t=(0, tv_ry, 0), bevel=0.004, mat=mats["MatteBlack"])

    # 27" Silver CRT TV (beveled silver front bezel, tapered rear CRT tube housing, curved dark glass screen)
    tv_cy = 0.74
    create_box_t("CrtTv_FrontChassis", (0.72, 0.56, 0.26), (tv_x, tv_cy, tv_z + 0.08), rot_t=(0, tv_ry, 0), bevel=0.022, segs=3, mat=mats["SilverCrtPlastic"])
    create_box_t("CrtTv_RearTube", (0.46, 0.38, 0.28), (tv_x + 0.04, tv_cy + 0.02, tv_z - 0.14), rot_t=(0, tv_ry, 0), bevel=0.025, mat=mats["MatteBlack"])
    # Dark recessed screen bezel + convex curved CrtGlass screen
    fx = math.sin(tv_ry)
    fz = math.cos(tv_ry)
    create_box_t("CrtTv_Bezel", (0.60, 0.44, 0.03), (tv_x + fx * 0.205, tv_cy + 0.025, tv_z + 0.08 + fz * 0.205), rot_t=(0, tv_ry, 0), bevel=0.008, mat=mats["MatteBlack"])
    # Curved spherical-bulge CRT glass mesh
    crt_mesh = bpy.data.meshes.new("CrtTv_GlassScreen")
    crt_obj = bpy.data.objects.new("CrtTv_GlassScreen", crt_mesh)
    bpy.context.collection.objects.link(crt_obj)
    bm = bmesh.new()
    bmesh.ops.create_grid(bm, x_segments=10, y_segments=8, size=0.5)
    for v in bm.verts:
        nx_u = v.co.x * 2.0  # -1..1
        nz_u = v.co.y * 2.0  # -1..1
        bulge = 0.026 * max(0.0, 1.0 - 0.55 * (nx_u * nx_u + nz_u * nz_u))
        # Map to local (X=width 0.54, Y=-bulge toward South, Z=height 0.39)
        v.co = Vector((nx_u * 0.27, -bulge, nz_u * 0.195))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(crt_mesh)
    bm.free()
    add_box_uv(crt_obj, 1.0)
    set_smooth(crt_obj, True)
    crt_obj.data.materials.append(mats["CrtGlass"])
    crt_obj.location = t2b(tv_x + fx * 0.215, tv_cy + 0.025, tv_z + 0.08 + fz * 0.215)
    crt_obj.rotation_euler = Euler((0.0, 0.0, tv_ry), 'XYZ')
    register_obj(crt_obj, baked=True)

    # Tall Black 3-Way Floor Speaker (+3.24, 0.42, -3.76, rotY=-0.35) + sub box
    sp_x, sp_z, sp_ry = 3.24, -3.76, -0.35
    create_box_t("FloorSpeaker_Cabinet", (0.38, 0.84, 0.34), (sp_x, 0.42, sp_z), rot_t=(0, sp_ry, 0), bevel=0.008, mat=mats["MatteBlack"])
    sfx, sfz = math.sin(sp_ry), math.cos(sp_ry)
    for wy, wr in [(0.24, 0.125), (0.50, 0.115), (0.70, 0.055)]:
        create_cyl_t(f"FloorSpeaker_Ring_{wy:.2f}", wr, wr, 0.014, (sp_x + sfx * 0.172, wy, sp_z + sfz * 0.172), rot_t=(math.pi / 2, sp_ry, 0), segs=20, mat=mats["UtilityGrey"])
        create_cyl_t(f"FloorSpeaker_Cone_{wy:.2f}", wr * 0.86, wr * 0.34, 0.018, (sp_x + sfx * 0.175, wy, sp_z + sfz * 0.175), rot_t=(math.pi / 2, sp_ry, 0), segs=20, mat=mats["SpeakerCone"])
    create_box_t("FloorSpeaker_SubBox", (0.32, 0.36, 0.30), (3.22, 0.18, -3.28), rot_t=(0, -0.18, 0), bevel=0.006, mat=mats["MatteBlack"])


# ---------------------------------------------------------------------------
# 3. East Wall (Photo 2 Hero Wall: Beer Pong Table, Wood Planks, Cyan Fridge, Dartboard, Shop Vac)
# ---------------------------------------------------------------------------
def build_east_wall(mats):
    """Builds every East wall architectural & prop detail matching Photo 2 & #22."""
    ex = X_MAX  # +3.55

    # --- 1. HERO Custom High-Gloss Beer Pong Table (+2.07, 0, -1.05 | 0.90 x 2.50, top y=0.76) ---
    pt_x, pt_z = 2.07, -1.05
    pt_w, pt_l = 0.90, 2.50
    pt_h = 0.76
    top_t = 0.045

    # Exposed raw plywood perimeter core
    create_box_t("BeerPongTable_Core", (pt_w, top_t, pt_l), (pt_x, pt_h - top_t * 0.5, pt_z), bevel=0.004, mat=mats["PlywoodRim"], grain_axis='Y')

    # High-gloss clearcoated painted tabletop surface (PongTableGloss)
    # Option B un-mirrored orientation matching Photo 2 exact layout:
    # u=0 (Red 'K') at South (+Z), u=1 (Blue 'Z') at North (-Z); v=0 at East (+X), v=1 at West (-X)!
    # Cross product (BR-BL) x (TL-BL) points straight +Y UP (100% un-mirrored!)
    create_uv_quad_t(
        "BeerPongTable_TopGloss",
        p_bl=(pt_x + pt_w * 0.5 - 0.008, pt_h + 0.0008, pt_z + pt_l * 0.5 - 0.008),  # East-South -> (0,0)
        p_br=(pt_x + pt_w * 0.5 - 0.008, pt_h + 0.0008, pt_z - pt_l * 0.5 + 0.008),  # East-North -> (1,0)
        p_tr=(pt_x - pt_w * 0.5 + 0.008, pt_h + 0.0008, pt_z - pt_l * 0.5 + 0.008),  # West-North -> (1,1)
        p_tl=(pt_x - pt_w * 0.5 + 0.008, pt_h + 0.0008, pt_z + pt_l * 0.5 - 0.008),  # West-South -> (0,1)
        mat=mats["PongTableGloss"],
        subdiv=6,
        baked=True,
    )

    # Under-table apron & sturdy matte-black sawhorse/folding A-frame legs (visible in Photo 2!)
    create_box_t("BeerPongTable_ApronW", (0.04, 0.055, pt_l - 0.24), (pt_x - 0.34, pt_h - top_t - 0.028, pt_z), bevel=0.003, mat=mats["DarkWoodStand"])
    create_box_t("BeerPongTable_ApronE", (0.04, 0.055, pt_l - 0.24), (pt_x + 0.34, pt_h - top_t - 0.028, pt_z), bevel=0.003, mat=mats["DarkWoodStand"])
    for leg_z in (pt_z - 0.88, pt_z + 0.88):
        # Wide A-frame sawhorse legs splayed slightly in Z & X
        create_box_t(f"PongLeg_TopBeam_{leg_z:+.2f}", (0.76, 0.05, 0.08), (pt_x, pt_h - top_t - 0.03, leg_z), bevel=0.004, mat=mats["MatteBlack"])
        for side_x, tilt_z in ((-0.34, 0.09), (+0.34, -0.09)):
            create_box_t(f"PongLeg_Post_{leg_z:+.2f}_{side_x:+.2f}", (0.055, 0.72, 0.09), (pt_x + side_x, 0.355, leg_z), rot_t=(0, 0, tilt_z), bevel=0.004, mat=mats["MatteBlack"])
        create_box_t(f"PongLeg_Crossbar_{leg_z:+.2f}", (0.68, 0.045, 0.045), (pt_x, 0.22, leg_z), bevel=0.003, mat=mats["MatteBlack"])
    # Subtle low storage tote tucked cleanly under far north-east end (keeps cyan floor glow wide open!)
    create_box_t("PongTable_UnderBox", (0.34, 0.26, 0.38), (pt_x + 0.18, 0.13, pt_z - 0.82), rot_t=(0, -0.08, 0), bevel=0.006, mat=mats["DarkWoodStand"])

    # --- 1b. Storytelling Clutter on K R A Z Beer Pong Table (5 Red Solo Cups + 2 Ping-Pong Balls, X > 1.55m!) ---
    def add_table_solo_cup(cname, cx_c, cz_c, yaw=0.0):
        """Builds a hollow-looking tapered Red Solo Cup with rolled white lip & white inner liner."""
        cup_y0 = pt_h + 0.0012  # Resting flush on gloss tabletop (0.7612m)
        cup_h = 0.116
        # Tapered red outer wall + solid bottom
        create_cyl_t(f"{cname}_Outer", 0.029, 0.044, cup_h, (cx_c, cup_y0 + cup_h * 0.5, cz_c), rot_t=(0, yaw, 0), segs=22, mat=mats["RedSoloPlastic"], cap_ends=False)
        create_cyl_t(f"{cname}_Base", 0.029, 0.029, 0.004, (cx_c, cup_y0 + 0.002, cz_c), segs=18, mat=mats["RedSoloPlastic"])
        # Subtle signature Solo-cup horizontal grip rings
        create_cyl_t(f"{cname}_Rib1", 0.0355, 0.0365, 0.007, (cx_c, cup_y0 + 0.044, cz_c), segs=22, mat=mats["RedSoloPlastic"], cap_ends=False)
        create_cyl_t(f"{cname}_Rib2", 0.0402, 0.0412, 0.007, (cx_c, cup_y0 + 0.082, cz_c), segs=22, mat=mats["RedSoloPlastic"], cap_ends=False)
        # Rolled white drinking lip + recessed white inner wall (inverted normals facing inward!)
        create_cyl_t(f"{cname}_Rim", 0.0455, 0.0455, 0.007, (cx_c, cup_y0 + cup_h - 0.001, cz_c), segs=22, mat=mats["SoloCupWhite"], cap_ends=False)
        inner = create_cyl_t(f"{cname}_Inner", 0.0275, 0.0422, cup_h - 0.004, (cx_c, cup_y0 + cup_h * 0.5 + 0.001, cz_c), segs=22, mat=mats["SoloCupWhite"], cap_ends=False)
        bm_in = bmesh.new()
        bm_in.from_mesh(inner.data)
        bmesh.ops.reverse_faces(bm_in, faces=bm_in.faces)
        bm_in.to_mesh(inner.data)
        bm_in.free()
        set_smooth(inner, True)
        create_cyl_t(f"{cname}_InnerBot", 0.0275, 0.0275, 0.003, (cx_c, cup_y0 + 0.005, cz_c), segs=18, mat=mats["SoloCupWhite"])

    # North end 3-cup triangle + casual rinse cup + South end lone cup (leaves center R/A cyan reflection open!)
    pong_cups = [
        ("PongCup_N1", 2.04, -2.02, 0.2),
        ("PongCup_N2", 2.15, -2.11, 1.1),
        ("PongCup_N3", 1.94, -2.12, 2.4),
        ("PongCup_Rinse", 2.34, -1.70, 0.7),
        ("PongCup_S1", 1.92, -0.06, 1.8),
    ]
    for cname, cx_c, cz_c, cyaw in pong_cups:
        add_table_solo_cup(cname, cx_c, cz_c, yaw=cyaw)

    # 2 smooth matte-white 40mm ping-pong balls resting on the Beer Pong tabletop (X > 1.8m!)
    pp_r = 0.020
    create_sphere_t("PongBall_0", pp_r, (1.84, pt_h + 0.001 + pp_r, -1.86), segs=18, rings=12, mat=mats["PingPongBall"])
    create_sphere_t("PongBall_1", pp_r, (2.26, pt_h + 0.001 + pp_r, -0.22), segs=18, rings=12, mat=mats["PingPongBall"])

    # --- 2. HERO Reclaimed Horizontal Weathered Pallet-Wood Accent Wall (11 real 3D planks!) ---
    # z in [-2.25, +1.25], y in [0.36, 1.72], ragged uneven ends just like Photo 2!
    plank_specs = [
        # (z_start, z_end, thick, stain_key)
        (-2.05, +1.05, 0.022, "WoodPlank_Walnut"),
        (-1.88, +1.18, 0.018, "WoodPlank_Cedar"),
        (-2.18, +1.30, 0.024, "WoodPlank_DarkOak"),
        (-1.95, +0.96, 0.019, "WoodPlank_Honey"),
        (-2.25, +1.24, 0.022, "WoodPlank_Walnut"),
        (-2.02, +1.08, 0.017, "WoodPlank_DarkOak"),
        (-2.22, +1.16, 0.023, "WoodPlank_Cedar"),
        (-1.90, +0.92, 0.020, "WoodPlank_Walnut"),
        (-2.14, +1.22, 0.022, "WoodPlank_Honey"),
        (-2.00, +1.02, 0.018, "WoodPlank_DarkOak"),
        (-2.20, +1.12, 0.021, "WoodPlank_Cedar"),
    ]
    plank_h = 0.118
    plank_gap = 0.006
    for idx, (zs, ze, pth, st_key) in enumerate(plank_specs):
        py = 0.41 + idx * (plank_h + plank_gap)
        plen = ze - zs
        pcz = 0.5 * (zs + ze)
        create_box_t(
            f"WoodPlank_{idx:02d}",
            (pth, plank_h, plen),
            (ex - pth * 0.5, py, pcz),
            bevel=0.0028,
            mat=mats[st_key],
            uv_scale=0.55,
            uv_offset=(idx * 0.13, idx * 0.21),
            grain_axis='Y',
        )

    # --- 3. HERO Glowing Icy-Cyan Glass-Door Mini-Fridge (+3.21, 0..1.06, -0.95) ---
    # Tall 1.06m beverage fridge so upper ~28cm of blazing cyan window shines directly above the
    # 0.76m Beer Pong tabletop (just like Photo 2!) and reflects vividly across K R A Z!
    fx, fz = 3.21, -0.95
    fw, fh, fd = 0.54, 1.06, 0.58  # X=depth from wall, Y=height, Z=width along wall!
    wall_t = 0.042
    # Leveling rubber feet
    for ox in (-0.21, +0.21):
        for oz in (-0.23, +0.23):
            create_cyl_t(f"Fridge_Foot_{ox:+.2f}_{oz:+.2f}", 0.022, 0.024, 0.025, (fx + ox, 0.0125, fz + oz), segs=12, mat=mats["MatteBlack"])
    # Hollow matte-black outer shell (back, top, bottom, North side, South side)
    create_box_t("Fridge_BackShell", (wall_t, fh - 0.02, fd), (fx + fw * 0.5 - wall_t * 0.5, 0.02 + (fh - 0.02) * 0.5, fz), bevel=0.005, mat=mats["BlackMetalCab"])
    create_box_t("Fridge_TopShell", (fw, wall_t, fd), (fx, fh - wall_t * 0.5, fz), bevel=0.008, mat=mats["BlackMetalCab"])
    create_box_t("Fridge_BotShell", (fw, wall_t, fd), (fx, 0.02 + wall_t * 0.5, fz), bevel=0.006, mat=mats["BlackMetalCab"])
    create_box_t("Fridge_SideN", (fw, fh - 0.02, wall_t), (fx, 0.02 + (fh - 0.02) * 0.5, fz - fd * 0.5 + wall_t * 0.5), bevel=0.006, mat=mats["BlackMetalCab"])
    create_box_t("Fridge_SideS", (fw, fh - 0.02, wall_t), (fx, 0.02 + (fh - 0.02) * 0.5, fz + fd * 0.5 - wall_t * 0.5), bevel=0.006, mat=mats["BlackMetalCab"])

    # Glowing icy-cyan interior liner & blazing top LED bar (EXCLUDED from UV2 lightmap bake!)
    in_w = fd - 2 * wall_t - 0.006   # ~0.49
    in_h = fh - 0.02 - 2 * wall_t - 0.006  # ~0.95
    in_d = fw - wall_t - 0.04
    in_cy = 0.02 + wall_t + in_h * 0.5
    create_box_t("Fridge_GlowBack", (0.012, in_h, in_w), (fx + fw * 0.5 - wall_t - 0.008, in_cy, fz), bevel=0.002, mat=mats["FridgeGlow"], baked=False)
    create_box_t("Fridge_GlowTop", (in_d, 0.012, in_w), (fx + 0.01, fh - wall_t - 0.008, fz), bevel=0.002, mat=mats["FridgeGlow"], baked=False)
    create_box_t("Fridge_GlowBot", (in_d, 0.012, in_w), (fx + 0.01, 0.02 + wall_t + 0.008, fz), bevel=0.002, mat=mats["FridgeGlow"], baked=False)
    create_box_t("Fridge_GlowSideN", (in_d, in_h, 0.010), (fx + 0.01, in_cy, fz - in_w * 0.5 + 0.006), bevel=0.002, mat=mats["FridgeGlow"], baked=False)
    create_box_t("Fridge_GlowSideS", (in_d, in_h, 0.010), (fx + 0.01, in_cy, fz + in_w * 0.5 - 0.006), bevel=0.002, mat=mats["FridgeGlow"], baked=False)
    # Super-bright upper front LED lightbar (at y ~ 0.99m, shining straight onto K R A Z!)
    create_box_t("Fridge_LedBar", (0.028, 0.022, in_w - 0.04), (fx - fw * 0.5 + 0.075, fh - wall_t - 0.022, fz), bevel=0.004, mat=mats["FridgeLedBar"], baked=False)

    # 3 Chrome Wire-Grid Shelves + Stocked 3D Beer & Soda Cans + Bottles!
    can_mats = [mats["CanSilver"], mats["CanBlue"], mats["CanRed"], mats["CanGreen"]]
    for shelf_idx, sy in enumerate((0.32, 0.58, 0.80)):
        # Front & back rail + wire bars
        create_box_t(f"Fridge_ShelfF_{shelf_idx}", (0.010, 0.010, in_w - 0.02), (fx - fw * 0.5 + 0.08, sy, fz), bevel=0.002, mat=mats["ChromeMetal"])
        create_box_t(f"Fridge_ShelfB_{shelf_idx}", (0.010, 0.010, in_w - 0.02), (fx + fw * 0.5 - 0.08, sy, fz), bevel=0.002, mat=mats["ChromeMetal"])
        for wi in range(7):
            wz = fz - 0.20 + wi * (0.40 / 6.0)
            create_box_t(f"Fridge_Wire_{shelf_idx}_{wi}", (in_d - 0.06, 0.005, 0.005), (fx + 0.02, sy, wz), bevel=0.001, mat=mats["ChromeMetal"])
        # Stock cans along each shelf
        for ci in range(5):
            cz_can = fz - 0.16 + ci * 0.080
            cx_can = fx - 0.04 + (ci % 2) * 0.085
            cm = can_mats[(ci + shelf_idx * 2) % len(can_mats)]
            create_cyl_t(f"Fridge_Can_{shelf_idx}_{ci}", 0.032, 0.032, 0.122, (cx_can, sy + 0.066, cz_can), segs=14, mat=cm)
    # 2 tall brown glass bottles on bottom floor of fridge
    for bi, bz_b in enumerate((fz - 0.12, fz + 0.08)):
        create_cyl_t(f"Fridge_BottleBody_{bi}", 0.033, 0.033, 0.14, (fx + 0.04, 0.08 + 0.07, bz_b), segs=14, mat=mats["BottleBrown"])
        create_cyl_t(f"Fridge_BottleNeck_{bi}", 0.030, 0.014, 0.08, (fx + 0.04, 0.08 + 0.18, bz_b), segs=14, mat=mats["BottleBrown"])

    # Front Black Framed Glass Door + Handle + Transparent FridgeGlass Pane!
    door_x = fx - fw * 0.5 - 0.016
    dfw = 0.048
    create_box_t("FridgeDoor_FrameT", (0.032, dfw, fd), (door_x, fh - dfw * 0.5, fz), bevel=0.005, mat=mats["BlackMetalCab"])
    create_box_t("FridgeDoor_FrameB", (0.032, dfw, fd), (door_x, 0.02 + dfw * 0.5, fz), bevel=0.005, mat=mats["BlackMetalCab"])
    create_box_t("FridgeDoor_FrameN", (0.032, fh - 0.02, dfw), (door_x, 0.02 + (fh - 0.02) * 0.5, fz - fd * 0.5 + dfw * 0.5), bevel=0.005, mat=mats["BlackMetalCab"])
    create_box_t("FridgeDoor_FrameS", (0.032, fh - 0.02, dfw), (door_x, 0.02 + (fh - 0.02) * 0.5, fz + fd * 0.5 - dfw * 0.5), bevel=0.005, mat=mats["BlackMetalCab"])
    # Vertical brushed-aluminum handle on South side of door
    create_cyl_t("FridgeDoor_Handle", 0.010, 0.010, 0.40, (door_x - 0.035, 0.66, fz + fd * 0.5 - 0.028), segs=12, mat=mats["ChromeMetal"])
    create_box_t("FridgeDoor_HandleTop", (0.035, 0.016, 0.016), (door_x - 0.020, 0.85, fz + fd * 0.5 - 0.028), bevel=0.002, mat=mats["ChromeMetal"])
    create_box_t("FridgeDoor_HandleBot", (0.035, 0.016, 0.016), (door_x - 0.020, 0.47, fz + fd * 0.5 - 0.028), bevel=0.002, mat=mats["ChromeMetal"])
    # Crystal-clear transparent reflective glass pane (EXCLUDED from UV2 lightmap bake!)
    create_box_t(
        "FridgeDoor_GlassPane",
        (0.006, fh - 0.02 - 2 * dfw + 0.01, fd - 2 * dfw + 0.01),
        (door_x, 0.02 + (fh - 0.02) * 0.5, fz),
        bevel=0.0,
        mat=mats["FridgeGlass"],
        baked=False,
    )

    # --- 3b. East Baseboard Wall Outlet + Neat Black Mini-Fridge Power Cord ---
    out_ez = -1.46
    create_box_t("East_OutletPlate", (0.008, 0.118, 0.074), (ex - 0.004, 0.34, out_ez), bevel=0.002, mat=mats["WallPlateWhite"])
    for oy_off in (-0.025, +0.025):
        create_box_t(f"East_OutletSocket_{oy_off:+.3f}", (0.006, 0.028, 0.032), (ex - 0.008, 0.34 + oy_off, out_ez), bevel=0.001, mat=mats["MatteBlack"])
    create_box_t("Fridge_PowerPlug", (0.028, 0.026, 0.022), (ex - 0.022, 0.315, out_ez), bevel=0.003, mat=mats["PowerCordRubber"])
    fridge_cord_pts = [
        (3.43, 0.09, -1.16),
        (3.45, 0.13, -1.23),
        (3.47, 0.23, -1.30),
        (3.48, 0.27, -1.37),
        (3.49, 0.28, -1.42),
        (3.52, 0.315, out_ez),
    ]
    create_cable_tube_t("Fridge_PowerCord", fridge_cord_pts, radius=0.0055, segs=8, mat=mats["PowerCordRubber"])

    # --- 4. Beer Pong Posters Mounted Proud on Reclaimed Wood Planks (x = +3.525) ---
    plank_face_x = ex - 0.024
    create_wall_art("E_PongHouseRules", 'east', (plank_face_x, 1.24, -1.58), 0.54, 0.72, mats["PongHouseRules"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008)
    create_wall_art("E_PongCupSign", 'east', (plank_face_x, 1.44, -0.60), 0.76, 0.54, mats["PongCupSign"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008)
    create_wall_art("E_PongRacks", 'east', (plank_face_x, 1.18, +0.38), 0.64, 0.80, mats["PongRacks"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008)
    create_wall_art("E_CokeRedStrip", 'east', (plank_face_x, 0.64, +0.38), 0.54, 0.16, mats["CokeRedStrip"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008)

    # Hanging black & yellow sports helmet on wall peg (+3.44, 1.46, +1.18)
    create_cyl_t("E_HelmetShell", 0.115, 0.095, 0.18, (ex - 0.11, 1.46, 1.18), rot_t=(0, 0, math.pi / 2), segs=18, mat=mats["MatteBlack"])
    create_box_t("E_HelmetStripe", (0.14, 0.17, 0.045), (ex - 0.12, 1.47, 1.18), bevel=0.008, mat=mats["YellowAccent"])

    # --- 5. Upper Movie Poster Row (y ≈ 2.28, x = +3.55) ---
    # 4 dark thriller/action posters using exact manifest UV slices across east_posters_left.png
    dark_uv_slices = [(0.01, 0.235), (0.255, 0.475), (0.505, 0.725), (0.755, 0.99)]
    for pi, (pz, (u0, u1)) in enumerate(zip((-3.45, -2.82, -2.18, -1.52), dark_uv_slices)):
        create_wall_art(f"E_DarkPoster_{pi}", 'east', (ex, 2.26, pz), 0.56, 0.78, mats["EastPostersLeft"], frame_mat=mats["BlackFrame"], style='poster', depth=0.006, uv_rect=(u0, 0.02, u1, 0.98))

    create_wall_art("E_PepsiChalkboard", 'east', (ex, 2.26, -0.85), 0.52, 0.70, mats["PepsiChalkboard"], frame_mat=mats["BlackFrame"], style='frame', depth=0.020)
    create_wall_art("E_BarPosterMid", 'east', (ex, 2.26, -0.22), 0.48, 0.68, mats["NorthTinsRight"], frame_mat=mats["WoodFrame"], style='frame', depth=0.018, uv_rect=(0.02, 0.30, 0.48, 0.88))
    create_wall_art("E_Scarface", 'east', (ex, 2.34, +0.58), 0.94, 0.64, mats["EastScarface"], frame_mat=mats["BlackFrame"], style='poster', depth=0.006)
    create_wall_art("E_BrownCokePlaque", 'east', (ex, 1.82, +0.62), 0.58, 0.20, mats["BrownCokePlaque"], frame_mat=mats["WoodFrame"], style='tin', depth=0.010)
    create_wall_art("E_Anchorman", 'east', (ex, 2.24, +1.55), 0.78, 1.00, mats["EastAnchorman"], frame_mat=mats["BlackFrame"], style='poster', depth=0.006)
    create_wall_art("E_Borat", 'east', (ex, 2.24, +2.55), 0.68, 0.96, mats["EastBorat"], frame_mat=mats["BlackFrame"], style='poster', depth=0.006)

    # --- 6. Utility Table + Spray Bottles + Dartboard Zone + Hanging Medal + Shop Vac ---
    # Utility grey table (+3.24, 0.39, -2.55, 0.54 x 0.78 x 1.05)
    create_box_t("E_UtilityTableTop", (0.54, 0.036, 1.05), (3.24, 0.762, -2.55), bevel=0.004, mat=mats["UtilityGrey"])
    for lx in (3.00, 3.46):
        for lz in (-3.02, -2.08):
            create_box_t(f"E_UtilLeg_{lx:.2f}_{lz:.2f}", (0.04, 0.74, 0.04), (lx, 0.37, lz), bevel=0.003, mat=mats["MatteBlack"])
    create_box_t("E_UtilityShelf", (0.48, 0.025, 0.98), (3.24, 0.22, -2.55), bevel=0.003, mat=mats["UtilityGrey"])
    # 3 small spray/cleaning bottles on utility table (visible left of fridge in Photo 2!)
    create_cyl_t("E_SprayBottle1", 0.032, 0.028, 0.18, (3.14, 0.87, -2.26), segs=14, mat=mats["WhiteBox"])
    create_cyl_t("E_SprayBottle2", 0.028, 0.022, 0.16, (3.20, 0.86, -2.38), segs=14, mat=mats["CanBlue"])
    create_cyl_t("E_SprayBottle3", 0.030, 0.026, 0.15, (3.12, 0.855, -2.48), segs=14, mat=mats["CanGreen"])

    # Vertical sculpted 3D amber beer bottle wall sign & vintage "Enjoy Cold Beer" sign left of wood planks
    create_box_t("E_VertBottleBody", (0.014, 0.44, 0.17), (ex - 0.010, 1.32, -3.78), bevel=0.005, mat=mats["AmberBottleSign"])
    create_box_t("E_VertBottleLabel", (0.016, 0.22, 0.15), (ex - 0.012, 1.34, -3.78), bevel=0.002, mat=mats["YellowAccent"])
    create_box_t("E_VertBottleNeck", (0.014, 0.26, 0.075), (ex - 0.010, 1.66, -3.78), bevel=0.004, mat=mats["AmberBottleSign"])
    create_box_t("E_VertBottleCap", (0.016, 0.055, 0.088), (ex - 0.011, 1.81, -3.78), bevel=0.003, mat=mats["BrassMetal"])
    create_wall_art("E_EnjoyColdBeer", 'east', (ex, 1.50, -3.02), 0.72, 0.46, mats["NorthTinsLeft"], frame_mat=mats["TinEdgeMetal"], style='tin', depth=0.008, uv_rect=(0.02, 0.74, 0.98, 0.99))

    # Corkboard + Real 3D Cylindrical Bristle Dartboard + Hanging Medal!
    create_wall_art("E_Corkboard", 'east', (ex, 1.24, +2.15), 1.20, 0.72, mats["CorkBoard"], frame_mat=mats["WoodFrame"], style='frame', depth=0.024)
    # 3D Bristle Dartboard cylinder facing -X
    db_y, db_z = 1.26, +1.92
    create_cyl_t("E_DartboardRim", 0.232, 0.232, 0.042, (ex - 0.044, db_y, db_z), rot_t=(0, 0, math.pi / 2), segs=32, mat=mats["MatteBlack"])
    # UV-mapped circular dartboard face quad facing -X
    db_mesh = bpy.data.meshes.new("E_DartboardFace")
    db_obj = bpy.data.objects.new("E_DartboardFace", db_mesh)
    bpy.context.collection.objects.link(db_obj)
    bm = bmesh.new()
    segs = 32
    r_db = 0.222
    verts = []
    for i in range(segs):
        ang = (2.0 * math.pi * i) / segs
        # East wall facing -X: Z is right, Y is up
        pz = db_z + r_db * math.cos(ang)
        py = db_y + r_db * math.sin(ang)
        verts.append(bm.verts.new(t2b(ex - 0.067, py, pz)))
    # Winding for normal pointing strictly -X (into the room! In Blender: (0,-r,0) x (0,0,+r) = (-r^2, 0, 0)!)
    f = bm.faces.new(verts)
    f.normal_update()
    assert f.normal.x < -0.9, f"Dartboard face normal wrong: {f.normal}"
    uv_layer = bm.loops.layers.uv.verify()
    for lp in f.loops:
        # Map cleanly to [0,1] circle (East wall looking +X: +Z is Right -> u, +Y is Up -> v!)
        tz_v = -lp.vert.co.y
        ty_v = lp.vert.co.z
        u = 0.5 + (tz_v - db_z) / (2.0 * r_db)
        v = 0.5 + (ty_v - db_y) / (2.0 * r_db)
        lp[uv_layer].uv = (u, v)
    bm.to_mesh(db_mesh)
    bm.free()
    ensure_uv_layer(db_mesh, "UVMap")
    db_obj.data.materials.append(mats["Dartboard"])
    register_obj(db_obj, baked=True)
    # 3 tiny darts stuck in dartboard
    for di, (dy_o, dz_o, dcol) in enumerate([(0.02, 0.01, "RedSoloPlastic"), (-0.05, 0.08, "CanBlue"), (0.09, -0.04, "YellowAccent")]):
        create_cyl_t(f"E_Dart_{di}", 0.004, 0.007, 0.09, (ex - 0.11, db_y + dy_o, db_z + dz_o), rot_t=(0, 0, math.pi / 2 + 0.08), segs=8, mat=mats[dcol])

    # Hanging medal on black lanyard below corkboard (+3.51, 0.72, +2.48)
    create_box_t("E_MedalLanyardL", (0.006, 0.34, 0.014), (ex - 0.028, 0.84, 2.465), rot_t=(0.08, 0, 0), bevel=0.001, mat=mats["MatteBlack"])
    create_box_t("E_MedalLanyardR", (0.006, 0.34, 0.014), (ex - 0.028, 0.84, 2.495), rot_t=(-0.08, 0, 0), bevel=0.001, mat=mats["MatteBlack"])
    create_cyl_t("E_MedalDisc", 0.036, 0.036, 0.008, (ex - 0.028, 0.66, 2.48), rot_t=(0, 0, math.pi / 2), segs=18, mat=mats["BrassMetal"])
    # Two small bar/Pepsi signs above corkboard
    create_wall_art("E_SmallBarSign1", 'east', (ex, 1.72, 1.92), 0.52, 0.24, mats["PepsiChalkboard"], frame_mat=mats["TinEdgeMetal"], style='tin', uv_rect=(0.0, 0.62, 1.0, 1.0))
    create_wall_art("E_SmallBarSign2", 'east', (ex, 1.72, 2.66), 0.48, 0.24, mats["CokeSoldHere"], frame_mat=mats["TinEdgeMetal"], style='tin')

    # Open Red/White Cardboard Box (+3.10, 0.18, +2.25)
    bx, bz, bry = 3.10, 2.25, 0.12
    create_box_t("E_OpenBox_Body", (0.40, 0.34, 0.38), (bx, 0.17, bz), rot_t=(0, bry, 0), bevel=0.004, mat=mats["WhiteBox"])
    create_box_t("E_OpenBox_RedStripe", (0.404, 0.14, 0.384), (bx, 0.11, bz), rot_t=(0, bry, 0), bevel=0.003, mat=mats["RedBoxAccent"])
    create_box_t("E_OpenBox_Interior", (0.36, 0.02, 0.34), (bx, 0.335, bz), rot_t=(0, bry, 0), bevel=0.0, mat=mats["MatteBlack"])

    # HERO RIDGID Orange & Black Shop Vac (+3.12, 0, +3.15)
    vx, vz = 3.12, 3.15
    # Wheeled black dolly base + 4 casters
    create_cyl_t("ShopVac_Base", 0.25, 0.23, 0.06, (vx, 0.06, vz), segs=22, mat=mats["MatteBlack"])
    for ci in range(4):
        ang = ci * math.pi * 0.5 + 0.4
        create_cyl_t(f"ShopVac_Caster_{ci}", 0.028, 0.028, 0.035, (vx + 0.22 * math.cos(ang), 0.028, vz + 0.22 * math.sin(ang)), segs=10, mat=mats["MatteBlack"])
    # Bright Ridgid Orange ribbed drum
    create_cyl_t("ShopVac_Drum", 0.225, 0.235, 0.38, (vx, 0.28, vz), segs=24, mat=mats["RidgidOrange"])
    # Black intake collar & motor lid + top carry handle
    create_cyl_t("ShopVac_Lid", 0.245, 0.19, 0.14, (vx, 0.53, vz), segs=24, mat=mats["MatteBlack"])
    create_cyl_t("ShopVac_MotorCap", 0.135, 0.12, 0.08, (vx, 0.62, vz), segs=20, mat=mats["RidgidOrange"])
    create_box_t("ShopVac_Handle", (0.04, 0.05, 0.20), (vx, 0.67, vz), bevel=0.008, mat=mats["MatteBlack"])
    # Smooth continuous coiled black vacuum hose sweeping cleanly from drum inlet up over lid!
    hose_mesh = bpy.data.meshes.new("ShopVac_Hose")
    hose_obj = bpy.data.objects.new("ShopVac_Hose", hose_mesh)
    bpy.context.collection.objects.link(hose_obj)
    bm_h = bmesh.new()
    hose_pts = []
    n_path = 24
    for i in range(n_path):
        t = i / (n_path - 1)
        ang = -0.4 + t * math.pi * 1.55
        r_h = 0.265 + 0.025 * math.sin(t * math.pi)
        hx = vx - r_h * math.cos(ang)
        hz = vz - r_h * math.sin(ang)
        hy = 0.22 + 0.36 * math.sin(t * math.pi)
        hose_pts.append(t2b(hx, hy, hz))
    rings = []
    r_tube = 0.025
    r_segs = 10
    for i, pt in enumerate(hose_pts):
        if i == 0:
            tang = (hose_pts[1] - hose_pts[0]).normalized()
        elif i == n_path - 1:
            tang = (hose_pts[-1] - hose_pts[-2]).normalized()
        else:
            tang = (hose_pts[i + 1] - hose_pts[i - 1]).normalized()
        up_ref = Vector((0, 0, 1)) if abs(tang.z) < 0.9 else Vector((1, 0, 0))
        b1 = tang.cross(up_ref).normalized()
        b2 = tang.cross(b1).normalized()
        ring = []
        for k in range(r_segs):
            a = (2.0 * math.pi * k) / r_segs
            ring.append(bm_h.verts.new(pt + (b1 * math.cos(a) + b2 * math.sin(a)) * r_tube))
        rings.append(ring)
    for i in range(n_path - 1):
        for k in range(r_segs):
            kn = (k + 1) % r_segs
            bm_h.faces.new((rings[i][k], rings[i][kn], rings[i + 1][kn], rings[i + 1][k]))
    bm_h.faces.new(list(reversed(rings[0])))
    bm_h.faces.new(rings[-1])
    bmesh.ops.recalc_face_normals(bm_h, faces=bm_h.faces)
    bm_h.to_mesh(hose_mesh)
    bm_h.free()
    add_box_uv(hose_obj, 2.0)
    set_smooth(hose_obj, True)
    hose_obj.data.materials.append(mats["MatteBlack"])
    register_obj(hose_obj, baked=True)

    # --- 7. East Curved Galvanized Steel Garage Door Track + Ceiling Hangers ---
    build_garage_track(mats, side='east', track_x=ex - 0.11)


def build_garage_track(mats, side, track_x):
    """Builds realistic curved galvanized C-track + vertical ceiling angle-iron drop hangers."""
    # Vertical rail rising from floor near South garage door (z = +4.12) up to y = 2.08
    create_box_t(f"Track_{side}_Vert", (0.045, 2.08, 0.048), (track_x, 1.04, 4.12), bevel=0.003, mat=mats["GalvanizedSteel"])
    # Smooth 90-deg curved bend (r = 0.38m, center at y=2.08, z=3.74)
    segs = 8
    r_c = 0.38
    for i in range(segs):
        a0 = (0.5 * math.pi * i) / segs
        a1 = (0.5 * math.pi * (i + 1)) / segs
        am = 0.5 * (a0 + a1)
        seg_len = r_c * (a1 - a0) + 0.012
        py = 2.08 + r_c * math.sin(am)
        pz = 3.74 + r_c * math.cos(am)
        # Tangent tilt in YZ plane
        create_box_t(
            f"Track_{side}_Arc_{i}",
            (0.044, seg_len, 0.044),
            (track_x, py, pz),
            rot_t=(-am, 0.0, 0.0),
            bevel=0.002,
            mat=mats["GalvanizedSteel"],
        )
    # Horizontal overhead rail from z = +3.74 back to z = -0.45 at y = 2.46
    create_box_t(f"Track_{side}_Horiz", (0.045, 0.045, 4.20), (track_x, 2.46, 1.64), bevel=0.003, mat=mats["GalvanizedSteel"])
    # Slotted perforated galvanized angle-iron ceiling hangers (prominent in Photos 2 & 3!)
    for hi, hz in enumerate((2.40, 0.95, -0.35)):
        create_box_t(f"Track_{side}_HangerV_{hi}", (0.032, 0.44, 0.032), (track_x, 2.66, hz), bevel=0.002, mat=mats["GalvanizedSteel"])
        # Diagonal sway brace
        create_box_t(f"Track_{side}_Brace_{hi}", (0.024, 0.52, 0.024), (track_x, 2.68, hz + 0.16), rot_t=(0.58, 0.0, 0.0), bevel=0.002, mat=mats["GalvanizedSteel"])


# ---------------------------------------------------------------------------
# 4. West Wall (Photo 3 Hero Wall: Mario/Luigi Mural, Simpsons Mural, Arcade, Couch)
# ---------------------------------------------------------------------------
def build_west_wall(mats):
    """Builds every West wall architectural & prop detail matching Photo 3 & #22."""
    wx = X_MIN  # -2.85

    # --- 1. HERO Hand-Painted "THE MAN CAVE" Mario & Luigi + Piranha Plant Mural ---
    # z in [-3.52, +0.32] (center -1.60, width 3.85m), y in [0.78, 2.78] (center 1.78, height 2.00m)
    # Trim top 4% sliver so no duplicate flat photo lights appear under our real 3D string lights!
    create_wall_art(
        "W_MarioLuigiMural",
        'west',
        (wx, 1.78, -1.60),
        3.85,
        2.00,
        mats["WestMarioMural"],
        style='decal',
        depth=0.0025,
        uv_rect=(0.00, 0.00, 1.00, 1.00),
    )

    # --- 2. HERO Hand-Painted Simpsons Mural (Homer, Bart, Otto + Vintage Framed Sign!) ---
    # Position so Bart, Homer & Otto sit organically behind SW cabinet + Arcade, and mount
    # Photo 3's hockey print / framed memorabilia neatly over the arcade-removal patch!
    create_wall_art(
        "W_SimpsonsMural",
        'west',
        (wx, 1.88, +1.85),
        3.00,
        1.58,
        mats["WestSimpsonsMural"],
        style='decal',
        depth=0.0025,
        uv_rect=(0.01, 0.34, 0.99, 0.86),
    )
    # Framed hockey poster + bar sign neatly seated where Photo 3 has the hockey cutout & black shelf
    create_wall_art("W_HockeyCutoutFrame", 'west', (wx, 1.24, +1.12), 0.72, 0.74, mats["NwHockeyPoster"], frame_mat=mats["BlackFrame"], style='frame', depth=0.018)

    # --- 3. HERO Vintage Brown-Striped 3-Seater Couch (-2.33, 0, -2.18 | 0.92 x 0.86 x 2.28) ---
    build_striped_couch(mats, cx=-2.33, cz=-2.18)

    # --- 4. HERO Retro Upright Arcade Cabinet (-2.34, 0, -0.22, rotY = +pi/2 - 0.16) ---
    build_arcade_cabinet(mats, cx=-2.34, cz=-0.22, rot_y=math.pi / 2 - 0.16)

    # --- 4b. West Baseboard Wall Outlet + Neat Black Golden Tee Arcade Power Cord ---
    out_wz = +0.34
    create_box_t("West_OutletPlate", (0.008, 0.118, 0.074), (wx + 0.004, 0.34, out_wz), bevel=0.002, mat=mats["WallPlateWhite"])
    for oy_off in (-0.025, +0.025):
        create_box_t(f"West_OutletSocket_{oy_off:+.3f}", (0.006, 0.028, 0.032), (wx + 0.008, 0.34 + oy_off, out_wz), bevel=0.001, mat=mats["MatteBlack"])
    create_box_t("Arcade_PowerPlug", (0.028, 0.026, 0.022), (wx + 0.022, 0.315, out_wz), bevel=0.003, mat=mats["PowerCordRubber"])
    arcade_cord_pts = [
        (-2.66, 0.09, +0.05),
        (-2.72, 0.04, +0.13),
        (-2.76, 0.04, +0.21),
        (-2.77, 0.11, +0.28),
        (-2.79, 0.24, +0.32),
        (-2.82, 0.315, out_wz),
    ]
    create_cable_tube_t("Arcade_PowerCord", arcade_cord_pts, radius=0.0055, segs=8, mat=mats["PowerCordRubber"])

    # Small authentic floor details between arcade & couch (Photo 3: sneakers + water jug!)
    create_cyl_t("W_WaterJugBody", 0.085, 0.075, 0.24, (-2.24, 0.12, -0.82), segs=16, mat=mats["WhiteBox"])
    create_cyl_t("W_WaterJugCap", 0.025, 0.025, 0.04, (-2.24, 0.255, -0.82), segs=12, mat=mats["CanBlue"])
    create_box_t("W_SneakerL", (0.26, 0.09, 0.11), (-2.12, 0.045, -0.74), rot_t=(0, 0.25, 0), bevel=0.025, mat=mats["UtilityGrey"])
    create_box_t("W_SneakerR", (0.26, 0.09, 0.11), (-2.16, 0.045, -0.90), rot_t=(0, -0.15, 0), bevel=0.025, mat=mats["UtilityGrey"])

    # --- 5. Sticker-Bombed White Side Cabinet in NW Corner (-2.50, 0.39, -3.78) ---
    sc_x, sc_z = -2.50, -3.78
    create_box_t("NW_StickerCab_Body", (0.60, 0.74, 0.68), (sc_x, 0.37, sc_z), bevel=0.006, mat=mats["StickerCabinet"])
    # Map sticker_cabinet.png cleanly onto East (+X) and South (+Z) exposed cabinet faces!
    create_uv_quad_t(
        "NW_StickerCab_EastFace",
        p_bl=(sc_x + 0.302, 0.04, sc_z + 0.32),
        p_br=(sc_x + 0.302, 0.04, sc_z - 0.32),
        p_tr=(sc_x + 0.302, 0.72, sc_z - 0.32),
        p_tl=(sc_x + 0.302, 0.72, sc_z + 0.32),
        mat=mats["StickerCabinet"],
        baked=True,
    )
    create_uv_quad_t(
        "NW_StickerCab_SouthFace",
        p_bl=(sc_x - 0.28, 0.04, sc_z + 0.342),
        p_br=(sc_x + 0.28, 0.04, sc_z + 0.342),
        p_tr=(sc_x + 0.28, 0.72, sc_z + 0.342),
        p_tl=(sc_x - 0.28, 0.72, sc_z + 0.342),
        mat=mats["StickerCabinet"],
        baked=True,
    )
    create_box_t("NW_StickerCab_WoodTop", (0.65, 0.036, 0.73), (sc_x, 0.758, sc_z), bevel=0.005, mat=mats["PlywoodRim"])
    # Yellow tape measure + red Solo cup on/near sticker cabinet (Photo 3!)
    create_box_t("NW_TapeMeasure", (0.075, 0.072, 0.042), (sc_x + 0.16, 0.812, sc_z + 0.14), rot_t=(0, 0.4, 0), bevel=0.012, mat=mats["YellowAccent"])
    create_cyl_t("NW_CabSoloCup", 0.030, 0.044, 0.115, (sc_x + 0.10, 0.776 + 0.058, sc_z - 0.18), segs=18, mat=mats["RedSoloPlastic"])

    # --- 6. SW Floor Props: Black Stereo Cabinet, Low Wooden Table, Trash Can + Broom ---
    create_box_t("SW_StereoCab", (0.50, 0.88, 1.08), (-2.56, 0.44, +1.10), bevel=0.006, mat=mats["MatteBlack"])
    # Subtle stereo shelf & recessed black audio receiver detail on cabinet
    create_box_t("SW_StereoTopLip", (0.52, 0.028, 1.10), (-2.55, 0.88, +1.10), bevel=0.004, mat=mats["BlackMetalCab"])
    create_box_t("SW_StereoReceiver", (0.03, 0.13, 0.46), (-2.30, 0.72, +1.10), bevel=0.003, mat=mats["BlackMetalCab"])
    create_box_t("SW_StereoDoorSeam", (0.012, 0.62, 0.012), (-2.308, 0.34, +1.10), bevel=0.001, mat=mats["BlackFrame"])
    # Low wooden table cleanly in front of stereo cabinet (zero clipping!)
    lt_x, lt_z = -1.98, +0.95
    create_box_t("SW_LowTableTop", (0.48, 0.036, 0.72), (lt_x, 0.362, lt_z), bevel=0.005, mat=mats["LowTableWood"])
    for lx in (lt_x - 0.20, lt_x + 0.20):
        for lz in (lt_z - 0.31, lt_z + 0.31):
            create_box_t(f"SW_LowTableLeg_{lx:.2f}_{lz:.2f}", (0.040, 0.35, 0.040), (lx, 0.175, lz), bevel=0.004, mat=mats["LowTableWood"])
    # Dark round trash can + leaning wooden-handle broom (-2.48, 0.36, +3.35)
    create_cyl_t("SW_TrashCan", 0.185, 0.225, 0.70, (-2.48, 0.35, +3.35), segs=22, mat=mats["MatteBlack"])
    create_cyl_t("SW_TrashCanRim", 0.232, 0.232, 0.025, (-2.48, 0.70, +3.35), segs=22, mat=mats["UtilityGrey"])
    create_cyl_t("SW_BroomHandle", 0.013, 0.013, 1.32, (-2.58, 0.66, +2.88), rot_t=(0.14, 0, -0.10), segs=10, mat=mats["LowTableWood"])
    create_box_t("SW_BroomHead", (0.045, 0.14, 0.24), (-2.52, 0.07, +2.98), rot_t=(0, 0.15, 0), bevel=0.008, mat=mats["BroomStraw"])

    # --- 7. West Curved Galvanized Garage Door Track + Ceiling Hangers ---
    build_garage_track(mats, side='west', track_x=wx + 0.11)


def build_striped_couch(mats, cx, cz):
    """Builds a plush Subsurf-sculpted brown-striped 3-seater couch + 3 plump throw pillows."""
    def make_subsurf_cushion(name, size_t, loc_t, rot_t, mat, subsurf_lvl=2, uv_scale=0.95):
        obj = create_box_t(name, size_t, loc_t, rot_t=rot_t, bevel=0.045, segs=3, mat=mat, uv_scale=uv_scale, weighted_normal=False)
        mod = obj.modifiers.new("Subsurf", 'SUBSURF')
        mod.levels = subsurf_lvl
        mod.render_levels = subsurf_lvl
        # Apply subsurf immediately so UVs & UV2 bake operate on exact sculpted geometry!
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=mod.name)
        add_box_uv(obj, uv_scale)
        set_smooth(obj, True)
        return obj

    # Base frame & short dark wooden legs (facing +X East toward room center!)
    create_box_t("Couch_BaseDeck", (0.86, 0.18, 2.20), (cx - 0.02, 0.14, cz), bevel=0.025, mat=mats["CouchFabric"], uv_scale=0.85)
    for lx in (cx - 0.38, cx + 0.34):
        for lz in (cz - 1.02, cz + 1.02):
            create_cyl_t(f"Couch_Leg_{lx:.2f}_{lz:.2f}", 0.022, 0.030, 0.06, (lx, 0.03, lz), segs=10, mat=mats["DarkWoodStand"])

    # Backrest structure + 2 plush sculpted backrest cushions
    create_box_t("Couch_BackFrame", (0.24, 0.72, 2.18), (cx - 0.34, 0.48, cz), bevel=0.04, mat=mats["CouchFabric"], uv_scale=0.85)
    for bi, bz_off in enumerate((-0.48, +0.48)):
        make_subsurf_cushion(f"Couch_BackCushion_{bi}", (0.24, 0.46, 0.94), (cx - 0.20, 0.62, cz + bz_off), (0, 0, -0.14), mats["CouchFabric"], subsurf_lvl=2, uv_scale=0.85)

    # 2 deep sculpted seat cushions
    for si, sz_off in enumerate((-0.48, +0.48)):
        make_subsurf_cushion(f"Couch_SeatCushion_{si}", (0.72, 0.20, 0.95), (cx + 0.08, 0.32, cz + sz_off), (0, 0, 0.02), mats["CouchFabric"], subsurf_lvl=2, uv_scale=0.85)

    # Curved rolled armrests at North & South ends
    for ai, az_off in enumerate((-1.03, +1.03)):
        make_subsurf_cushion(f"Couch_ArmBody_{ai}", (0.86, 0.44, 0.20), (cx, 0.36, cz + az_off), (0, 0, 0), mats["CouchFabric"], subsurf_lvl=2, uv_scale=0.85)
        create_cyl_t(f"Couch_ArmRoll_{ai}", 0.115, 0.115, 0.84, (cx + 0.02, 0.56, cz + az_off), rot_t=(0, 0, math.pi / 2), segs=18, mat=mats["CouchFabric"], uv_scale=0.85)

    # 3 plump sculpted dark-brown throw pillows pinched at edges and nestled into backrest crease!
    def make_sculpted_pillow(name, size_t, loc_t, rot_t):
        obj = create_box_t(name, size_t, loc_t, rot_t=rot_t, bevel=0.025, segs=2, mat=mats["CouchPillow"], uv_scale=1.2, weighted_normal=False)
        mod = obj.modifiers.new("Subsurf", 'SUBSURF')
        mod.levels = 2
        mod.render_levels = 2
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=mod.name)
        # Pinch perimeter seam & puff center for realistic fabric throw pillow silhouette!
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        sx, sy, sz = size_t  # local Blender: X=thickness(sx), Y=width(sz), Z=height(sy)
        hx, hy, hz = max(sx * 0.5, 1e-4), max(sz * 0.5, 1e-4), max(sy * 0.5, 1e-4)
        for v in bm.verts:
            ny = abs(v.co.y) / hy
            nz = abs(v.co.z) / hz
            edge_fac = max(ny, nz)
            # Pinch thickness toward 0.28 at seam, puff center to 1.25
            taper = 1.25 - 0.92 * (edge_fac ** 1.8)
            v.co.x *= max(0.22, taper)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(obj.data)
        bm.free()
        add_box_uv(obj, 1.2)
        set_smooth(obj, True)
        return obj

    pillow_specs = [
        ("Couch_Pillow_N", (0.17, 0.38, 0.44), (cx - 0.02, 0.51, cz - 0.74), (0.14, 0.20, -0.34)),
        ("Couch_Pillow_M", (0.17, 0.40, 0.46), (cx - 0.01, 0.53, cz - 0.02), (-0.06, -0.08, -0.30)),
        ("Couch_Pillow_S", (0.17, 0.38, 0.44), (cx - 0.02, 0.51, cz + 0.72), (-0.18, -0.22, -0.36)),
    ]
    for pname, psize, ploc, prot in pillow_specs:
        make_sculpted_pillow(pname, psize, ploc, prot)


def build_arcade_cabinet(mats, cx, cz, rot_y):
    """
    Builds a classic 1980s curved-side upright Arcade Cabinet (Photo 3) with:
      - Custom extruded curved cream side panels + 3D red T-molding rim
      - Matte-black coin pedestal + coin door + glowing red 25c slots
      - Sloped control deck + twin chrome ball-top joysticks + 12 colored buttons
      - Deep angled CRT monitor recess + glowing ArcadeScreenGlow
      - Overhanging glowing ArcadeMarqueeGlow
    Built cleanly in local Three.js-aligned coords (front faces +Z locally, rotated by rot_y!).
    """
    # Helper to place a child component relative to arcade cabinet pivot (cx, 0, cz) rotated by rot_y
    cy_cos = math.cos(rot_y)
    cy_sin = math.sin(rot_y)

    def local_to_world_t(lx, ly, lz):
        # Rotate (lx, lz) around Three.js Y by rot_y:
        # x' = lx cos + lz sin, z' = -lx sin + lz cos
        wx = cx + lx * cy_cos + lz * cy_sin
        wz = cz - lx * cy_sin + lz * cy_cos
        return (wx, ly, wz)

    def add_cab_box(name, size_t, loc_l, rx_tilt=0.0, mat=None, bevel=0.005, baked=True):
        wt = local_to_world_t(*loc_l)
        return create_box_t(name, size_t, wt, rot_t=(rx_tilt, rot_y, 0.0), bevel=bevel, mat=mat, baked=baked)

    cab_w = 0.68

    # 1. Lower matte-black coin pedestal & main cabinet core
    add_cab_box("Arcade_LowerBase", (cab_w - 0.04, 0.78, 0.72), (0.0, 0.39, -0.02), mat=mats["MatteBlack"], bevel=0.006)
    # Recessed steel coin door + twin glowing red 25c slots
    add_cab_box("Arcade_CoinDoor", (0.34, 0.38, 0.024), (0.0, 0.40, 0.345), mat=mats["BlackMetalCab"], bevel=0.004)
    for sx in (-0.075, +0.075):
        add_cab_box(f"Arcade_CoinSlot_{sx:+.2f}", (0.044, 0.058, 0.014), (sx, 0.48, 0.358), mat=mats["ArcadeRedTrim"], bevel=0.002)
    # Upper dark rear cabinet housing (front face stops cleanly at z = +0.02 behind recessed CRT bay!)
    add_cab_box("Arcade_UpperRear", (cab_w - 0.04, 0.96, 0.40), (0.0, 1.24, -0.18), mat=mats["MatteBlack"], bevel=0.006)

    # 2. Classic Curved Cream Side Cheeks (Left & Right extruded 2D silhouette!) + Red T-Molding
    # Profile in (local_z front-to-back, local_y bottom-to-top)
    side_pts = [
        (-0.38, 0.00),   # Bottom back
        (0.35, 0.00),    # Bottom front pedestal
        (0.35, 0.74),    # Below control deck
        (0.45, 0.78),    # Front lip of control deck
        (0.45, 0.87),    # Control deck top nose
        (0.28, 0.95),    # Recessed screen bay bottom
        (0.20, 1.18),    # Curved screen bay middle
        (0.24, 1.44),    # Upper monitor overhang
        (0.34, 1.56),    # Marquee lower lip
        (0.30, 1.76),    # Marquee top front
        (-0.38, 1.72),   # Top back
    ]
    for side_idx, sx in enumerate((-cab_w * 0.5 + 0.016, +cab_w * 0.5 - 0.016)):
        mesh = bpy.data.meshes.new(f"Arcade_SideCheek_{side_idx}")
        obj = bpy.data.objects.new(f"Arcade_SideCheek_{side_idx}", mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        th = 0.016
        # Build in local Blender coords (X=lx, Y=-lz, Z=ly) so rotation_euler=(0,0,rot_y) aligns cleanly!
        v_a = [bm.verts.new(Vector((sx - th, -pz, py))) for (pz, py) in side_pts]
        v_b = [bm.verts.new(Vector((sx + th, -pz, py))) for (pz, py) in side_pts]
        n = len(side_pts)
        bm.faces.new(v_a)
        bm.faces.new(list(reversed(v_b)))
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((v_a[i], v_b[i], v_b[j], v_a[j]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=0.003, segments=2, affect='EDGES', clamp_overlap=True)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(mesh)
        bm.free()
        add_box_uv(obj, 1.0)
        set_smooth(obj, True)
        apply_weighted_normal(obj, weight=50, mode='FACE_AREA', keep_sharp=True)
        obj.data.materials.append(mats["ArcadeCreamSide"])
        obj.location = t2b(cx, 0.0, cz)
        obj.rotation_euler = Euler((0.0, 0.0, rot_y), 'XYZ')
        register_obj(obj, baked=True)

        # Red T-molding bead segments along the front profile edge!
        for i in range(1, 9):
            z0, y0 = side_pts[i]
            z1, y1 = side_pts[i + 1]
            dz, dy = z1 - z0, y1 - y0
            seg_l = math.hypot(dz, dy)
            ang_x = math.atan2(dz, dy)
            add_cab_box(
                f"Arcade_TMold_{side_idx}_{i}",
                (0.036, seg_l + 0.006, 0.014),
                (sx, 0.5 * (y0 + y1), 0.5 * (z0 + z1) + 0.004),
                rx_tilt=ang_x,
                mat=mats["ArcadeRedTrim"],
                bevel=0.003,
            )

    # 3. Sloped Control Deck + Twin Ball-Top Joysticks + 12 Glossy Colored Arcade Buttons
    add_cab_box("Arcade_ControlDeck", (cab_w - 0.05, 0.06, 0.28), (0.0, 0.85, 0.31), rx_tilt=0.18, mat=mats["ArcadeControlBlue"], bevel=0.006)
    add_cab_box("Arcade_ControlFront", (cab_w - 0.05, 0.11, 0.04), (0.0, 0.80, 0.43), mat=mats["ArcadeRedTrim"], bevel=0.004)
    # Twin joysticks (P1 & P2)
    for ji, (jx, jmat) in enumerate([(-0.18, "ArcadeRedTrim"), (+0.08, "CanBlue")]):
        wt_s = local_to_world_t(jx, 0.905, 0.34)
        create_cyl_t(f"Arcade_JoyShaft_{ji}", 0.006, 0.006, 0.065, wt_s, segs=10, mat=mats["ChromeMetal"])
        wt_b = local_to_world_t(jx, 0.945, 0.34)
        create_cyl_t(f"Arcade_JoyBall_{ji}", 0.017, 0.017, 0.030, wt_b, segs=12, mat=mats[jmat])
    # Colored pushbuttons
    btn_colors = ["ArcadeRedTrim", "YellowAccent", "CanBlue", "WhiteBox", "CanGreen", "ArcadeRedTrim"]
    for group_x in (-0.06, +0.20):
        for bi in range(6):
            bx_l = group_x + (bi % 3) * 0.036 - 0.036
            bz_l = 0.32 + (bi // 3) * 0.038
            wt_btn = local_to_world_t(bx_l, 0.882, bz_l)
            create_cyl_t(f"Arcade_Btn_{group_x:+.2f}_{bi}", 0.012, 0.012, 0.014, wt_btn, segs=10, mat=mats[btn_colors[bi]])

    # 4. Recessed Angled CRT Monitor Bezel & Glowing ArcadeScreenGlow (EXCLUDED from UV2!)
    # Screen tilts backward toward top (+Y moves toward -Z rear): tilt = -0.32 rad
    add_cab_box("Arcade_CrtBezel", (cab_w - 0.06, 0.52, 0.04), (0.0, 1.20, 0.115), rx_tilt=-0.32, mat=mats["MatteBlack"], bevel=0.006)
    sw, sh = 0.50, 0.39
    scr_c = Vector((0.0, 1.20, 0.148))
    tilt_s = -0.32
    s_right = Vector((1.0, 0.0, 0.0))
    s_up = Vector((0.0, math.cos(tilt_s), math.sin(tilt_s)))
    p_bl_l = scr_c - s_right * (sw * 0.5) - s_up * (sh * 0.5)
    p_br_l = scr_c + s_right * (sw * 0.5) - s_up * (sh * 0.5)
    p_tr_l = scr_c + s_right * (sw * 0.5) + s_up * (sh * 0.5)
    p_tl_l = scr_c - s_right * (sw * 0.5) + s_up * (sh * 0.5)
    create_uv_quad_t(
        "Arcade_Screen",
        local_to_world_t(*p_bl_l),
        local_to_world_t(*p_br_l),
        local_to_world_t(*p_tr_l),
        local_to_world_t(*p_tl_l),
        mat=mats["ArcadeScreenGlow"],
        baked=False,
    )

    # 5. Overhanging Speaker Panel & Glowing ArcadeMarqueeGlow (EXCLUDED from UV2!)
    add_cab_box("Arcade_SpeakerSoffit", (cab_w - 0.06, 0.03, 0.22), (0.0, 1.50, 0.21), rx_tilt=0.22, mat=mats["MatteBlack"])
    mw, mh = cab_w - 0.06, 0.19
    mq_c = Vector((0.0, 1.655, 0.322))
    mq_tilt = -0.18
    m_up = Vector((0.0, math.cos(mq_tilt), math.sin(mq_tilt)))
    m_bl = mq_c - s_right * (mw * 0.5) - m_up * (mh * 0.5)
    m_br = mq_c + s_right * (mw * 0.5) - m_up * (mh * 0.5)
    m_tr = mq_c + s_right * (mw * 0.5) + m_up * (mh * 0.5)
    m_tl = mq_c - s_right * (mw * 0.5) + m_up * (mh * 0.5)
    create_uv_quad_t(
        "Arcade_Marquee",
        local_to_world_t(*m_bl),
        local_to_world_t(*m_br),
        local_to_world_t(*m_tr),
        local_to_world_t(*m_tl),
        mat=mats["ArcadeMarqueeGlow"],
        baked=False,
    )


# ---------------------------------------------------------------------------
# 5. South Wall (Roll-Up Sectional Garage Door) & Ceiling (Opener + 48 String Lights)
# ---------------------------------------------------------------------------
def build_south_wall_and_ceiling(mats):
    """Builds the 4-panel sectional roll-up garage door, opener rail/motor, and ~48 hanging string lights."""
    sz = Z_MAX  # +4.25
    door_cx = 0.35
    door_w = 5.60
    panel_h = 0.57  # 4 sections = 2.28 m

    # 1. White Embossed 4-Panel Sectional Roll-Up Garage Door
    for pi in range(4):
        py = (pi + 0.5) * panel_h
        create_box_t(f"GarageDoor_Sec_{pi}", (door_w, panel_h - 0.008, 0.055), (door_cx, py, sz - 0.028), bevel=0.005, mat=mats["GarageDoorPanel"])
        # Horizontal galvanized steel stiffening strut along interior face of each panel
        create_box_t(f"GarageDoor_Strut_{pi}", (door_w - 0.08, 0.032, 0.042), (door_cx, py - 0.14, sz - 0.068), bevel=0.002, mat=mats["GalvanizedSteel"])

        # Hinges between sections
        if pi > 0:
            seam_y = pi * panel_h
            for hx in (-2.30, -1.00, 0.35, 1.70, 3.00):
                create_box_t(f"GarageDoor_Hinge_{pi}_{hx:+.2f}", (0.055, 0.13, 0.022), (hx, seam_y, sz - 0.062), bevel=0.002, mat=mats["GalvanizedSteel"])

        if pi < 3:
            # Lower 3 sections: 4 raised recessed colonial embossed rectangles per section
            for ci in range(4):
                px = door_cx - 1.98 + ci * 1.32
                create_box_t(f"GarageDoor_Emb_{pi}_{ci}", (1.06, 0.36, 0.016), (px, py, sz - 0.058), bevel=0.006, mat=mats["GarageDoorPanel"])
        else:
            # Top section: 4 frosted twilight windows with white frames & center mullions!
            for wi in range(4):
                wx = door_cx - 1.98 + wi * 1.32
                create_box_t(f"GarageDoor_WinFrame_{wi}", (1.08, 0.36, 0.024), (wx, py + 0.02, sz - 0.058), bevel=0.004, mat=mats["WhitePaintDoor"])
                # Frosted glowing twilight glass (EXCLUDED from UV2 lightmap bake!)
                create_box_t(f"GarageDoor_WinGlass_{wi}", (0.98, 0.28, 0.014), (wx, py + 0.02, sz - 0.064), bevel=0.0, mat=mats["GarageDoorWindow"], baked=False)
                # Muntin crossbars
                create_box_t(f"GarageDoor_WinMuntV_{wi}", (0.022, 0.28, 0.018), (wx, py + 0.02, sz - 0.072), bevel=0.002, mat=mats["WhitePaintDoor"])
                create_box_t(f"GarageDoor_WinMuntH_{wi}", (0.98, 0.020, 0.018), (wx, py + 0.02, sz - 0.072), bevel=0.002, mat=mats["WhitePaintDoor"])

    # Overhead torsion spring bar & drums above door header
    create_cyl_t("GarageDoor_TorsionBar", 0.018, 0.018, 5.75, (door_cx, 2.40, sz - 0.09), rot_t=(0, 0, math.pi / 2), segs=12, mat=mats["GalvanizedSteel"])
    for sx in (-1.2, +1.9):
        create_cyl_t(f"GarageDoor_Spring_{sx:+.1f}", 0.036, 0.036, 0.56, (sx, 2.40, sz - 0.09), rot_t=(0, 0, math.pi / 2), segs=14, mat=mats["BlackMetalCab"])

    # 2. Overhead Garage Door Opener (T-Rail + Motor Box + Red Release Cord)
    create_box_t("Opener_TRail", (0.055, 0.045, 3.75), (door_cx, 2.66, 2.32), bevel=0.003, mat=mats["GalvanizedSteel"])
    create_box_t("Opener_MotorBox", (0.42, 0.24, 0.34), (door_cx, 2.58, 0.45), bevel=0.010, mat=mats["BlackMetalCab"])
    create_box_t("Opener_LightLens", (0.36, 0.14, 0.08), (door_cx, 2.55, 0.27), bevel=0.008, mat=mats["WhiteBox"])
    # Slotted steel straps suspending motor from ceiling
    for mx in (door_cx - 0.18, door_cx + 0.18):
        create_box_t(f"Opener_Strap_{mx:+.2f}", (0.026, 0.22, 0.026), (mx, 2.77, 0.45), bevel=0.002, mat=mats["GalvanizedSteel"])
    # Hanging red emergency-release cord & T-handle (kept well above y=2.18)
    create_cyl_t("Opener_ReleaseCord", 0.004, 0.004, 0.44, (door_cx, 2.42, 3.65), segs=6, mat=mats["RedSoloPlastic"])
    create_box_t("Opener_ReleaseHandle", (0.09, 0.022, 0.022), (door_cx, 2.20, 3.65), bevel=0.004, mat=mats["RedSoloPlastic"])

    # 3. Signature Crisscrossing Red-Cup / Frosted-Cup Ceiling String Lights (~48 fixtures!)
    # Every cup bottom stays >= 2.54m (0.47m clear of 2.07m high-lob washer apex & 2.48m camera clamp!)
    bulb_positions = build_string_lights(mats)
    return bulb_positions


def build_string_lights(mats):
    """
    Builds 6 authentic catenary string-light runs across the ceiling matching Photos 1-3,
    with translucent red/frosted mini-cup shades (RedCupShade/WhiteCupShade) and glowing
    incandescent BulbEmissive bulbs! Returns list of Three.js bulb world positions.
    """
    # Each run: (p_start_xz, p_end_xz, count, sag_m)
    runs = [
        # West wall run (prominent across Photo 3!)
        ((-2.35, -3.55), (-2.25, +3.45), 11, 0.16),
        # East wall run (prominent across Photo 2!)
        ((+2.68, -3.55), (+2.58, +2.05), 9, 0.15),
        # North wall left-to-center festoon (Photo 1 upper left!)
        ((-2.45, -3.65), (-0.40, -3.50), 6, 0.13),
        # North wall right-to-NE festoon (Photo 1 upper right!)
        ((+1.15, -3.55), (+2.95, -3.45), 6, 0.13),
        # Center criss-cross diagonal 1 (NW -> SE)
        ((-1.85, -2.55), (+2.10, +1.85), 8, 0.17),
        # Center criss-cross diagonal 2 (NE -> SW)
        ((+2.15, -2.55), (-1.75, +2.05), 8, 0.17),
    ]

    anchor_y = CEILING_Y - 0.03  # 2.85 m
    bulb_positions = []
    fixture_idx = 0

    for run_i, ((x0, z0), (x1, z1), count, sag) in enumerate(runs):
        # Build smooth catenary electrical cord as thin cylindrical segments
        cord_segs = count * 2
        prev_pt = None
        for si in range(cord_segs + 1):
            t = si / cord_segs
            cx = x0 + (x1 - x0) * t
            cz = z0 + (z1 - z0) * t
            cy = anchor_y - 4.0 * sag * t * (1.0 - t)
            pt = Vector((cx, cy, cz))
            if prev_pt is not None:
                mid = 0.5 * (prev_pt + pt)
                diff = pt - prev_pt
                seg_l = diff.length
                # Build small cord link directly in Blender world coords
                mesh = bpy.data.meshes.new(f"StringCord_{run_i}_{si}")
                obj = bpy.data.objects.new(f"StringCord_{run_i}_{si}", mesh)
                bpy.context.collection.objects.link(obj)
                bm = bmesh.new()
                bmesh.ops.create_cone(bm, cap_ends=False, segments=6, radius1=0.004, radius2=0.004, depth=seg_l + 0.004)
                bm.to_mesh(mesh)
                bm.free()
                add_box_uv(obj, 1.0)
                obj.data.materials.append(mats["StringCord"])
                obj.location = t2b(mid.x, mid.y, mid.z)
                dir_b = (t2b(pt.x, pt.y, pt.z) - t2b(prev_pt.x, prev_pt.y, prev_pt.z)).normalized()
                obj.rotation_euler = dir_b.to_track_quat('Z', 'Y').to_euler()
                register_obj(obj, baked=False)
            prev_pt = pt

        # Place hanging mini-cup shades + bulbs along this run
        for fi in range(count):
            t = (fi + 0.5) / count
            fx = x0 + (x1 - x0) * t
            fz = z0 + (z1 - z0) * t
            cord_y = anchor_y - 4.0 * sag * t * (1.0 - t)
            # Clamp cup bottom safely >= 2.55 m
            cup_top_y = max(2.64, cord_y - 0.025)
            cup_h = 0.082
            cup_cy = cup_top_y - cup_h * 0.5
            bulb_y = cup_cy - 0.024

            # Alternate ruby-red solo-cup shades with frosted white/silver cups (exact Photo 1/2/3 vibe!)
            shade_mat = mats["WhiteCupShade"] if (fixture_idx % 3 == 1) else mats["RedCupShade"]

            # Socket cap + open-bottom tapered mini-cup shade (self-backlit translucent shade!) + bulb
            create_cyl_t(f"LightSocket_{fixture_idx:02d}", 0.016, 0.014, 0.026, (fx, cup_top_y + 0.012, fz), segs=10, mat=mats["StringSocket"], baked=False)
            create_cyl_t(f"LightCupShade_{fixture_idx:02d}", 0.043, 0.024, cup_h, (fx, cup_cy, fz), segs=14, mat=shade_mat, cap_ends=False, baked=False)
            create_cyl_t(f"LightBulb_{fixture_idx:02d}", 0.020, 0.024, 0.046, (fx, bulb_y, fz), segs=12, mat=mats["BulbEmissive"], baked=False)

            bulb_positions.append((fx, bulb_y, fz))
            fixture_idx += 1

    print(f"  [StringLights] Built {fixture_idx} hanging cup fixtures across {len(runs)} catenary runs.")
    return bulb_positions


def build_floor_decals(mats):
    """
    Adds grounding floor decals with ZERO gameplay collision and ZERO z-fighting with HolyBoards:
      1. Soft-edged darkened carpet traffic wear path at y = 0.0015m down the lane,
         entry steps, Beer Pong play corridor, and mini-fridge aisle.
      2. Matte blue painter's-tape throw-line & back-edge registration strips at y = 0.0020m
         cleanly beside/behind South & North HolyBoards (boards occupy X in [-0.22,+0.22], Z in [+/-1.90..+/-3.14]).
    Registered in FLOOR_DECAL_OBJS so they never occlude RoomFloor_Carpet during GI/AO bakes
    and receive exact barycentric UVMap_Light coordinates transferred from RoomFloor_Carpet!
    """
    # 1. Soft-edged darkened carpet wear path decal (y = 0.0015m, subdivided to align cleanly with carpet lightmap)
    wear_y = 0.0015
    create_uv_quad_t(
        "CarpetWearDecal_Floor",
        p_bl=(-1.65, wear_y, +3.65),
        p_br=(+2.85, wear_y, +3.65),
        p_tr=(+2.85, wear_y, -3.55),
        p_tl=(-1.65, wear_y, -3.55),
        mat=mats["CarpetWearDecal"],
        subdiv=10,
        baked=False,
        floor_decal=True,
    )

    # 2. Painter's-tape throw-line markers flush at y = 0.0020m (1.5-inch = 0.036m matte blue tape!)
    tape_y = 0.0020
    tape_w = 0.036

    def add_tape_strip(tname, x0, z0, x1, z1, width=tape_w):
        dx, dz = x1 - x0, z1 - z0
        ln = max(math.hypot(dx, dz), 1e-4)
        # Perpendicular half-width vector in XZ plane; ensure CCW (+Y up) winding!
        nx, nz = -dz / ln * (width * 0.5), dx / ln * (width * 0.5)
        # Check cross((x1-x0, 0, z1-z0), (nx, 0, nz)) = (0, (z1-z0)*nx - (x1-x0)*nz, 0) = (0, -ln*w/2, 0) -> flip perp!
        px, pz = -nx, -nz
        p_bl = (x0 - px, tape_y, z0 - pz)
        p_br = (x1 - px, tape_y, z1 - pz)
        p_tr = (x1 + px, tape_y, z1 + pz)
        p_tl = (x0 + px, tape_y, z0 + pz)
        return create_uv_quad_t(tname, p_bl, p_br, p_tr, p_tl, mat=mats["PainterTapeBlue"], baked=False, floor_decal=True)

    # North board (center Z = -2.52, footprint X in [-0.22,+0.22], Z in [-3.14,-1.90], rubber mat ends at X=-0.64)
    add_tape_strip("PainterTape_N_ThrowL", -0.56, -1.904, -0.255, -1.898)
    add_tape_strip("PainterTape_N_ThrowR", +0.255, -1.898, +0.57, -1.906)
    add_tape_strip("PainterTape_N_SideL",  -0.36, -2.522, -0.255, -2.519)
    add_tape_strip("PainterTape_N_SideR",  +0.255, -2.519, +0.36, -2.523)
    add_tape_strip("PainterTape_N_Back",   -0.25, -3.192, +0.25, -3.188)

    # South board (center Z = +2.52, footprint X in [-0.22,+0.22], Z in [+1.90,+3.14])
    add_tape_strip("PainterTape_S_ThrowL", -0.57, +1.905, -0.255, +1.898)
    add_tape_strip("PainterTape_S_ThrowR", +0.255, +1.898, +0.56, +1.904)
    add_tape_strip("PainterTape_S_SideL",  -0.36, +2.519, -0.255, +2.522)
    add_tape_strip("PainterTape_S_SideR",  +0.255, +2.522, +0.36, +2.518)
    add_tape_strip("PainterTape_S_Back",   -0.25, +3.188, +0.25, +3.193)
    print(f"  [FloorDecals] Built carpet wear path + 10 painter's-tape throw-line markers ({len(FLOOR_DECAL_OBJS)} objs)")


# ---------------------------------------------------------------------------
# 6. Cycles OPTIX Lighting Rig (Physically Calibrated to Photos 1, 2, 3!)
# ---------------------------------------------------------------------------
def setup_cycles_lighting(bulb_positions):
    """Places directional SPOT cup-shade string pools with court value hierarchy, cyan fridge area light, and arcade spill."""
    scene = bpy.context.scene
    # Pitch-black exterior world (enclosed indoor garage!)
    world = bpy.data.worlds.new("GarageEnclosedWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.0, 0.0, 0.0, 1.0)
    bg.inputs["Strength"].default_value = 0.0

    def add_light(
        name,
        ltype,
        loc_t,
        rot_t=(0, 0, 0),
        energy=20.0,
        color=(1.0, 0.72, 0.42),
        size=0.12,
        size_y=None,
        spread=None,
        spot_size=None,
        spot_blend=None,
    ):
        ld = bpy.data.lights.new(name, type=ltype)
        ld.energy = energy
        ld.color = color
        if ltype == 'POINT':
            ld.shadow_soft_size = size
        elif ltype == 'SPOT':
            ld.shadow_soft_size = size
            ld.spot_size = spot_size if spot_size is not None else math.radians(118.0)
            ld.spot_blend = spot_blend if spot_blend is not None else 0.65
        elif ltype == 'AREA':
            ld.shape = 'RECTANGLE' if size_y is not None else 'SQUARE'
            ld.size = size
            if size_y is not None:
                ld.size_y = size_y
            if spread is not None and hasattr(ld, "spread"):
                ld.spread = spread
        lo = bpy.data.objects.new(name, ld)
        bpy.context.collection.objects.link(lo)
        lo.location = t2b(*loc_t)
        rx, ry, rz = rot_t
        lo.rotation_euler = Euler((rx, -rz, ry), 'XYZ')
        return register_obj(lo, baked=False, temp=True)

    # 1. Warm 2650K Tungsten Directional SPOT Cup-Shade Pools sampled evenly along the 48 string-light runs!
    # Realistic 118-deg Solo-cup shade cones with 0.65 soft blend eliminate ceiling polka-dot glare,
    # keep perimeter corners ~18% moodier, and let the center HolyBoard court pop with warm golden pools!
    step = max(1, len(bulb_positions) // 16)
    warm_col = (1.0, 0.52, 0.18)  # Rich 2650K incandescent tungsten amber matching Photos 1-3
    for idx in range(0, len(bulb_positions), step):
        bx, by, bz = bulb_positions[idx]
        # Value hierarchy: perimeter corners ~20% moodier, side walls balanced, central criss-cross warm & inviting
        is_corner = (abs(bz) > 2.75) and (bx < -1.75 or bx > 2.10)
        is_side = (bx < -1.75 or bx > 2.10)
        if is_corner:
            pool_energy = 19.0
        elif is_side:
            pool_energy = 25.0
        else:
            pool_energy = 30.5
        add_light(
            f"StringPool_{idx:02d}",
            'SPOT',
            (bx, by - 0.06, bz),
            rot_t=(0.0, 0.0, 0.0),  # Points straight down (-Y in Three.js / -Z in Blender)
            energy=pool_energy,
            color=warm_col,
            size=0.14,
            spot_size=math.radians(118.0),
            spot_blend=0.65,
        )

    # 1b. Gentle Play-Zone Focus Pools over North & South HolyBoards (court value hierarchy!)
    add_light(
        "StringPool_CourtNorth",
        'SPOT',
        (0.0, 2.58, -2.42),
        rot_t=(0.0, 0.0, 0.0),
        energy=31.0,
        color=(1.0, 0.55, 0.20),
        size=0.22,
        spot_size=math.radians(108.0),
        spot_blend=0.72,
    )
    add_light(
        "StringPool_CourtSouth",
        'SPOT',
        (0.0, 2.58, +2.42),
        rot_t=(0.0, 0.0, 0.0),
        energy=31.0,
        color=(1.0, 0.55, 0.20),
        size=0.22,
        spot_size=math.radians(108.0),
        spot_blend=0.72,
    )

    # 2. Soft warm overhead bounce fill (broad low-intensity ambient floor lift so deep shadows stay rich & noiseless)
    add_light("WarmFill_North", 'AREA', (0.20, 2.52, -1.70), rot_t=(0.0, 0.0, 0.0), energy=7.5, color=(1.0, 0.54, 0.20), size=2.4, size_y=2.8, spread=math.radians(145))
    add_light("WarmFill_South", 'AREA', (0.20, 2.52, +1.70), rot_t=(0.0, 0.0, 0.0), energy=6.8, color=(1.0, 0.54, 0.20), size=2.4, size_y=2.8, spread=math.radians(145))

    # 3. HERO Icy-Cyan Mini-Fridge Area Light radiating West (-X) across Beer Pong Table & Floor!
    # Focused 108-deg spread keeps cyan spill vivid on Beer Pong & East floor without cooling the West wall murals!
    ld_f = bpy.data.lights.new("HeroFridge_CyanArea", type='AREA')
    ld_f.energy = 36.0
    ld_f.color = (0.14, 0.90, 1.0)
    ld_f.shape = 'RECTANGLE'
    ld_f.size = 0.46
    ld_f.size_y = 0.86
    if hasattr(ld_f, "spread"):
        ld_f.spread = math.radians(108)
    lo_f = bpy.data.objects.new("HeroFridge_CyanArea", ld_f)
    bpy.context.collection.objects.link(lo_f)
    lo_f.location = t2b(2.86, 0.56, -0.95)
    lo_f.rotation_euler = Euler((0.0, +math.pi / 2, 0.0), 'XYZ')
    register_obj(lo_f, baked=False, temp=True)

    # Extra soft cyan omni bounce right outside fridge glass (larger soft radius avoids frame hotspot!)
    add_light("HeroFridge_CyanSpill", 'POINT', (2.72, 0.56, -0.95), energy=7.5, color=(0.16, 0.94, 1.0), size=0.28)

    # 4. Retro Arcade CRT Soft Blue-Warm Spill (West Wall)
    add_light("Arcade_CrtSpill", 'POINT', (-1.82, 1.18, -0.18), energy=5.5, color=(0.48, 0.76, 1.0), size=0.16)
    add_light("Arcade_MarqueeSpill", 'POINT', (-1.88, 1.66, -0.20), energy=3.2, color=(1.0, 0.62, 0.24), size=0.12)


# ---------------------------------------------------------------------------
# 7. Cycles OPTIX Configuration, Shared UV2 Packing, Baking & HDR Probe
# ---------------------------------------------------------------------------
def configure_cycles_optix(scene, samples=160):
    scene.render.engine = 'CYCLES'
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = 'OPTIX'
    prefs.get_devices()
    gpu_found = False
    for d in prefs.devices:
        use = (d.type == 'OPTIX')
        d.use = use
        if use:
            gpu_found = True
            print(f"  [Cycles] Enabled OPTIX GPU: {d.name}")
    if not gpu_found:
        prefs.compute_device_type = 'CUDA'
        prefs.get_devices()
        for d in prefs.devices:
            use = (d.type == 'CUDA')
            d.use = use
            if use:
                gpu_found = True
                print(f"  [Cycles] Fallback CUDA GPU: {d.name}")
    scene.cycles.device = 'GPU' if gpu_found else 'CPU'
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.015
    scene.cycles.max_bounces = 8
    scene.cycles.diffuse_bounces = 4
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 4
    scene.cycles.transparent_max_bounces = 6
    scene.cycles.sample_clamp_indirect = 8.0
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    scene.cycles.denoising_input_passes = 'RGB_ALBEDO_NORMAL'
    scene.cycles.denoising_use_gpu = True


def join_static_for_single_pass_bake(static_objs):
    """
    Joins all static meshes into ONE multi-material mesh before UV2 packing & Cycles baking!
    Why: Blender's bpy.ops.object.bake re-syncs the entire scene & runs OIDN once PER object;
    joining 550 parts -> 1 multi-material mesh gives a 30x speedup (~15s instead of 10min!)
    AND eliminates inter-object denoiser seam mismatches!
    """
    t0 = time.time()
    bpy.ops.object.select_all(action='DESELECT')
    valid_objs = [o for o in static_objs if o.name in bpy.data.objects and o.type == 'MESH' and len(o.data.polygons) > 0]
    for o in valid_objs:
        ensure_uv_layer(o.data, "UVMap")
        o.select_set(True)
    bpy.context.view_layer.objects.active = valid_objs[0]
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    if len(valid_objs) > 1:
        bpy.ops.object.join()
    unified = bpy.context.view_layer.objects.active
    unified.name = "GarageStaticUnified"
    unified.data.name = "GarageStaticUnified"
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    print(f"  [Join] Unified {len(valid_objs)} static parts -> 1 multi-material bake mesh ({len(unified.data.polygons)} polys) in {time.time() - t0:.2f}s")
    return [unified]


def build_shared_uv2(static_objs):
    """
    Unifies static geometry and builds a clean shared non-overlapping UVMap_Light (uv1)
    with uniform world-space texel density across the entire garage!
    """
    valid_objs = join_static_for_single_pass_bake(static_objs)
    t0 = time.time()
    unified = valid_objs[0]

    uvs = unified.data.uv_layers
    if not uvs:
        uvs.new(name="UVMap")
    else:
        uvs[0].name = "UVMap"
    lm = uvs.get("UVMap_Light") or uvs.new(name="UVMap_Light")
    uvs.active = lm
    uvs["UVMap"].active_render = True

    bpy.ops.object.select_all(action='DESELECT')
    unified.select_set(True)
    bpy.context.view_layer.objects.active = unified
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(
        angle_limit=math.radians(86.0),
        island_margin=0.0008,
        area_weight=0.0,
        correct_aspect=True,
        scale_to_bounds=True,
    )
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.average_islands_scale()
    bpy.ops.uv.pack_islands(margin=0.0020, rotate=True, scale=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    STATIC_BAKE_OBJS[:] = [unified]
    print(f"  [UV2] Packed shared UVMap_Light on unified mesh in {time.time() - t0:.2f}s")
    project_floor_decals_uv2(unified)
    return [unified]


def project_floor_decals_uv2(unified):
    """
    Transfers exact barycentric UVMap_Light coordinates from RoomFloor_Carpet polygons inside
    GarageStaticUnified onto every FLOOR_DECAL_OBJS mesh (carpet wear path + painter's tape).
    Result: zero ray occlusion on the carpet during Cycles GI/AO bake + pixel-exact lightmap alignment!
    """
    if not FLOOR_DECAL_OBJS:
        return
    t0 = time.time()
    me = unified.data
    uv_light = me.uv_layers.get("UVMap_Light")
    if uv_light is None:
        return

    carpet_mat_indices = {
        idx for idx, slot in enumerate(unified.material_slots)
        if slot.material and slot.material.name == "CarpetFloor"
    }
    mw = unified.matrix_world
    tri_verts = []
    tri_indices = []
    tri_uvs = []
    tri_coords = []

    for poly in me.polygons:
        if poly.material_index not in carpet_mat_indices:
            continue
        if poly.normal.z < 0.95:
            continue
        l_idxs = list(poly.loop_indices)
        if len(l_idxs) < 3:
            continue
        v_ws = [mw @ me.vertices[me.loops[li].vertex_index].co for li in l_idxs]
        u_ws = [uv_light.data[li].uv.copy() for li in l_idxs]
        # Fan-triangulate polygon (quads -> 2 tris)
        for k in range(1, len(l_idxs) - 1):
            base_i = len(tri_verts)
            a, b, c = v_ws[0], v_ws[k], v_ws[k + 1]
            tri_verts.extend([a, b, c])
            tri_indices.append((base_i, base_i + 1, base_i + 2))
            tri_coords.append((a, b, c))
            tri_uvs.append((u_ws[0], u_ws[k], u_ws[k + 1]))

    if not tri_indices:
        print("  [UV2 Decals] WARNING: No CarpetFloor polygons found for UV2 projection!")
        return

    bvh = BVHTree.FromPolygons(tri_verts, tri_indices)
    max_dist = 0.0
    total_loops = 0

    for d_obj in FLOOR_DECAL_OBJS:
        if d_obj.name not in bpy.data.objects or d_obj.type != 'MESH':
            continue
        d_me = d_obj.data
        ensure_uv_layer(d_me, "UVMap")
        d_uv_light = d_me.uv_layers.get("UVMap_Light") or d_me.uv_layers.new(name="UVMap_Light")
        d_mw = d_obj.matrix_world
        for lp in d_me.loops:
            wpos = d_mw @ d_me.vertices[lp.vertex_index].co
            query = Vector((wpos.x, wpos.y, 0.0))
            _loc, _nor, tri_idx, dist = bvh.find_nearest(query)
            if tri_idx is None:
                continue
            if dist > max_dist:
                max_dist = dist
            a, b, c = tri_coords[tri_idx]
            uva, uvb, uvc = tri_uvs[tri_idx]
            v0x, v0y = b.x - a.x, b.y - a.y
            v1x, v1y = c.x - a.x, c.y - a.y
            v2x, v2y = wpos.x - a.x, wpos.y - a.y
            denom = v0x * v1y - v1x * v0y
            if abs(denom) > 1e-12:
                bv = (v2x * v1y - v1x * v2y) / denom
                bw = (v0x * v2y - v2x * v0y) / denom
                bu = 1.0 - bv - bw
            else:
                bu, bv, bw = 1.0, 0.0, 0.0
            d_uv_light.data[lp.index].uv = uva * bu + uvb * bv + uvc * bw
            total_loops += 1
        d_me.uv_layers.active = d_me.uv_layers["UVMap"]
        d_me.uv_layers["UVMap"].active_render = True

    print(f"  [UV2 Decals] Projected exact CarpetFloor UVMap_Light onto {len(FLOOR_DECAL_OBJS)} floor decals ({total_loops} loops, maxDist={max_dist:.5f}m) in {time.time() - t0:.2f}s")


def save_webp_via_py314(npy_path, webp_path, quality=92):
    """Converts uint8 RGB/L numpy array to WebP via system Python 3.14 Pillow 12.1.0."""
    code = (
        "import numpy as np; from PIL import Image; "
        f"arr = np.load(r'{npy_path}'); "
        "mode = 'RGB' if arr.ndim == 3 else 'L'; "
        f"Image.fromarray(arr, mode).save(r'{webp_path}', 'WEBP', quality={quality}, method=6)"
    )
    subprocess.run([PYTHON314_EXE, "-c", code], check=True)
    os.remove(npy_path)
    kb = os.path.getsize(webp_path) / 1024.0
    print(f"  [WebP] Saved {os.path.basename(webp_path)} ({kb:.1f} KB)")


def despeckle_fireflies_3x3(rgb):
    """Removes isolated Cycles Monte Carlo firefly pixels via exact 3x3 neighborhood median."""
    out = rgb.copy()
    h, w, _ = rgb.shape
    for c in range(3):
        ch = rgb[:, :, c]
        padded = np.pad(ch, 1, mode='edge')
        stack = np.stack([
            padded[0:h,     0:w],     padded[0:h,     1:w + 1], padded[0:h,     2:w + 2],
            padded[1:h + 1, 0:w],     padded[1:h + 1, 1:w + 1], padded[1:h + 1, 2:w + 2],
            padded[2:h + 2, 0:w],     padded[2:h + 2, 1:w + 1], padded[2:h + 2, 2:w + 2],
        ], axis=0)
        med = np.median(stack, axis=0)
        spike = ch > np.maximum(med * 1.40, med + 0.05)
        out[:, :, c] = np.where(spike, med, ch)
    return out


def denoise_image_oidn_compositor(img, nor_img, res):
    """
    Runs Blender 4.5's Normal-Guided OpenImageDenoise Compositor node (use_hdr=True, prefilter='ACCURATE')
    linking both the raw linear float32 baked lightmap AND signed object-space normals into OIDN
    for razor-sharp denoised shadow edges and zero speckles.
    """
    t0 = time.time()
    tmp_exr = os.path.join(GARAGE_OUT_DIR, "_tmp_oidn_lm.exr")
    d_scene = bpy.data.scenes.new("DenoiseLMScene")
    d_scene.render.engine = 'CYCLES'
    d_scene.cycles.device = 'CPU'
    d_scene.cycles.samples = 1
    d_scene.use_nodes = True
    d_scene.render.resolution_x = res
    d_scene.render.resolution_y = res
    d_scene.render.resolution_percentage = 100
    d_scene.view_settings.view_transform = 'Raw'
    d_scene.render.image_settings.file_format = 'OPEN_EXR'
    d_scene.render.image_settings.color_mode = 'RGB'
    d_scene.render.image_settings.color_depth = '32'
    d_scene.render.filepath = tmp_exr

    # Add dummy camera so Blender compositor render runs cleanly
    cam_d = bpy.data.cameras.new("_TmpDenoiseCam")
    cam_o = bpy.data.objects.new("_TmpDenoiseCam", cam_d)
    d_scene.collection.objects.link(cam_o)
    d_scene.camera = cam_o

    nt = d_scene.node_tree
    nt.nodes.clear()
    n_img = nt.nodes.new("CompositorNodeImage")
    n_img.image = img
    n_nor = nt.nodes.new("CompositorNodeImage")
    n_nor.image = nor_img
    n_den = nt.nodes.new("CompositorNodeDenoise")
    n_den.use_hdr = True
    if hasattr(n_den, "prefilter"):
        n_den.prefilter = 'ACCURATE'
    n_out = nt.nodes.new("CompositorNodeComposite")
    nt.links.new(n_img.outputs["Image"], n_den.inputs["Image"])
    nt.links.new(n_nor.outputs["Image"], n_den.inputs["Normal"])
    nt.links.new(n_den.outputs["Image"], n_out.inputs["Image"])

    bpy.ops.render.render(write_still=True, scene=d_scene.name)

    den_img = bpy.data.images.load(tmp_exr, check_existing=False)
    px = np.empty(res * res * 4, dtype=np.float32)
    den_img.pixels.foreach_get(px)
    rgb_den = np.maximum(px.reshape(res, res, 4)[:, :, :3], 0.0)

    bpy.data.images.remove(den_img)
    bpy.data.objects.remove(cam_o, do_unlink=True)
    bpy.data.cameras.remove(cam_d)
    bpy.data.scenes.remove(d_scene)
    if os.path.exists(tmp_exr):
        os.remove(tmp_exr)
    print(f"  [OIDN] Normal-guided Compositor denoised {res}x{res} float32 lightmap in {time.time() - t0:.2f}s")
    return rgb_den


def bake_gi_and_ao(scene, valid_objs, opts):
    """
    1. Bakes 2048x2048 firefly-clamped pure GI irradiance (DIFFUSE, Direct+Indirect, Color=False,
       224 spp) -> 3x3 outlier despeckle -> explicit Blender Compositor OIDN Denoise ->
       K=4.0 soft-knee sRGB WebP!
    2. Bakes 1024x1024 exact 0.45m room-crevice AO (ShaderNodeAmbientOcclusion -> EMIT) -> WebP
    Returns irradiance telemetry dict for garage_bake_meta.json.
    """
    lm_res = opts["lm_res"]
    ao_res = opts["ao_res"]

    # Ensure UVMap_Light is active on all static objects during bake
    for o in valid_objs:
        o.data.uv_layers.active = o.data.uv_layers["UVMap_Light"]
        o.data.uv_layers["UVMap"].active_render = True

    mats = {s.material for o in valid_objs for s in o.material_slots if s.material and s.material.use_nodes}

    # --- PASS 1: Pure GI Irradiance Bake (clamped + tiny emitters hidden from diffuse rays!) ---
    t0 = time.time()
    configure_cycles_optix(scene, samples=opts["samples"])
    scene.cycles.adaptive_threshold = 0.015
    scene.cycles.sample_clamp_direct = 2.6
    scene.cycles.sample_clamp_indirect = 1.6

    # Temporarily hide floor decals during GI/NORMAL/AO bakes so they never darken RoomFloor_Carpet underneath!
    hidden_decals = []
    for d_obj in FLOOR_DECAL_OBJS:
        if d_obj.name in bpy.data.objects and not d_obj.hide_render:
            d_obj.hide_render = True
            hidden_decals.append(d_obj)

    # Hide tiny 2cm LightBulb_* & Fridge_LedBar meshes from diffuse bake rays ONLY
    # and temporarily moderate FridgeGlow inner-wall emission (13->0.95) during diffuse bake so
    # cans/wire shelves sitting 1cm from the liner don't create irradiance spikes (restored before HDR probes!).
    hidden_diffuse_objs = []
    for o in EXCLUDED_OBJS:
        if o.name in bpy.data.objects and (o.name.startswith("LightBulb_") or o.name == "Fridge_LedBar"):
            if o.visible_diffuse:
                o.visible_diffuse = False
                hidden_diffuse_objs.append(o)

    fg_mat = bpy.data.materials.get("FridgeGlow")
    fg_orig_em = None
    if fg_mat and fg_mat.use_nodes:
        fg_bsdf = fg_mat.node_tree.nodes.get("Principled BSDF")
        if fg_bsdf:
            fg_orig_em = fg_bsdf.inputs["Emission Strength"].default_value
            fg_bsdf.inputs["Emission Strength"].default_value = 0.95

    # Textbook pure-irradiance rule: irradiance E(x) is independent of surface metallicity;
    # temporarily zeroing Metallic during DIFFUSE (Color=False) prevents 1/(1-metallic) amplification
    # on 95% chrome fridge wires & galvanized tracks (restored immediately after bake!).
    saved_metallic = []
    for mat in mats:
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf and not bsdf.inputs["Metallic"].is_linked:
            mv = bsdf.inputs["Metallic"].default_value
            if mv > 0.0:
                saved_metallic.append((bsdf, mv))
                bsdf.inputs["Metallic"].default_value = 0.0

    img = bpy.data.images.new("GarageLM", lm_res, lm_res, alpha=False, float_buffer=True)
    img.colorspace_settings.name = 'Non-Color'

    for mat in mats:
        nt = mat.node_tree
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.name = "_BAKE_TARGET"
        tex.image = img
        for n in nt.nodes:
            n.select = False
        tex.select = True
        nt.nodes.active = tex

    bpy.ops.object.select_all(action='DESELECT')
    for o in valid_objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = valid_objs[0]

    scene.render.bake.use_pass_direct = True
    scene.render.bake.use_pass_indirect = True
    scene.render.bake.use_pass_color = False
    scene.render.bake.margin = 16
    scene.render.bake.margin_type = 'EXTEND'
    scene.render.bake.use_clear = True

    print(f"  [Bake GI] Baking {lm_res}x{lm_res} @ {opts['samples']} spp (clamp D=2.6/I=1.6, margin=16)...")
    bpy.ops.object.bake(type='DIFFUSE')
    print(f"  [Bake GI] Raw bake completed in {time.time() - t0:.2f}s")

    # Restore diffuse visibility, metallic values, & FridgeGlow HDR emission for reflection probes & GLB!
    for o in hidden_diffuse_objs:
        o.visible_diffuse = True
    for bsdf, mv in saved_metallic:
        bsdf.inputs["Metallic"].default_value = mv
    if fg_mat and fg_orig_em is not None:
        fg_mat.node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = fg_orig_em

    # Read raw linear float32 pixels -> 3x3 firefly despeckle -> 1-spp NORMAL pass -> Normal-Guided OIDN!
    px = np.empty(lm_res * lm_res * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    rgb_raw = np.maximum(px.reshape(lm_res, lm_res, 4)[:, :, :3], 0.0)
    valid_mask = (rgb_raw.max(axis=2) > 1e-4)

    rgb_desp = despeckle_fireflies_3x3(rgb_raw)
    # Write despeckled linear pixels back into img before Normal-Guided Compositor OIDN pass
    rgba_desp = np.ones((lm_res, lm_res, 4), dtype=np.float32)
    rgba_desp[:, :, :3] = rgb_desp
    img.pixels.foreach_set(rgba_desp.ravel())
    img.update()

    # --- PASS 1b: Fast 1-spp Object/World-Space NORMAL Bake for Normal-Guided OIDN ---
    t_nor = time.time()
    nor_img = bpy.data.images.new("GarageNormal", lm_res, lm_res, alpha=False, float_buffer=True)
    nor_img.colorspace_settings.name = 'Non-Color'
    for mat in mats:
        mat.node_tree.nodes["_BAKE_TARGET"].image = nor_img

    scene.cycles.samples = 1
    scene.cycles.use_adaptive_sampling = False
    scene.render.bake.normal_space = 'OBJECT'
    scene.render.bake.margin = 16
    scene.render.bake.margin_type = 'EXTEND'
    scene.render.bake.use_clear = True
    print(f"  [Bake Normal] Baking 1-spp {lm_res}x{lm_res} object-space normal guide for OIDN...")
    bpy.ops.object.bake(type='NORMAL')
    print(f"  [Bake Normal] Completed in {time.time() - t_nor:.2f}s")

    npx = np.empty(lm_res * lm_res * 4, dtype=np.float32)
    nor_img.pixels.foreach_get(npx)
    n_raw = npx.reshape(lm_res, lm_res, 4)[:, :, :3]
    # Blender NORMAL bake maps [-1, 1] -> [0, 1]; convert back to signed unit world-space normals for OIDN!
    n_signed = n_raw * 2.0 - 1.0
    n_len = np.linalg.norm(n_signed, axis=2, keepdims=True)
    n_unit = np.where((valid_mask[:, :, None]) & (n_len > 1e-4), n_signed / np.maximum(n_len, 1e-6), 0.0)
    n_rgba = np.ones((lm_res, lm_res, 4), dtype=np.float32)
    n_rgba[:, :, :3] = n_unit
    nor_img.pixels.foreach_set(n_rgba.ravel())
    nor_img.update()

    rgb = denoise_image_oidn_compositor(img, nor_img, lm_res)
    bpy.data.images.remove(nor_img)
    scene.cycles.use_adaptive_sampling = True
    # Zero out untouched gutter regions cleanly while preserving all 16px extended margins!
    rgb = np.where(valid_mask[:, :, None], rgb, 0.0)

    lum = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
    nz_lum = lum[valid_mask]
    stats = {
        "p10": float(np.percentile(nz_lum, 10)) if nz_lum.size else 0.0,
        "p50": float(np.percentile(nz_lum, 50)) if nz_lum.size else 0.0,
        "p90": float(np.percentile(nz_lum, 90)) if nz_lum.size else 0.0,
        "p95": float(np.percentile(nz_lum, 95)) if nz_lum.size else 0.0,
        "p99": float(np.percentile(nz_lum, 99)) if nz_lum.size else 0.0,
        "max": float(rgb.max()),
        "rawMaxBeforeDenoise": float(rgb_raw.max()),
        "coverageFrac": float(nz_lum.size / float(lm_res * lm_res)),
    }
    print(f"  [Bake GI Stats] p50={stats['p50']:.3f} p95={stats['p95']:.3f} p99={stats['p99']:.3f} max={stats['max']:.2f} (rawMax={stats['rawMaxBeforeDenoise']:.2f}) cov={stats['coverageFrac']*100:.1f}%")

    K, knee = LIGHTMAP_K, LIGHTMAP_KNEE
    rgb_c = np.where(rgb > knee, knee + (K - knee) * (1.0 - np.exp(-(rgb - knee) / (K - knee))), rgb)
    lin = np.clip(rgb_c / K, 0.0, 1.0)
    srgb = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(np.maximum(lin, 1e-10), 1.0 / 2.4) - 0.055)
    lm_u8 = np.flipud(np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8))

    lm_npy = os.path.join(GARAGE_OUT_DIR, "_tmp_lm.npy")
    lm_webp = os.path.join(GARAGE_OUT_DIR, "garage_lightmap.webp")
    np.save(lm_npy, lm_u8)
    save_webp_via_py314(lm_npy, lm_webp, quality=92)

    # --- PASS 2: Exact 0.45m Room-Crevice Ambient Occlusion Bake ---
    ao_img = None
    saved_links = []
    if not opts.get("skip_ao", False):
        t1 = time.time()
        ao_img = bpy.data.images.new("GarageAO", ao_res, ao_res, alpha=False, float_buffer=False)
        ao_img.colorspace_settings.name = 'Non-Color'

        for mat in mats:
            nt = mat.node_tree
            nt.nodes["_BAKE_TARGET"].image = ao_img
            out_node = next((n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL'), None)
            if out_node and out_node.inputs["Surface"].is_linked:
                orig_from = out_node.inputs["Surface"].links[0].from_socket
                saved_links.append((nt, out_node, orig_from))
                ao_node = nt.nodes.new("ShaderNodeAmbientOcclusion")
                ao_node.name = "_TMP_AO"
                ao_node.samples = 4
                ao_node.inputs["Distance"].default_value = AO_DISTANCE
                em_node = nt.nodes.new("ShaderNodeEmission")
                em_node.name = "_TMP_AO_EMIT"
                nt.links.new(ao_node.outputs["AO"], em_node.inputs["Color"])
                nt.links.new(em_node.outputs["Emission"], out_node.inputs["Surface"])

        scene.cycles.samples = opts["ao_samples"]
        scene.render.bake.margin = 5
        scene.render.bake.use_clear = True
        print(f"  [Bake AO] Baking {ao_res}x{ao_res} @ {opts['ao_samples']} spp (distance={AO_DISTANCE}m)...")
        bpy.ops.object.bake(type='EMIT')
        print(f"  [Bake AO] Completed in {time.time() - t1:.2f}s")

        apx = np.empty(ao_res * ao_res * 4, dtype=np.float32)
        ao_img.pixels.foreach_get(apx)
        ao_u8 = np.flipud(np.clip(np.round(apx.reshape(ao_res, ao_res, 4)[:, :, 0] * 255.0), 0, 255).astype(np.uint8))

        ao_npy = os.path.join(GARAGE_OUT_DIR, "_tmp_ao.npy")
        ao_webp = os.path.join(GARAGE_OUT_DIR, "garage_ao.webp")
        np.save(ao_npy, ao_u8)
        save_webp_via_py314(ao_npy, ao_webp, quality=92)
    else:
        print("  [Bake AO] Skipped (--skip-ao; preserving freshly baked garage_ao.webp)")

    # Restore original material outputs & remove temporary bake/AO nodes!
    for nt, out_node, orig_from in saved_links:
        nt.links.new(orig_from, out_node.inputs["Surface"])
        for tmp_name in ("_TMP_AO", "_TMP_AO_EMIT"):
            if tmp_name in nt.nodes:
                nt.nodes.remove(nt.nodes[tmp_name])

    for mat in mats:
        nt = mat.node_tree
        if "_BAKE_TARGET" in nt.nodes:
            nt.nodes.remove(nt.nodes["_BAKE_TARGET"])

    # Restore UVMap as active UV on all static meshes and re-enable floor decals before HDR probes & GLB export
    for o in valid_objs:
        o.data.uv_layers.active = o.data.uv_layers["UVMap"]
        o.data.uv_layers["UVMap"].active_render = True
    for d_obj in hidden_decals:
        d_obj.hide_render = False

    bpy.data.images.remove(img)
    if ao_img is not None:
        bpy.data.images.remove(ao_img)
    return stats


def render_equirect_probe(scene, filename, loc_t, res_x, res_y, samples=96):
    """
    Renders an unclamped float32 360-deg equirectangular Cycles HDR reflection probe
    with verified 6/6 cardinal alignment (#23) from Three.js position loc_t.
    """
    t0 = time.time()
    configure_cycles_optix(scene, samples=samples)
    # Restore unclamped HDR range so blazing cyan fridge & 48 warm tungsten bulbs gleam in PMREM!
    scene.cycles.sample_clamp_direct = 0.0
    scene.cycles.sample_clamp_indirect = 10.0

    cam_data = bpy.data.cameras.new(f"EnvCam_{filename}")
    cam_data.type = 'PANO'
    cam_data.panorama_type = 'EQUIRECTANGULAR'
    cam_obj = bpy.data.objects.new(f"EnvCam_{filename}", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    cam_obj.location = t2b(*loc_t)
    cam_obj.rotation_euler = Euler((math.pi / 2.0, 0.0, -math.pi / 2.0), 'XYZ')
    scene.camera = cam_obj

    scene.render.resolution_x = res_x
    scene.render.resolution_y = res_y
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'HDR'
    scene.render.image_settings.color_mode = 'RGB'
    out_hdr = os.path.join(GARAGE_OUT_DIR, filename)
    scene.render.filepath = out_hdr

    print(f"  [Env HDR] Rendering {res_x}x{res_y} 360-deg probe {filename} at {loc_t} @ {samples} spp...")
    bpy.ops.render.render(write_still=True)
    kb = os.path.getsize(out_hdr) / 1024.0
    print(f"  [Env HDR] Saved {filename} ({kb:.1f} KB) in {time.time() - t0:.2f}s")

    bpy.data.objects.remove(cam_obj, do_unlink=True)
    bpy.data.cameras.remove(cam_data)


def render_env_hdr(scene, samples=96):
    render_equirect_probe(scene, "garage_env.hdr", (0.0, 1.35, 0.0), 1024, 512, samples=samples)


def render_pong_env_hdr(scene, samples=64):
    """Local 512x256 HDR probe 8cm above the K R A Z Beer Pong tabletop for mirror-gloss cyan fridge glare!"""
    render_equirect_probe(scene, "garage_pong_env.hdr", (2.07, 0.84, -1.05), 512, 256, samples=samples)


def _sh_eval_irradiance(coeffs, nx, ny, nz):
    """Exact Three.js SphericalHarmonics3.getIrradianceAt(normal) for verification."""
    c = coeffs
    r = (
        c[0] * 0.886227
        + c[1] * (2.0 * 0.511664 * ny)
        + c[2] * (2.0 * 0.511664 * nz)
        + c[3] * (2.0 * 0.511664 * nx)
        + c[4] * (2.0 * 0.429043 * nx * ny)
        + c[5] * (2.0 * 0.429043 * ny * nz)
        + c[6] * (0.743125 * nz * nz - 0.247708)
        + c[7] * (2.0 * 0.429043 * nx * nz)
        + c[8] * (0.429043 * (nx * nx - ny * ny))
    )
    return np.maximum(r, 0.0)


def _clear_probe_location(scene, loc_t):
    """
    Verifies a Three.js probe point isn't embedded inside solid furniture (e.g. couch arm roll).
    If any cardinal ray hits a backface from inside a closed mesh, nudges the render origin slightly
    toward the open room center / upward while leaving the grid metadata bounds untouched.
    """
    depsgraph = bpy.context.evaluated_depsgraph_get()
    cardinals = [
        Vector((1, 0, 0)), Vector((-1, 0, 0)),
        Vector((0, 1, 0)), Vector((0, -1, 0)),
        Vector((0, 0, 1)), Vector((0, 0, -1)),
    ]

    def is_inside_mesh(pt_t):
        origin = t2b(*pt_t)
        for d in cardinals:
            hit, _loc, nor, _idx, _obj, _mat = scene.ray_cast(depsgraph, origin, d, distance=0.35)
            if hit and nor.dot(d) > 0.05:
                return True
        return False

    if not is_inside_mesh(loc_t):
        return loc_t, False

    tx, ty, tz = loc_t
    # Try nudging gently upward and/or inward toward room center (0.35, 1.35, 0.0)
    center = Vector((0.35, 1.35, 0.0))
    orig_v = Vector((tx, ty, tz))
    inward = (center - orig_v)
    inward_xz = Vector((inward.x, 0.0, inward.z))
    if inward_xz.length > 1e-4:
        inward_xz.normalize()
    for step in (0.10, 0.18, 0.26, 0.36):
        candidates = [
            (tx, ty + step, tz),
            (tx + inward_xz.x * step, ty + 0.08, tz + inward_xz.z * step),
            (tx + inward_xz.x * step, ty + step, tz + inward_xz.z * step),
        ]
        for cand in candidates:
            if not is_inside_mesh(cand):
                return cand, True
    return (tx + inward_xz.x * 0.40, ty + 0.30, tz + inward_xz.z * 0.40), True


def bake_sh_probe_grid(scene, samples=32):
    """
    Renders a 3x2x4 (24-probe) grid of 32x16 equirectangular Cycles HDR probes inside the lit garage
    and projects each into L2 Spherical Harmonics (9 [r, g, b] arrays) matching Three.js
    SphericalHarmonics3 / LightProbeGenerator convention in Three.js Y-up right-handed coordinates.
    Flat index order: idx = ix + 3 * (iy + 2 * iz).
    """
    t0 = time.time()
    dims = [3, 2, 4]
    grid_min = [-2.0, 0.65, -3.2]
    grid_max = [2.7, 1.85, 3.2]
    xs = np.linspace(grid_min[0], grid_max[0], dims[0])
    ys = np.linspace(grid_min[1], grid_max[1], dims[1])
    zs = np.linspace(grid_min[2], grid_max[2], dims[2])

    w, h = 32, 16
    configure_cycles_optix(scene, samples=samples)
    scene.cycles.use_denoising = False
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.sample_clamp_direct = 16.0
    scene.cycles.sample_clamp_indirect = 8.0

    # Precompute exact Three.js Y-up unit directions & SH basis on (h, w) equirectangular grid
    # Camera rot=(pi/2, 0, -pi/2): u=0.5->+X(East), u=0.75->+Z(South), u=0.25->-Z(North), v=1->+Y(Up)
    iy_g, ix_g = np.mgrid[0:h, 0:w].astype(np.float64)
    u = (ix_g + 0.5) / float(w)
    v = (iy_g + 0.5) / float(h)
    theta = (1.0 - v) * math.pi
    phi = (u - 0.5) * 2.0 * math.pi
    dx = np.sin(theta) * np.cos(phi)
    dy = np.cos(theta)
    dz = np.sin(theta) * np.sin(phi)

    weight = np.sin(theta)
    norm = (4.0 * math.pi) / float(weight.sum())
    # Exact Three.js SphericalHarmonics3.getBasisAt(normal) basis functions
    basis = np.stack([
        np.full_like(dx, 0.282095),
        0.488603 * dy,
        0.488603 * dz,
        0.488603 * dx,
        1.092548 * dx * dy,
        1.092548 * dy * dz,
        0.315392 * (3.0 * dz * dz - 1.0),
        1.092548 * dx * dz,
        0.546274 * (dx * dx - dy * dy),
    ], axis=0)  # (9, h, w)
    weighted_basis = basis * (weight[None, :, :] * norm)

    cam_data = bpy.data.cameras.new("SHProbeCam")
    cam_data.type = 'PANO'
    cam_data.panorama_type = 'EQUIRECTANGULAR'
    cam_obj = bpy.data.objects.new("SHProbeCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    cam_obj.rotation_euler = Euler((math.pi / 2.0, 0.0, -math.pi / 2.0), 'XYZ')
    scene.camera = cam_obj

    scene.render.resolution_x = w
    scene.render.resolution_y = h
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'HDR'
    scene.render.image_settings.color_mode = 'RGB'
    tmp_hdr = os.path.join(GARAGE_OUT_DIR, "_tmp_sh_probe.hdr")
    scene.render.filepath = tmp_hdr

    total_probes = dims[0] * dims[1] * dims[2]
    probes = [None] * total_probes
    coeffs_arr = [None] * total_probes
    nudged_count = 0

    print(f"  [SH Grid] Rendering {total_probes} probes ({dims[0]}x{dims[1]}x{dims[2]} @ {w}x{h}, {samples} spp)...")
    for iz in range(dims[2]):
        for iy in range(dims[1]):
            for ix in range(dims[0]):
                idx = ix + dims[0] * (iy + dims[1] * iz)
                loc_t = (float(xs[ix]), float(ys[iy]), float(zs[iz]))
                safe_loc_t, was_nudged = _clear_probe_location(scene, loc_t)
                if was_nudged:
                    nudged_count += 1
                    print(f"    [SH Grid] Probe #{idx:02d} {tuple(round(c, 2) for c in loc_t)} nudged clear -> {tuple(round(c, 2) for c in safe_loc_t)}")
                cam_obj.location = t2b(*safe_loc_t)
                bpy.ops.render.render(write_still=True)

                im = bpy.data.images.load(tmp_hdr, check_existing=False)
                px = np.empty(w * h * 4, dtype=np.float32)
                im.pixels.foreach_get(px)
                bpy.data.images.remove(im)

                rgb = np.maximum(px.reshape(h, w, 4)[:, :, :3].astype(np.float64), 0.0)
                coeffs = np.einsum('jhw,hwc->jc', weighted_basis, rgb)  # (9, 3)
                coeffs_arr[idx] = coeffs
                probes[idx] = [[round(float(coeffs[j, c]), 5) for c in range(3)] for j in range(9)]

    if os.path.exists(tmp_hdr):
        os.remove(tmp_hdr)
    bpy.data.objects.remove(cam_obj, do_unlink=True)
    bpy.data.cameras.remove(cam_data)
    scene.cycles.use_denoising = True
    scene.cycles.use_adaptive_sampling = True

    # Self-verification of directional SH alignment & physical non-zero coverage
    fridge_idx = 2 + 3 * (0 + 2 * 1)   # (2.7, 0.65, -1.067) directly facing East cyan fridge (+X)
    center_idx = 1 + 3 * (0 + 2 * 1)   # (0.35, 0.65, -1.067) center court
    center_s_idx = 1 + 3 * (0 + 2 * 2) # (0.35, 0.65, +1.067) center-south court
    f_px = _sh_eval_irradiance(coeffs_arr[fridge_idx], 1.0, 0.0, 0.0) / math.pi
    f_nx = _sh_eval_irradiance(coeffs_arr[fridge_idx], -1.0, 0.0, 0.0) / math.pi
    c_py = _sh_eval_irradiance(coeffs_arr[center_idx], 0.0, 1.0, 0.0) / math.pi
    cs_py = _sh_eval_irradiance(coeffs_arr[center_s_idx], 0.0, 1.0, 0.0) / math.pi
    min_c0 = min(float(coeffs_arr[i][0].mean()) for i in range(total_probes))
    print(f"  [SH Grid] Completed {total_probes} probes (nudged={nudged_count}) in {time.time() - t0:.2f}s | min_c0={min_c0:.4f}")
    print(f"    Verify East Fridge #{fridge_idx} (2.7, 0.65, -1.07): +X RGB=({f_px[0]:.3f}, {f_px[1]:.3f}, {f_px[2]:.3f}) | -X RGB=({f_nx[0]:.3f}, {f_nx[1]:.3f}, {f_nx[2]:.3f})")
    print(f"    Verify Center-N    #{center_idx} (0.35, 0.65, -1.07): +Y RGB=({c_py[0]:.3f}, {c_py[1]:.3f}, {c_py[2]:.3f})")
    print(f"    Verify Center-S    #{center_s_idx} (0.35, 0.65, +1.07): +Y RGB=({cs_py[0]:.3f}, {cs_py[1]:.3f}, {cs_py[2]:.3f})")

    return {
        "dims": dims,
        "min": grid_min,
        "max": grid_max,
        "probes": probes,
    }


def render_verification_previews(scene, out_dir, samples=64):
    """
    Renders 3 Cycles AgX preview PNGs matching the exact framing of Photos 1, 2, and 3!
      - preview_photo1_north.png (looking North from center lane toward door, steps, Coors wall, pong edge, couch)
      - preview_photo2_east.png  (looking East across glossy pong table toward cyan fridge, planks, movie posters, dartboard)
      - preview_photo3_west.png  (looking West toward Mario/Luigi & Simpsons murals, arcade cabinet, striped couch)
    """
    t0 = time.time()
    configure_cycles_optix(scene, samples=samples)
    scene.render.resolution_x = 1024
    scene.render.resolution_y = 640
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.exposure = 0.25

    cam_data = bpy.data.cameras.new("VerifyCam")
    cam_obj = bpy.data.objects.new("VerifyCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    # (filename, cam_three_xyz, look_target_three_xyz, focal_mm)
    views = [
        ("preview_photo1_north.png", (0.05, 1.52, +0.95), (0.30, 1.28, -4.25), 24.0),
        ("preview_photo2_east.png",  (-1.05, 1.40, +1.05), (3.55, 1.22, +0.15), 22.0),
        ("preview_photo3_west.png",  (+1.65, 1.42, -0.35), (-2.85, 1.32, -0.65), 24.0),
        ("preview_south_door.png",   (0.25, 1.55, -1.65), (0.35, 1.35, +4.25), 22.0),
    ]

    for fname, cam_t, target_t, lens in views:
        cam_data.lens = lens
        c_b = t2b(*cam_t)
        t_b = t2b(*target_t)
        cam_obj.location = c_b
        cam_obj.rotation_euler = (t_b - c_b).to_track_quat('-Z', 'Y').to_euler()
        out_p = os.path.join(out_dir, fname)
        scene.render.filepath = out_p
        bpy.ops.render.render(write_still=True)
        print(f"  [Preview] Rendered {out_p}")

    print(f"  [Preview] All 3 Cycles verification views completed in {time.time() - t0:.2f}s")
    bpy.data.objects.remove(cam_obj, do_unlink=True)
    bpy.data.cameras.remove(cam_data)


def cleanup_temp_and_export_glb(mats):
    """
    Removes temporary Cycles light-blockers, lights, and Cycles-only LightPath glass mix
    so exported glTF is 100% clean, lightweight, and preserves TEXCOORD_0 + TEXCOORD_1!
    """
    # Remove temporary Cycles objects
    for obj in list(TEMP_CYCLES_OBJS):
        if obj.name in bpy.data.objects:
            bpy.data.objects.remove(obj, do_unlink=True)
    TEMP_CYCLES_OBJS.clear()

    # Restore clean Principled BSDF -> Material Output on FridgeGlass for glTF export
    fg = mats.get("FridgeGlass")
    if fg and fg.use_nodes:
        nt = fg.node_tree
        bsdf = nt.nodes.get("Principled BSDF")
        out_node = nt.nodes.get("Material Output")
        if bsdf and out_node:
            nt.links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])
        if "_CYCLES_GLASS_MIX" in nt.nodes:
            nt.nodes.remove(nt.nodes["_CYCLES_GLASS_MIX"])

    # Merge hundreds of static parts into per-material batches (~1 draw call per material in Three.js!)
    merge_meshes_by_material()

    # Lower Blender emission strength slightly on emissive materials for clean Three.js Bloom tuning
    # (Three.js GarageEnvironment overrides emissiveIntensity cleanly anyway!)
    mats["BulbEmissive"].node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = 3.8
    mats["FridgeGlow"].node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = 2.6
    mats["FridgeLedBar"].node_tree.nodes["Principled BSDF"].inputs["Emission Strength"].default_value = 4.5

    # Export GLB with both UVMap (TEXCOORD_0) and UVMap_Light (TEXCOORD_1) + WebP textures!
    out_glb = os.path.join(GARAGE_OUT_DIR, "garage_room.glb")
    bpy.ops.export_scene.gltf(
        filepath=out_glb,
        export_format='GLB',
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials='EXPORT',
        export_image_format='WEBP',
        export_image_quality=86,
        export_lights=False,
        export_cameras=False,
    )
    mb = os.path.getsize(out_glb) / (1024.0 * 1024.0)
    print(f"  [GLB] Exported garage_room.glb ({mb:.2f} MB)")


def merge_meshes_by_material():
    """
    Separates the unified baked static mesh cleanly by material (1 named mesh per material,
    all retaining UVMap + UVMap_Light!) and merges excluded emissive/glass meshes per material
    (UVMap only, NO UVMap_Light) so Three.js gets minimal draw calls + crisp named meshes!
    """
    # 1. Separate unified baked mesh by material -> Baked_<MaterialName>
    baked_out = []
    for unified in list(STATIC_BAKE_OBJS):
        if unified.name not in bpy.data.objects or unified.type != 'MESH':
            continue
        bpy.ops.object.select_all(action='DESELECT')
        unified.select_set(True)
        bpy.context.view_layer.objects.active = unified
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.mesh.separate(type='MATERIAL')
        bpy.ops.object.mode_set(mode='OBJECT')
        for part in list(bpy.context.selected_objects):
            if part.type != 'MESH' or len(part.data.polygons) == 0:
                continue
            # Clean up unused material slots on each separated mesh!
            bpy.ops.object.select_all(action='DESELECT')
            part.select_set(True)
            bpy.context.view_layer.objects.active = part
            bpy.ops.object.material_slot_remove_unused()
            mname = part.material_slots[0].material.name if part.material_slots and part.material_slots[0].material else "Mat"
            part.name = f"Baked_{mname}"
            part.data.name = part.name
            uvs = part.data.uv_layers
            if "UVMap" in uvs:
                uvs.active = uvs["UVMap"]
                uvs["UVMap"].active_render = True
            baked_out.append(part)

    # 1b. Merge FLOOR_DECAL_OBJS per material -> Baked_<MaterialName> (retaining BOTH UVMap + projected UVMap_Light!)
    decal_groups = {}
    for d_obj in FLOOR_DECAL_OBJS:
        if d_obj.name not in bpy.data.objects or d_obj.type != 'MESH' or len(d_obj.data.polygons) == 0:
            continue
        d_obj.hide_render = False
        key = d_obj.material_slots[0].material.name if d_obj.material_slots and d_obj.material_slots[0].material else "_decal"
        decal_groups.setdefault(key, []).append(d_obj)
    for key, members in decal_groups.items():
        bpy.ops.object.select_all(action='DESELECT')
        for m in members:
            ensure_uv_layer(m.data, "UVMap")
            m.select_set(True)
        bpy.context.view_layer.objects.active = members[0]
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        if len(members) > 1:
            bpy.ops.object.join()
        obj = bpy.context.view_layer.objects.active
        obj.name = f"Baked_{key}"
        obj.data.name = obj.name
        uvs = obj.data.uv_layers
        if "UVMap" in uvs:
            uvs.active = uvs["UVMap"]
            uvs["UVMap"].active_render = True
        baked_out.append(obj)
    FLOOR_DECAL_OBJS[:] = []

    # 2. Join excluded emissive / glass meshes per material -> Live_<MaterialName> (NO UVMap_Light!)
    groups = {}
    for o in EXCLUDED_OBJS:
        if o.name not in bpy.data.objects or o.type != 'MESH':
            continue
        key = o.material_slots[0].material.name if o.material_slots and o.material_slots[0].material else "_none"
        groups.setdefault(key, []).append(o)
    live_out = []
    for key, members in groups.items():
        bpy.ops.object.select_all(action='DESELECT')
        for m in members:
            ensure_uv_layer(m.data, "UVMap")
            m.select_set(True)
        bpy.context.view_layer.objects.active = members[0]
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        if len(members) > 1:
            bpy.ops.object.join()
        obj = bpy.context.view_layer.objects.active
        obj.name = f"Live_{key}"
        obj.data.name = obj.name
        live_out.append(obj)

    STATIC_BAKE_OBJS[:] = baked_out
    EXCLUDED_OBJS[:] = live_out
    print(f"  [Merge] Separated into {len(baked_out)} baked + {len(live_out)} live per-material meshes")


def write_bake_meta(opts, stats, sh_grid=None):
    meta = {
        "version": 3,
        "lightMapFile": "garage_lightmap.webp",
        "aoMapFile": "garage_ao.webp",
        "envHdrFile": "garage_env.hdr",
        "pongEnvFile": "garage_pong_env.hdr",
        "glbFile": "garage_room.glb",
        "lightMapSoftKneeK": LIGHTMAP_K,
        "lightMapSoftKneeStart": LIGHTMAP_KNEE,
        "lightMapIntensity": 3.4,
        "aoMapIntensity": 0.78,
        "aoDistanceMeters": AO_DISTANCE,
        "lightMapChannel": 1,
        "aoMapChannel": 1,
        "flipY": False,
        "lightMapColorSpace": "srgb",
        "lightMapResolution": [opts["lm_res"], opts["lm_res"]],
        "aoMapResolution": [opts["ao_res"], opts["ao_res"]],
        "envHdrResolution": [1024, 512],
        "pongEnvHdrResolution": [512, 256],
        "cyclesSamples": opts["samples"],
        "roomBounds": {
            "minX": X_MIN,
            "maxX": X_MAX,
            "minY": FLOOR_Y,
            "maxY": CEILING_Y,
            "minZ": Z_MIN,
            "maxZ": Z_MAX,
        },
        "namedMaterials": {
            "emissive": ["BulbEmissive", "FridgeGlow", "FridgeGlow_LED", "ArcadeScreenGlow", "ArcadeMarqueeGlow", "GarageDoorWindow", "RedCupShade", "WhiteCupShade"],
            "glass": ["FridgeGlass", "CrtGlass"],
            "gloss": ["PongTableGloss"],
        },
        "irradianceStats": stats,
    }
    if sh_grid is not None:
        meta["shGrid"] = sh_grid
    meta_path = os.path.join(GARAGE_OUT_DIR, "garage_bake_meta.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)
    print(f"  [Meta] Wrote {meta_path}")


# ---------------------------------------------------------------------------
# Main Entrypoint
# ---------------------------------------------------------------------------
def main():
    opts = parse_cli()
    t_total = time.time()
    print("=== Building Photorealistic Man Cave Garage v3 (Blender 4.5 LTS + RTX OPTIX) ===")
    clear_scene()
    mats = build_materials()

    # Build complete 3D garage architecture, wall/floor props, micro-clutter & grounding decals
    build_room_shell(mats)
    build_north_wall(mats)
    build_east_wall(mats)
    build_west_wall(mats)
    bulb_positions = build_south_wall_and_ceiling(mats)
    build_floor_decals(mats)

    if MISSING_TEXTURES:
        print(f"  [WARN] Missing {len(MISSING_TEXTURES)} textures in {GARAGE_TEX_DIR}:")
        for m in MISSING_TEXTURES:
            print(f"         - {m}")

    # Setup Cycles lights
    setup_cycles_lighting(bulb_positions)
    scene = bpy.context.scene

    # Optional visual verification renders matching Photos 1, 2, 3
    if opts["previews"]:
        render_verification_previews(scene, opts["previews"], samples=opts["preview_samples"])
        if opts["only_previews"]:
            print(f"=== Preview-only pass finished in {time.time() - t_total:.1f}s ===")
            return

    # Build shared UV2 atlas across all static room/prop meshes + project UV2 onto floor decals
    valid_static = build_shared_uv2(STATIC_BAKE_OBJS)

    # Bake GI Irradiance + Normal-Guided OIDN + Crevice AO + 360-deg HDR probes + 3x2x4 SH probe grid!
    stats = {}
    sh_grid = None
    if not opts["skip_bake"]:
        stats = bake_gi_and_ao(scene, valid_static, opts)
        render_env_hdr(scene, samples=opts["hdr_samples"])
        render_pong_env_hdr(scene, samples=opts["pong_hdr_samples"])
        sh_grid = bake_sh_probe_grid(scene, samples=opts["sh_samples"])

    # Clean up temporary Cycles objects & export clean GLB + bake metadata
    cleanup_temp_and_export_glb(mats)
    write_bake_meta(opts, stats, sh_grid=sh_grid)
    print(f"=== Garage v3 Build & Cycles Bake Complete in {time.time() - t_total:.1f}s ===")


if __name__ == "__main__":
    main()
