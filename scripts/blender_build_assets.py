"""
Headless Blender 4.5 LTS Asset Builder for HolyBoard 3D.
Generates high-detail, smoothly beveled, UV-mapped, PBR-textured .glb models
directly into public/assets/models/ using our downloaded Poly Haven CC0 textures!

Run with:
  blender --background --python scripts/blender_build_assets.py
"""
import math
import os
import random
import bpy
import bmesh
from mathutils import Vector, Euler, noise

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SCRIPT_DIR)
TEX_ROOT = os.path.join(PROJECT_ROOT, "public", "assets", "textures")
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
                 coat=0.0):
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

    if tex_folder:
        folder = os.path.join(TEX_ROOT, tex_folder)
        diff_p = os.path.join(folder, "diff.jpg")
        nor_p = os.path.join(folder, "nor.jpg")
        rough_p = os.path.join(folder, "rough.jpg")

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


def export_glb(filename):
    path = os.path.join(OUT_DIR, filename)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format='GLB',
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials='EXPORT',
        export_image_format='WEBP',
        export_image_quality=82,
    )
    size_kb = os.path.getsize(path) / 1024
    print(f"  [GLB] {filename} ({size_kb:.0f} KB)")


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
#    Warm realistic linear-RGB skin tone, seamless connected wrists & palms,
#    natural fingers pinching the thin flat steel washer!
# ==============================================================================
def build_fpv_hands():
    clear_scene()
    # IMPORTANT: Blender Principled BSDF Base Color is LINEAR RGB!
    # Linear (0.48, 0.24, 0.14) -> warm natural sunlit outdoor skin (#b88160 in sRGB)
    skin = make_pbr_mat("HandSkin", (0.48, 0.24, 0.14, 1), roughness=0.58)
    nail = make_pbr_mat("FingerNail", (0.64, 0.42, 0.34, 1), roughness=0.32)
    sleeve = make_pbr_mat("SleeveMat", (0.04, 0.18, 0.48, 1), roughness=0.84)

    def make_subsurf_palm(name, verts_scale, loc, rot, parent):
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.scale(bm, vec=Vector(verts_scale), verts=bm.verts)
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=0.013, segments=2, affect='EDGES', clamp_overlap=True)
        bm.to_mesh(mesh)
        bm.free()
        sub = obj.modifiers.new("Subsurf", 'SUBSURF')
        sub.levels = 2
        sub.render_levels = 2
        obj.location = Vector(loc)
        obj.rotation_euler = Euler(rot, 'XYZ')
        set_smooth(obj)
        obj.data.materials.append(skin)
        obj.parent = parent
        return obj

    def make_finger(name, base_loc, seg_lens, base_rad, curls, yaw, parent):
        """3-phalanx anatomically curved finger with overlapping joints so zero gaps ever appear."""
        piv = bpy.data.objects.new(name, None)
        bpy.context.collection.objects.link(piv)
        piv.location = Vector(base_loc)
        piv.rotation_euler = Euler((0, 0, yaw), 'XYZ')
        piv.parent = parent

        cur_parent = piv
        cur_y = 0.0
        for idx, (slen, curl) in enumerate(zip(seg_lens, curls)):
            joint = bpy.data.objects.new(f"{name}_J{idx}", None)
            bpy.context.collection.objects.link(joint)
            joint.location = Vector((0, cur_y, 0))
            joint.rotation_euler = Euler((curl, 0, 0), 'XYZ')
            joint.parent = cur_parent

            rad = base_rad * (1.0 - idx * 0.11)
            # Overlap segment slightly back into parent joint for continuous skin!
            create_capsule(f"{name}_S{idx}", rad, slen + 0.008, 16, 5, (0, slen * 0.45, 0),
                           (math.pi / 2, 0, 0), mat=skin, parent=joint)
            if idx == len(seg_lens) - 1:
                create_beveled_box(f"{name}_Nail", (rad * 1.08, slen * 0.5, 0.0018), (0, slen * 0.68, rad * 0.85),
                                   bevel=0.0007, mat=nail, parent=joint)
            cur_parent = joint
            cur_y = slen * 0.92

    # --- RIGHT THROWING HAND (pinching thin 5.6 mm flat steel washer naturally!) ---
    r_root = bpy.data.objects.new("RightHandRig", None)
    bpy.context.collection.objects.link(r_root)

    # Seamless forearm -> wrist bridge -> sculpted palm (all firmly overlapping!)
    create_capsule("R_Forearm", 0.036, 0.28, 20, 6, (0.062, -0.205, -0.068),
                   (math.pi / 2 + 0.28, 0.14, 0.20), scale=(1.04, 0.86, 1.0), mat=skin, parent=r_root)
    create_capsule("R_WristBridge", 0.031, 0.085, 18, 5, (0.046, -0.092, -0.030),
                   (math.pi / 2 + 0.16, 0.08, 0.14), scale=(1.12, 0.78, 1.0), mat=skin, parent=r_root)
    create_cylinder("R_Sleeve", 0.048, 0.056, 0.19, 20, (0.098, -0.355, -0.115),
                    (math.pi / 2 + 0.28, 0.14, 0.20), mat=sleeve, parent=r_root)
    make_subsurf_palm("R_Palm", (0.084, 0.098, 0.030), (0.038, -0.036, -0.015), (-0.10, -0.14, 0.14), r_root)
    create_capsule("R_ThumbPad", 0.022, 0.036, 14, 5, (0.014, -0.042, -0.008), (math.pi / 2, 0, 0.42), mat=skin, parent=r_root)

    # Thumb resting cleanly on top of the flat steel washer + curved index/middle/ring/pinky rooted deep in palm!
    make_finger("R_Thumb", (0.010, -0.046, 0.004), [0.032, 0.026], 0.0105, [0.14, -0.20], 0.40, r_root)
    make_finger("R_Index", (0.040, -0.006, -0.011), [0.036, 0.026, 0.022], 0.0094, [0.04, 0.14, 0.34], 0.52, r_root)
    make_finger("R_Middle", (0.048, -0.014, -0.019), [0.038, 0.028, 0.022], 0.0092, [-0.12, 0.52, 0.62], 0.36, r_root)
    make_finger("R_Ring", (0.056, -0.024, -0.022), [0.034, 0.025, 0.020], 0.0088, [-0.18, 0.66, 0.72], 0.26, r_root)
    make_finger("R_Pinky", (0.064, -0.034, -0.024), [0.028, 0.021, 0.018], 0.0080, [-0.22, 0.76, 0.76], 0.18, r_root)

    # --- LEFT OFF-HAND (cupped palm seamlessly joined to wrist & forearm — ZERO wrist gap!) ---
    l_root = bpy.data.objects.new("LeftHandRig", None)
    bpy.context.collection.objects.link(l_root)

    create_capsule("L_Forearm", 0.035, 0.28, 20, 6, (-0.045, -0.195, -0.068),
                   (math.pi / 2 + 0.26, -0.16, -0.18), scale=(1.04, 0.86, 1.0), mat=skin, parent=l_root)
    # Dedicated seamless wrist bridge overlapping deep inside BOTH forearm and cupped palm!
    create_capsule("L_WristBridge", 0.031, 0.095, 18, 5, (-0.022, -0.082, -0.032),
                   (math.pi / 2 + 0.18, -0.10, -0.14), scale=(1.15, 0.78, 1.0), mat=skin, parent=l_root)
    create_cylinder("L_Sleeve", 0.048, 0.056, 0.19, 20, (-0.082, -0.345, -0.112),
                    (math.pi / 2 + 0.26, -0.16, -0.18), mat=sleeve, parent=l_root)
    make_subsurf_palm("L_Palm", (0.086, 0.096, 0.028), (-0.010, -0.020, -0.022), (0.14, 0.20, -0.16), l_root)
    create_capsule("L_ThumbPad", 0.021, 0.036, 14, 5, (0.020, -0.028, -0.015), (math.pi / 2, 0, -0.38), mat=skin, parent=l_root)

    make_finger("L_Thumb", (0.024, -0.026, -0.010), [0.030, 0.024], 0.0102, [0.18, 0.12], -0.35, l_root)
    make_finger("L_Index", (0.018, 0.014, -0.020), [0.034, 0.024, 0.020], 0.0092, [0.34, 0.40, 0.34], -0.10, l_root)
    make_finger("L_Middle", (-0.001, 0.018, -0.022), [0.036, 0.026, 0.020], 0.0092, [0.36, 0.44, 0.36], -0.02, l_root)
    make_finger("L_Ring", (-0.020, 0.014, -0.022), [0.033, 0.024, 0.019], 0.0088, [0.38, 0.46, 0.38], 0.06, l_root)
    make_finger("L_Pinky", (-0.038, 0.006, -0.022), [0.026, 0.020, 0.016], 0.0080, [0.40, 0.48, 0.40], 0.14, l_root)

    export_glb("fpv_hands.glb")


