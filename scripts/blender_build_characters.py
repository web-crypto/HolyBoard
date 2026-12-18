"""
Standalone Headless Blender 4.5 LTS Character Builder for HolyBoard 3D.
Builds an expressive, stylized-realistic, Catmull-Clark subdivided, Armature-skinned
athletic backyard/cottage human character (`public/assets/models/player_character.glb`) with:
  - Seamless ONE-PIECE Crew-Neck T-Shirt (torso + shoulders + short sleeves + flush
    integrated collar + crisp square stitched chest pocket + subtle cotton drape folds —
    ZERO front or rear shoulder/collar seams, and 100% locked sleeve-to-arm skinning!)
  - Seamless ONE-PIECE Bifurcated Tailored Chino Shorts (waist + hips + draped thighs +
    cuffed hems — ZERO hip/crotch seams!)
  - Continuous Sculpted Anatomical Arms (bicep -> smooth elbow -> brachioradialis forearm
    -> lean wrist -> real 5-fingered naturally curled hands + sporty left wristwatch!)
  - Continuous Sculpted Athletic Legs (quad -> kneecap -> gastrocnemius calf -> slender
    ankle -> sporty dual-striped quarter-crew socks -> multi-piece laced athletic sneakers
    planted dead-flush at z = 0.0000!)
  - Expressive Stylized-Realistic Head (athletic integrated neck, strong natural jawline,
    cheekbones, defined nose & warm subtle closed smile, sculpted eyebrows, detailed ears,
    layered textured hair, sleek structured 6-panel baseball cap with 180-deg flippable
    visor + snapback strap, and classic Wayfarer sunglasses!)
  - Cold 355 mL Backyard Aluminum Beverage Can (`DrinkCan`) nestled tightly inside the
    curled left spectator hand (automatically hidden when throwing or fist-bumping!)

Run:
  & "C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe" --background --python scripts/blender_build_characters.py

Optional studio preview renders:
  & "C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe" --background --python scripts/blender_build_characters.py -- --preview <output_dir>
"""
import json
import math
import os
import struct
import sys

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector, noise

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SCRIPT_DIR)
TEX_ROOT = os.path.join(PROJECT_ROOT, "public", "assets", "textures")
SRC_TEX_ROOT = os.path.join(PROJECT_ROOT, "assets_src", "textures")
OUT_DIR = os.path.join(PROJECT_ROOT, "public", "assets", "models")
os.makedirs(OUT_DIR, exist_ok=True)


# ==============================================================================
# UTILITY HELPERS
# ==============================================================================
def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def clamp(v, lo, hi):
    return lo if v < lo else (hi if v > hi else v)


def smoothstep(edge0, edge1, x):
    if abs(edge1 - edge0) < 1e-8:
        return 1.0 if x >= edge1 else 0.0
    t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def set_smooth(obj):
    if obj.type != 'MESH':
        return
    for poly in obj.data.polygons:
        poly.use_smooth = True


def add_box_uv(obj, scale=1.0):
    """Tri-planar box-projection UVs in bmesh for seamless distortion-free fabric mapping."""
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


def make_heather_fabric_image(name="HeatherWeaveTex", size=256):
    """Generates a tileable subtle neutral woven cotton/heather albedo texture (0.82..1.0)
    so team-colored shirts/shorts/caps read as authentic textured fabric, NEVER plastic."""
    if name in bpy.data.images:
        return bpy.data.images[name]
    img = bpy.data.images.new(name=name, width=size, height=size, alpha=False, float_buffer=False)
    pixels = [0.0] * (size * size * 4)
    inv = 1.0 / size
    for y in range(size):
        fy = y * inv
        for x in range(size):
            fx = x * inv
            warp = math.sin((x * 0.5) * math.pi) * 0.024
            weft = math.sin((y * 0.5) * math.pi) * 0.024
            twill = math.sin(((x + y) * 0.35) * math.pi) * 0.028
            a1, a2 = fx * math.tau, fy * math.tau
            p = Vector((math.cos(a1) * 2.4 + math.cos(a2) * 0.9,
                        math.sin(a1) * 2.4 + math.sin(a2) * 0.9,
                        math.sin(a2) * 2.2))
            heather = noise.noise(p * 1.8) * 0.058 + noise.noise(p * 4.5) * 0.034
            val = clamp(0.93 + warp + weft + twill + heather, 0.78, 1.00)
            idx = (y * size + x) * 4
            pixels[idx] = val
            pixels[idx + 1] = val
            pixels[idx + 2] = val
            pixels[idx + 3] = 1.0
    img.pixels.foreach_set(pixels)
    img.pack()
    return img


def make_pbr_mat(name, color=(0.8, 0.8, 0.8, 1.0), roughness=0.6, metallic=0.0,
                 coat=0.0, coat_roughness=0.05, use_vertex_color=False):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat > 0:
        bsdf.inputs["Coat Weight"].default_value = coat
        if "Coat Roughness" in bsdf.inputs:
            bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if use_vertex_color:
        vc = nt.nodes.new("ShaderNodeVertexColor")
        vc.layer_name = "Col"
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = 'RGBA'
        mix.blend_type = 'MULTIPLY'
        mix.inputs["Factor"].default_value = 1.0
        mix.inputs[6].default_value = color
        nt.links.new(vc.outputs["Color"], mix.inputs[7])
        nt.links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    return mat


def make_cloth_mat(name, color, roughness=0.84, nor_strength=0.40, uv_scale=1.45,
                   heather_img=None, use_vertex_color=True):
    """Woven cotton/twill PBR material combining neutral heather albedo weave,
    Poly Haven carpet normal/roughness micro-weave, and vertex-color AO fold shading."""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = 0.0

    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    mapping = nt.nodes.new("ShaderNodeMapping")
    mapping.inputs["Scale"].default_value = (uv_scale, uv_scale, uv_scale)
    nt.links.new(tex_coord.outputs["UV"], mapping.inputs["Vector"])

    # Color chain: base color * heather weave * vertex color AO
    color_source = None
    if heather_img is not None:
        t_h = nt.nodes.new("ShaderNodeTexImage")
        t_h.image = heather_img
        map_h = nt.nodes.new("ShaderNodeMapping")
        map_h.inputs["Scale"].default_value = (uv_scale * 2.2, uv_scale * 2.2, uv_scale * 2.2)
        nt.links.new(tex_coord.outputs["UV"], map_h.inputs["Vector"])
        nt.links.new(map_h.outputs["Vector"], t_h.inputs["Vector"])
        mix_c = nt.nodes.new("ShaderNodeMix")
        mix_c.data_type = 'RGBA'
        mix_c.blend_type = 'MULTIPLY'
        mix_c.inputs["Factor"].default_value = 1.0
        mix_c.inputs[6].default_value = color
        nt.links.new(t_h.outputs["Color"], mix_c.inputs[7])
        color_source = mix_c.outputs[2]

    if use_vertex_color:
        vc = nt.nodes.new("ShaderNodeVertexColor")
        vc.layer_name = "Col"
        mix_v = nt.nodes.new("ShaderNodeMix")
        mix_v.data_type = 'RGBA'
        mix_v.blend_type = 'MULTIPLY'
        mix_v.inputs["Factor"].default_value = 1.0
        if color_source is not None:
            nt.links.new(color_source, mix_v.inputs[6])
        else:
            mix_v.inputs[6].default_value = color
        nt.links.new(vc.outputs["Color"], mix_v.inputs[7])
        nt.links.new(mix_v.outputs[2], bsdf.inputs["Base Color"])
    elif color_source is not None:
        nt.links.new(color_source, bsdf.inputs["Base Color"])

    folder = os.path.join(TEX_ROOT, "carpet")
    nor_p = os.path.join(folder, "nor.jpg")
    rough_p = os.path.join(folder, "rough.jpg")
    if not os.path.exists(rough_p):
        rough_p = os.path.join(SRC_TEX_ROOT, "carpet", "rough.jpg")

    if os.path.exists(rough_p):
        img_r = bpy.data.images.load(rough_p, check_existing=True)
        img_r.colorspace_settings.name = 'Non-Color'
        t_r = nt.nodes.new("ShaderNodeTexImage")
        t_r.image = img_r
        nt.links.new(mapping.outputs["Vector"], t_r.inputs["Vector"])
        mr = nt.nodes.new("ShaderNodeMapRange")
        mr.inputs["From Min"].default_value = 0.0
        mr.inputs["From Max"].default_value = 1.0
        mr.inputs["To Min"].default_value = max(0.55, roughness - 0.12)
        mr.inputs["To Max"].default_value = min(0.96, roughness + 0.08)
        nt.links.new(t_r.outputs["Color"], mr.inputs["Value"])
        nt.links.new(mr.outputs["Result"], bsdf.inputs["Roughness"])

    if os.path.exists(nor_p):
        img_n = bpy.data.images.load(nor_p, check_existing=True)
        img_n.colorspace_settings.name = 'Non-Color'
        t_n = nt.nodes.new("ShaderNodeTexImage")
        t_n.image = img_n
        nt.links.new(mapping.outputs["Vector"], t_n.inputs["Vector"])
        nmap = nt.nodes.new("ShaderNodeNormalMap")
        nmap.inputs["Strength"].default_value = nor_strength
        nt.links.new(t_n.outputs["Color"], nmap.inputs["Color"])
        nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

    return mat


def paint_vertex_colors(obj, color_fn):
    """Writes a BYTE_COLOR CORNER attribute named 'Col' evaluated per vertex."""
    me = obj.data
    if "Col" in me.color_attributes:
        me.color_attributes.remove(me.color_attributes["Col"])
    ca = me.color_attributes.new(name="Col", type='BYTE_COLOR', domain='CORNER')
    verts = me.vertices
    v_cols = [color_fn(v.co, v.normal) for v in verts]
    for poly in me.polygons:
        for li in poly.loop_indices:
            vi = me.loops[li].vertex_index
            ca.data[li].color = v_cols[vi]


def apply_subsurf(obj, levels=1):
    if levels <= 0:
        return
    sub = obj.modifiers.new("Subsurf", 'SUBSURF')
    sub.levels = levels
    sub.render_levels = levels
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier=sub.name)


def join_objects(primary, others):
    if not others:
        return primary
    bpy.ops.object.select_all(action='DESELECT')
    primary.select_set(True)
    for o in others:
        o.select_set(True)
    bpy.context.view_layer.objects.active = primary
    bpy.ops.object.join()
    return primary


def create_loft(name, rings_pts, cap_start=True, cap_end=True, subsurf=1, mat=None,
                uv_scale=4.0):
    """Builds a smooth watertight quad-lofted mesh from equal-length 3D rings."""
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    n_ring = len(rings_pts[0])
    bm_rings = [[bm.verts.new(p) for p in pts] for pts in rings_pts]
    for i in range(len(bm_rings) - 1):
        r0, r1 = bm_rings[i], bm_rings[i + 1]
        for j in range(n_ring):
            jn = (j + 1) % n_ring
            bm.faces.new((r0[j], r0[jn], r1[jn], r1[j]))
    if cap_start:
        c0 = sum((Vector(p) for p in rings_pts[0]), Vector()) / n_ring
        vc0 = bm.verts.new(c0)
        for j in range(n_ring):
            jn = (j + 1) % n_ring
            bm.faces.new((bm_rings[0][jn], bm_rings[0][j], vc0))
    if cap_end:
        c1 = sum((Vector(p) for p in rings_pts[-1]), Vector()) / n_ring
        vc1 = bm.verts.new(c1)
        for j in range(n_ring):
            jn = (j + 1) % n_ring
            bm.faces.new((bm_rings[-1][j], bm_rings[-1][jn], vc1))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    if subsurf > 0:
        apply_subsurf(obj, subsurf)
    add_box_uv(obj, uv_scale)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    return obj


def oval_ring(cx, cy, cz, rx, ry, segs=20, tilt_x=0.0, tilt_y=0.0,
              front_bias=0.0, back_bias=0.0, squareness=0.0):
    pts = []
    ctx, stx = math.cos(tilt_x), math.sin(tilt_x)
    cty, sty = math.cos(tilt_y), math.sin(tilt_y)
    exp = 1.0 - 0.35 * squareness
    for s in range(segs):
        a = (s / segs) * math.tau
        ca, sa = math.cos(a), math.sin(a)
        if squareness > 0:
            ca = math.copysign(abs(ca) ** exp, ca)
            sa = math.copysign(abs(sa) ** exp, sa)
        lx = ca * rx
        ly = sa * ry
        if sa < 0 and front_bias != 0.0:
            ly += sa * front_bias
        elif sa > 0 and back_bias != 0.0:
            ly += sa * back_bias
        y1 = ly * ctx
        z1 = ly * stx
        x2 = lx * cty + z1 * sty
        z2 = -lx * sty + z1 * cty
        pts.append((cx + x2, cy + y1, cz + z2))
    return pts


def create_beveled_box(name, size, loc=(0, 0, 0), rot=(0, 0, 0), bevel=0.004, segs=2,
                       mat=None, uv_scale=4.0):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segs,
                        affect='EDGES', clamp_overlap=True)
    mat_xf = Matrix.Translation(Vector(loc)) @ Euler(rot, 'XYZ').to_matrix().to_4x4()
    bmesh.ops.transform(bm, matrix=mat_xf, verts=bm.verts)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    add_box_uv(obj, uv_scale)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    return obj


def assign_weights(obj, arm_obj, weight_fn):
    """Creates vertex groups on obj from weight_fn(co) -> dict[bone_name, weight]
    and binds obj cleanly to arm_obj via an Armature modifier."""
    vgroups = {}
    for v in obj.data.vertices:
        wdict = weight_fn(v.co)
        total = sum(wdict.values())
        if total <= 1e-8:
            continue
        for bname, w in wdict.items():
            nw = w / total
            if nw < 1e-4:
                continue
            if bname not in vgroups:
                vgroups[bname] = obj.vertex_groups.new(name=bname)
            vgroups[bname].add([v.index], nw, 'REPLACE')
    obj.parent = arm_obj
    mod = obj.modifiers.new("Armature", 'ARMATURE')
    mod.object = arm_obj
    mod.use_vertex_groups = True


# ==============================================================================
# JOINT / SKELETON LANDMARKS (Exact 1.77 m Athletic Adult Proportions)
# Convention:
#   +Z = Up (0.000 = dead-flush sneaker outsole; ~1.765 = top of cap)
#   -Y = Forward (exports to +Z in Three.js)
#   +X = Anatomical LEFT, -X = Anatomical RIGHT (matches Three.js +X left / -X right!)
# Every bone points straight +Z with roll = 0 -> IDENTITY (0,0,0,1) rotation in Three.js!
# ==============================================================================
JOINTS = {
    "PelvisPivot":     (0.000,  0.004, 0.920),
    "TorsoPivot":      (0.000,  0.000, 0.960),
    "HeadPivot":       (0.000, -0.002, 1.482),
    "CapBill":         (0.000, -0.002, 1.648),  # snug crown center -> clean 180-deg backwards cap flip!
    "LeftEyePivot":    ( 0.0315, -0.0865, 1.6240),  # anatomical left eyeball center (behind sunglasses!)
    "RightEyePivot":   (-0.0315, -0.0865, 1.6240),  # anatomical right eyeball center (behind sunglasses!)
    # Arms in subtle relaxed ~16-deg A-pose for silky-smooth shoulder/armpit skinning!
    "LeftArmPivot":    ( 0.194,  0.006, 1.352),
    "LeftElbowPivot":  ( 0.258,  0.016, 1.088),
    "LeftHandPivot":   ( 0.270, -0.020, 0.848),
    "RightArmPivot":   (-0.194,  0.006, 1.352),
    "RightElbowPivot": (-0.258,  0.016, 1.088),
    "RightHandPivot":  (-0.270, -0.020, 0.848),
    # Legs in natural relaxed hip-width stance
    "LeftLegPivot":    ( 0.104,  0.004, 0.890),
    "LeftKneePivot":   ( 0.106, -0.004, 0.485),
    "LeftAnklePivot":  ( 0.106,  0.008, 0.088),
    "RightLegPivot":   (-0.104,  0.004, 0.890),
    "RightKneePivot":  (-0.106, -0.004, 0.485),
    "RightAnklePivot": (-0.106,  0.008, 0.088),
}

BONE_PARENTS = {
    "PelvisPivot":     None,
    "TorsoPivot":      "PelvisPivot",
    "HeadPivot":       "TorsoPivot",
    "CapBill":         "HeadPivot",
    "LeftEyePivot":    "HeadPivot",
    "RightEyePivot":   "HeadPivot",
    "LeftArmPivot":    "TorsoPivot",
    "LeftElbowPivot":  "LeftArmPivot",
    "LeftHandPivot":   "LeftElbowPivot",
    "RightArmPivot":   "TorsoPivot",
    "RightElbowPivot": "RightArmPivot",
    "RightHandPivot":  "RightElbowPivot",
    "LeftLegPivot":    "PelvisPivot",
    "LeftKneePivot":   "LeftLegPivot",
    "LeftAnklePivot":  "LeftKneePivot",
    "RightLegPivot":   "PelvisPivot",
    "RightKneePivot":  "RightLegPivot",
    "RightAnklePivot": "RightKneePivot",
}


def create_armature():
    arm_data = bpy.data.armatures.new("CharacterRig")
    arm_obj = bpy.data.objects.new("CharacterRoot", arm_data)
    bpy.context.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='EDIT')

    ebones = {}
    for bname, pos in JOINTS.items():
        eb = arm_data.edit_bones.new(bname)
        eb.head = Vector(pos)
        b_len = 0.03 if "Eye" in bname else 0.08
        eb.tail = Vector((pos[0], pos[1], pos[2] + b_len))
        eb.roll = 0.0
        eb.use_connect = False
        ebones[bname] = eb

    for bname, pname in BONE_PARENTS.items():
        if pname is not None:
            ebones[bname].parent = ebones[pname]

    bpy.ops.object.mode_set(mode='OBJECT')
    return arm_obj


# ==============================================================================
# 1. UNIFIED SEAMLESS CREW-NECK T-SHIRT (TORSO + SHOULDERS + BOTH SHORT SLEEVES
#    + INTEGRATED FLUSH COLLAR + CRISP ATHLETIC CHEST DETAIL — ZERO SEAMS!)
#    Note: Vertex groups are assigned BEFORE Catmull-Clark Subsurf so sleeve
#    vertices inherit EXACT interpolated arm-bone weights (ZERO arm poke-through!)
# ==============================================================================
def build_tshirt_mesh(shirt_mat, accent_mat, shadow_mat, arm_obj):
    mesh = bpy.data.meshes.new("TShirtTorso")
    obj = bpy.data.objects.new("TShirtTorso", mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(shirt_mat)   # slot 0: team shirt main fabric
    obj.data.materials.append(accent_mat)  # slot 1: collar rib & sporty cuff stripe
    obj.data.materials.append(shadow_mat)  # slot 2: dark interior hem/sleeve shadow

    bm = bmesh.new()
    # Store per-vertex exact bone weight dict directly in a custom bmesh layer or list!
    # We'll assign vertex groups on the base cage BEFORE applying Catmull-Clark Subsurf
    # so Subsurf automatically smoothly interpolates all shoulder/sleeve weights!
    n_seg = 24  # s=0 (+X left), s=6 (+Y back), s=12 (-X right), s=18 (-Y front)

    stations = [
        (0.908, 0.146, 0.098,  0.002, 0.002, 0.002, 0.000),  # 0: inner hem fold
        (0.894, 0.174, 0.122,  0.002, 0.006, 0.004, 0.000),  # 1: relaxed outer hem draping over shorts
        (0.945, 0.170, 0.119,  0.001, 0.005, 0.004, 0.000),  # 2: lower waist drape
        (1.032, 0.161, 0.112,  0.001, 0.005, 0.004, 0.000),  # 3: athletic waist taper
        (1.130, 0.172, 0.119,  0.002, 0.011, 0.007, 0.000),  # 4: lower ribcage / lats
        (1.225, 0.186, 0.125,  0.003, 0.015, 0.010, 0.000),  # 5: armhole bottom / lower pecs
        (1.300, 0.195, 0.127,  0.003, 0.015, 0.012, 0.000),  # 6: mid chest / shoulder blades
        (1.368, 0.193, 0.117,  0.004, 0.009, 0.010, 0.000),  # 7: upper chest / deltoid yoke
        (1.418, 0.168, 0.098,  0.004, 0.002, 0.006, 0.006),  # 8: top of armhole / acromion slope
        (1.452, 0.114, 0.084,  0.002, 0.000, 0.004, 0.014),  # 9: trapezius slope into collar
        (1.466, 0.072, 0.073,  0.000, 0.000, 0.002, 0.018),  # 10: flush crew-neck collar outer edge
        (1.470, 0.065, 0.066, -0.001, 0.000, 0.000, 0.018),  # 11: flush crew-neck collar crest
        (1.454, 0.055, 0.056, -0.001, 0.000, 0.000, 0.015),  # 12: inner collar tucked cleanly onto neck
    ]

    # Track per-vertex weights by vertex object reference
    vert_weights = {}

    rings = []
    for ri, (z, rx, ry, ysh, fb, bb, cslope) in enumerate(stations):
        ring = []
        for s in range(n_seg):
            a = (s / n_seg) * math.tau
            ca, sa = math.cos(a), math.sin(a)
            sq_ca = math.copysign(abs(ca) ** 0.90, ca)
            sq_sa = math.copysign(abs(sa) ** 0.94, sa)
            x = sq_ca * rx
            y = ysh + sq_sa * ry
            if sa < 0:
                pec_dip = math.exp(-(x / 0.032) ** 2) * (0.0055 if ri in (5, 6) else 0.0)
                y += sa * fb + pec_dip
            else:
                spine_dip = math.exp(-(x / 0.036) ** 2) * (0.0065 if ri in (4, 5, 6, 7) else 0.0)
                y += sa * bb - spine_dip

            z_mod = z + sa * cslope
            if 1 <= ri <= 4:
                fold_amp = 0.0042 * (1.0 - abs(ri - 2.2) / 2.5)
                drape = (math.sin(a * 3.0 + ri * 0.95) * 0.65
                         + math.cos(a * 5.0 - ri * 1.25) * 0.35) * fold_amp
                x += ca * drape
                y += sa * drape
                if ri == 1:
                    z_mod += math.sin(a * 4.0 + 0.5) * 0.004

            v = bm.verts.new((x, y, z_mod))
            ring.append(v)

            # Torso weights: TorsoPivot + slight PelvisPivot near hem + subtle shoulder follow on armhole edge!
            w_pelvis = smoothstep(1.01, 0.90, z_mod) * 0.30
            w_arm = 0.0
            if ri in (5, 6, 7, 8) and abs(ca) > 0.78:
                # Gently pre-blend armhole rim vertices with ArmPivot for smooth deltoid stretch
                w_arm = 0.22 if ri in (6, 7) else 0.14
            arm_b = "LeftArmPivot" if x >= 0 else "RightArmPivot"
            vert_weights[v] = {
                "TorsoPivot": max(0.0, 1.0 - w_pelvis - w_arm),
                "PelvisPivot": w_pelvis,
                arm_b: w_arm,
            }
        rings.append(ring)

    left_hole_s = {22, 23, 0, 1}
    right_hole_s = {10, 11, 12, 13}
    hole_r = {5, 6, 7}

    for ri in range(len(rings) - 1):
        for s in range(n_seg):
            if ri in hole_r and (s in left_hole_s or s in right_hole_s):
                continue
            sn = (s + 1) % n_seg
            f = bm.faces.new((rings[ri][s], rings[ri][sn], rings[ri + 1][sn], rings[ri + 1][s]))
            if ri == 0:
                f.material_index = 2
            elif ri in (10, 11):
                f.material_index = 1  # flush ribbed crew-neck collar
            else:
                f.material_index = 0

    # Extrude SEAMLESS continuous short sleeves with EXACT arm-locked vertex weights!
    for side in (1, -1):
        arm_b = "LeftArmPivot" if side == 1 else "RightArmPivot"
        if side == 1:
            loop_indices = [
                (5, 22), (5, 23), (5, 0), (5, 1), (5, 2),
                (6, 2), (7, 2), (8, 2),
                (8, 1), (8, 0), (8, 23), (8, 22),
                (7, 22), (6, 22),
            ]
            sh_pos = Vector(JOINTS["LeftArmPivot"])
            el_pos = Vector(JOINTS["LeftElbowPivot"])
        else:
            loop_indices = [
                (5, 10), (5, 11), (5, 12), (5, 13), (5, 14),
                (6, 14), (7, 14), (8, 14),
                (8, 13), (8, 12), (8, 11), (8, 10),
                (7, 10), (6, 10),
            ]
            sh_pos = Vector(JOINTS["RightArmPivot"])
            el_pos = Vector(JOINTS["RightElbowPivot"])

        arm_axis = (el_pos - sh_pos).normalized()
        world_fwd = Vector((0.0, -1.0, 0.0))
        u_fwd = (world_fwd - arm_axis * world_fwd.dot(arm_axis)).normalized()
        u_up = arm_axis.cross(u_fwd).normalized()
        if u_up.z < 0:
            u_up = -u_up

        base_loop = [rings[ri][si] for ri, si in loop_indices]
        base_center = sum((v.co for v in base_loop), Vector()) / len(base_loop)
        loop_angles = [math.atan2((v.co - base_center).dot(u_up), (v.co - base_center).dot(u_fwd)) for v in base_loop]

        # (t_dist, r_fwd, r_up, circ_blend, mat_slot, arm_weight)
        # Sleeve fabric locks smoothly to 100% ArmPivot well before the bicep exits so arm NEVER pokes through!
        sleeve_steps = [
            (0.024, 0.078, 0.076, 0.42, 0, 0.62),  # 0: smooth deltoid crown transition
            (0.056, 0.074, 0.071, 0.80, 0, 0.92),  # 1: outer deltoid slope
            (0.100, 0.069, 0.067, 0.96, 0, 1.00),  # 2: upper bicep sleeve (100% arm locked!)
            (0.145, 0.065, 0.063, 1.00, 0, 1.00),  # 3: mid-bicep relaxed drape
            (0.170, 0.065, 0.064, 1.00, 1, 1.00),  # 4: crisp sporty cuff stripe
            (0.183, 0.066, 0.065, 1.00, 1, 1.00),  # 5: stitched sleeve hem lip
            (0.160, 0.052, 0.051, 1.00, 2, 1.00),  # 6: dark turned-in inner sleeve cuff
        ]

        prev_loop = base_loop
        for ki, (t_dist, rf, ru, circ_blend, mslot, w_arm) in enumerate(sleeve_steps):
            center_k = sh_pos + arm_axis * t_dist
            sag = -0.0035 * (ki / 5.0) if ki <= 5 else 0.0
            new_loop = []
            for j, bv in enumerate(base_loop):
                ang = loop_angles[j]
                p_circ = (center_k
                          + u_fwd * (math.cos(ang) * rf)
                          + u_up * (math.sin(ang) * ru)
                          + Vector((0, 0, sag)))
                if 2 <= ki <= 5:
                    w = math.sin(ang * 3.0 + side * 0.8) * 0.0018
                    p_circ += (p_circ - center_k).normalized() * w
                p_proj = bv.co + Vector((side * t_dist * 0.72, 0.0, -t_dist * 0.65))
                nv = bm.verts.new(p_proj.lerp(p_circ, circ_blend))
                new_loop.append(nv)
                vert_weights[nv] = {arm_b: w_arm, "TorsoPivot": 1.0 - w_arm}

            n_l = len(prev_loop)
            for j in range(n_l):
                jn = (j + 1) % n_l
                f = bm.faces.new((prev_loop[j], prev_loop[jn], new_loop[jn], new_loop[j]))
                f.material_index = mslot
            prev_loop = new_loop

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.verts.ensure_lookup_table()
    # Record ordered weight list before freeing bmesh
    ordered_w = [vert_weights.get(v, {"TorsoPivot": 1.0}) for v in bm.verts]
    bm.to_mesh(mesh)
    bm.free()

    # Assign vertex groups on base cage FIRST so Subsurf smoothly interpolates weights across shoulders!
    vgroups = {}
    for vi, wdict in enumerate(ordered_w):
        tot = sum(wdict.values())
        if tot <= 1e-8:
            continue
        for bname, w in wdict.items():
            nw = w / tot
            if nw < 1e-4:
                continue
            if bname not in vgroups:
                vgroups[bname] = obj.vertex_groups.new(name=bname)
            vgroups[bname].add([vi], nw, 'REPLACE')

    # Apply Catmull-Clark Subsurf (levels=2) -> silky-smooth seamless T-shirt AND smooth interpolated skin weights!
    apply_subsurf(obj, levels=2)
    add_box_uv(obj, 3.8)
    set_smooth(obj)

    def shirt_ao(co, normal):
        ao = 1.0
        for sx in (-1, 1):
            d_pit = math.hypot((co.x - sx * 0.195) / 0.068, (co.z - 1.242) / 0.078)
            ao -= 0.16 * math.exp(-(d_pit ** 2))
        d_col = abs(co.z - 1.460)
        if d_col < 0.028 and math.hypot(co.x, co.y) < 0.095:
            ao -= 0.09 * (1.0 - d_col / 0.028)
        if co.z < 0.94:
            ao -= 0.07 * smoothstep(0.94, 0.892, co.z)
        ao += normal.z * 0.055
        fold = noise.noise(co * 11.0) * 0.038
        v = clamp(ao + fold, 0.72, 1.00)
        return (v, v, v, 1.0)

    paint_vertex_colors(obj, shirt_ao)

    # Bind Armature AFTER Subsurf applied
    obj.parent = arm_obj
    mod = obj.modifiers.new("Armature", 'ARMATURE')
    mod.object = arm_obj
    mod.use_vertex_groups = True

    # --- CRISP STITCHED LEFT-CHEST POCKET (Clean rectangular beveled cloth pocket, NOT a round dot!) ---
    p_mesh = bpy.data.meshes.new("ChestPocket")
    p_obj = bpy.data.objects.new("ChestPocket", p_mesh)
    bpy.context.collection.objects.link(p_obj)
    bm = bmesh.new()
    # 5x5 curved grid following exact left pectoral curvature so corners stay crisp & tailored!
    pw, ph = 0.064, 0.068
    cx_p, cz_p = 0.082, 1.285
    def chest_y(x_pos, z_pos):
        nx = clamp(x_pos / 0.195, -0.95, 0.95)
        base_y = -math.sqrt(max(0.01, 1.0 - nx * nx)) * 0.141
        pec_dip = math.exp(-(x_pos / 0.032) ** 2) * 0.0055
        return 0.003 + base_y + pec_dip

    nx_g, nz_g = 5, 5
    f_grid, b_grid = [], []
    for iz in range(nz_g):
        fz = iz / (nz_g - 1)  # 0 bottom .. 1 top
        f_row, b_row = [], []
        for ix in range(nx_g):
            fx = (ix / (nx_g - 1)) * 2.0 - 1.0  # -1..+1
            px = cx_p + fx * (pw * 0.5)
            # Subtle classic angled bottom pocket point
            bot_v = -0.009 * (1.0 - abs(fx)) if iz == 0 else 0.0
            pz = cz_p + (fz - 0.5) * ph + bot_v
            py = chest_y(px, pz)
            # Slight thicker top hem lip at iz == nz_g - 1
            thick = 0.0036 if iz == nz_g - 1 else 0.0026
            f_row.append(bm.verts.new((px, py - thick, pz)))
            b_row.append(bm.verts.new((px, py + 0.0025, pz)))
        f_grid.append(f_row)
        b_grid.append(b_row)

    for iz in range(nz_g - 1):
        for ix in range(nx_g - 1):
            bm.faces.new((f_grid[iz][ix], f_grid[iz][ix + 1], f_grid[iz + 1][ix + 1], f_grid[iz + 1][ix]))
            bm.faces.new((b_grid[iz][ix], b_grid[iz + 1][ix], b_grid[iz + 1][ix + 1], b_grid[iz][ix + 1]))
    for ix in range(nx_g - 1):
        bm.faces.new((f_grid[0][ix], b_grid[0][ix], b_grid[0][ix + 1], f_grid[0][ix + 1]))
        bm.faces.new((f_grid[-1][ix], f_grid[-1][ix + 1], b_grid[-1][ix + 1], b_grid[-1][ix]))
    for iz in range(nz_g - 1):
        bm.faces.new((b_grid[iz][0], f_grid[iz][0], f_grid[iz + 1][0], b_grid[iz + 1][0]))
        bm.faces.new((f_grid[iz][-1], b_grid[iz][-1], b_grid[iz + 1][-1], f_grid[iz + 1][-1]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(p_mesh)
    bm.free()
    add_box_uv(p_obj, 5.0)
    set_smooth(p_obj)
    p_obj.data.materials.append(accent_mat)
    paint_vertex_colors(p_obj, lambda co, n: (
        clamp(0.95 - 0.10 * smoothstep(1.275, 1.245, co.z), 0.80, 1.0),
        clamp(0.95 - 0.10 * smoothstep(1.275, 1.245, co.z), 0.80, 1.0),
        clamp(0.95 - 0.10 * smoothstep(1.275, 1.245, co.z), 0.80, 1.0),
        1.0,
    ))
    assign_weights(p_obj, arm_obj, lambda co: {"TorsoPivot": 1.0})

    return obj


# ==============================================================================
# 2. UNIFIED SEAMLESS BIFURCATED TAILORED CHINO SHORTS (ZERO CROTCH/BELT CLIP!)
# ==============================================================================
def build_shorts_mesh(shorts_mat, shadow_mat, arm_obj):
    mesh = bpy.data.meshes.new("TailoredShorts")
    obj = bpy.data.objects.new("TailoredShorts", mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(shorts_mat)  # slot 0
    obj.data.materials.append(shadow_mat)  # slot 1

    bm = bmesh.new()
    n_seg = 24

    # Waistband sits cleanly tucked inside the untucked T-shirt hem (z=0.955 < shirt drape, ZERO poke-through!)
    trunk_specs = [
        (0.778, 0.172, 0.114, 0.006, 0.000, 0.012),  # 0: crotch-split ring
        (0.832, 0.174, 0.116, 0.006, 0.002, 0.014),  # 1: full athletic hips & glutes
        (0.890, 0.165, 0.110, 0.004, 0.000, 0.007),  # 2: upper hip (snugly under shirt hem)
        (0.935, 0.154, 0.102, 0.002, 0.000, 0.003),  # 3: waistband inside shirt
        (0.955, 0.148, 0.098, 0.002, 0.000, 0.002),  # 4: waistband cap
    ]

    trunk_rings = []
    for ri, (z, rx, ry, ysh, fb, bb) in enumerate(trunk_specs):
        ring = []
        for s in range(n_seg):
            a = (s / n_seg) * math.tau
            ca, sa = math.cos(a), math.sin(a)
            x = math.copysign(abs(ca) ** 0.92, ca) * rx
            y = ysh + math.copysign(abs(sa) ** 0.94, sa) * ry
            if sa < 0:
                y += sa * fb
            else:
                glute_cleft = math.exp(-(x / 0.032) ** 2) * (0.007 if ri in (0, 1) else 0.003)
                y += sa * bb - glute_cleft
            ring.append(bm.verts.new((x, y, z)))
        trunk_rings.append(ring)

    for ri in range(len(trunk_rings) - 1):
        for s in range(n_seg):
            sn = (s + 1) % n_seg
            f = bm.faces.new((trunk_rings[ri][s], trunk_rings[ri][sn],
                              trunk_rings[ri + 1][sn], trunk_rings[ri + 1][s]))
            f.material_index = 0

    v_top = bm.verts.new((0.0, 0.002, 0.955))
    for s in range(n_seg):
        sn = (s + 1) % n_seg
        bm.faces.new((trunk_rings[-1][s], trunk_rings[-1][sn], v_top)).material_index = 0

    # Clean manifold 3-vertex crotch bridge
    v_cf = bm.verts.new((0.0, -0.048, 0.752))
    v_cm = bm.verts.new((0.0,  0.006, 0.742))
    v_cb = bm.verts.new((0.0,  0.060, 0.754))

    left_base = (
        [trunk_rings[0][s] for s in [18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5, 6]]
        + [v_cb, v_cm, v_cf]
    )
    right_base = (
        [trunk_rings[0][s] for s in [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]]
        + [v_cf, v_cm, v_cb]
    )

    for side, base_loop in ((1, left_base), (-1, right_base)):
        cx_leg = side * 0.104
        angles = [math.atan2(v.co.y - 0.002, v.co.x - cx_leg) for v in base_loop]
        leg_stations = [
            (0.718, 0.088, 0.094, 0.65, 0),
            (0.652, 0.084, 0.088, 0.92, 0),
            (0.588, 0.079, 0.082, 1.00, 0),
            (0.556, 0.079, 0.082, 1.00, 0),
            (0.548, 0.081, 0.084, 1.00, 0),  # crisp cuffed chino hem
            (0.562, 0.068, 0.071, 1.00, 1),  # dark inner hem fold
        ]
        prev = base_loop
        for li, (z_st, rx_l, ry_l, bl, mslot) in enumerate(leg_stations):
            cur = []
            for j, bv in enumerate(base_loop):
                ang = angles[j]
                px_o = cx_leg + math.cos(ang) * rx_l
                py_o = 0.000 + math.sin(ang) * ry_l
                if 1 <= li <= 4:
                    rip = math.sin(ang * 4.0 + side * 0.7) * 0.0022
                    px_o += math.cos(ang) * rip
                    py_o += math.sin(ang) * rip
                p_oval = Vector((px_o, py_o, z_st))
                p_proj = Vector((bv.co.x, bv.co.y, z_st))
                cur.append(bm.verts.new(p_proj.lerp(p_oval, bl)))
            n_l = len(prev)
            for j in range(n_l):
                jn = (j + 1) % n_l
                f = bm.faces.new((prev[j], prev[jn], cur[jn], cur[j]))
                f.material_index = mslot
            prev = cur

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    apply_subsurf(obj, levels=2)
    add_box_uv(obj, 4.2)
    set_smooth(obj)

    def shorts_ao(co, normal):
        ao = 1.0
        if co.z > 0.855:
            ao -= 0.18 * smoothstep(0.855, 0.915, co.z)
        if abs(co.x) < 0.048 and co.z < 0.79:
            ao -= 0.18 * (1.0 - abs(co.x) / 0.048)
        ao += normal.z * 0.045
        v = clamp(ao + noise.noise(co * 12.0) * 0.025, 0.70, 1.00)
        return (v, v, v, 1.0)

    paint_vertex_colors(obj, shorts_ao)

    def shorts_weights(co):
        w_leg = smoothstep(0.855, 0.735, co.z)
        lr = smoothstep(-0.032, 0.032, co.x)
        return {
            "PelvisPivot": 1.0 - w_leg,
            "LeftLegPivot": w_leg * lr,
            "RightLegPivot": w_leg * (1.0 - lr),
        }

    assign_weights(obj, arm_obj, shorts_weights)
    return obj


# ==============================================================================
# 3. CONTINUOUS ANATOMICAL LEGS, SPORTY STRIPED CREW SOCKS & UNIFIED MULTI-PIECE
#    ATHLETIC SNEAKERS (GROUNDED DEAD-FLUSH AT EXACT z = 0.0000!)
# ==============================================================================
def build_legs_and_sneakers(skin_mat, sock_mat, shoe_upper_mat, shoe_accent_mat,
                            shoe_mid_mat, shoe_sole_mat, shoe_lace_mat, arm_obj):
    for side, prefix in ((1, "Left"), (-1, "Right")):
        leg_b = f"{prefix}LegPivot"
        knee_b = f"{prefix}KneePivot"
        ankle_b = f"{prefix}AnklePivot"
        cx = side * 0.105

        leg_specs = [
            (0.660, 0.000,  0.000, 0.072, 0.076,  0.004, 0.004),
            (0.575, 0.000, -0.002, 0.065, 0.068,  0.005, 0.002),
            (0.525, 0.000, -0.003, 0.058, 0.060,  0.005, 0.000),
            (0.486, 0.000, -0.006, 0.053, 0.058,  0.008, -0.004),  # patella + rear knee hollow
            (0.440, 0.000, -0.002, 0.051, 0.055,  0.003, 0.004),
            (0.382, side * 0.003, 0.005, 0.058, 0.064, 0.000, 0.015),  # gastrocnemius calf peak!
            (0.322, side * 0.002, 0.007, 0.052, 0.058, 0.000, 0.011),
            (0.242, 0.000,  0.004, 0.041, 0.046,  0.000, 0.004),
            (0.155, 0.000,  0.003, 0.037, 0.043,  0.000, 0.002),
        ]
        leg_rings = [
            oval_ring(cx + xo, yo, z, rx, ry, segs=22, front_bias=fb, back_bias=bb)
            for (z, xo, yo, rx, ry, fb, bb) in leg_specs
        ]
        leg_obj = create_loft(f"{prefix}LegSkin", leg_rings, cap_start=True, cap_end=True,
                              subsurf=1, mat=skin_mat, uv_scale=3.5)

        def leg_skin_vc(co, normal):
            ao = 1.0
            # Deeper warm AO tucked under shorts cuffs
            if co.z > 0.515:
                ao -= 0.21 * smoothstep(0.515, 0.585, co.z)
            # Behind-knee popliteal crease hollow
            if 0.445 < co.z < 0.525 and co.y > 0.014:
                pop = math.exp(-((co.z - 0.484) / 0.026) ** 2) * smoothstep(0.014, 0.044, co.y)
                ao -= 0.13 * pop
            # Subtle inner-thigh shadow & ankle/sock cuff occlusion
            if co.z < 0.235:
                ao -= 0.11 * smoothstep(0.235, 0.195, co.z)
            ao += normal.z * 0.038
            return (clamp(ao + 0.018, 0.70, 1.0), clamp(ao - 0.005, 0.66, 1.0), clamp(ao - 0.020, 0.63, 1.0), 1.0)

        paint_vertex_colors(leg_obj, leg_skin_vc)
        assign_weights(leg_obj, arm_obj, lambda co, _lb=leg_b, _kb=knee_b, _ab=ankle_b: {
            _lb: 1.0 - smoothstep(0.535, 0.435, co.z),
            _kb: smoothstep(0.535, 0.435, co.z) * (1.0 - smoothstep(0.140, 0.095, co.z)),
            _ab: smoothstep(0.535, 0.435, co.z) * smoothstep(0.140, 0.095, co.z),
        })

        # --- SPORTY RIBBED QUARTER-CREW SOCK WITH DUAL TEAM STRIPES ---
        sock_mesh = bpy.data.meshes.new(f"{prefix}Sock")
        sock_obj = bpy.data.objects.new(f"{prefix}Sock", sock_mesh)
        bpy.context.collection.objects.link(sock_obj)
        sock_obj.data.materials.append(sock_mat)       # slot 0
        sock_obj.data.materials.append(shoe_sole_mat)  # slot 1

        bm = bmesh.new()
        sock_stations = [
            (0.068, 0.004, 0.043, 0.049),
            (0.110, 0.004, 0.041, 0.046),
            (0.152, 0.004, 0.042, 0.047),
            (0.168, 0.004, 0.043, 0.048),
            (0.177, 0.004, 0.044, 0.049),
            (0.184, 0.004, 0.044, 0.049),
            (0.193, 0.004, 0.045, 0.050),
            (0.205, 0.004, 0.045, 0.050),
            (0.202, 0.004, 0.039, 0.044),
        ]
        s_rings = []
        for si_idx, (sz, sy, srx, sry) in enumerate(sock_stations):
            ring = []
            for j in range(20):
                a = (j / 20) * math.tau
                rib = 1.0 + (0.012 * math.cos(a * 10.0) if 2 <= si_idx <= 7 else 0.0)
                ring.append(bm.verts.new((cx + math.cos(a) * srx * rib, sy + math.sin(a) * sry * rib, sz)))
            s_rings.append(ring)
        for ri in range(len(s_rings) - 1):
            for j in range(20):
                jn = (j + 1) % 20
                f = bm.faces.new((s_rings[ri][j], s_rings[ri][jn], s_rings[ri + 1][jn], s_rings[ri + 1][j]))
                f.material_index = 1 if ri in (3, 5) else 0
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(sock_mesh)
        bm.free()
        add_box_uv(sock_obj, 6.0)
        set_smooth(sock_obj)
        paint_vertex_colors(sock_obj, lambda co, n: (
            clamp(0.95 - 0.14 * smoothstep(0.11, 0.075, co.z), 0.78, 1.0),
            clamp(0.95 - 0.14 * smoothstep(0.11, 0.075, co.z), 0.78, 1.0),
            clamp(0.95 - 0.14 * smoothstep(0.11, 0.075, co.z), 0.78, 1.0),
            1.0,
        ))
        assign_weights(sock_obj, arm_obj, lambda co, _kb=knee_b, _ab=ankle_b: {
            _kb: smoothstep(0.085, 0.135, co.z),
            _ab: 1.0 - smoothstep(0.085, 0.135, co.z),
        })

        # --- MULTI-PIECE SNEAKER JOINED INTO ONE CLEAN DRAW CALL PER FOOT! ---
        shoe_parts = []

        def make_sole(sname, z_bot, z_top, expand, smat, rocker_toe=0.0):
            y_prof = [
                ( 0.074, 0.036 + expand,  0.000),
                ( 0.048, 0.048 + expand,  0.000),
                (-0.012, 0.046 + expand,  side * 0.002),
                (-0.086, 0.052 + expand,  side * 0.003),
                (-0.144, 0.047 + expand,  side * 0.002),
                (-0.174, 0.028 + expand, -side * 0.002),
            ]
            perim = [(cx + xs + hw, yp) for yp, hw, xs in y_prof]
            perim.append((cx - side * 0.002, -0.181 - expand * 0.4))
            perim.extend((cx + xs - hw, yp) for yp, hw, xs in reversed(y_prof))
            perim.append((cx, 0.080 + expand * 0.35))

            dz = z_top - z_bot
            def lift(py):
                if rocker_toe > 0 and py < -0.135:
                    return rocker_toe * ((-0.135 - py) / 0.050) ** 1.6
                return 0.0

            r0 = [(px, py, z_bot + (0.0 if z_bot <= 0.001 else lift(py))) for px, py in perim]
            r1 = [(cx + (px - cx) * 1.015, py, z_bot + dz * 0.25 + lift(py)) for px, py in perim]
            r2 = [(cx + (px - cx) * 1.012, py, z_top - dz * 0.22 + lift(py)) for px, py in perim]
            r3 = [(cx + (px - cx) * 0.990, py, z_top + lift(py)) for px, py in perim]
            so = create_loft(sname, [r0, r1, r2, r3], cap_start=True, cap_end=True,
                             subsurf=1, mat=smat, uv_scale=5.0)
            if z_bot <= 0.001:
                min_z = min(v.co.z for v in so.data.vertices)
                for v in so.data.vertices:
                    v.co.z = 0.0 if v.co.z < min_z + 0.003 else (v.co.z - min_z)
            paint_vertex_colors(so, lambda co, n: (0.94, 0.94, 0.94, 1.0))
            return so

        outsole = make_sole(f"{prefix}Sneaker", 0.000, 0.011, 0.0045, shoe_sole_mat, rocker_toe=0.0)
        shoe_parts.append(make_sole(f"{prefix}_Midsole", 0.009, 0.029, 0.0030, shoe_mid_mat, rocker_toe=0.004))

        y_st = [
            ( 0.078, 0.036, 0.022, 0.088,  0.000),
            ( 0.056, 0.047, 0.020, 0.098,  0.000),
            ( 0.016, 0.047, 0.020, 0.086,  side * 0.001),
            (-0.032, 0.049, 0.020, 0.094,  side * 0.002),
            (-0.088, 0.051, 0.021, 0.072,  side * 0.002),
            (-0.142, 0.046, 0.023, 0.056,  side * 0.001),
            (-0.174, 0.028, 0.027, 0.045, -side * 0.002),
        ]
        u_rings = []
        for ys, hw, zb, zt, xs in y_st:
            zm, hz = (zb + zt) * 0.5, (zt - zb) * 0.5
            ring = []
            for k in range(18):
                a = (k / 18) * math.tau
                ca, sa = math.cos(a), math.sin(a)
                z_off = sa * hz if sa >= 0 else max(-hz, sa * hz * 1.15)
                x_off = ca * hw * (1.0 - 0.16 * max(0.0, sa))
                ring.append((cx + xs + x_off, ys, zm + z_off))
            u_rings.append(ring)
        upper_obj = create_loft(f"{prefix}_ShoeUpper", u_rings, cap_start=True, cap_end=True,
                                subsurf=1, mat=shoe_upper_mat, uv_scale=6.0)
        paint_vertex_colors(upper_obj, lambda co, n: (
            clamp(0.95 + n.z * 0.05 - 0.08 * smoothstep(0.036, 0.020, co.z), 0.80, 1.0),
            clamp(0.95 + n.z * 0.05 - 0.08 * smoothstep(0.036, 0.020, co.z), 0.80, 1.0),
            clamp(0.95 + n.z * 0.05 - 0.08 * smoothstep(0.036, 0.020, co.z), 0.80, 1.0),
            1.0,
        ))
        shoe_parts.append(upper_obj)

        # Suede toe-cap & heel counter overlays
        toe_rings = [
            [(cx + xs + math.cos(a) * hw * 1.04, ys, zm + math.sin(a) * hz * 1.03)
             for a in [(k / 16) * math.tau for k in range(16)]]
            for ys, hw, zm, hz, xs in [
                (-0.118, 0.049, 0.040, 0.020, side * 0.002),
                (-0.150, 0.045, 0.038, 0.017, side * 0.001),
                (-0.175, 0.027, 0.036, 0.011, -side * 0.002),
            ]
        ]
        toecap = create_loft(f"{prefix}_ToeCap", toe_rings, cap_start=True, cap_end=True,
                             subsurf=1, mat=shoe_accent_mat, uv_scale=6.0)
        paint_vertex_colors(toecap, lambda co, n: (0.94, 0.94, 0.94, 1.0))
        shoe_parts.append(toecap)

        heel_rings = [
            [(cx + math.cos(a) * hw * 1.04, ys, zm + math.sin(a) * hz * 1.02)
             for a in [(k / 16) * math.tau for k in range(16)]]
            for ys, hw, zm, hz in [
                (0.080, 0.035, 0.056, 0.032),
                (0.058, 0.046, 0.058, 0.034),
                (0.036, 0.046, 0.048, 0.024),
            ]
        ]
        heelcap = create_loft(f"{prefix}_HeelCap", heel_rings, cap_start=True, cap_end=True,
                              subsurf=1, mat=shoe_accent_mat, uv_scale=6.0)
        paint_vertex_colors(heelcap, lambda co, n: (0.94, 0.94, 0.94, 1.0))
        shoe_parts.append(heelcap)

        tab = create_beveled_box(f"{prefix}_HeelTab", (0.016, 0.012, 0.024),
                                 (cx, 0.078, 0.098), (-0.28, 0, 0), bevel=0.003, mat=shoe_sole_mat)
        paint_vertex_colors(tab, lambda co, n: (0.94, 0.94, 0.94, 1.0))
        shoe_parts.append(tab)

        tongue = create_beveled_box(f"{prefix}_Tongue", (0.046, 0.036, 0.032),
                                    (cx, -0.026, 0.096), (0.48, 0, 0), bevel=0.007, mat=shoe_upper_mat)
        paint_vertex_colors(tongue, lambda co, n: (0.96, 0.96, 0.96, 1.0))
        shoe_parts.append(tongue)

        for li in range(4):
            ly = -0.044 - li * 0.018
            lz = 0.092 - li * 0.007
            for cross in (-1, 1):
                lace = create_beveled_box(
                    f"{prefix}_Lace_{li}_{cross}", (0.048, 0.0055, 0.0045),
                    (cx + side * 0.001, ly, lz), (0.18, 0.0, cross * 0.24),
                    bevel=0.0015, segs=1, mat=shoe_lace_mat,
                )
                paint_vertex_colors(lace, lambda co, n: (0.98, 0.98, 0.98, 1.0))
                shoe_parts.append(lace)

        for sx_s in (-1, 1):
            st1 = create_beveled_box(
                f"{prefix}_StripeA_{sx_s}", (0.006, 0.072, 0.013),
                (cx + sx_s * 0.049, -0.042, 0.052), (0.14, 0.0, sx_s * 0.06),
                bevel=0.002, mat=shoe_sole_mat,
            )
            paint_vertex_colors(st1, lambda co, n: (0.95, 0.95, 0.95, 1.0))
            shoe_parts.append(st1)

        sneaker_obj = join_objects(outsole, shoe_parts)
        assign_weights(sneaker_obj, arm_obj, lambda co, _ab=ankle_b: {_ab: 1.0})


# ==============================================================================
# 4. CONTINUOUS SCULPTED ANATOMICAL ARMS + REAL 5-FINGERED CURLED HANDS + WATCH
#    + COLD BACKYARD BEVERAGE CAN (`DrinkCan` nestled inside Left Hand!)
# ==============================================================================
def build_arms_hands_and_can(skin_mat, watch_band_mat, watch_face_mat,
                             can_metal_mat, can_label_mat, can_stripe_mat, arm_obj):
    for side, prefix in ((1, "Left"), (-1, "Right")):
        arm_b = f"{prefix}ArmPivot"
        elbow_b = f"{prefix}ElbowPivot"
        hand_b = f"{prefix}HandPivot"

        sh = Vector(JOINTS[arm_b])
        el = Vector(JOINTS[elbow_b])
        wr = Vector(JOINTS[hand_b])

        u_dir = (el - sh).normalized()
        f_dir = (wr - el).normalized()

        def arm_section(center, axis_dir, r_io, r_fb, segs=18):
            ref_y = Vector((0.0, 1.0, 0.0))
            v_y = (ref_y - axis_dir * ref_y.dot(axis_dir)).normalized()
            v_x = v_y.cross(axis_dir).normalized()
            if v_x.x < 0:
                v_x = -v_x
            return [
                (center + v_x * (math.cos((k / segs) * math.tau) * r_io)
                 + v_y * (math.sin((k / segs) * math.tau) * r_fb))
                for k in range(segs)
            ]

        # Extra smooth loop density around elbow for pinch-free 75-deg bending!
        arm_rings = [
            arm_section(sh + u_dir * 0.085, u_dir, 0.045, 0.048),  # inside short sleeve
            arm_section(sh + u_dir * 0.145, u_dir, 0.045, 0.049),  # bicep exiting sleeve
            arm_section(sh + u_dir * 0.198, u_dir, 0.043, 0.047),  # athletic bicep/tricep
            arm_section(sh + u_dir * 0.236, u_dir, 0.040, 0.043),  # upper elbow transition
            arm_section(el, (u_dir + f_dir).normalized(), 0.038, 0.042),  # elbow joint center
            arm_section(el + f_dir * 0.034, f_dir, 0.040, 0.044),  # lower elbow transition
            arm_section(el + f_dir * 0.068, f_dir, 0.041, 0.045),  # brachioradialis swell
            arm_section(el + f_dir * 0.130, f_dir, 0.035, 0.039),  # mid forearm
            arm_section(el + f_dir * 0.190, f_dir, 0.029, 0.034),  # lower forearm taper
            arm_section(wr, f_dir, 0.025, 0.031),                  # anatomical wrist
            arm_section(wr + f_dir * 0.036 + Vector((-side * 0.003, -0.003, 0.0)), f_dir, 0.019, 0.038),
            arm_section(wr + f_dir * 0.072 + Vector((-side * 0.005, -0.004, 0.0)), f_dir, 0.016, 0.041),
            arm_section(wr + f_dir * 0.086 + Vector((-side * 0.006, -0.003, 0.0)), f_dir, 0.013, 0.038),
        ]
        arm_skin_obj = create_loft(f"{prefix}ArmSkin", arm_rings, cap_start=True, cap_end=True,
                                   subsurf=1, mat=skin_mat, uv_scale=3.8)

        palm_in = Vector((-side, 0.0, 0.0))
        palm_fwd = Vector((0.0, -1.0, 0.0))
        palm_dn = f_dir
        knuckle_center = wr + palm_dn * 0.080 + palm_in * 0.004

        # Tight natural curled grip (wraps snugly around DrinkCan on Left, forms authentic FIST on Right!)
        is_right = (side == -1)
        c_boost = 18 if is_right else 4
        finger_parts = []
        y_sp = 0.86 if is_right else 1.0
        finger_specs = [
            ("Index",  -0.028 * y_sp, (0.033, 0.022, 0.018), (44 + c_boost, 68 + c_boost, 52), (0.0098, 0.0088, 0.0078, 0.0066)),
            ("Middle", -0.009 * y_sp, (0.037, 0.024, 0.019), (48 + c_boost, 72 + c_boost, 54), (0.0101, 0.0091, 0.0080, 0.0068)),
            ("Ring",    0.010 * y_sp, (0.034, 0.022, 0.018), (52 + c_boost, 74 + c_boost, 54), (0.0095, 0.0085, 0.0075, 0.0064)),
            ("Pinky",   0.027 * y_sp, (0.027, 0.018, 0.016), (56 + c_boost, 74 + c_boost, 52), (0.0085, 0.0076, 0.0068, 0.0058)),
        ]

        for fname, y_off, lens, curls, rads in finger_specs:
            p = knuckle_center + Vector((0.0, y_off, 0.0)) - palm_dn * 0.012
            cur_angle = 0.0
            f_rings = []

            def ring_at(pos, seg_dir, r):
                u = (palm_fwd - seg_dir * palm_fwd.dot(seg_dir)).normalized()
                v = seg_dir.cross(u).normalized()
                return [
                    (pos + u * (math.cos((k / 8) * math.tau) * r)
                     + v * (math.sin((k / 8) * math.tau) * r * 0.94))
                    for k in range(8)
                ]

            d0 = palm_dn.normalized()
            f_rings.append(ring_at(p, d0, rads[0] * 1.12))
            p = p + d0 * 0.014
            for si in range(3):
                cur_angle += math.radians(curls[si])
                seg_d = (palm_dn * math.cos(cur_angle) + palm_in * math.sin(cur_angle)).normalized()
                f_rings.append(ring_at(p, seg_d, rads[si] * 1.04))
                p = p + seg_d * lens[si]
                f_rings.append(ring_at(p, seg_d, rads[si + 1]))

            finger_parts.append(create_loft(f"{prefix}_{fname}", f_rings, cap_start=True, cap_end=True,
                                            subsurf=0, mat=skin_mat, uv_scale=6.0))

        # Opposable Sculpted Thumb curving neatly over radial palm/index
        th_p0 = wr + palm_dn * 0.026 + palm_fwd * 0.020 + palm_in * 0.008
        th_pts = [
            (th_p0, 0.0145),
            (th_p0 + palm_dn * 0.024 + palm_fwd * 0.018 + palm_in * 0.012, 0.0118),
            (th_p0 + palm_dn * 0.048 + palm_fwd * 0.022 + palm_in * 0.028, 0.0102),
            (th_p0 + palm_dn * 0.068 + palm_fwd * 0.015 + palm_in * 0.045, 0.0092),
            (th_p0 + palm_dn * 0.080 + palm_fwd * 0.004 + palm_in * 0.056, 0.0076),
        ]
        th_rings = []
        for ti, (tp, tr) in enumerate(th_pts):
            td = (th_pts[ti + 1][0] - tp).normalized() if ti < len(th_pts) - 1 else (tp - th_pts[ti - 1][0]).normalized()
            ref = Vector((0, 0, 1)) if abs(td.z) < 0.9 else Vector((1, 0, 0))
            u = (ref - td * ref.dot(td)).normalized()
            v = td.cross(u).normalized()
            th_rings.append([(tp + u * (math.cos((k / 10) * math.tau) * tr)
                              + v * (math.sin((k / 10) * math.tau) * tr * 0.92)) for k in range(10)])
        finger_parts.append(create_loft(f"{prefix}_Thumb", th_rings, cap_start=True, cap_end=True,
                                        subsurf=0, mat=skin_mat, uv_scale=6.0))

        join_objects(arm_skin_obj, finger_parts)

        def arm_skin_vc(co, normal, _wr=wr, _el=el, _kc=knuckle_center, _side=side):
            ao = 1.0
            # Under short sleeve cuff ambient occlusion
            if co.z > 1.175:
                ao -= 0.21 * smoothstep(1.175, 1.245, co.z)
            # Inner elbow crease (antecubital fossa)
            d_elz = abs(co.z - _el.z)
            if d_elz < 0.045 and normal.y < -0.15:
                el_cr = math.exp(-(d_elz / 0.022) ** 2) * (-normal.y)
                ao -= 0.11 * el_cr
            # Deep palm hollow, wrist crease & interdigital finger webs!
            if co.z < _wr.z + 0.015:
                # Subtle inner wrist crease
                d_wr = abs(co.z - _wr.z)
                if d_wr < 0.018:
                    ao -= 0.07 * (1.0 - d_wr / 0.018) * max(0.0, -normal.x * _side)
            if co.z < _wr.z - 0.022:
                inward = -normal.x * _side
                if inward > 0.12:
                    ao -= 0.16 * inward
                # Interdigital finger-web crevices near knuckle bridge & curled finger insides
                d_kc = (co - _kc).length
                if d_kc < 0.068:
                    # Gaps between adjacent fingers (along Y) & tucked palm web
                    web_y = abs(math.sin((co.y - _kc.y) * 165.0))
                    web_depth = (1.0 - web_y) * smoothstep(0.068, 0.012, d_kc)
                    ao -= 0.14 * web_depth * (0.45 + 0.55 * max(0.0, inward))
            ao += normal.z * 0.038
            return (clamp(ao + 0.020, 0.68, 1.0), clamp(ao - 0.004, 0.64, 1.0), clamp(ao - 0.018, 0.61, 1.0), 1.0)

        paint_vertex_colors(arm_skin_obj, arm_skin_vc)

        # Wide smoothstep across elbow (±0.068 m) for buttery natural elbow bends up to 100 deg!
        def arm_weights(co, _ab=arm_b, _eb=elbow_b, _hb=hand_b, _elz=el.z, _wrz=wr.z):
            w_el = smoothstep(_elz + 0.068, _elz - 0.068, co.z)
            w_ha = smoothstep(_wrz + 0.025, _wrz - 0.022, co.z)
            return {
                _ab: 1.0 - w_el,
                _eb: w_el * (1.0 - w_ha),
                _hb: w_el * w_ha,
            }

        assign_weights(arm_skin_obj, arm_obj, arm_weights)

        if side == 1:
            # Sporty Wristwatch on Left Wrist (joined into 1 clean mesh)
            w_pos = wr - f_dir * 0.014
            watch_rings = [
                arm_section(w_pos - f_dir * 0.012, f_dir, 0.0285, 0.0345, segs=18),
                arm_section(w_pos - f_dir * 0.010, f_dir, 0.0305, 0.0365, segs=18),
                arm_section(w_pos + f_dir * 0.010, f_dir, 0.0305, 0.0365, segs=18),
                arm_section(w_pos + f_dir * 0.012, f_dir, 0.0285, 0.0345, segs=18),
            ]
            w_band = create_loft("LeftWatch", watch_rings, cap_start=False, cap_end=False,
                                 subsurf=1, mat=watch_band_mat, uv_scale=8.0)
            w_face = create_beveled_box("LeftWatchFace", (0.009, 0.032, 0.034),
                                        (w_pos.x + 0.029, w_pos.y - 0.002, w_pos.z),
                                        (0.14, 0.0, 0.0), bevel=0.003, mat=watch_face_mat)
            join_objects(w_band, [w_face])
            assign_weights(w_band, arm_obj, lambda co: {"LeftElbowPivot": 0.75, "LeftHandPivot": 0.25})

            # Cold 355 mL Backyard Beverage Can (`DrinkCan`) nestled snugly inside curled left palm!
            can_center = wr + palm_dn * 0.094 + palm_in * 0.038 + palm_fwd * 0.005
            can_axis = Vector((0.0, -0.96, 0.28)).normalized()
            ref_x = Vector((1.0, 0.0, 0.0))
            c_u = (ref_x - can_axis * ref_x.dot(can_axis)).normalized()
            c_v = can_axis.cross(c_u).normalized()

            can_mesh = bpy.data.meshes.new("DrinkCan")
            can_obj = bpy.data.objects.new("DrinkCan", can_mesh)
            bpy.context.collection.objects.link(can_obj)
            can_obj.data.materials.append(can_metal_mat)   # slot 0
            can_obj.data.materials.append(can_label_mat)   # slot 1
            can_obj.data.materials.append(can_stripe_mat)  # slot 2

            bm = bmesh.new()
            can_prof = [
                (-0.060, 0.025, 0),
                (-0.056, 0.030, 0),
                (-0.048, 0.0315, 1),
                (-0.014, 0.0315, 2),
                ( 0.010, 0.0315, 1),
                ( 0.044, 0.0315, 0),
                ( 0.056, 0.0265, 0),
                ( 0.060, 0.0280, 0),
                ( 0.056, 0.0245, 0),
            ]
            c_rings = []
            for ch, cr, _ in can_prof:
                ring = [bm.verts.new(can_center + can_axis * ch
                                     + c_u * (math.cos((k / 20) * math.tau) * cr)
                                     + c_v * (math.sin((k / 20) * math.tau) * cr)) for k in range(20)]
                c_rings.append(ring)
            for ri in range(len(c_rings) - 1):
                ms = can_prof[ri][2]
                for k in range(20):
                    kn = (k + 1) % 20
                    bm.faces.new((c_rings[ri][k], c_rings[ri][kn], c_rings[ri + 1][kn], c_rings[ri + 1][k])).material_index = ms
            vc_bot = bm.verts.new(can_center + can_axis * (-0.058))
            vc_top = bm.verts.new(can_center + can_axis * (0.0555))
            for k in range(20):
                kn = (k + 1) % 20
                bm.faces.new((c_rings[0][kn], c_rings[0][k], vc_bot)).material_index = 0
                bm.faces.new((c_rings[-1][k], c_rings[-1][kn], vc_top)).material_index = 0
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            bm.to_mesh(can_mesh)
            bm.free()
            add_box_uv(can_obj, 8.0)
            set_smooth(can_obj)
            assign_weights(can_obj, arm_obj, lambda co: {"LeftHandPivot": 1.0})


# ==============================================================================
# 5. EXPRESSIVE HEAD WITH INTEGRATED ATHLETIC NECK, SCULPTED EYE SOCKETS &
#    WET CLEARCOAT EYEBALLS, 4 FACIAL MORPH TARGETS, 14 LAYERED HAIR CLUMPS,
#    SNUG 6-PANEL CAP & CLASSIC WAYFARER SUNGLASSES
# ==============================================================================
def build_head_hair_cap_shades(skin_mat, eye_sclera_mat, eye_iris_mat, eye_pupil_mat,
                               teeth_mat, hair_mat, cap_mat, underbrim_mat,
                               shades_lens_mat, shades_frame_mat, metal_mat, arm_obj):
    # --- SEAMLESS ATHLETIC NECK SEATED CLEANLY BEHIND JAW & INSIDE CRANIUM (ZERO plug ledge!) ---
    neck_rings = [
        oval_ring(0.0,  0.004, 1.430, 0.068, 0.066, segs=22),  # deep inside collar/trapezius
        oval_ring(0.0,  0.002, 1.468, 0.059, 0.060, segs=22),  # at flush crew-neck collar line
        oval_ring(0.0,  0.005, 1.505, 0.052, 0.056, segs=22),  # tapered mid neck (seated behind chin!)
        oval_ring(0.0,  0.010, 1.545, 0.054, 0.058, segs=22),  # smoothly inside submental jaw floor!
        oval_ring(0.0,  0.012, 1.590, 0.058, 0.062, segs=22),  # deep inside skull base (ZERO seam!)
    ]
    neck_obj = create_loft("NeckSkin", neck_rings, cap_start=True, cap_end=True,
                           subsurf=1, mat=skin_mat, uv_scale=4.0)

    def neck_vc(co, n):
        # Rich submental chin shadow, suprasternal/clavicular neck hollow, and collar rim AO!
        ao = 0.97
        ao -= 0.21 * smoothstep(1.495, 1.538, co.z)
        ao -= 0.11 * smoothstep(1.482, 1.452, co.z)
        # Front throat / suprasternal hollow shadow
        if co.y < -0.020:
            hollow = math.exp(-(co.x / 0.022) ** 2) * math.exp(-((co.z - 1.476) / 0.018) ** 2)
            ao -= 0.11 * hollow
        # Subtle sternocleidomastoid side shade
        scm = math.exp(-((abs(co.x) - 0.036) / 0.016) ** 2) * math.exp(-((co.z - 1.500) / 0.026) ** 2)
        ao -= 0.05 * scm
        return (clamp(ao + 0.015, 0.66, 1.0), clamp(ao - 0.012, 0.62, 1.0), clamp(ao - 0.026, 0.59, 1.0), 1.0)

    paint_vertex_colors(neck_obj, neck_vc)
    assign_weights(neck_obj, arm_obj, lambda co: {
        "TorsoPivot": smoothstep(1.515, 1.455, co.z),
        "HeadPivot": 1.0 - smoothstep(1.515, 1.455, co.z),
    })

    # ==========================================================================
    # EXPRESSIVE SCULPTED `HeadMesh` WITH FACE-DENSITY TOPOLOGY, CARVED EYE
    # SOCKETS & ALMOND EYELID RIMS, DEFINED NOSE/SMILE, AND 4 GLTF MORPH TARGETS!
    # ==========================================================================
    head_center = Vector((0.0, -0.008, 1.622))
    EYE_X = 0.0315
    EYE_Y_LOCAL = -0.0785  # world y = -0.0865 -> cornea front -0.0999 (11 mm behind Sunglasses!)
    EYE_Z_LOCAL = 0.0020   # world z = 1.6240
    EYE_R = 0.0124
    RX_AP = 0.0138         # natural almond eye opening half-width

    def almond_curves(u, sx):
        """Returns (z_up_rel, z_lo_rel) eyelid margin offsets relative to EYE_Z_LOCAL."""
        uc = clamp(u, -1.0, 1.0)
        sq = max(0.0, 1.0 - uc * uc)
        canthus_tilt = 0.0010 * (sx * uc) * sq
        z_up =  0.0070 * (sq ** 0.66) + canthus_tilt + 0.00045
        z_lo = -0.0052 * (sq ** 0.74) + canthus_tilt * 0.60 - 0.00040
        return z_up, z_lo

    # Build smooth face-density-warped parametric UV sphere (NO Subsurf needed -> exact base vertex count!)
    u_segs = 88
    v_segs = 72

    # Smooth monotonic latitude warp concentrating ~1.7 mm rows across eyes & lips!
    v_weights = []
    for iv in range(v_segs):
        tm = (iv + 0.5) / v_segs  # 0 = bottom pole, 0.5 = equator (eyes), 1 = top pole
        w = 1.0 / (1.0
                   + 1.95 * math.exp(-((tm - 0.510) / 0.082) ** 2)
                   + 1.65 * math.exp(-((tm - 0.312) / 0.072) ** 2))
        v_weights.append(w)
    tot_vw = sum(v_weights)
    phis = [-math.pi * 0.5]
    acc = 0.0
    for w in v_weights:
        acc += w
        phis.append(-math.pi * 0.5 + math.pi * (acc / tot_vw))
    phis[-1] = math.pi * 0.5

    # Exact latitude indices matching upper eyelid rim, lower eyelid rim, and mouth seam
    z_base_ring = [0.104 * 1.09 * math.sin(phis[iv]) for iv in range(v_segs + 1)]
    iv_eye_lo = min(range(2, v_segs - 2), key=lambda k: abs(z_base_ring[k] - (EYE_Z_LOCAL - 0.0052)))
    iv_eye_up = min(range(2, v_segs - 2), key=lambda k: abs(z_base_ring[k] - (EYE_Z_LOCAL + 0.0070)))
    iv_mouth = min(range(2, v_segs - 2), key=lambda k: abs(z_base_ring[k] - (-0.060)))

    # Smooth monotonic longitude warp concentrating ~2.5 mm columns across front face (-Y)!
    alphas = []
    for iu in range(u_segs):
        a = (iu / u_segs - 0.5) * math.tau  # 0 = dead front (-Y)
        aw = a - 0.42 * math.sin(a) - 0.08 * math.sin(2.0 * a)
        alphas.append(aw)

    h_mesh = bpy.data.meshes.new("HeadMesh")
    h_obj = bpy.data.objects.new("HeadMesh", h_mesh)
    bpy.context.collection.objects.link(h_obj)
    bm = bmesh.new()

    v_south = bm.verts.new((0.0, 0.0, -0.104))
    grid_verts = []
    for iv in range(1, v_segs):
        cp, sp = math.cos(phis[iv]), math.sin(phis[iv])
        row = []
        for iu in range(u_segs):
            aw = alphas[iu]
            vx = 0.104 * cp * math.sin(aw)
            vy = -0.104 * cp * math.cos(aw)
            vz = 0.104 * sp
            row.append(bm.verts.new((vx, vy, vz)))
        grid_verts.append(row)
    v_north = bm.verts.new((0.0, 0.0, 0.104))

    # Build watertight quad faces + south/north pole fans
    for iu in range(u_segs):
        iun = (iu + 1) % u_segs
        bm.faces.new((v_south, grid_verts[0][iun], grid_verts[0][iu]))
    for ri in range(len(grid_verts) - 1):
        r0, r1 = grid_verts[ri], grid_verts[ri + 1]
        for iu in range(u_segs):
            iun = (iu + 1) % u_segs
            bm.faces.new((r0[iu], r0[iun], r1[iun], r1[iu]))
    top_r = grid_verts[-1]
    for iu in range(u_segs):
        iun = (iu + 1) % u_segs
        bm.faces.new((top_r[iu], top_r[iun], v_north))

    # Track per-vertex grid index (iv, iu) so shape keys deform exact eyelid & lip edge loops!
    bm.verts.index_update()
    bm.verts.ensure_lookup_table()
    vert_grid_info = {}  # vert_index -> (iv, iu)
    vert_grid_info[v_south.index] = (0, 0)
    vert_grid_info[v_north.index] = (v_segs, 0)
    for ri, row in enumerate(grid_verts):
        iv = ri + 1
        for iu, v in enumerate(row):
            vert_grid_info[v.index] = (iv, iu)

    # Sculpt base anatomical head + carved almond eye sockets & crisp eyelid rims!
    for v in bm.verts:
        iv, iu = vert_grid_info[v.index]
        x, y, z = v.co.x, v.co.y, v.co.z
        x *= 0.81
        y *= 0.96
        z *= 1.09

        # Subtle flat temple planes
        if abs(x) > 0.062 and y < 0.025 and z > -0.015:
            x *= 0.95

        # Strong athletic mandible/jawline with smooth submental throat transition
        if z < -0.010:
            t_low = clamp((-0.010 - z) / 0.105, 0.0, 1.0)
            jaw_taper = 1.0 - 0.17 * (t_low ** 1.55)
            gonion = math.exp(-((z + 0.056) / 0.024) ** 2) * math.exp(-((y - 0.004) / 0.036) ** 2)
            x *= jaw_taper + gonion * 0.105
            if y < 0.015:
                chin_g = math.exp(-((z + 0.095) / 0.022) ** 2) * math.exp(-(x / 0.036) ** 2)
                y -= chin_g * 0.017
            if z < -0.084 and y > -0.045:
                throat_pull = smoothstep(-0.045, 0.025, y) * smoothstep(-0.084, -0.112, z)
                z -= throat_pull * 0.010

        # Front face sculpting (-Y)
        if y < -0.018:
            # Defined supraorbital brow ridge (framing eyes cleanly & clearing Sunglasses!)
            brow = math.exp(-((z - 0.0235) / 0.0125) ** 2) * math.exp(-(x / 0.058) ** 2)
            y -= brow * 0.0098

            # Gentle outer orbital socket bowl under brow ridge
            for ex_s in (-EYE_X, EYE_X):
                orb = math.exp(-((x - ex_s) / 0.021) ** 2) * math.exp(-((z - (EYE_Z_LOCAL + 0.001)) / 0.0145) ** 2)
                y += orb * 0.0068

            # Sculpted cheekbones catching light
            for cx_c in (-0.049, 0.049):
                cheek = math.exp(-((x - cx_c) / 0.023) ** 2) * math.exp(-((z + 0.016) / 0.019) ** 2)
                y -= cheek * 0.0105
                x += math.copysign(cheek * 0.0065, cx_c)

            # Crisp athletic nose bridge, defined nasal tip & alar wings
            nose_bridge = math.exp(-(x / 0.0092) ** 2) * math.exp(-((z + 0.005) / 0.025) ** 2)
            nose_tip = math.exp(-(x / 0.0125) ** 2) * math.exp(-((z + 0.026) / 0.0105) ** 2)
            nose_under = math.exp(-(x / 0.014) ** 2) * math.exp(-((z + 0.038) / 0.0055) ** 2)
            y -= nose_bridge * 0.0185 + nose_tip * 0.0225
            y += nose_under * 0.0068
            for nx in (-0.0135, 0.0135):
                wing = math.exp(-((x - nx) / 0.0068) ** 2) * math.exp(-((z + 0.030) / 0.0068) ** 2)
                y -= wing * 0.0095

            # Clean row-aligned mouth & warm natural closed smile!
            smile_lift = (x * x) * 4.8
            mw = smoothstep(0.038, 0.016, abs(x))
            if iv_mouth - 2 <= iv <= iv_mouth + 2 and mw > 0.0:
                m_targets = {
                    iv_mouth - 2: -0.0660,
                    iv_mouth - 1: -0.0612,
                    iv_mouth:     -0.0600,
                    iv_mouth + 1: -0.0588,
                    iv_mouth + 2: -0.0538,
                }
                z = z * (1.0 - mw) + (m_targets[iv] + smile_lift) * mw

            zm = z - smile_lift
            # Subtle cupid's bow on upper lip
            cupid = math.exp(-((abs(x) - 0.0065) / 0.005) ** 2) * 0.0012
            u_lip = math.exp(-(x / 0.024) ** 2) * math.exp(-((zm + 0.0545 - cupid) / 0.0052) ** 2)
            l_lip = math.exp(-(x / 0.0205) ** 2) * math.exp(-((zm + 0.0658) / 0.0062) ** 2)
            m_seam = math.exp(-(x / 0.0275) ** 2) * math.exp(-((zm + 0.0600) / 0.0022) ** 2)
            dimple = (math.exp(-((abs(x) - 0.0275) / 0.005) ** 2)
                      * math.exp(-((zm + 0.0600) / 0.0058) ** 2))
            mento = math.exp(-(x / 0.022) ** 2) * math.exp(-((z + 0.078) / 0.0072) ** 2)
            y -= u_lip * 0.0095 + l_lip * 0.0092
            y += m_seam * 0.0060 + dimple * 0.0045 + mento * 0.0068
            if iv == iv_mouth and abs(x) < 0.028:
                # Gently tucked closed mouth seam (sits cleanly IN FRONT of UpperTeeth at y=-0.0825!)
                seam_in = math.exp(-(x / 0.022) ** 2)
                y += seam_in * 0.0018

            # --- CLEAN ROW-ALIGNED ALMOND EYE SOCKETS & UPPER/LOWER EYELID RIMS ---
            for sx in (-1, 1):
                dx = x - sx * EYE_X
                u_raw = dx / RX_AP
                if abs(u_raw) > 1.48:
                    continue
                wx = smoothstep(1.42, 0.86, abs(u_raw))
                inside_x = smoothstep(1.04, 0.84, abs(u_raw))
                wrap_x = smoothstep(1.24, 0.70, abs(u_raw))
                z_up, z_lo = almond_curves(u_raw, sx)

                # Smoothly align eyelid edge loops to almond contour (ZERO sawtooth edges!)
                if iv_eye_lo - 2 <= iv <= iv_eye_up + 3 and wx > 0.0:
                    if iv == iv_eye_up + 3:
                        zt = EYE_Z_LOCAL + z_up + 0.0078
                    elif iv == iv_eye_up + 2:
                        zt = EYE_Z_LOCAL + z_up + 0.0049
                    elif iv == iv_eye_up + 1:
                        zt = EYE_Z_LOCAL + z_up + 0.0023
                    elif iv == iv_eye_up:
                        zt = EYE_Z_LOCAL + z_up
                    elif iv == iv_eye_lo:
                        zt = EYE_Z_LOCAL + z_lo
                    elif iv == iv_eye_lo - 1:
                        zt = EYE_Z_LOCAL + z_lo - 0.0024
                    elif iv == iv_eye_lo - 2:
                        zt = EYE_Z_LOCAL + z_lo - 0.0052
                    else:
                        frac = (iv - iv_eye_lo) / float(iv_eye_up - iv_eye_lo)
                        zt = EYE_Z_LOCAL + z_lo + (z_up - z_lo) * frac
                    z = z * (1.0 - wx) + zt * wx

                dz = z - EYE_Z_LOCAL
                r_xz = math.hypot(dx, dz)

                # Sculpt spherical eyelid wrap & recessed orbital interior!
                if iv_eye_lo < iv < iv_eye_up and inside_x > 0.0:
                    if iv == iv_eye_up - 1 or iv == iv_eye_lo + 1:
                        # Inner eyelid margin thickness wall tucking neatly ~1.5 mm inside sclera!
                        r_in = EYE_R - 0.0014
                        y_in = EYE_Y_LOCAL - math.sqrt(max(0.0, r_in * r_in - min(r_xz * r_xz, r_in * r_in)))
                        y = y * (1.0 - inside_x) + y_in * inside_x
                    else:
                        # Deep orbital socket behind eyeball (ZERO head skin cutting through eyeball!)
                        y_back = EYE_Y_LOCAL + 0.0032
                        y = y * (1.0 - inside_x) + y_back * inside_x
                elif iv in (iv_eye_up, iv_eye_up + 1, iv_eye_up + 2) and wrap_x > 0.0:
                    r_lid = EYE_R + 0.0022
                    y_sph = EYE_Y_LOCAL - math.sqrt(max(0.00002, r_lid * r_lid - min(r_xz * r_xz, r_lid * r_lid * 0.94)))
                    if iv == iv_eye_up:
                        # Crisp sculpted upper lash rim
                        y_t = y_sph - 0.0011
                    elif iv == iv_eye_up + 1:
                        # Soft full upper pretarsal lid
                        y_t = y_sph - 0.0013
                    else:
                        # Subtle supratarsal upper eyelid crease fold!
                        y_t = y_sph + 0.0012
                    w_blend = wrap_x * (0.95 if iv <= iv_eye_up + 1 else 0.72)
                    y = y * (1.0 - w_blend) + y_t * w_blend
                elif iv in (iv_eye_lo, iv_eye_lo - 1, iv_eye_lo - 2) and wrap_x > 0.0:
                    r_lid = EYE_R + 0.0019
                    y_sph = EYE_Y_LOCAL - math.sqrt(max(0.00002, r_lid * r_lid - min(r_xz * r_xz, r_lid * r_lid * 0.94)))
                    if iv == iv_eye_lo:
                        # Delicate sculpted lower eyelid rim
                        y_t = y_sph - 0.0008
                    elif iv == iv_eye_lo - 1:
                        y_t = y_sph - 0.0005
                    else:
                        # Subtle lower tear trough transition into cheek
                        y_t = y_sph + 0.0011
                    w_blend = wrap_x * (0.92 if iv >= iv_eye_lo - 1 else 0.58)
                    y = y * (1.0 - w_blend) + y_t * w_blend

        v.co = Vector((x, y, z)) + head_center

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    n_head_verts = len(bm.verts)
    bm.to_mesh(h_mesh)
    bm.free()
    add_box_uv(h_obj, 4.5)
    set_smooth(h_obj)
    h_obj.data.materials.append(skin_mat)

    # Richer Skin Crease AO on HeadMesh (eye sockets, upper lash line, nose, mouth interior, chin, jaw!)
    def paint_head_vc(obj):
        me = obj.data
        if "Col" in me.color_attributes:
            me.color_attributes.remove(me.color_attributes["Col"])
        ca = me.color_attributes.new(name="Col", type='BYTE_COLOR', domain='CORNER')
        v_cols = []
        for vi, vert in enumerate(me.vertices):
            co, normal = vert.co, vert.normal
            lx, ly, lz = co.x - head_center.x, co.y - head_center.y, co.z - head_center.z
            iv, _ = vert_grid_info.get(vi, (-1, -1))
            r, g, b = 1.0, 0.99, 0.98

            # Soft cap visor brow shadow across upper forehead
            if lz > 0.015 and ly < -0.02:
                sh = 0.11 * smoothstep(0.015, 0.052, lz)
                r -= sh; g -= sh * 1.04; b -= sh * 1.08

            # Eye socket orbital AO, supratarsal crease, inner canthus & crisp dark lash line!
            if ly < -0.045 and -0.020 < lz < 0.028:
                for sx in (-1, 1):
                    dx = lx - sx * EYE_X
                    dz = lz - EYE_Z_LOCAL
                    u_raw = dx / RX_AP
                    if abs(u_raw) < 1.55:
                        # Deep orbital bowl shadow under brow
                        orb_ao = math.exp(-(dx / 0.020) ** 2) * math.exp(-((dz - 0.004) / 0.013) ** 2)
                        r -= 0.09 * orb_ao; g -= 0.12 * orb_ao; b -= 0.14 * orb_ao
                        # Inner canthus tear-duct pocket shadow near nose bridge
                        in_can = math.exp(-((dx + sx * 0.013) / 0.0075) ** 2) * math.exp(-(dz / 0.008) ** 2)
                        r -= 0.11 * in_can; g -= 0.14 * in_can; b -= 0.15 * in_can
                        # Crisp upper eyelash rim & supratarsal crease!
                        inside_x = smoothstep(1.12, 0.72, abs(u_raw))
                        if iv == iv_eye_up and inside_x > 0.0:
                            r -= 0.44 * inside_x; g -= 0.48 * inside_x; b -= 0.50 * inside_x
                        elif iv == iv_eye_up + 2 and inside_x > 0.0:
                            r -= 0.13 * inside_x; g -= 0.16 * inside_x; b -= 0.17 * inside_x
                        elif iv == iv_eye_lo and inside_x > 0.0:
                            r -= 0.17 * inside_x; g -= 0.20 * inside_x; b -= 0.21 * inside_x
                        elif iv_eye_lo < iv < iv_eye_up and inside_x > 0.0:
                            # Dark warm orbital interior behind eyeball
                            r -= 0.42 * inside_x; g -= 0.46 * inside_x; b -= 0.48 * inside_x

            # Crisp warm AO under nose tip, nostrils & philtrum!
            if ly < -0.070 and -0.048 < lz < -0.024 and abs(lx) < 0.026:
                d_no = math.exp(-((lz + 0.036) / 0.0075) ** 2) * math.exp(-(lx / 0.017) ** 2)
                r -= 0.20 * d_no; g -= 0.23 * d_no; b -= 0.25 * d_no
                # Nostril wing side creases
                for nx in (-0.014, 0.014):
                    al_cr = math.exp(-((lx - nx) / 0.0045) ** 2) * math.exp(-((lz + 0.031) / 0.0065) ** 2)
                    r -= 0.12 * al_cr; g -= 0.15 * al_cr; b -= 0.16 * al_cr

            # Warm natural lip tone + deep shadowed mouth interior seam (looks great open OR closed!)
            smile_lift = (lx * lx) * 4.8
            zm = lz - smile_lift
            if ly < -0.060 and abs(lx) < 0.034:
                lip_g = math.exp(-(lx / 0.0235) ** 2) * math.exp(-((zm + 0.060) / 0.0085) ** 2)
                seam_g = math.exp(-(lx / 0.0265) ** 2) * math.exp(-((zm + 0.060) / 0.0028) ** 2)
                r -= 0.06 * lip_g + 0.28 * seam_g
                g -= 0.17 * lip_g + 0.34 * seam_g
                b -= 0.18 * lip_g + 0.35 * seam_g
                if iv == iv_mouth and abs(lx) < 0.029:
                    # Deep dark warm oral cavity shadow for CheerGrin & SuspenseOh!
                    cav = smoothstep(0.029, 0.014, abs(lx))
                    r = r * (1.0 - 0.68 * cav)
                    g = g * (1.0 - 0.80 * cav)
                    b = b * (1.0 - 0.82 * cav)

            # Mentolabial dip under lower lip
            if ly < -0.068 and -0.088 < lz < -0.068 and abs(lx) < 0.026:
                mc = math.exp(-(lx / 0.020) ** 2) * math.exp(-((lz + 0.077) / 0.0065) ** 2)
                r -= 0.10 * mc; g -= 0.13 * mc; b -= 0.14 * mc

            # Sun-kissed cheekbones & nose bridge warmth
            if ly < -0.055:
                for cx_c in (-0.044, 0.044):
                    chk = math.exp(-((lx - cx_c) / 0.024) ** 2) * math.exp(-((lz + 0.015) / 0.020) ** 2)
                    g -= 0.045 * chk
                    b -= 0.056 * chk

            # Deep under-jaw / submental crease shadow
            if lz < -0.078 and normal.z < -0.18:
                ush = 0.19 * (-normal.z)
                r -= ush; g -= ush * 1.08; b -= ush * 1.12

            v_cols.append((clamp(r, 0.18, 1.0), clamp(g, 0.10, 1.0), clamp(b, 0.10, 1.0), 1.0))

        for poly in me.polygons:
            for li in poly.loop_indices:
                ca.data[li].color = v_cols[me.loops[li].vertex_index]

    paint_head_vc(h_obj)

    # Detailed sculpted ears with deeper concha AO joined cleanly into HeadMesh BEFORE adding shape keys!
    ear_parts = []
    for sx in (-1, 1):
        e_mesh = bpy.data.meshes.new(f"Ear_{sx}")
        e_obj = bpy.data.objects.new(f"Ear_{sx}", e_mesh)
        bpy.context.collection.objects.link(e_obj)
        bm = bmesh.new()
        bmesh.ops.create_uvsphere(bm, u_segments=16, v_segments=12, radius=0.024)
        for v in bm.verts:
            ex, ey, ez = v.co.x, v.co.y, v.co.z
            ex *= 0.34
            ey *= 0.68
            ez *= 1.18
            if sx * ex > 0.001 and ey < 0.005 and abs(ez) < 0.016:
                dip = math.exp(-(ez / 0.011) ** 2) * math.exp(-((ey + 0.003) / 0.008) ** 2)
                ex -= sx * dip * 0.0074
            v.co = Vector((ex, ey, ez))
        mat_e = (Matrix.Translation(Vector((sx * 0.083, 0.006, 1.610)))
                 @ Euler((0.12, 0.0, sx * 0.24), 'XYZ').to_matrix().to_4x4())
        bmesh.ops.transform(bm, matrix=mat_e, verts=bm.verts)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(e_mesh)
        bm.free()
        add_box_uv(e_obj, 8.0)
        set_smooth(e_obj)
        e_obj.data.materials.append(skin_mat)

        def ear_vc(co, n, _sx=sx):
            # Deep ear concha bowl & behind-ear attachment crease AO!
            lx_e = _sx * co.x - 0.083
            ly_e = co.y - 0.006
            lz_e = co.z - 1.610
            concha = math.exp(-(lz_e / 0.012) ** 2) * math.exp(-((ly_e + 0.003) / 0.008) ** 2) * smoothstep(0.006, -0.002, lx_e)
            attach = smoothstep(0.004, -0.004, lx_e)
            ao = 0.96 - 0.22 * concha - 0.14 * attach
            return (clamp(ao, 0.64, 1.0), clamp(ao - 0.03, 0.60, 1.0), clamp(ao - 0.05, 0.58, 1.0), 1.0)

        paint_vertex_colors(e_obj, ear_vc)
        ear_parts.append(e_obj)

    join_objects(h_obj, ear_parts)

    # --- 4 GLTF FACIAL SHAPE KEYS ON `HeadMesh` (Basis, Blink, CheerGrin, FocusSquint, SuspenseOh) ---
    # Exact base vertex count (no Subsurf modifier), ears remain at indices >= n_head_verts untouched!
    sk_basis = h_obj.shape_key_add(name="Basis", from_mix=False)
    sk_blink = h_obj.shape_key_add(name="Blink", from_mix=False)
    sk_cheer = h_obj.shape_key_add(name="CheerGrin", from_mix=False)
    sk_focus = h_obj.shape_key_add(name="FocusSquint", from_mix=False)
    sk_oh = h_obj.shape_key_add(name="SuspenseOh", from_mix=False)
    for sk in (sk_blink, sk_cheer, sk_focus, sk_oh):
        sk.value = 0.0

    for vi in range(n_head_verts):
        base_co = sk_basis.data[vi].co.copy()
        lx, ly, lz = base_co.x - head_center.x, base_co.y - head_center.y, base_co.z - head_center.z
        iv, _ = vert_grid_info.get(vi, (-1, -1))

        # Only deform front hemisphere vertices
        if ly >= -0.018:
            continue

        # ------------------------------------------------------------------
        # 1. `Blink`: Upper eyelid sweeps cleanly ~100% closed over eyeballs
        #    on spherical clearance radius R = EYE_R + 0.0033 (ZERO poke-through!)
        # ------------------------------------------------------------------
        bx, by, bz = lx, ly, lz
        for sx in (-1, 1):
            dx = lx - sx * EYE_X
            u_raw = dx / RX_AP
            if abs(u_raw) > 1.32:
                continue
            m_x = smoothstep(1.28, 0.78, abs(u_raw))
            if m_x <= 0.0:
                continue
            z_up, z_lo = almond_curves(u_raw, sx)
            z_meet = EYE_Z_LOCAL + z_lo + 0.0002
            r_blink = EYE_R + 0.0034

            if iv == iv_eye_up:
                bz = lz * (1.0 - m_x) + z_meet * m_x
                r_xz = math.hypot(dx, bz - EYE_Z_LOCAL)
                y_cl = EYE_Y_LOCAL - math.sqrt(max(0.00002, r_blink * r_blink - min(r_xz * r_xz, r_blink * r_blink * 0.94)))
                by = min(by, ly * (1.0 - m_x) + y_cl * m_x)
            elif iv == iv_eye_up - 1:
                # Inner underside lip of upper lid follows down safely inside sclera
                bz = lz * (1.0 - m_x) + (z_meet + 0.0001) * m_x
                by = ly * (1.0 - m_x) + (EYE_Y_LOCAL - 0.0080) * m_x
            elif iv == iv_eye_up + 1:
                zt = z_meet + 0.0034
                bz = lz * (1.0 - m_x * 0.94) + zt * (m_x * 0.94)
                r_xz = math.hypot(dx, bz - EYE_Z_LOCAL)
                y_cl = EYE_Y_LOCAL - math.sqrt(max(0.00002, (r_blink - 0.0002) ** 2 - min(r_xz * r_xz, (r_blink - 0.0002) ** 2 * 0.94)))
                by = min(by, ly * (1.0 - m_x) + y_cl * m_x)
            elif iv == iv_eye_up + 2:
                zt = z_meet + 0.0072
                bz = lz * (1.0 - m_x * 0.76) + zt * (m_x * 0.76)
                r_xz = math.hypot(dx, bz - EYE_Z_LOCAL)
                y_cl = EYE_Y_LOCAL - math.sqrt(max(0.00002, (r_blink - 0.0004) ** 2 - min(r_xz * r_xz, (r_blink - 0.0004) ** 2 * 0.94)))
                by = min(by, ly * (1.0 - m_x * 0.85) + y_cl * (m_x * 0.85))
            elif iv == iv_eye_up + 3:
                zt = z_meet + 0.0114
                bz = lz * (1.0 - m_x * 0.40) + zt * (m_x * 0.40)
            elif iv == iv_eye_lo:
                bz = lz + 0.0010 * m_x
                r_xz = math.hypot(dx, bz - EYE_Z_LOCAL)
                y_cl = EYE_Y_LOCAL - math.sqrt(max(0.00002, (EYE_R + 0.0029) ** 2 - min(r_xz * r_xz, (EYE_R + 0.0029) ** 2 * 0.94)))
                by = min(by, ly * (1.0 - m_x * 0.75) + y_cl * (m_x * 0.75))
        sk_blink.data[vi].co = Vector((bx, by, bz)) + head_center

        # ------------------------------------------------------------------
        # 2. `CheerGrin`: Wide joyful grin + lifted cheeks + smiling lower lids
        #    + parted lips revealing subtle warm ivory UpperTeeth!
        # ------------------------------------------------------------------
        cx, cy, cz = lx, ly, lz
        # Mouth corners pull wide, up & wrap around cheek curve
        m_env = math.exp(-(lx / 0.040) ** 2) * math.exp(-((lz + 0.059) / 0.022) ** 2)
        corner_g = math.exp(-((abs(lx) - 0.027) / 0.014) ** 2) * math.exp(-((lz + 0.058) / 0.016) ** 2)
        if m_env > 1e-4 or corner_g > 1e-4:
            cx += math.copysign(0.0052 * corner_g + 0.0020 * m_env * clamp(abs(lx) / 0.024, 0.0, 1.0), lx if abs(lx) > 1e-5 else 1.0)
            cz += 0.0078 * corner_g
            cy += 0.0044 * corner_g  # wrap smile corners naturally around face curve
            # Part lips cleanly into a beaming celebration grin!
            lip_x = math.exp(-(lx / 0.024) ** 2)
            if iv >= iv_mouth + 1:
                u_lift = lip_x * math.exp(-((lz + 0.055) / 0.009) ** 2)
                cz += 0.0046 * u_lift
                cy -= 0.0016 * u_lift
            elif iv == iv_mouth:
                # Push inner mouth seam cleanly behind UpperTeeth!
                cy += 0.0140 * smoothstep(0.032, 0.010, abs(lx))
                cz += 0.0012 * corner_g
            else:
                l_drop = lip_x * math.exp(-((lz + 0.065) / 0.012) ** 2)
                cz -= 0.0068 * l_drop
                cy += 0.0018 * l_drop
            # Subtle jaw follow-through below lower lip
            if lz < -0.070:
                jaw_g = math.exp(-(lx / 0.034) ** 2) * smoothstep(-0.070, -0.098, lz)
                cz -= 0.0024 * jaw_g

        # Lifted zygomatic cheeks (classic authentic happy grin!)
        for sx in (-1, 1):
            chk = math.exp(-((lx - sx * 0.044) / 0.022) ** 2) * math.exp(-((lz + 0.018) / 0.019) ** 2)
            cz += 0.0046 * chk
            cy -= 0.0034 * chk
            cx += sx * 0.0018 * chk
            # Gentle Duchenne smile lift on lower eyelid!
            dx = lx - sx * EYE_X
            u_raw = dx / RX_AP
            if abs(u_raw) < 1.15 and iv in (iv_eye_lo, iv_eye_lo - 1):
                sm_w = smoothstep(1.15, 0.35, abs(u_raw)) * (1.0 if iv == iv_eye_lo else 0.72)
                cz += 0.0017 * sm_w
                r_xz = math.hypot(dx, cz - EYE_Z_LOCAL)
                y_safe = EYE_Y_LOCAL - math.sqrt(max(0.00002, (EYE_R + 0.0024) ** 2 - min(r_xz * r_xz, (EYE_R + 0.0024) ** 2 * 0.94)))
                cy = min(cy, y_safe)
        sk_cheer.data[vi].co = Vector((cx, cy, cz)) + head_center

        # ------------------------------------------------------------------
        # 3. `FocusSquint`: Narrowed upper & lower eyelids + lowered inner brow
        #    for determined board-aiming focus (zero eyebrow or cornea clipping!)
        # ------------------------------------------------------------------
        fx, fy, fz = lx, ly, lz
        for sx in (-1, 1):
            dx = lx - sx * EYE_X
            u_raw = dx / RX_AP
            if abs(u_raw) < 1.25:
                m_x = smoothstep(1.20, 0.35, abs(u_raw))
                r_sq = EYE_R + 0.0027
                if iv == iv_eye_up:
                    fz -= 0.0023 * m_x
                    r_xz = math.hypot(dx, fz - EYE_Z_LOCAL)
                    fy = min(fy, EYE_Y_LOCAL - math.sqrt(max(0.00002, r_sq * r_sq - min(r_xz * r_xz, r_sq * r_sq * 0.94))))
                elif iv == iv_eye_up - 1:
                    fz -= 0.0021 * m_x
                elif iv == iv_eye_up + 1:
                    fz -= 0.0019 * m_x
                elif iv == iv_eye_up + 2:
                    fz -= 0.0013 * m_x
                elif iv == iv_eye_lo:
                    fz += 0.0022 * m_x
                    r_xz = math.hypot(dx, fz - EYE_Z_LOCAL)
                    fy = min(fy, EYE_Y_LOCAL - math.sqrt(max(0.00002, (EYE_R + 0.0025) ** 2 - min(r_xz * r_xz, (EYE_R + 0.0025) ** 2 * 0.94))))
                elif iv == iv_eye_lo - 1:
                    fz += 0.0016 * m_x
                elif iv == iv_eye_lo + 1:
                    fz += 0.0018 * m_x
        # Subtle furrowed inner brow / glabella (stays cleanly behind HairAndBrows eyebrows!)
        glab = math.exp(-(lx / 0.032) ** 2) * math.exp(-((lz - 0.022) / 0.011) ** 2)
        if glab > 1e-4:
            fz -= 0.0024 * glab
            fx -= math.copysign(0.0014 * glab * clamp(abs(lx) / 0.018, 0.0, 1.0), lx if abs(lx) > 1e-5 else 1.0)
        # Slightly leveled, determined pressed lips
        det_m = math.exp(-(lx / 0.030) ** 2) * math.exp(-((lz + 0.060) / 0.011) ** 2)
        if det_m > 1e-4:
            fz -= 0.0016 * det_m * clamp(abs(lx) / 0.022, 0.0, 1.0)
            fy += 0.0012 * det_m
        sk_focus.data[vi].co = Vector((fx, fy, fz)) + head_center

        # ------------------------------------------------------------------
        # 4. `SuspenseOh`: Alert raised inner brows + expressive open "O" mouth
        #    for Do-Re-Mi Watch rim rattles!
        # ------------------------------------------------------------------
        ox, oy, oz = lx, ly, lz
        # Alert slight upper lid widen + raised inner brows
        for sx in (-1, 1):
            dx = lx - sx * EYE_X
            u_raw = dx / RX_AP
            if abs(u_raw) < 1.18 and iv in (iv_eye_up, iv_eye_up + 1, iv_eye_up + 2):
                m_x = smoothstep(1.15, 0.35, abs(u_raw))
                w_row = 1.0 if iv == iv_eye_up else (0.75 if iv == iv_eye_up + 1 else 0.45)
                oz += 0.0015 * m_x * w_row
                r_xz = math.hypot(dx, oz - EYE_Z_LOCAL)
                oy = min(oy, EYE_Y_LOCAL - math.sqrt(max(0.00002, (EYE_R + 0.0023) ** 2 - min(r_xz * r_xz, (EYE_R + 0.0023) ** 2 * 0.94))))
        in_brow = math.exp(-(lx / 0.034) ** 2) * math.exp(-((lz - 0.025) / 0.012) ** 2)
        oz += 0.0032 * in_brow

        # Expressive pursed open "O" mouth + subtle jaw drop!
        o_env = math.exp(-(lx / 0.036) ** 2) * math.exp(-((lz + 0.062) / 0.025) ** 2)
        if o_env > 1e-4:
            # Purse mouth corners tightly inward horizontally into clean round "O" oval!
            ox *= (1.0 - 0.38 * o_env)
            lip_ring = math.exp(-(lx / 0.019) ** 2)
            if iv >= iv_mouth + 1:
                u_o = lip_ring * math.exp(-((lz + 0.055) / 0.0085) ** 2)
                oz += 0.0028 * u_o
                oy -= 0.0056 * u_o
            elif iv == iv_mouth:
                # Deep recessed dark "O" interior cavity!
                cav_o = smoothstep(0.028, 0.006, abs(lx))
                oy += 0.0135 * cav_o
                oz -= 0.0030 * cav_o
            else:
                l_o = lip_ring * math.exp(-((lz + 0.066) / 0.014) ** 2)
                oz -= 0.0108 * l_o
                oy -= 0.0044 * l_o * smoothstep(-0.076, -0.062, lz)
        # Matching subtle chin / lower mandible drop for natural open "O" jaw!
        if lz < -0.072:
            j_o = math.exp(-(lx / 0.038) ** 2) * smoothstep(-0.072, -0.102, lz)
            oz -= 0.0056 * j_o
            oy += 0.0020 * j_o
        sk_oh.data[vi].co = Vector((ox, oy, oz)) + head_center

    assign_weights(h_obj, arm_obj, lambda co: {"HeadPivot": 1.0})

    # --- SUBTLE IVORY UPPER TEETH ARCH (Hidden cleanly behind Basis mouth seam, gleams in CheerGrin!) ---
    t_mesh = bpy.data.meshes.new("UpperTeeth")
    t_obj = bpy.data.objects.new("UpperTeeth", t_mesh)
    bpy.context.collection.objects.link(t_obj)
    bm_t = bmesh.new()
    n_tw = 12
    tw_front_top, tw_front_bot, tw_back_top, tw_back_bot = [], [], [], []
    for k in range(n_tw):
        u = (k / (n_tw - 1)) * 2.0 - 1.0
        tx = u * 0.0195
        # Tucked cleanly behind Basis seam (-0.085), reveals naturally in CheerGrin, discreet in SuspenseOh!
        ty_f = -0.0802 + (tx * tx) * 9.5
        tz_t = -0.0510 + (tx * tx) * 4.0
        tz_b = -0.0578 + (tx * tx) * 4.8
        tw_front_top.append(bm_t.verts.new(Vector((tx, ty_f, tz_t)) + head_center))
        tw_front_bot.append(bm_t.verts.new(Vector((tx, ty_f + 0.0006, tz_b)) + head_center))
        tw_back_top.append(bm_t.verts.new(Vector((tx, ty_f + 0.0045, tz_t)) + head_center))
        tw_back_bot.append(bm_t.verts.new(Vector((tx, ty_f + 0.0045, tz_b)) + head_center))
    for k in range(n_tw - 1):
        bm_t.faces.new((tw_front_bot[k], tw_front_bot[k + 1], tw_front_top[k + 1], tw_front_top[k]))
        bm_t.faces.new((tw_back_top[k], tw_back_top[k + 1], tw_back_bot[k + 1], tw_back_bot[k]))
        bm_t.faces.new((tw_front_top[k], tw_front_top[k + 1], tw_back_top[k + 1], tw_back_top[k]))
        bm_t.faces.new((tw_back_bot[k], tw_back_bot[k + 1], tw_front_bot[k + 1], tw_front_bot[k]))
    bm_t.faces.new((tw_back_bot[0], tw_front_bot[0], tw_front_top[0], tw_back_top[0]))
    bm_t.faces.new((tw_front_bot[-1], tw_back_bot[-1], tw_back_top[-1], tw_front_top[-1]))
    bmesh.ops.recalc_face_normals(bm_t, faces=bm_t.faces)
    bm_t.to_mesh(t_mesh)
    bm_t.free()
    set_smooth(t_obj)
    t_obj.data.materials.append(teeth_mat)
    assign_weights(t_obj, arm_obj, lambda co: {"HeadPivot": 1.0})

    # ==========================================================================
    # SCULPTED WET CLEARCOAT EYEBALLS (`EyesMesh`) WEIGHTED TO LeftEyePivot /
    # RightEyePivot (Sclera + Radial Textured Iris + Deep Pupil + Cornea Bulge!)
    # ==========================================================================
    eye_objs = []
    # Concentric polar angles from optical forward axis (-Y):
    #   0..13.5 deg: deep black pupil
    #   13.5..30.5 deg: rich radial iris + dark limbal ring
    #   30.5..135 deg: glossy off-white sclera
    eye_lat_deg = [6.0, 12.2, 13.6, 17.5, 22.5, 27.2, 30.6, 35.0, 46.0, 62.0, 82.0, 106.0, 132.0]
    n_eseg = 28

    for sx, bname in ((1, "LeftEyePivot"), (-1, "RightEyePivot")):
        ec = Vector(JOINTS[bname])
        e_mesh = bpy.data.meshes.new(f"Eye_{bname}")
        e_obj = bpy.data.objects.new(f"Eye_{bname}", e_mesh)
        bpy.context.collection.objects.link(e_obj)
        e_obj.data.materials.append(eye_sclera_mat)  # slot 0
        e_obj.data.materials.append(eye_iris_mat)    # slot 1
        e_obj.data.materials.append(eye_pupil_mat)   # slot 2

        bm_e = bmesh.new()

        def eye_pt(th_deg, az_rad):
            th = math.radians(th_deg)
            # Subtle glossy wet cornea dome bulge over front 0..31 deg catches crisp catchlights!
            cornea = 0.00105 * (math.cos((th_deg / 31.0) * math.pi * 0.5) ** 1.6) if th_deg < 31.0 else 0.0
            rad = EYE_R + cornea
            s_t, c_t = math.sin(th), math.cos(th)
            return ec + Vector((math.cos(az_rad) * s_t * rad, -c_t * rad, math.sin(az_rad) * s_t * rad))

        v_front = bm_e.verts.new(eye_pt(0.0, 0.0))
        e_rings = []
        for th_d in eye_lat_deg:
            e_rings.append([bm_e.verts.new(eye_pt(th_d, (k / n_eseg) * math.tau)) for k in range(n_eseg)])
        v_back = bm_e.verts.new(ec + Vector((0.0, EYE_R * 0.85, 0.0)))

        # Front pupil cap
        for k in range(n_eseg):
            kn = (k + 1) % n_eseg
            bm_e.faces.new((v_front, e_rings[0][k], e_rings[0][kn])).material_index = 2

        for ri in range(len(e_rings) - 1):
            th_mid = 0.5 * (eye_lat_deg[ri] + eye_lat_deg[ri + 1])
            if th_mid < 13.5:
                ms = 2  # EyePupilMat
            elif th_mid < 30.5:
                ms = 1  # EyeIrisMat
            else:
                ms = 0  # EyeScleraMat
            for k in range(n_eseg):
                kn = (k + 1) % n_eseg
                bm_e.faces.new((e_rings[ri][k], e_rings[ri + 1][k], e_rings[ri + 1][kn], e_rings[ri][kn])).material_index = ms

        for k in range(n_eseg):
            kn = (k + 1) % n_eseg
            bm_e.faces.new((e_rings[-1][k], v_back, e_rings[-1][kn])).material_index = 0

        bmesh.ops.recalc_face_normals(bm_e, faces=bm_e.faces)
        bm_e.to_mesh(e_mesh)
        bm_e.free()
        add_box_uv(e_obj, 12.0)
        set_smooth(e_obj)

        # Paint lifelike iris radial stroma fibers + dark limbal ring + soft shaded sclera edges!
        def eye_vc(co, n, _ec=ec):
            d = co - _ec
            r_len = max(1e-6, d.length)
            th_deg = math.degrees(math.acos(clamp(-d.y / r_len, -1.0, 1.0)))
            az = math.atan2(d.z, d.x)
            if th_deg < 13.4:
                return (1.0, 1.0, 1.0, 1.0)
            elif th_deg < 30.8:
                # Radial iris texture: warm golden inner collarette + fibrous streaks + dark limbal ring!
                fibers = (math.sin(az * 17.0) * 0.5 + math.cos(az * 29.0 + 0.7) * 0.35 + math.sin(az * 7.0) * 0.15)
                collarette = math.exp(-((th_deg - 16.8) / 3.4) ** 2)
                limbal = smoothstep(25.2, 30.2, th_deg)
                top_sh = smoothstep(0.002, 0.008, d.z) * 0.18
                base_v = 0.86 + fibers * 0.12 + collarette * 0.14 - limbal * 0.44 - top_sh
                return (
                    clamp(base_v + collarette * 0.08, 0.30, 1.0),
                    clamp(base_v + collarette * 0.03, 0.30, 1.0),
                    clamp(base_v - collarette * 0.04, 0.28, 1.0),
                    1.0,
                )
            else:
                # Crisp off-white front sclera softening subtly under upper eyelid & toward back corners
                lid_sh = smoothstep(0.002, 0.009, d.z) * 0.12
                rear_sh = smoothstep(38.0, 72.0, th_deg) * 0.14
                r_s = 0.99 - lid_sh - rear_sh * 0.75
                g_s = 0.98 - lid_sh * 1.05 - rear_sh * 1.05
                b_s = 0.97 - lid_sh * 1.08 - rear_sh * 1.12
                return (clamp(r_s, 0.72, 1.0), clamp(g_s, 0.68, 1.0), clamp(b_s, 0.66, 1.0), 1.0)

        paint_vertex_colors(e_obj, eye_vc)
        eye_objs.append(e_obj)

    eyes_mesh = join_objects(eye_objs[0], eye_objs[1:])
    eyes_mesh.name = "EyesMesh"
    eyes_mesh.data.name = "EyesMesh"
    assign_weights(eyes_mesh, arm_obj, lambda co: {"LeftEyePivot": 1.0} if co.x >= 0.0 else {"RightEyePivot": 1.0})

    # ==========================================================================
    # LAYERED SCULPTED HAIR CLUMPS (14 OVERLAPPING STRANDS TUCKED UP UNDER CAP)
    # + EXPRESSIVE EYEBROWS (`HairAndBrows`, weighted 100% to HeadPivot!)
    # ==========================================================================
    hair_rings = [
        oval_ring(0.0, 0.026, 1.548, 0.058, 0.052, segs=24),
        oval_ring(0.0, 0.022, 1.576, 0.075, 0.074, segs=24),
        oval_ring(0.0, 0.012, 1.612, 0.085, 0.090, segs=24),
        oval_ring(0.0, 0.002, 1.644, 0.088, 0.097, segs=24),
        oval_ring(0.0, -0.002, 1.662, 0.083, 0.093, segs=24),
    ]
    for ri, ring in enumerate(hair_rings):
        new_r = []
        for si, (hx, hy, hz) in enumerate(ring):
            if hy > -0.015:
                ang = (si / 24) * math.tau
                tuft = (math.sin(ang * 9.0 + ri * 0.7) * 0.0020
                        + math.cos(ang * 15.0 - ri * 1.1) * 0.0012) * (0.4 + 0.6 * (ri in (1, 2)))
                hx += math.cos(ang) * tuft
                hy += math.sin(ang) * tuft
            new_r.append((hx, hy, hz))
        hair_rings[ri] = new_r
    hair_obj = create_loft("HairAndBrows", hair_rings, cap_start=True, cap_end=True,
                           subsurf=1, mat=hair_mat, uv_scale=6.0)
    for v in hair_obj.data.vertices:
        if v.co.y < -0.025 and v.co.z < 1.642:
            v.co.y = max(v.co.y, -0.025 + abs(v.co.x) * 0.35)

    def make_hair_clump(cname, ctrl_pts, widths, thicks):
        """Builds a sculpted layered ribbon-lock hair clump tucked smoothly up under the cap rim."""
        c_rings = []
        n_c = len(ctrl_pts)
        for ci, cp in enumerate(ctrl_pts):
            p = Vector(cp)
            if ci == 0:
                tang = (Vector(ctrl_pts[1]) - p).normalized()
            elif ci == n_c - 1:
                tang = (p - Vector(ctrl_pts[ci - 1])).normalized()
            else:
                tang = (Vector(ctrl_pts[ci + 1]) - Vector(ctrl_pts[ci - 1])).normalized()
            out_r = Vector((p.x, p.y - 0.004, (p.z - 1.620) * 0.22))
            out_r = (out_r - tang * out_r.dot(tang))
            if out_r.length < 1e-5:
                out_r = Vector((0.0, 1.0, 0.0))
            out_r.normalize()
            side_v = tang.cross(out_r).normalized()
            hw = widths[ci]
            ht = thicks[ci]
            # Sleek flattened layered hair ribbon profile (crisp soft catchlight crest, zero sausage look!)
            prof = [
                ( 1.00, -0.15),
                ( 0.50,  0.76),
                ( 0.00,  1.05),
                (-0.50,  0.76),
                (-1.00, -0.15),
                ( 0.00, -0.55),
            ]
            c_rings.append([p + side_v * (su * hw) + out_r * (so * ht) for su, so in prof])
        return create_loft(cname, c_rings, cap_start=True, cap_end=True, subsurf=1,
                           mat=hair_mat, uv_scale=8.0)

    hair_extras = []

    # Clumps #1-#6: Temple sweeps, Over-ear arches & Post-ear locks (ALL roots tucked up INSIDE cap >= 1.656!)
    for sx in (-1, 1):
        # Tapered sideburn hugging cheek in front of ear
        sb_rings = [
            oval_ring(sx * 0.079, -0.014, 1.652, 0.0065, 0.013, segs=10),
            oval_ring(sx * 0.080, -0.016, 1.622, 0.0055, 0.0115, segs=10),
            oval_ring(sx * 0.078, -0.014, 1.594, 0.0032, 0.0075, segs=10),
        ]
        hair_extras.append(create_loft(f"Sideburn_{sx}", sb_rings, cap_start=True, cap_end=True,
                                       subsurf=1, mat=hair_mat, uv_scale=8.0))
        # Clump #1/#2: Snug temple lock emerging smoothly from inside cap & sweeping into sideburn!
        hair_extras.append(make_hair_clump(
            f"HairClump_Temple_{sx}",
            [
                (sx * 0.078, -0.036, 1.658),
                (sx * 0.081, -0.032, 1.640),
                (sx * 0.081, -0.025, 1.620),
                (sx * 0.080, -0.018, 1.602),
                (sx * 0.078, -0.014, 1.590),
            ],
            widths=[0.013, 0.012, 0.0095, 0.0062, 0.0022],
            thicks=[0.0035, 0.0044, 0.0040, 0.0030, 0.0014],
        ))
        # Clump #3/#4: Layered over-ear lock sweeping gracefully from under cap behind ear helix!
        hair_extras.append(make_hair_clump(
            f"HairClump_OverEar_{sx}",
            [
                (sx * 0.084, -0.004, 1.658),
                (sx * 0.087,  0.008, 1.640),
                (sx * 0.086,  0.024, 1.622),
                (sx * 0.081,  0.036, 1.602),
                (sx * 0.074,  0.043, 1.584),
            ],
            widths=[0.017, 0.017, 0.0145, 0.0095, 0.0028],
            thicks=[0.0042, 0.0054, 0.0052, 0.0038, 0.0016],
        ))
        # Clump #5/#6: Post-auricular flowing lock cascading smoothly into nape!
        hair_extras.append(make_hair_clump(
            f"HairClump_PostEar_{sx}",
            [
                (sx * 0.078,  0.034, 1.658),
                (sx * 0.082,  0.046, 1.632),
                (sx * 0.076,  0.058, 1.604),
                (sx * 0.067,  0.064, 1.576),
                (sx * 0.056,  0.062, 1.552),
            ],
            widths=[0.020, 0.020, 0.017, 0.011, 0.0030],
            thicks=[0.0044, 0.0056, 0.0054, 0.0040, 0.0018],
        ))

    # Clumps #7..#11: Lower overlapping nape tier (5 broad flowing locks tucked INSIDE cap at z=1.658!)
    lower_nape_specs = [
        (-0.74,  0.14, 1.546, 0.022),
        (-0.37,  0.09, 1.540, 0.024),
        ( 0.02,  0.11, 1.538, 0.025),
        ( 0.39, -0.09, 1.541, 0.024),
        ( 0.75, -0.15, 1.547, 0.022),
    ]
    for idx_n, (ang_n, sway_n, z_tip, w_base) in enumerate(lower_nape_specs):
        pts_n = []
        for zf, r_mul, sw_f, rad_off in [
            (1.658, 0.94, 0.00, -0.006),  # tucked cleanly UP INSIDE cap dome (ZERO rim poke!)
            (1.630, 1.00, 0.25,  0.002),
            (1.598, 0.96, 0.65,  0.003),
            (1.568, 0.85, 1.00,  0.002),
            (z_tip, 0.72, 1.30, -0.002),  # gently curves inward hugging the nape!
        ]:
            a_cur = ang_n + sway_n * sw_f
            rx_h = (0.087 * r_mul) + rad_off
            ry_h = (0.096 * r_mul) + rad_off
            pts_n.append((math.sin(a_cur) * rx_h, 0.006 + math.cos(a_cur) * ry_h, zf))
        hair_extras.append(make_hair_clump(
            f"HairClump_NapeLow_{idx_n}",
            pts_n,
            widths=[w_base, w_base * 0.96, w_base * 0.78, w_base * 0.48, 0.0028],
            thicks=[0.0044, 0.0058, 0.0055, 0.0040, 0.0018],
        ))

    # Clumps #12..#14: Upper layered overlapping crown-edge clumps (3 proud swept locks emerging under cap/strap!)
    upper_nape_specs = [
        (-0.54,  0.16, 1.568, 0.021),
        ( 0.04, -0.14, 1.562, 0.022),
        ( 0.55,  0.15, 1.570, 0.021),
    ]
    for idx_u, (ang_u, sway_u, z_tip, w_base) in enumerate(upper_nape_specs):
        pts_u = []
        for zf, r_mul, sw_f, rad_off in [
            (1.658, 0.93, 0.00, -0.006),  # tucked cleanly INSIDE cap rim & strap (ZERO poke!)
            (1.632, 1.01, 0.30,  0.004),
            (1.604, 0.99, 0.75,  0.006),
            (1.582, 0.91, 1.15,  0.004),
            (z_tip, 0.81, 1.45,  0.000),
        ]:
            a_cur = ang_u + sway_u * sw_f
            rx_h = (0.087 * r_mul) + rad_off
            ry_h = (0.096 * r_mul) + rad_off
            pts_u.append((math.sin(a_cur) * rx_h, 0.006 + math.cos(a_cur) * ry_h, zf))
        hair_extras.append(make_hair_clump(
            f"HairClump_NapeTop_{idx_u}",
            pts_u,
            widths=[w_base, w_base * 0.94, w_base * 0.74, w_base * 0.44, 0.0024],
            thicks=[0.0042, 0.0055, 0.0052, 0.0036, 0.0016],
        ))

    # Expressive sculpted eyebrows framing the eyes naturally (~13-16 mm above eye center, visible BELOW cap brim!)
    for sx in (-1, 1):
        b_rings = []
        for bi in range(7):
            u = bi / 6.0
            bx = sx * (0.0115 + u * 0.0425)
            # Tight flush hug along sculpted supraorbital brow ridge (clears Sunglasses by > 8 mm!)
            by = -0.1045 + (bx * bx) * 2.65
            # Natural athletic arch framing the eye sockets cleanly right below the cap brim!
            bz = 1.6368 + math.sin(u * math.pi) * 0.0042 + (0.0012 * u) - (0.0026 * (u ** 2.2))
            r_th = 0.0036 * (1.0 - 0.45 * (u ** 1.6))
            b_rings.append([(bx, by + math.cos((k / 8) * math.tau) * r_th * 0.65,
                             bz + math.sin((k / 8) * math.tau) * r_th) for k in range(8)])
        hair_extras.append(create_loft(f"Eyebrow_{sx}", b_rings, cap_start=True, cap_end=True,
                                       subsurf=1, mat=hair_mat, uv_scale=8.0))

    join_objects(hair_obj, hair_extras)

    # Rich per-vertex hair AO: darker at roots/under-cap & inner crevices, warm highlight on clump ridges!
    def hair_vc(co, n):
        # Eyebrow vertices sit cleanly at front (co.y < -0.075)
        if co.y < -0.075:
            b_v = clamp(0.84 + n.z * 0.08 + noise.noise(co * 48.0) * 0.05, 0.72, 0.96)
            return (b_v, b_v, b_v, 1.0)
        # Under-cap root shadow (darker near z >= 1.632 where hair emerges from cap brim!)
        cap_root_ao = 0.28 * smoothstep(1.618, 1.650, co.z)
        # Outward radial ridge highlight vs deep crevice between overlapping clumps
        out_dir = Vector((co.x, co.y - 0.004, 0.0))
        out_dot = out_dir.normalized().dot(Vector((n.x, n.y, 0.0))) if out_dir.length > 1e-4 else 0.5
        ridge_hi = 0.16 * clamp(out_dot, 0.0, 1.0) + 0.07 * clamp(n.z, -0.3, 1.0)
        strand_n = noise.noise(Vector((co.x * 42.0, co.y * 42.0, co.z * 14.0))) * 0.085
        v = 0.85 - cap_root_ao + ridge_hi + strand_n
        return (clamp(v + 0.025, 0.54, 1.0), clamp(v + 0.005, 0.52, 1.0), clamp(v - 0.015, 0.50, 1.0), 1.0)

    paint_vertex_colors(hair_obj, hair_vc)

    # Matching subtle eyebrow morph targets on HairAndBrows (only moves eyebrows, zero hair shift!)
    hb_basis = hair_obj.shape_key_add(name="Basis", from_mix=False)
    hb_blink = hair_obj.shape_key_add(name="Blink", from_mix=False)
    hb_cheer = hair_obj.shape_key_add(name="CheerGrin", from_mix=False)
    hb_focus = hair_obj.shape_key_add(name="FocusSquint", from_mix=False)
    hb_oh = hair_obj.shape_key_add(name="SuspenseOh", from_mix=False)
    for sk in (hb_blink, hb_cheer, hb_focus, hb_oh):
        sk.value = 0.0
    for vi, vert in enumerate(hair_obj.data.vertices):
        co = hb_basis.data[vi].co
        if co.y < -0.075 and 1.628 < co.z < 1.652:
            in_w = smoothstep(0.056, 0.015, abs(co.x))
            hb_cheer.data[vi].co = co + Vector((0.0, 0.0, 0.0014 * (0.5 + 0.5 * in_w)))
            hb_focus.data[vi].co = co + Vector((-math.copysign(0.0012 * in_w, co.x), -0.0004, -0.0026 * (0.35 + 0.65 * in_w)))
            hb_oh.data[vi].co = co + Vector((0.0, 0.0, 0.0032 * (0.30 + 0.70 * in_w)))

    assign_weights(hair_obj, arm_obj, lambda co: {"HeadPivot": 1.0})

    # --- SLEEK SNUG 6-PANEL BASEBALL CAP (ZERO forehead/brow poke-through, sleek low crown!) ---
    cap_center = Vector(JOINTS["CapBill"])  # (0, -0.002, 1.648)
    cap_mesh = bpy.data.meshes.new("CapDome")
    cap_obj = bpy.data.objects.new("CapDome", cap_mesh)
    bpy.context.collection.objects.link(cap_obj)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=36, v_segments=18, radius=0.106)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if v.co.z < -0.010], context='VERTS')
    for v in bm.verts:
        x, y, z = v.co.x, v.co.y, v.co.z
        ang = math.atan2(y, x)
        panel_seam = abs(math.sin(ang * 3.0))
        seam_dip = (1.0 - panel_seam) ** 6 * 0.0022 * smoothstep(0.01, 0.065, z)
        x *= 0.905
        # Snug forward buckram hugging completely over the forehead (ZERO skin gap above visor!)
        y *= 1.085 if y < 0 else 1.045
        # Sleeker authentic baseball cap crown height (NOT a tall acorn dome!)
        z *= 0.90
        r_xy = math.hypot(x, y)
        if r_xy > 0.005:
            x -= (x / r_xy) * seam_dip
            y -= (y / r_xy) * seam_dip
        v.co = Vector((x, y, z)) + cap_center
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(cap_mesh)
    bm.free()
    apply_subsurf(cap_obj, levels=1)
    add_box_uv(cap_obj, 5.2)
    set_smooth(cap_obj)
    cap_obj.data.materials.append(cap_mat)

    btn_mesh = bpy.data.meshes.new("CapButton")
    btn_obj = bpy.data.objects.new("CapButton", btn_mesh)
    bpy.context.collection.objects.link(btn_obj)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=14, v_segments=8, radius=0.0085)
    for v in bm.verts:
        v.co.z *= 0.42
        v.co += cap_center + Vector((0.0, 0.0, 0.097))
    bm.to_mesh(btn_mesh)
    bm.free()
    set_smooth(btn_obj)
    btn_obj.data.materials.append(cap_mat)

    join_objects(cap_obj, [btn_obj])
    paint_vertex_colors(cap_obj, lambda co, n: (
        clamp(0.92 + n.z * 0.08, 0.80, 1.0),
        clamp(0.92 + n.z * 0.08, 0.80, 1.0),
        clamp(0.92 + n.z * 0.08, 0.80, 1.0),
        1.0,
    ))
    assign_weights(cap_obj, arm_obj, lambda co: {"HeadPivot": 1.0})

    # --- FLIPPABLE CURVED VISOR + MATCHING REAR SNAPBACK STRAP (Weighted 100% to `CapBill`!) ---
    bill_mesh = bpy.data.meshes.new("CapBillMesh")
    bill_obj = bpy.data.objects.new("CapBillMesh", bill_mesh)
    bpy.context.collection.objects.link(bill_obj)
    bill_obj.data.materials.append(cap_mat)        # slot 0: visor top
    bill_obj.data.materials.append(underbrim_mat)  # slot 1: dark underbrim & strap

    bm = bmesh.new()
    n_arc, n_rad = 24, 6
    thick = 0.0065
    top_g, bot_g = [], []
    for ir in range(n_rad):
        fr = ir / (n_rad - 1)
        t_row, b_row = [], []
        for ia in range(n_arc):
            u = (ia / (n_arc - 1)) * 2.0 - 1.0
            ang = u * (math.pi * 0.32)  # crisp temple clearance above sunglasses arms!
            rx = 0.095 + fr * 0.004 * (1.0 - 0.5 * u * u)
            ry_in = 0.092   # starts cleanly INSIDE the cap front rim (ZERO gap!)
            ry_out = 0.190
            x = math.sin(ang) * rx
            y_b = -math.cos(ang) * (ry_in + fr * (ry_out - ry_in))
            # Sits right along the cap front edge, gently arching forward cleanly ABOVE shades!
            z_arch = 0.006 - fr * 0.009 - (x * x) * 1.45 * (0.20 + 0.80 * fr)
            ht = thick * 0.5 * (1.0 - 0.22 * fr)
            t_row.append(bm.verts.new(Vector((x, y_b, z_arch + ht)) + cap_center))
            b_row.append(bm.verts.new(Vector((x, y_b, z_arch - ht)) + cap_center))
        top_g.append(t_row)
        bot_g.append(b_row)
    for ir in range(n_rad - 1):
        for ia in range(n_arc - 1):
            bm.faces.new((top_g[ir][ia], top_g[ir][ia + 1], top_g[ir + 1][ia + 1], top_g[ir + 1][ia])).material_index = 0
            bm.faces.new((bot_g[ir][ia], bot_g[ir + 1][ia], bot_g[ir + 1][ia + 1], bot_g[ir][ia + 1])).material_index = 1
    for ia in range(n_arc - 1):
        bm.faces.new((top_g[-1][ia], top_g[-1][ia + 1], bot_g[-1][ia + 1], bot_g[-1][ia])).material_index = 0
        bm.faces.new((bot_g[0][ia], bot_g[0][ia + 1], top_g[0][ia + 1], top_g[0][ia])).material_index = 1
    for ir in range(n_rad - 1):
        bm.faces.new((bot_g[ir][0], top_g[ir][0], top_g[ir + 1][0], bot_g[ir + 1][0])).material_index = 0
        bm.faces.new((top_g[ir][-1], bot_g[ir][-1], bot_g[ir + 1][-1], top_g[ir + 1][-1])).material_index = 0
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(bill_mesh)
    bm.free()
    apply_subsurf(bill_obj, levels=1)
    add_box_uv(bill_obj, 5.2)
    set_smooth(bill_obj)

    strap_rings = []
    for si in range(9):
        u = (si / 8.0) * 2.0 - 1.0
        ang = u * 0.50
        sx_p = math.sin(ang) * 0.096
        sy_p = math.cos(ang) * 0.111
        sz_p = -0.002
        p_c = Vector((sx_p, sy_p, sz_p)) + cap_center
        out_n = Vector((math.sin(ang), math.cos(ang), 0.0)).normalized()
        strap_rings.append([
            p_c + out_n * (math.cos((k / 8) * math.tau) * 0.0038) + Vector((0, 0, math.sin((k / 8) * math.tau) * 0.0085))
            for k in range(8)
        ])
    strap_obj = create_loft("CapStrap", strap_rings, cap_start=True, cap_end=True,
                            subsurf=0, mat=underbrim_mat, uv_scale=8.0)

    join_objects(bill_obj, [strap_obj])
    paint_vertex_colors(bill_obj, lambda co, n: (0.94, 0.94, 0.94, 1.0))
    assign_weights(bill_obj, arm_obj, lambda co: {"CapBill": 1.0})

    # --- SLEEK CLASSIC WAYFARER SUNGLASSES (Joined into ONE clean mesh, ZERO visor clip!) ---
    shades_z = 1.622
    shades_y0 = -0.115
    shades_parts = []

    for sx in (-1, 1):
        outline_2d = []
        n_l = 24
        for i in range(n_l):
            a = (i / n_l) * math.tau
            ca, sa = math.cos(a), math.sin(a)
            su = math.copysign(abs(ca) ** 0.64, ca)
            sv = math.copysign(abs(sa) ** 0.66, sa)
            u = su * 0.0285
            if sv < 0:
                u *= 0.87 + 0.08 * su
            v = sv * 0.0175 + (0.0026 * su if sv > 0 else 0.0)
            outline_2d.append((u, v))

        def proj(ul, vl, y_off):
            x = sx * (0.039 + ul)
            wrap_y = (x * x) * 2.10
            return (x, shades_y0 + wrap_y + y_off, shades_z + vl)

        l_mesh = bpy.data.meshes.new(f"Lens_{sx}")
        l_obj = bpy.data.objects.new(f"Lens_{sx}", l_mesh)
        bpy.context.collection.objects.link(l_obj)
        bm = bmesh.new()
        fv = [bm.verts.new(proj(u, v, -0.0018)) for u, v in outline_2d]
        bv = [bm.verts.new(proj(u, v,  0.0018)) for u, v in outline_2d]
        cf = bm.verts.new(proj(0, 0, -0.0030))
        cb = bm.verts.new(proj(0, 0,  0.0015))
        for i in range(n_l):
            ni = (i + 1) % n_l
            bm.faces.new((fv[i], fv[ni], cf))
            bm.faces.new((bv[ni], bv[i], cb))
            bm.faces.new((fv[i], bv[i], bv[ni], fv[ni]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(l_mesh)
        bm.free()
        set_smooth(l_obj)
        l_obj.data.materials.append(shades_lens_mat)
        shades_parts.append(l_obj)

        r_mesh = bpy.data.meshes.new(f"Rim_{sx}")
        r_obj = bpy.data.objects.new(f"Rim_{sx}", r_mesh)
        bpy.context.collection.objects.link(r_obj)
        bm = bmesh.new()
        n_t = 8
        rim_rings = []
        for u, v in outline_2d:
            rad = 0.0036 * (1.35 if v > 0.008 else 0.92)
            cx_r, cy_r, cz_r = proj(u, v, 0.0)
            mag = max(1e-5, math.hypot(u, v))
            du, dv = (u / mag) * sx, v / mag
            rim_rings.append([
                bm.verts.new((cx_r + du * math.cos((k / n_t) * math.tau) * rad,
                              cy_r + math.sin((k / n_t) * math.tau) * rad * 1.18,
                              cz_r + dv * math.cos((k / n_t) * math.tau) * rad))
                for k in range(n_t)
            ])
        for i in range(n_l):
            ni = (i + 1) % n_l
            for k in range(n_t):
                nk = (k + 1) % n_t
                bm.faces.new((rim_rings[i][k], rim_rings[ni][k], rim_rings[ni][nk], rim_rings[i][nk]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(r_mesh)
        bm.free()
        set_smooth(r_obj)
        r_obj.data.materials.append(shades_frame_mat)
        shades_parts.append(r_obj)

        hx = sx * 0.068
        hy = shades_y0 + (hx * hx) * 2.10
        t_pts = [
            (hx, hy, shades_z + 0.010, 0.0034, 0.0050),
            (sx * 0.083, -0.080, shades_z + 0.010, 0.0029, 0.0044),
            (sx * 0.088, -0.036, shades_z + 0.008, 0.0026, 0.0038),
            (sx * 0.087,  0.004, shades_z + 0.004, 0.0024, 0.0034),
            (sx * 0.083,  0.024, shades_z - 0.010, 0.0022, 0.0028),
        ]
        t_rings = [
            [(tx + math.cos((k / 8) * math.tau) * rx, ty, tz + math.sin((k / 8) * math.tau) * rz)
             for k in range(8)]
            for tx, ty, tz, rx, rz in t_pts
        ]
        shades_parts.append(create_loft(f"Temple_{sx}", t_rings, cap_start=True, cap_end=True,
                                        subsurf=0, mat=shades_frame_mat, uv_scale=8.0))
        shades_parts.append(create_beveled_box(f"Pin_{sx}", (0.006, 0.003, 0.0025),
                                               (sx * 0.067, hy - 0.003, shades_z + 0.012),
                                               bevel=0.0005, segs=1, mat=metal_mat))

    br_rings = []
    for bi in range(7):
        u = (bi / 6.0) * 2.0 - 1.0
        bx = u * 0.017
        by = shades_y0 - 0.005 + (bx * bx) * 2.4
        bz = shades_z + 0.010 + (1.0 - u * u) * 0.003
        br_rings.append([(bx, by + math.cos((k / 8) * math.tau) * 0.0036,
                          bz + math.sin((k / 8) * math.tau) * 0.0042) for k in range(8)])
    shades_parts.append(create_loft("ShadesBridge", br_rings, cap_start=True, cap_end=True,
                                    subsurf=0, mat=shades_frame_mat, uv_scale=8.0))

    shades_obj = join_objects(shades_parts[0], shades_parts[1:])
    shades_obj.name = "Sunglasses"
    shades_obj.data.name = "Sunglasses"
    assign_weights(shades_obj, arm_obj, lambda co: {"HeadPivot": 1.0})


# ==============================================================================
# MASTER CHARACTER BUILDER & EXPORT
# ==============================================================================
def build_player_character():
    clear_scene()

    heather_img = make_heather_fabric_image("HeatherWeaveTex", size=256)

    skin_mat = make_pbr_mat("SkinMat", (0.48, 0.25, 0.145, 1.0), roughness=0.52, coat=0.05,
                            use_vertex_color=True)
    shirt_mat = make_cloth_mat("TeamShirtMat", (0.04, 0.19, 0.52, 1.0), roughness=0.84,
                               nor_strength=0.40, uv_scale=1.45, heather_img=heather_img,
                               use_vertex_color=True)
    shirt_accent_mat = make_cloth_mat("ShirtAccentMat", (0.86, 0.85, 0.82, 1.0), roughness=0.82,
                                      nor_strength=0.36, uv_scale=1.6, heather_img=heather_img,
                                      use_vertex_color=True)
    cap_mat = make_cloth_mat("TeamCapMat", (0.06, 0.34, 0.74, 1.0), roughness=0.78,
                             nor_strength=0.40, uv_scale=1.6, heather_img=heather_img,
                             use_vertex_color=True)
    underbrim_mat = make_cloth_mat("CapUnderbrimMat", (0.045, 0.055, 0.075, 1.0), roughness=0.86,
                                   nor_strength=0.35, uv_scale=1.8, heather_img=heather_img,
                                   use_vertex_color=True)
    shorts_mat = make_cloth_mat("ShortsMat", (0.07, 0.085, 0.115, 1.0), roughness=0.86,
                                nor_strength=0.42, uv_scale=1.55, heather_img=heather_img,
                                use_vertex_color=True)
    shoe_upper_mat = make_cloth_mat("ShoeUpper", (0.86, 0.87, 0.88, 1.0), roughness=0.64,
                                    nor_strength=0.26, uv_scale=1.8, heather_img=heather_img,
                                    use_vertex_color=True)
    shoe_accent_mat = make_cloth_mat("ShoeAccentMat", (0.42, 0.41, 0.39, 1.0), roughness=0.82,
                                     nor_strength=0.38, uv_scale=2.0, heather_img=heather_img,
                                     use_vertex_color=True)
    shoe_mid_mat = make_pbr_mat("ShoeMidsole", (0.93, 0.93, 0.94, 1.0), roughness=0.48,
                                use_vertex_color=True)
    shoe_sole_mat = make_pbr_mat("TeamSoleMat", (0.08, 0.38, 0.78, 1.0), roughness=0.64,
                                 use_vertex_color=True)
    shoe_lace_mat = make_pbr_mat("ShoeLace", (0.96, 0.96, 0.97, 1.0), roughness=0.76,
                                 use_vertex_color=True)
    sock_mat = make_cloth_mat("SockWhite", (0.88, 0.89, 0.90, 1.0), roughness=0.88,
                              nor_strength=0.30, uv_scale=2.2, heather_img=heather_img,
                              use_vertex_color=True)
    hair_mat = make_pbr_mat("HairMat", (0.065, 0.042, 0.025, 1.0), roughness=0.76,
                            use_vertex_color=True)
    shades_lens_mat = make_pbr_mat("ShadesMat", (0.012, 0.022, 0.036, 1.0), roughness=0.06,
                                   metallic=0.72, coat=1.0)
    shades_frame_mat = make_pbr_mat("ShadesFrame", (0.022, 0.022, 0.026, 1.0), roughness=0.26,
                                    metallic=0.15, coat=0.45)
    watch_band_mat = make_pbr_mat("WatchBandMat", (0.035, 0.040, 0.048, 1.0), roughness=0.58)
    watch_face_mat = make_pbr_mat("WatchFaceMat", (0.02, 0.03, 0.05, 1.0), roughness=0.08,
                                  metallic=0.55, coat=0.9)
    can_metal_mat = make_pbr_mat("CanMetalMat", (0.84, 0.86, 0.89, 1.0), roughness=0.20,
                                 metallic=0.94)
    can_label_mat = make_pbr_mat("CanLabelMat", (0.06, 0.42, 0.78, 1.0), roughness=0.30,
                                 metallic=0.22, coat=0.4)
    can_stripe_mat = make_pbr_mat("CanStripeMat", (0.94, 0.95, 0.96, 1.0), roughness=0.28,
                                  metallic=0.15)
    # Include vertex color on ClothShadow too so multi-slot cloth meshes export COLOR_0 cleanly with 0 warnings!
    shadow_mat = make_pbr_mat("ClothShadow", (0.015, 0.018, 0.025, 1.0), roughness=0.96,
                              use_vertex_color=True)
    # Wet clearcoat eyeball materials + subtle warm ivory teeth
    eye_sclera_mat = make_pbr_mat("EyeScleraMat", (0.92, 0.90, 0.87, 1.0), roughness=0.12,
                                  coat=0.90, coat_roughness=0.025, use_vertex_color=True)
    eye_iris_mat = make_pbr_mat("EyeIrisMat", (0.42, 0.48, 0.50, 1.0), roughness=0.14,
                                coat=0.95, coat_roughness=0.02, use_vertex_color=True)
    eye_pupil_mat = make_pbr_mat("EyePupilMat", (0.006, 0.006, 0.008, 1.0), roughness=0.04,
                                 coat=1.0, coat_roughness=0.015, use_vertex_color=True)
    teeth_mat = make_pbr_mat("TeethMat", (0.86, 0.82, 0.75, 1.0), roughness=0.26, coat=0.45)

    arm_obj = create_armature()
    build_tshirt_mesh(shirt_mat, shirt_accent_mat, shadow_mat, arm_obj)
    build_shorts_mesh(shorts_mat, shadow_mat, arm_obj)
    build_legs_and_sneakers(skin_mat, sock_mat, shoe_upper_mat, shoe_accent_mat,
                            shoe_mid_mat, shoe_sole_mat, shoe_lace_mat, arm_obj)
    build_arms_hands_and_can(skin_mat, watch_band_mat, watch_face_mat,
                             can_metal_mat, can_label_mat, can_stripe_mat, arm_obj)
    build_head_hair_cap_shades(skin_mat, eye_sclera_mat, eye_iris_mat, eye_pupil_mat,
                               teeth_mat, hair_mat, cap_mat, underbrim_mat,
                               shades_lens_mat, shades_frame_mat, can_metal_mat, arm_obj)

    bpy.context.view_layer.update()
    min_z, max_z, total_tris = 1e9, -1e9, 0
    for o in bpy.data.objects:
        if o.type == 'MESH':
            for v in o.data.vertices:
                wz = (o.matrix_world @ v.co).z
                min_z = min(min_z, wz)
                max_z = max(max_z, wz)
            o.data.calc_loop_triangles()
            total_tris += len(o.data.loop_triangles)

    print(f"  [STATS] Ground min_z = {min_z:.5f} m, Height max_z = {max_z:.4f} m, Total tris = {total_tris}")

    out_path = os.path.join(OUT_DIR, "player_character.glb")
    bpy.ops.export_scene.gltf(
        filepath=out_path,
        export_format='GLB',
        export_yup=True,
        export_apply=False,
        export_skins=True,
        export_all_influences=False,
        export_morph=True,
        export_morph_normal=True,
        export_morph_tangent=False,
        export_texcoords=True,
        export_normals=True,
        export_attributes=True,
        export_materials='EXPORT',
        export_image_format='WEBP',
        export_image_quality=84,
    )
    size_kb = os.path.getsize(out_path) / 1024
    print(f"  [GLB] player_character.glb ({size_kb:.0f} KB)")
    verify_glb_nodes(out_path)
    return arm_obj


def verify_glb_nodes(glb_path):
    with open(glb_path, "rb") as f:
        header = f.read(12)
        chunk_len, _ = struct.unpack("<II", f.read(8))
        gltf = json.loads(f.read(chunk_len).decode("utf-8"))
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    mats = gltf.get("materials", [])
    print(f"  [GLB CHECK] {len(nodes)} nodes, {len(gltf.get('skins', []))} skin(s), "
          f"{len(meshes)} mesh(es), {len(mats)} material(s)")
    for idx, n in enumerate(nodes):
        name = n.get("name", "")
        if name in JOINTS or name in ("CharacterRoot", "DrinkCan", "Sunglasses", "HeadMesh", "EyesMesh", "HairAndBrows"):
            rot = n.get("rotation", [0, 0, 0, 1])
            tr = n.get("translation", [0, 0, 0])
            print(f"    node[{idx:2d}] {name:16s} tr={[round(v, 4) for v in tr]} rot={[round(v, 3) for v in rot]}")
    for m in meshes:
        mname = m.get("name", "")
        tnames = m.get("extras", {}).get("targetNames", [])
        n_targs = len(m.get("primitives", [{}])[0].get("targets", []))
        attrs = sorted(m.get("primitives", [{}])[0].get("attributes", {}).keys())
        if tnames or mname in ("HeadMesh", "EyesMesh", "HairAndBrows", "Sunglasses"):
            print(f"    mesh {mname:16s} attrs={attrs} morphTargets({n_targs})={tnames}")
    print(f"    materials={[m.get('name', '') for m in mats]}")


# ==============================================================================
# STUDIO PREVIEW RENDERER (Front, 3/4 Front, Rear, 3/4 Rear, Head Close-Up,
# AND Live Posed Fist-Bump + Backwards-Cap Verification!)
# ==============================================================================
def render_studio_previews(arm_obj, preview_dir):
    os.makedirs(preview_dir, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE_NEXT'
    scene.render.resolution_x = 768
    scene.render.resolution_y = 1024
    scene.render.image_settings.file_format = 'PNG'
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.exposure = 0.15

    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.34, 0.39, 0.45, 1.0)
    bg.inputs["Strength"].default_value = 0.85

    bpy.ops.mesh.primitive_cylinder_add(vertices=48, radius=2.6, depth=0.04, location=(0, 0, -0.02))
    floor = bpy.context.active_object
    floor.data.materials.append(make_pbr_mat("StudioFloor", (0.38, 0.36, 0.33, 1.0), roughness=0.85))

    def add_light(lname, ltype, energy, loc, rot, color=(1, 1, 1), size=1.5):
        ld = bpy.data.lights.new(lname, ltype)
        ld.energy = energy
        ld.color = color
        if ltype == 'AREA':
            ld.size = size
        lo = bpy.data.objects.new(lname, ld)
        bpy.context.collection.objects.link(lo)
        lo.location = Vector(loc)
        lo.rotation_euler = Euler(rot, 'XYZ')

    add_light("KeySun", 'AREA', 240, (-2.2, -2.6, 2.8), (math.radians(52), 0, math.radians(-40)), (1.0, 0.96, 0.88), 1.8)
    add_light("FillLight", 'AREA', 110, (2.4, -1.8, 1.8), (math.radians(68), 0, math.radians(50)), (0.78, 0.88, 1.0), 2.4)
    add_light("RimBack", 'AREA', 180, (0.6, 2.8, 2.5), (math.radians(-55), 0, math.radians(15)), (1.0, 0.94, 0.82), 1.8)
    add_light("RearFill", 'AREA', 120, (-1.8, 2.4, 1.7), (math.radians(-68), 0, math.radians(-35)), (0.88, 0.93, 1.0), 2.2)

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    def shoot(filename, cam_loc, target_loc, lens=58):
        cam_data.lens = lens
        cam_obj.location = Vector(cam_loc)
        direction = Vector(target_loc) - cam_obj.location
        cam_obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(preview_dir, filename)
        bpy.ops.render.render(write_still=True)
        print(f"  [RENDER] {filename}")

    def set_pose_rot(arm, bname, rx, ry, rz):
        pb = arm.pose.bones[bname]
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = Euler((rx, ry, rz), 'XYZ')

    # 1. Natural Backyard Spectator Pose (bent elbows, cold drink can upright, relaxed knees!)
    set_pose_rot(arm_obj, "LeftArmPivot",    -0.18,  0.08, -0.06)
    set_pose_rot(arm_obj, "LeftElbowPivot",  -1.22, -0.18, -0.16)
    set_pose_rot(arm_obj, "RightArmPivot",    0.10, -0.08, -0.12)
    set_pose_rot(arm_obj, "RightElbowPivot", -0.68,  0.14,  0.22)
    set_pose_rot(arm_obj, "LeftLegPivot",    -0.06,  0.12,  0.04)
    set_pose_rot(arm_obj, "LeftKneePivot",    0.10,  0.00,  0.00)
    set_pose_rot(arm_obj, "LeftAnklePivot",  -0.04,  0.00, -0.04)
    set_pose_rot(arm_obj, "RightLegPivot",    0.04, -0.10, -0.04)
    set_pose_rot(arm_obj, "RightKneePivot",   0.04,  0.00,  0.00)
    set_pose_rot(arm_obj, "RightAnklePivot", -0.08,  0.00,  0.04)
    set_pose_rot(arm_obj, "TorsoPivot",       0.02, -0.05,  0.02)
    set_pose_rot(arm_obj, "HeadPivot",        0.02,  0.08, -0.02)

    shoot("preview_front.png",        (0.0, -3.15, 1.00), (0.0, 0.0, 0.88), lens=55)
    shoot("preview_3q_front.png",     (-1.95, -2.55, 1.06), (0.0, 0.0, 0.90), lens=55)
    shoot("preview_3q_rear.png",      (1.95,  2.45, 1.10), (0.0, 0.0, 0.92), lens=55)

    # Close-up Portraits: Sunglasses VISIBLE vs HIDDEN + Facial Morph Targets + Hair Clumps!
    set_pose_rot(arm_obj, "TorsoPivot", 0.0, 0.0, 0.0)
    set_pose_rot(arm_obj, "HeadPivot",  0.0, 0.0, 0.0)
    shades_obj = bpy.data.objects.get("Sunglasses")
    head_obj = bpy.data.objects.get("HeadMesh")
    hair_obj = bpy.data.objects.get("HairAndBrows")

    def set_morph(mname, val):
        for mo in (head_obj, hair_obj):
            if mo and mo.data.shape_keys:
                for kb in mo.data.shape_keys.key_blocks:
                    if kb.name != "Basis":
                        kb.value = val if kb.name == mname else 0.0

    # A. Sunglasses VISIBLE close-up (verify ZERO lens/brow/cornea clipping!)
    if shades_obj:
        shades_obj.hide_render = False
    set_morph("", 0.0)
    shoot("preview_face_with_shades.png", (-0.28, -0.58, 1.63), (0.0, -0.02, 1.615), lens=85)

    # B. Sunglasses HIDDEN: Basis (eyes, sclera/iris/pupil catchlights, eyelids, brows, skin AO!)
    if shades_obj:
        shades_obj.hide_render = True
    set_morph("", 0.0)
    shoot("preview_face_noshades_basis.png", (-0.24, -0.54, 1.625), (0.0, -0.02, 1.615), lens=92)

    # C. Sunglasses HIDDEN: CheerGrin = 1.0
    set_morph("CheerGrin", 1.0)
    shoot("preview_face_noshades_cheergrin.png", (-0.24, -0.54, 1.625), (0.0, -0.02, 1.615), lens=92)

    # D. Sunglasses HIDDEN: Blink = 1.0 (verify 100% closed eyelids, ZERO eyeball poke-through!)
    set_morph("Blink", 1.0)
    shoot("preview_face_noshades_blink.png", (-0.24, -0.54, 1.625), (0.0, -0.02, 1.615), lens=92)

    # E. Sunglasses HIDDEN: FocusSquint = 1.0 (head only + with brows!)
    set_morph("FocusSquint", 1.0)
    shoot("preview_face_noshades_focus.png", (-0.24, -0.54, 1.625), (0.0, -0.02, 1.615), lens=92)

    # F. Sunglasses HIDDEN: SuspenseOh = 1.0
    set_morph("SuspenseOh", 1.0)
    shoot("preview_face_noshades_oh.png", (-0.24, -0.54, 1.625), (0.0, -0.02, 1.615), lens=92)

    # G. Rear-3/4 Hair Clumps Close-Up (verify 14 overlapping sculpted hair clumps under cap!)
    set_morph("", 0.0)
    shoot("preview_hair_clumps_rear3q.png", (0.48, 0.44, 1.62), (0.0, 0.02, 1.60), lens=78)


if __name__ == "__main__":
    print("=== Building Upgraded Athletic Player Character in Blender 4.5 ===")
    arm = build_player_character()
    if "--" in sys.argv:
        extra = sys.argv[sys.argv.index("--") + 1:]
        if "--preview" in extra:
            p_idx = extra.index("--preview")
            if p_idx + 1 < len(extra):
                print("=== Rendering Multi-Angle Studio Previews ===")
                render_studio_previews(arm, extra[p_idx + 1])
    print("=== Character Build Complete ===")