# ==============================================================================
# 8. SCULPTED GROUNDED ATHLETIC HUMAN CHARACTER (player_character.glb)
#    Natural linear-RGB skin, seamless sloped shoulders/sleeves, properly seated
#    curved wrap sunglasses, natural relaxed arms, tailored rounded shorts!
# ==============================================================================
def build_player_character():
    clear_scene()
    skin = make_pbr_mat("SkinMat", (0.48, 0.25, 0.15, 1), roughness=0.62)
    shirt = make_pbr_mat("TeamShirtMat", (0.05, 0.20, 0.52, 1), roughness=0.86)
    cap = make_pbr_mat("TeamCapMat", (0.08, 0.38, 0.78, 1), roughness=0.72)
    shorts = make_pbr_mat("ShortsMat", (0.06, 0.08, 0.11, 1), roughness=0.88)
    shoe_upper = make_pbr_mat("ShoeUpper", (0.82, 0.84, 0.86, 1), roughness=0.55)
    shoe_sole = make_pbr_mat("TeamSoleMat", (0.08, 0.38, 0.78, 1), roughness=0.70)
    sock_mat = make_pbr_mat("SockWhite", (0.85, 0.86, 0.88, 1), roughness=0.88)
    hair_mat = make_pbr_mat("HairMat", (0.06, 0.04, 0.025, 1), roughness=0.84)
    shades_mat = make_pbr_mat("ShadesMat", (0.015, 0.02, 0.03, 1), roughness=0.10, metallic=0.75, coat=0.95)
    frame_mat = make_pbr_mat("ShadesFrame", (0.03, 0.03, 0.035, 1), roughness=0.35, metallic=0.2)

    root = bpy.data.objects.new("CharacterRoot", None)
    bpy.context.collection.objects.link(root)

    # --- SMOOTH ROUNDED TAILORED SHORTS WAIST (zero square corners!) ---
    pelvis = create_capsule("ShortsWaist", 0.145, 0.10, 22, 6, (0, 0, 0.88),
                            (0, math.pi / 2, 0), scale=(0.76, 0.82, 1.05), mat=shorts, parent=root)

    # --- ARTICULATED LEGS + DETAILED SNEAKERS GROUNDED EXACTLY AT z = 0.000! ---
    for side, name in ((-1, "LeftLegPivot"), (1, "RightLegPivot")):
        leg = bpy.data.objects.new(name, None)
        bpy.context.collection.objects.link(leg)
        leg.location = Vector((side * 0.102, 0, 0.86))
        leg.parent = root

        # Smooth tapered shorts leg cuff overlapping softly into pelvis
        create_cylinder(f"{name}_ShortsLeg", 0.076, 0.095, 0.30, 20, (0, 0, -0.14), mat=shorts, parent=leg)
        create_capsule(f"{name}_Calf", 0.055, 0.35, 18, 6, (0, 0.006, -0.46), scale=(0.95, 1.05, 1.0), mat=skin, parent=leg)
        create_cylinder(f"{name}_Sock", 0.045, 0.051, 0.11, 16, (0, 0, -0.71), mat=sock_mat, parent=leg)

        shoe = create_beveled_box(f"{name}_ShoeUpper", (0.102, 0.24, 0.078), (0, -0.042, -0.805), bevel=0.026, segs=3, mat=shoe_upper, parent=leg)
        shoe_sub = shoe.modifiers.new("Sub", 'SUBSURF')
        shoe_sub.levels = 1
        create_beveled_box(f"{name}_Midsole", (0.108, 0.255, 0.026), (0, -0.042, -0.836), bevel=0.008, mat=shoe_upper, parent=leg)
        create_beveled_box(f"{name}_Outsole", (0.11, 0.258, 0.016), (0, -0.042, -0.852), bevel=0.004, mat=shoe_sole, parent=leg)

    # --- ATHLETIC TORSO / CREW-NECK T-SHIRT WITH SEAMLESS SLOPED SHOULDERS ---
    torso = bpy.data.objects.new("TorsoPivot", None)
    bpy.context.collection.objects.link(torso)
    torso.location = Vector((0, 0, 0.94))
    torso.parent = root

    t_mesh = bpy.data.meshes.new("TShirtTorso")
    t_obj = bpy.data.objects.new("TShirtTorso", t_mesh)
    bpy.context.collection.objects.link(t_obj)
    bm = bmesh.new()
    ring_specs = [
        (-0.02, 0.168, 0.114),
        (0.09, 0.160, 0.110),
        (0.24, 0.186, 0.125),
        (0.39, 0.222, 0.130),   # broad athletic shoulders seamlessly meeting sleeve tops!
        (0.46, 0.155, 0.104),
        (0.495, 0.068, 0.068),
    ]
    segs = 24
    t_rings = []
    for rz, rx, ry in ring_specs:
        r_verts = []
        for s in range(segs):
            a = (s / segs) * math.tau
            r_verts.append(bm.verts.new((math.cos(a) * rx, math.sin(a) * ry, rz)))
        t_rings.append(r_verts)
    for i in range(len(t_rings) - 1):
        for s in range(segs):
            sn = (s + 1) % segs
            bm.faces.new((t_rings[i][s], t_rings[i][sn], t_rings[i + 1][sn], t_rings[i + 1][s]))
    bm.faces.new(t_rings[0][::-1])
    bm.faces.new(t_rings[-1])
    bm.to_mesh(t_mesh)
    bm.free()
    add_box_uv(t_obj, 2.5)
    set_smooth(t_obj)
    t_obj.data.materials.append(shirt)
    t_obj.parent = torso

    # --- SEAMLESS ARTICULATED ARMS (integrated shoulders + relaxed slight elbow bend!) ---
    for side, name in ((-1, "LeftArmPivot"), (1, "RightArmPivot")):
        arm = bpy.data.objects.new(name, None)
        bpy.context.collection.objects.link(arm)
        # Pivot tucked inside the shoulder joint so sleeve blends seamlessly with torso!
        arm.location = Vector((side * 0.195, 0, 0.405))
        arm.parent = torso

        # Smooth integrated deltoid cap + relaxed short t-shirt sleeve
        create_capsule(f"{name}_Deltoid", 0.068, 0.04, 18, 6, (side * 0.015, 0, -0.015), mat=shirt, parent=arm)
        create_cylinder(f"{name}_Sleeve", 0.056, 0.066, 0.17, 18, (side * 0.040, 0, -0.095),
                        (0, -side * 0.14, 0), mat=shirt, parent=arm)
        # Sculpted upper arm + slightly forward-bent natural forearm!
        create_capsule(f"{name}_Upper", 0.046, 0.17, 16, 5, (side * 0.054, -0.005, -0.225),
                       (0.06, -side * 0.04, 0), mat=skin, parent=arm)
        create_capsule(f"{name}_Forearm", 0.038, 0.21, 16, 5, (side * 0.058, -0.036, -0.405),
                       (0.24, 0, 0), mat=skin, parent=arm)
        # Sculpted relaxed hand + thumb
        create_beveled_box(f"{name}_Hand", (0.040, 0.068, 0.088), (side * 0.058, -0.068, -0.545),
                           (0.22, 0, 0), bevel=0.017, segs=2, mat=skin, parent=arm)
        create_capsule(f"{name}_Thumb", 0.013, 0.034, 8, 3, (side * 0.036, -0.092, -0.535),
                       (0.55, 0, 0), mat=skin, parent=arm)

    # --- SCULPTED HEAD, NECK, CURVED BASEBALL CAP & PROPERLY SEATED SUNGLASSES ---
    head = bpy.data.objects.new("HeadPivot", None)
    bpy.context.collection.objects.link(head)
    head.location = Vector((0, 0, 0.495))
    head.parent = torso

    create_cylinder("Neck", 0.056, 0.049, 0.115, 16, (0, 0, 0.042), mat=skin, parent=head)
    h_mesh = bpy.data.meshes.new("HeadCranium")
    h_obj = bpy.data.objects.new("HeadCranium", h_mesh)
    bpy.context.collection.objects.link(h_obj)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=26, v_segments=18, radius=0.114)
    for v in bm.verts:
        v.co.x *= 0.87
        v.co.y *= 0.96
        v.co.z *= 1.12
        if v.co.z < -0.02:
            taper = max(0.66, 1.0 + v.co.z * 2.1)
            v.co.x *= taper
            if v.co.y < 0:
                v.co.y *= 1.06
    bm.to_mesh(h_mesh)
    bm.free()
    h_obj.location = Vector((0, -0.004, 0.178))
    set_smooth(h_obj)
    h_obj.data.materials.append(skin)
    h_obj.parent = head

    create_capsule("Nose", 0.011, 0.024, 10, 4, (0, -0.114, 0.168), (0.35, 0, 0), mat=skin, parent=head)
    for sx in (-1, 1):
        create_capsule(f"Ear_{sx}", 0.015, 0.028, 10, 4, (sx * 0.100, 0.006, 0.178), scale=(0.5, 0.8, 1.0), mat=skin, parent=head)

    create_capsule("HairBack", 0.094, 0.032, 16, 5, (0, 0.024, 0.188), scale=(1.02, 0.9, 0.8), mat=hair_mat, parent=head)

    # Curved realistic baseball cap sitting naturally on brow!
    cap_mesh = bpy.data.meshes.new("CapDome")
    cap_obj = bpy.data.objects.new("CapDome", cap_mesh)
    bpy.context.collection.objects.link(cap_obj)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=26, v_segments=14, radius=0.118)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if v.co.z < -0.012], context='VERTS')
    for v in bm.verts:
        v.co.x *= 0.92
        v.co.y *= 1.02
    bm.to_mesh(cap_mesh)
    bm.free()
    cap_obj.location = Vector((0, 0.0, 0.222))
    set_smooth(cap_obj)
    cap_obj.data.materials.append(cap)
    cap_obj.parent = head

    # Curved cap brim sitting cleanly ABOVE the sunglasses!
    bill = create_beveled_box("CapBill", (0.165, 0.135, 0.012), (0, -0.145, 0.232), (0.04, 0, 0), bevel=0.005, mat=cap, parent=head)
    for v in bill.data.vertices:
        v.co.z -= (v.co.x * v.co.x) * 2.4
    create_capsule("CapButton", 0.011, 0.005, 10, 3, (0, 0, 0.342), mat=cap, parent=head)

    # Sleek Wayfarer/Sport Sunglasses seated CLEANLY IN FRONT of the brow/nose (zero clipping into skin!)
    for sx in (-1, 1):
        create_beveled_box(f"Lens_{sx}", (0.062, 0.016, 0.038), (sx * 0.042, -0.118, 0.190),
                           (0, 0, -sx * 0.14), bevel=0.006, segs=2, mat=shades_mat, parent=head)
        # Side temple arm extending back to ear!
        create_beveled_box(f"Temple_{sx}", (0.008, 0.115, 0.011), (sx * 0.092, -0.062, 0.194),
                           bevel=0.002, mat=frame_mat, parent=head)
    # Center nose bridge + sleek brow bar
    create_beveled_box("ShadesBridge", (0.032, 0.012, 0.010), (0, -0.122, 0.197), bevel=0.003, mat=frame_mat, parent=head)
    create_beveled_box("ShadesBrow", (0.158, 0.012, 0.009), (0, -0.119, 0.208), bevel=0.003, mat=frame_mat, parent=head)

    export_glb("player_character.glb")


if __name__ == "__main__":
    print("=== Building Photorealistic HolyBoard GLB Assets in Blender 4.5 ===")
    build_cottage()
    build_muskoka_chair()
    build_kettle_bbq()
    build_canoe()
    build_firepit()
    build_picnic_table()
    build_cooler()
    build_fpv_hands()
    build_player_character()
    print("=== All 9 GLB assets exported to public/assets/models/ ===")
