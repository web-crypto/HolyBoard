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

        folder = os.path.join(TEX_ROOT, "carpet")
        nor_p = os.path.join(folder, "nor.jpg")
        rough_p = os.path.join(folder, "rough.jpg")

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

    # Linear RGB warm sunlit outdoor skin + subtle keratin fingernail + woven fabric sleeve
    skin = make_pbr_mat("HandSkin", (0.47, 0.245, 0.145, 1), roughness=0.52)
    nail_mat = make_pbr_mat("FingerNail", (0.64, 0.40, 0.32, 1), roughness=0.22, coat=0.65)
    sleeve_mat = make_sleeve_fabric_mat("SleeveMat", (0.05, 0.20, 0.52, 1))
    sleeve_inner = make_pbr_mat("SleeveInner", (0.02, 0.04, 0.08, 1), roughness=0.95)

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
        nail_placements = []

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
            # Each phalanx gets 2 rings (mid-phalanx subtle slimming + joint subtle bony knuckle contour)
            cur_pos = center.copy()
            cur_fwd = fwd.copy()
            cur_up = up.copy()
            cur_right = right.copy()

            prev_loop = base_loop
            n_segs = len(seg_lens)
            distal_mid_pos = None
            distal_fwd = None
            distal_up = None
            distal_right = None
            distal_w = radii_w[-1]
            distal_t = radii_t[-1]

            for si in range(n_segs):
                slen = seg_lens[si]
                curl = curls[si]
                # Rotate frame toward palmar (-up) by curl!
                cc, sc = math.cos(curl), math.sin(curl)
                cur_fwd, cur_up = (cur_fwd * cc - cur_up * sc).normalized(), (cur_fwd * sc + cur_up * cc).normalized()

                rw0 = radii_w[si]
                rt0 = radii_t[si]
                rw1 = radii_w[si + 1]
                rt1 = radii_t[si + 1]

                # Sub-stations along this phalanx: mid-shaft (0.48) and distal joint/knuckle (1.0)
                sub_steps = [(0.48, 0.94, 0.94, 0.0)]
                if si < n_segs - 1:
                    # Joint ring: subtle dorsal knuckle contour (+0.0014) & tiny palmar crease tuck!
                    sub_steps.append((1.00, 1.03, 1.02, 0.0014))
                else:
                    # Distal fingertip: plump tactile finger pad, then smooth rounded dome tip!
                    sub_steps = [
                        (0.42, 0.97, 0.95, -0.0004),   # nail bed slightly flatter dorsally
                        (0.82, 0.86, 0.80, -0.0006),   # fingertip pad crown
                        (1.04, 0.46, 0.40, -0.0003),   # rounded dome tip cap!
                    ]

                seg_start = cur_pos.copy()
                for frac, w_mul, t_mul, dorsal_bump in sub_steps:
                    p = seg_start + cur_fwd * (slen * frac)
                    rw = (rw0 * (1.0 - min(1.0, frac)) + rw1 * min(1.0, frac)) * w_mul
                    rt = (rt0 * (1.0 - min(1.0, frac)) + rt1 * min(1.0, frac)) * t_mul

                    # 4 corners ordered (dorsal_rad, dorsal_uln, palmar_uln, palmar_rad)
                    # Note: `cur_right` points ulnar (+X), `-cur_right` points radial (-X)
                    # Slight anatomical rounding: dorsal side ~0.92 width, palmar pad fuller!
                    c0 = p - cur_right * (rw * 0.95) + cur_up * (rt + dorsal_bump)
                    c1 = p + cur_right * (rw * 0.95) + cur_up * (rt + dorsal_bump)
                    c2 = p + cur_right * (rw * 1.02) - cur_up * (rt * 1.04)
                    c3 = p - cur_right * (rw * 1.02) - cur_up * (rt * 1.04)

                    new_loop = [bm.verts.new(pt(c.x, c.y, c.z)) for c in (c0, c1, c2, c3)]
                    for k in range(4):
                        kn = (k + 1) % 4
                        if is_left:
                            bm.faces.new((prev_loop[kn], prev_loop[k], new_loop[k], new_loop[kn]))
                        else:
                            bm.faces.new((prev_loop[k], prev_loop[kn], new_loop[kn], new_loop[k]))
                    prev_loop = new_loop

                if si == n_segs - 1:
                    # Capture exact dorsal nail bed center & frame (seated flush on Subsurf L2 skin!)
                    distal_mid_pos = seg_start + cur_fwd * (slen * 0.50) + cur_up * (rt1 * 0.56)
                    distal_fwd = cur_fwd.copy()
                    distal_up = cur_up.copy()
                    distal_right = cur_right.copy()
                    distal_w = rw1
                    distal_t = rt1

                cur_pos = seg_start + cur_fwd * slen

            # Cap fingertip cleanly
            if is_left:
                bm.faces.new((prev_loop[3], prev_loop[2], prev_loop[1], prev_loop[0]))
            else:
                bm.faces.new((prev_loop[0], prev_loop[1], prev_loop[2], prev_loop[3]))

            if distal_mid_pos is not None:
                # Mirror placement cleanly into final object local space!
                n_pos = pt(distal_mid_pos.x, distal_mid_pos.y, distal_mid_pos.z)
                n_fwd = Vector((distal_fwd.x * mx, distal_fwd.y, distal_fwd.z)).normalized()
                n_up = Vector((distal_up.x * mx, distal_up.y, distal_up.z)).normalized()
                n_right = n_fwd.cross(n_up).normalized()
                nail_placements.append((
                    f"{prefix}_{digit_name}_Nail",
                    n_pos, n_fwd, n_up, n_right,
                    distal_w * 1.14 * nail_scale,
                    seg_lens[-1] * 0.54 * nail_scale,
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
        bm.to_mesh(mesh)
        bm.free()

        # Catmull-Clark Subdivision Surface Level 2 -> silky-smooth cinema anatomy, ZERO seams!
        sub = obj.modifiers.new("Subsurf", 'SUBSURF')
        sub.levels = 2
        sub.render_levels = 2
        add_box_uv(obj, 4.5)
        set_smooth(obj)
        obj.data.materials.append(skin)
        obj.parent = hand_piv

        # Place anatomically curved dorsal fingernails on all 5 fingertips!
        for n_args in nail_placements:
            make_curved_nail(*n_args, parent=hand_piv)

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

    export_glb("fpv_hands.glb")


# ==============================================================================
# 8. SCULPTED GROUNDED ATHLETIC HUMAN CHARACTER (player_character.glb)
#    Seamless sloped athletic shoulders & fabric-textured clothing, natural
#    relaxed elbow bend, sculpted facial contours, curved baseball cap, sleek
#    wraparound sunglasses, and detailed sneakers planted dead-flush at z = 0!
# ==============================================================================
def build_player_character():
    clear_scene()

    def make_cloth_mat(name, color, roughness=0.84, nor_strength=0.34, uv_scale=1.0):
        """Woven fabric PBR material using Poly Haven carpet normal/roughness maps (zero chalky white sheen!)."""
        mat = bpy.data.materials.new(name=name)
        mat.use_nodes = True
        nt = mat.node_tree
        bsdf = nt.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = color
        bsdf.inputs["Roughness"].default_value = roughness
        bsdf.inputs["Metallic"].default_value = 0.0

        folder = os.path.join(TEX_ROOT, "carpet")
        nor_p = os.path.join(folder, "nor.jpg")
        rough_p = os.path.join(folder, "rough.jpg")

        tex_coord = nt.nodes.new("ShaderNodeTexCoord")
        mapping = nt.nodes.new("ShaderNodeMapping")
        mapping.inputs["Scale"].default_value = (uv_scale, uv_scale, uv_scale)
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
            nmap.inputs["Strength"].default_value = nor_strength
            nt.links.new(t_n.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

        return mat

    def create_loft(name, rings_pts, cap_start=True, cap_end=True, subsurf=1, mat=None,
                    uv_scale=4.0, parent=None, loc=(0, 0, 0), rot=(0, 0, 0)):
        """Builds a smooth watertight quad-lofted mesh from a list of equal-length 3D vertex rings."""
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        n_ring = len(rings_pts[0])
        bm_rings = []
        for pts in rings_pts:
            bm_rings.append([bm.verts.new(p) for p in pts])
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
        obj.location = Vector(loc)
        obj.rotation_euler = Euler(rot, 'XYZ')
        if subsurf > 0:
            sub = obj.modifiers.new("Subsurf", 'SUBSURF')
            sub.levels = subsurf
            sub.render_levels = subsurf
        add_box_uv(obj, uv_scale)
        set_smooth(obj)
        if mat:
            obj.data.materials.append(mat)
        if parent:
            obj.parent = parent
        return obj

    def oval_ring(cx, cy, cz, rx, ry, segs=20, tilt_x=0.0, tilt_y=0.0, front_bias=0.0, back_bias=0.0):
        pts = []
        ctx, stx = math.cos(tilt_x), math.sin(tilt_x)
        cty, sty = math.cos(tilt_y), math.sin(tilt_y)
        for s in range(segs):
            a = (s / segs) * math.tau
            ca, sa = math.cos(a), math.sin(a)
            lx = ca * rx
            ly = sa * ry
            if sa < 0 and front_bias != 0.0:
                ly += sa * front_bias
            elif sa > 0 and back_bias != 0.0:
                ly += sa * back_bias
            # Apply local pitch (tilt_x) and roll (tilt_y)
            y1 = ly * ctx
            z1 = ly * stx
            x2 = lx * cty + z1 * sty
            z2 = -lx * sty + z1 * cty
            pts.append((cx + x2, cy + y1, cz + z2))
        return pts

    # Linear RGB materials (warm natural outdoor skin + crisp woven textile clothing!)
    skin = make_pbr_mat("SkinMat", (0.46, 0.24, 0.14, 1), roughness=0.56)
    shirt = make_cloth_mat("TeamShirtMat", (0.04, 0.18, 0.50, 1), roughness=0.86, nor_strength=0.34)
    cap = make_cloth_mat("TeamCapMat", (0.06, 0.34, 0.74, 1), roughness=0.78, nor_strength=0.36)
    shorts = make_cloth_mat("ShortsMat", (0.05, 0.065, 0.095, 1), roughness=0.88, nor_strength=0.36)
    shoe_upper = make_cloth_mat("ShoeUpper", (0.84, 0.85, 0.87, 1), roughness=0.62, nor_strength=0.22)
    shoe_sole = make_pbr_mat("TeamSoleMat", (0.08, 0.38, 0.78, 1), roughness=0.68)
    shoe_mid = make_pbr_mat("ShoeMidsole", (0.92, 0.92, 0.93, 1), roughness=0.46)
    shoe_lace = make_pbr_mat("ShoeLace", (0.95, 0.95, 0.96, 1), roughness=0.75)
    sock_mat = make_cloth_mat("SockWhite", (0.86, 0.87, 0.89, 1), roughness=0.88, nor_strength=0.25)
    hair_mat = make_pbr_mat("HairMat", (0.055, 0.036, 0.022, 1), roughness=0.82)
    shades_mat = make_pbr_mat("ShadesMat", (0.012, 0.018, 0.028, 1), roughness=0.08, metallic=0.82, coat=0.95)
    frame_mat = make_pbr_mat("ShadesFrame", (0.024, 0.025, 0.030, 1), roughness=0.32, metallic=0.25, coat=0.35)
    inner_shadow = make_pbr_mat("ClothShadow", (0.02, 0.025, 0.035, 1), roughness=0.95)

    root = bpy.data.objects.new("CharacterRoot", None)
    bpy.context.collection.objects.link(root)

    # --- TAILORED SLIM SHORTS WAIST / PELVIS (smooth seamless hip contour into shorts legs!) ---
    pelvis_rings = [
        oval_ring(0, 0.002, 0.750, 0.156, 0.104, segs=22),
        oval_ring(0, 0.004, 0.825, 0.168, 0.112, segs=22, back_bias=0.010),
        oval_ring(0, 0.002, 0.895, 0.164, 0.109, segs=22, back_bias=0.006),
        oval_ring(0, 0.000, 0.945, 0.156, 0.104, segs=22),
    ]
    create_loft("ShortsWaist", pelvis_rings, cap_start=True, cap_end=True, subsurf=1,
                mat=shorts, uv_scale=4.5, parent=root)

    # --- ARTICULATED LEGS + SCULPTED CALVES + DETAILED SNEAKERS GROUNDED AT EXACT z = 0.000! ---
    leg_hip_z = 0.855
    for side, name in ((-1, "LeftLegPivot"), (1, "RightLegPivot")):
        leg = bpy.data.objects.new(name, None)
        bpy.context.collection.objects.link(leg)
        leg.location = Vector((side * 0.092, 0, leg_hip_z))
        leg.parent = root

        # Tailored woven shorts leg (tapers smoothly INSIDE pelvis at hip so ZERO hip ledge!)
        sl_rings = [
            oval_ring(-side * 0.018, 0.002, 0.035, 0.072, 0.088, segs=20),
            oval_ring(-side * 0.008, 0.001, -0.045, 0.082, 0.092, segs=20),
            oval_ring(0.000, -0.002, -0.175, 0.081, 0.085, segs=20),
            oval_ring(0.002, -0.002, -0.285, 0.075, 0.079, segs=20),
            oval_ring(0.002, -0.002, -0.302, 0.076, 0.080, segs=20),  # crisp hem fold
            oval_ring(0.002, -0.002, -0.308, 0.071, 0.075, segs=20),
        ]
        create_loft(f"{name}_ShortsLeg", sl_rings, cap_start=True, cap_end=True, subsurf=1,
                    mat=shorts, uv_scale=4.5, parent=leg)

        # Athletic tapered knee, sculpted gastrocnemius calf, and slender ankle
        calf_rings = [
            oval_ring(0.000, 0.000, -0.260, 0.064, 0.068, segs=18),
            oval_ring(0.000, -0.005, -0.355, 0.056, 0.059, segs=18),  # knee cap slightly forward (-Y)
            oval_ring(0.000, 0.004, -0.455, 0.054, 0.061, segs=18, back_bias=0.011),  # upper calf fullness
            oval_ring(0.000, 0.008, -0.535, 0.050, 0.058, segs=18, back_bias=0.010),  # mid calf taper
            oval_ring(0.000, 0.004, -0.635, 0.041, 0.045, segs=18),  # lower shin
            oval_ring(0.000, 0.000, -0.715, 0.038, 0.043, segs=18),  # ankle inside sock
        ]
        create_loft(f"{name}_Calf", calf_rings, cap_start=True, cap_end=True, subsurf=1,
                    mat=skin, uv_scale=3.0, parent=leg)

        # Ribbed athletic crew sock with subtle rolled cuff band
        sock_rings = [
            oval_ring(0, 0.002, -0.648, 0.045, 0.049, segs=18),
            oval_ring(0, 0.002, -0.665, 0.046, 0.050, segs=18),
            oval_ring(0, 0.001, -0.720, 0.042, 0.046, segs=18),
            oval_ring(0, 0.000, -0.785, 0.042, 0.048, segs=18),
        ]
        create_loft(f"{name}_Sock", sock_rings, cap_start=True, cap_end=True, subsurf=1,
                    mat=sock_mat, uv_scale=6.0, parent=leg)

        # --- DETAILED ATHLETIC SNEAKER (planted flush at z_local = -0.855 => world z = 0.0000!) ---
        # Sculpted athletic trainer upper flush with heel counter (zero heel shelf!)
        def make_shoe_upper():
            y_stations = [
                # (y, half_w, z_bot, z_top, x_shift)
                (0.076, 0.036, -0.834, -0.774, 0.0),
                (0.056, 0.045, -0.836, -0.764, 0.0),
                (0.015, 0.046, -0.836, -0.770, side * 0.001),
                (-0.035, 0.047, -0.836, -0.768, side * 0.002),  # instep crest
                (-0.088, 0.049, -0.836, -0.788, side * 0.002),  # forefoot flex
                (-0.138, 0.044, -0.835, -0.804, side * 0.001),  # tapered toe box
                (-0.168, 0.027, -0.830, -0.814, -side * 0.002), # rounded toe tip
            ]
            rings = []
            n_pts = 14
            for ys, hw, zb, zt, xs in y_stations:
                ring = []
                zm = (zb + zt) * 0.5
                hz = (zt - zb) * 0.5
                for k in range(n_pts):
                    a = (k / n_pts) * math.tau
                    ca, sa = math.cos(a), math.sin(a)
                    z_off = sa * hz if sa >= 0 else max(-hz, sa * hz * 1.15)
                    x_off = ca * hw * (1.0 - 0.14 * max(0.0, sa))
                    ring.append((xs + x_off, ys, zm + z_off))
                rings.append(ring)
            return create_loft(f"{name}_ShoeUpper", rings, cap_start=True, cap_end=True, subsurf=1,
                               mat=shoe_upper, uv_scale=6.0, parent=leg)

        make_shoe_upper()

        # Sleek contoured athletic midsole & team-accent outsole (flat bottom at EXACT z_local = -0.855!)
        def make_sole_layer(sname, z_bot, z_top, expand, smat):
            y_prof = [
                (0.072, 0.034 + expand, 0.0),
                (0.048, 0.046 + expand, 0.0),
                (-0.010, 0.045 + expand, side * 0.001),
                (-0.085, 0.050 + expand, side * 0.002),
                (-0.140, 0.045 + expand, side * 0.001),
                (-0.170, 0.026 + expand, -side * 0.002),
            ]
            perimeter = []
            for yp, hw, xs in y_prof:
                perimeter.append((xs + hw, yp))
            perimeter.append((-side * 0.002, -0.177 - expand * 0.45))
            for yp, hw, xs in reversed(y_prof):
                perimeter.append((xs - hw, yp))
            perimeter.append((0.0, 0.078 + expand * 0.35))

            dz = z_top - z_bot
            r_bot = [(px, py, z_bot) for px, py in perimeter]
            r_b2 = [(px * 1.012, py * 1.004, z_bot + dz * 0.22) for px, py in perimeter]
            r_t2 = [(px * 1.010, py * 1.003, z_top - dz * 0.22) for px, py in perimeter]
            r_top = [(px * 0.992, py * 0.996, z_top) for px, py in perimeter]
            return create_loft(sname, [r_bot, r_b2, r_t2, r_top], cap_start=True, cap_end=True,
                               subsurf=1, mat=smat, uv_scale=4.0, parent=leg)

        make_sole_layer(f"{name}_Midsole", -0.844, -0.824, 0.003, shoe_mid)
        make_sole_layer(f"{name}_Outsole", -0.855, -0.842, 0.0045, shoe_sole)

        # Subtle crisp sneaker tongue + 3 athletic lace cross-bars + heel tab!
        create_beveled_box(f"{name}_Tongue", (0.048, 0.036, 0.028), (0, -0.032, -0.766),
                           (0.45, 0, 0), bevel=0.007, segs=2, mat=shoe_upper, parent=leg)
        for li in range(3):
            ly = -0.052 - li * 0.021
            lz = -0.772 - li * 0.008
            create_capsule(f"{name}_Lace_{li}", 0.0045, 0.044, 8, 3, (side * 0.001, ly, lz),
                           (0, math.pi / 2, 0), mat=shoe_lace, parent=leg)
        # Team-colored side stripe accent on sneaker
        for sx_stripe in (-1, 1):
            create_beveled_box(f"{name}_Stripe_{sx_stripe}", (0.006, 0.075, 0.014),
                               (sx_stripe * 0.048, -0.045, -0.806), (0.08, 0, sx_stripe * 0.06),
                               bevel=0.002, mat=shoe_sole, parent=leg)

    # --- ATHLETIC CREW-NECK T-SHIRT TORSO WITH SEAMLESS SLOPED SHOULDERS ---
    torso = bpy.data.objects.new("TorsoPivot", None)
    bpy.context.collection.objects.link(torso)
    torso.location = Vector((0, 0, 0.935))
    torso.parent = root

    # Sculpted athletic torso with broad smooth shoulder yoke & seamless trapezius slope!
    torso_rings = [
        oval_ring(0, 0.000, -0.044, 0.168, 0.114, segs=24, front_bias=0.004),  # bottom shirt hem overlapping waist
        oval_ring(0, 0.000, -0.028, 0.170, 0.115, segs=24, front_bias=0.004),  # subtle hem fold
        oval_ring(0, 0.000, 0.065, 0.159, 0.109, segs=24, front_bias=0.003),   # athletic waist taper
        oval_ring(0, 0.001, 0.175, 0.175, 0.118, segs=24, front_bias=0.008),   # lower ribcage / lats
        oval_ring(0, 0.002, 0.295, 0.200, 0.128, segs=24, front_bias=0.012, back_bias=0.006),  # chest / pecs
        oval_ring(0, 0.002, 0.370, 0.228, 0.126, segs=24, front_bias=0.008, back_bias=0.008),  # broad seamless shoulder yoke
        oval_ring(0, 0.002, 0.415, 0.214, 0.114, segs=24, front_bias=0.004, back_bias=0.006),  # smooth deltoid crown
        oval_ring(0, 0.001, 0.456, 0.148, 0.094, segs=24),                     # sloped athletic trapezius
        oval_ring(0, 0.000, 0.486, 0.072, 0.072, segs=24),                     # crew neck base
    ]
    create_loft("TShirtTorso", torso_rings, cap_start=True, cap_end=True, subsurf=1,
                mat=shirt, uv_scale=4.2, parent=torso)

    # Sleek flat stitched ribbed crew-neck collar hugging the neck slope
    bpy.ops.mesh.primitive_torus_add(
        major_radius=0.065, minor_radius=0.0072, major_segments=26, minor_segments=10,
        location=(0, -0.002, 0.488), rotation=(0.14, 0, 0),
    )
    collar = bpy.context.active_object
    collar.name = "ShirtCollar"
    add_box_uv(collar, 5.0)
    set_smooth(collar)
    collar.data.materials.append(shirt)
    collar.parent = torso

    # --- SEAMLESS ARTICULATED ARMS (ZERO shoulder bump/crease! Natural forward elbow bend!) ---
    for side, name in ((-1, "LeftArmPivot"), (1, "RightArmPivot")):
        arm = bpy.data.objects.new(name, None)
        bpy.context.collection.objects.link(arm)
        # Pivot seated inside the broad shoulder yoke so sleeve slopes continuously out of trapezius!
        arm.location = Vector((side * 0.194, 0.002, 0.372))
        arm.parent = torso

        # 1. Seamless tailored short T-shirt sleeve flowing tangent to the torso shoulder yoke!
        #    No protruding shoulder dome: upper edge hugs below the yoke slope (z_local <= +0.018),
        #    and blends softly downward into the relaxed open-hemmed short sleeve!
        sleeve_rings = [
            oval_ring(-side * 0.036, 0.000, 0.014, 0.044, 0.068, segs=20, tilt_y=-side * 0.62),
            oval_ring(side * 0.002, 0.000, 0.002, 0.050, 0.066, segs=20, tilt_y=-side * 0.46),
            oval_ring(side * 0.028, 0.000, -0.034, 0.054, 0.062, segs=20, tilt_y=-side * 0.24),
            oval_ring(side * 0.045, 0.000, -0.088, 0.055, 0.059, segs=20, tilt_y=-side * 0.11),
            oval_ring(side * 0.054, 0.000, -0.142, 0.054, 0.057, segs=20, tilt_y=-side * 0.06),
            oval_ring(side * 0.055, 0.000, -0.156, 0.055, 0.058, segs=20, tilt_y=-side * 0.06),  # stitched hem
            oval_ring(side * 0.054, 0.000, -0.158, 0.047, 0.050, segs=20, tilt_y=-side * 0.06),  # recessed cuff edge
        ]
        create_loft(f"{name}_Sleeve", sleeve_rings, cap_start=True, cap_end=False, subsurf=1,
                    mat=shirt, uv_scale=4.5, parent=arm)

        # Dark shadowed sleeve interior collar so the short sleeve reads as real hollow cloth!
        create_cylinder(f"{name}_SleeveShadow", 0.046, 0.046, 0.012, 16,
                        (side * 0.054, 0.000, -0.150), (0, -side * 0.06, 0), mat=inner_shadow, parent=arm)

        # 2. ONE SINGLE CONTINUOUS SCULPTED ARM -> ELBOW -> FOREARM -> WRIST -> RELAXED HAND!
        #    Remember: character faces -Y! Elbow sits slightly back (+Y), forearm bends naturally FORWARD (-Y)!
        arm_rings = [
            oval_ring(side * 0.046, 0.000, -0.100, 0.045, 0.049, segs=18),  # inside sleeve
            oval_ring(side * 0.053, 0.001, -0.160, 0.043, 0.047, segs=18),  # exiting sleeve (bicep)
            oval_ring(side * 0.057, 0.005, -0.224, 0.039, 0.042, segs=18),  # lower upper arm
            oval_ring(side * 0.059, 0.011, -0.282, 0.036, 0.039, segs=18, tilt_x=0.14),  # smooth natural elbow
            oval_ring(side * 0.059, -0.004, -0.342, 0.037, 0.042, segs=18, tilt_x=0.26), # brachioradialis swell
            oval_ring(side * 0.057, -0.025, -0.422, 0.031, 0.034, segs=18, tilt_x=0.28), # tapered mid forearm
            oval_ring(side * 0.055, -0.044, -0.494, 0.024, 0.029, segs=18, tilt_x=0.24), # slender anatomical wrist
            oval_ring(side * 0.054, -0.056, -0.545, 0.018, 0.039, segs=18, tilt_x=0.20), # sculpted flattened palm
            oval_ring(side * 0.052, -0.068, -0.595, 0.015, 0.035, segs=18, tilt_x=0.12), # relaxed curled fingers
            oval_ring(side * 0.047, -0.072, -0.624, 0.011, 0.027, segs=18, tilt_x=-0.10),# curved fingertip ridge
        ]
        create_loft(f"{name}_Arm", arm_rings, cap_start=True, cap_end=True, subsurf=1,
                    mat=skin, uv_scale=3.5, parent=arm)

        # Relaxed sculpted thumb tucked naturally along front-inner side of hand!
        thumb_rings = [
            oval_ring(side * 0.048, -0.078, -0.525, 0.014, 0.015, segs=12),
            oval_ring(side * 0.042, -0.095, -0.552, 0.011, 0.012, segs=12),
            oval_ring(side * 0.040, -0.102, -0.578, 0.009, 0.010, segs=12),
        ]
        create_loft(f"{name}_Thumb", thumb_rings, cap_start=True, cap_end=True, subsurf=1,
                    mat=skin, uv_scale=4.0, parent=arm)

    # --- SCULPTED HEAD, ANATOMICAL FACIAL DEFINITION, CURVED CAP & SLEEK SUNGLASSES ---
    head = bpy.data.objects.new("HeadPivot", None)
    bpy.context.collection.objects.link(head)
    head.location = Vector((0, 0, 0.492))
    head.parent = torso

    # Natural slightly forward-sloping anatomical neck
    neck_rings = [
        oval_ring(0, 0.004, -0.018, 0.058, 0.058, segs=18),
        oval_ring(0, 0.000, 0.032, 0.052, 0.053, segs=18),
        oval_ring(0, -0.004, 0.082, 0.049, 0.052, segs=18),
        oval_ring(0, -0.006, 0.120, 0.052, 0.056, segs=18),
    ]
    create_loft("Neck", neck_rings, cap_start=True, cap_end=True, subsurf=1,
                mat=skin, uv_scale=3.5, parent=head)

    # Sculpted Head Cranium with realistic brow ridge, cheekbones, subtle jawline, chin & lip contour!
    h_mesh = bpy.data.meshes.new("HeadCranium")
    h_obj = bpy.data.objects.new("HeadCranium", h_mesh)
    bpy.context.collection.objects.link(h_obj)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=36, v_segments=26, radius=0.112)
    for v in bm.verts:
        x, y, z = v.co.x, v.co.y, v.co.z
        # Base anatomical skull proportions (narrower X, deeper Y, taller Z)
        x *= 0.84
        y *= 0.96
        z *= 1.13

        # Flatten temples subtly along sides
        if abs(x) > 0.068 and y < 0.02 and z > -0.02:
            x *= 0.95

        # Defined athletic jawline & tapered chin (lower third of face)
        if z < -0.015:
            t_low = min(1.0, (-0.015 - z) / 0.115)
            jaw_taper = 1.0 - 0.34 * (t_low ** 1.35)
            # Slight angular jaw corner around y ~ -0.01..+0.02, z ~ -0.055
            jaw_corner = math.exp(-((z + 0.058) / 0.026) ** 2) * math.exp(-((y + 0.005) / 0.032) ** 2)
            x *= jaw_taper + jaw_corner * 0.075
            # Distinct forward chin prominence at front (-Y) bottom
            if y < 0:
                chin_g = math.exp(-((z + 0.098) / 0.024) ** 2) * math.exp(-(x / 0.030) ** 2)
                y -= chin_g * 0.015
                y *= 1.0 + 0.04 * t_low

        # Front face sculpting (y < -0.03)
        if y < -0.025:
            # Subtle brow ridge shelf across forehead/supraorbital rim
            brow = math.exp(-((z - 0.026) / 0.015) ** 2) * math.exp(-(x / 0.062) ** 2)
            y -= brow * 0.0085

            # Gentle orbital eye-socket recess directly beneath brow ridge
            for ex in (-0.032, 0.032):
                eye_sock = math.exp(-((x - ex) / 0.020) ** 2) * math.exp(-((z - 0.006) / 0.014) ** 2)
                y += eye_sock * 0.008

            # Subtle zygomatic cheekbones catching outdoor sunlight
            for cx in (-0.052, 0.052):
                cheek = math.exp(-((x - cx) / 0.024) ** 2) * math.exp(-((z + 0.016) / 0.020) ** 2)
                y -= cheek * 0.007
                x += math.copysign(cheek * 0.005, cx)

            # Integrated anatomical nose bridge + softly sculpted nasal tip!
            nose_bridge = math.exp(-(x / 0.011) ** 2) * math.exp(-((z + 0.005) / 0.026) ** 2)
            nose_tip = math.exp(-(x / 0.014) ** 2) * math.exp(-((z + 0.022) / 0.012) ** 2)
            y -= nose_bridge * 0.013 + nose_tip * 0.015
            # Subtle nostril wings
            for nx in (-0.012, 0.012):
                wing = math.exp(-((x - nx) / 0.007) ** 2) * math.exp(-((z + 0.027) / 0.008) ** 2)
                y -= wing * 0.006

            # Understated natural mouth / lip shelf & mentolabial dip above chin
            upper_lip = math.exp(-(x / 0.022) ** 2) * math.exp(-((z + 0.050) / 0.007) ** 2)
            lower_lip = math.exp(-(x / 0.019) ** 2) * math.exp(-((z + 0.062) / 0.007) ** 2)
            lip_seam = math.exp(-(x / 0.021) ** 2) * math.exp(-((z + 0.056) / 0.0035) ** 2)
            mento_dip = math.exp(-(x / 0.022) ** 2) * math.exp(-((z + 0.075) / 0.008) ** 2)
            y -= upper_lip * 0.0065 + lower_lip * 0.0060
            y += lip_seam * 0.0035 + mento_dip * 0.0045

        v.co = Vector((x, y, z))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(h_mesh)
    bm.free()
    h_obj.location = Vector((0, -0.006, 0.184))
    add_box_uv(h_obj, 4.0)
    set_smooth(h_obj)
    h_obj.data.materials.append(skin)
    h_obj.parent = head

    # Anatomically tucked ears angled gently backward
    for sx in (-1, 1):
        create_capsule(f"Ear_{sx}", 0.014, 0.026, 12, 5, (sx * 0.092, 0.006, 0.184),
                       (0.14, 0, sx * 0.22), scale=(0.45, 0.78, 1.05), mat=skin, parent=head)

    # Short cropped athletic hair tucked cleanly under the baseball cap along nape & sideburns
    hair_rings = [
        oval_ring(0, 0.024, 0.132, 0.074, 0.068, segs=22),
        oval_ring(0, 0.018, 0.175, 0.091, 0.088, segs=22),
        oval_ring(0, 0.008, 0.215, 0.096, 0.098, segs=22),
        oval_ring(0, 0.004, 0.236, 0.090, 0.094, segs=22),
    ]
    create_loft("HairBack", hair_rings, cap_start=True, cap_end=True, subsurf=1,
                mat=hair_mat, uv_scale=5.0, parent=head)
    for sx in (-1, 1):
        create_capsule(f"Sideburn_{sx}", 0.011, 0.028, 10, 4, (sx * 0.089, -0.016, 0.198),
                       (0.10, 0, 0), scale=(0.42, 0.85, 1.0), mat=hair_mat, parent=head)

    # --- TAILORED WOVEN BASEBALL CAP WITH CLEAN CURVED SEMI-ELLIPTICAL BRIM (sits ABOVE sunglasses!) ---
    cap_mesh = bpy.data.meshes.new("CapDome")
    cap_obj = bpy.data.objects.new("CapDome", cap_mesh)
    bpy.context.collection.objects.link(cap_obj)
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=32, v_segments=16, radius=0.114)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if v.co.z < -0.010], context='VERTS')
    for v in bm.verts:
        v.co.x *= 0.89
        v.co.y *= 1.01
        v.co.z *= 1.02
    bm.to_mesh(cap_mesh)
    bm.free()
    cap_obj.location = Vector((0, -0.003, 0.230))
    add_box_uv(cap_obj, 5.2)
    set_smooth(cap_obj)
    cap_obj.data.materials.append(cap)
    cap_obj.parent = head

    # Smooth curved semi-elliptical baseball cap bill pivoted cleanly at cap crown center (0, -0.003, 0.232)
    # Clears the brow & sunglasses completely AND flips cleanly 180 deg around Z (Three.js Y) for backwards caps!
    bill_mesh = bpy.data.meshes.new("CapBill")
    bill_obj = bpy.data.objects.new("CapBill", bill_mesh)
    bpy.context.collection.objects.link(bill_obj)
    bm = bmesh.new()
    n_arc = 22
    n_rad = 6
    thick = 0.006
    top_grid = []
    bot_grid = []
    for ir in range(n_rad):
        fr = ir / (n_rad - 1)  # 0 at brow seam -> 1 at front tip of visor
        t_row = []
        b_row = []
        for ia in range(n_arc):
            u = (ia / (n_arc - 1)) * 2.0 - 1.0  # -1 (left temple) .. +1 (right temple)
            ang = u * (math.pi * 0.35)          # authentic temple-to-temple visor span (never wraps over ears!)
            rx = 0.095 + fr * 0.005 * (1.0 - 0.5 * u * u)
            ry_inner = 0.095
            ry_outer = 0.194
            x = math.sin(ang) * rx
            y_base = -math.cos(ang) * (ry_inner + fr * (ry_outer - ry_inner))
            # Crisp high brow clearance + tasteful classic baseball cap curve!
            z_arch = 0.002 - fr * 0.006 - (x * x) * 1.45 * (0.18 + 0.82 * fr)
            ht = thick * 0.5 * (1.0 - 0.25 * fr)
            t_row.append(bm.verts.new((x, y_base, z_arch + ht)))
            b_row.append(bm.verts.new((x, y_base, z_arch - ht)))
        top_grid.append(t_row)
        bot_grid.append(b_row)
    for ir in range(n_rad - 1):
        for ia in range(n_arc - 1):
            bm.faces.new((top_grid[ir][ia], top_grid[ir][ia + 1], top_grid[ir + 1][ia + 1], top_grid[ir + 1][ia]))
            bm.faces.new((bot_grid[ir][ia], bot_grid[ir + 1][ia], bot_grid[ir + 1][ia + 1], bot_grid[ir][ia + 1]))
    for ia in range(n_arc - 1):
        bm.faces.new((top_grid[-1][ia], top_grid[-1][ia + 1], bot_grid[-1][ia + 1], bot_grid[-1][ia]))
        bm.faces.new((bot_grid[0][ia], bot_grid[0][ia + 1], top_grid[0][ia + 1], top_grid[0][ia]))
    for ir in range(n_rad - 1):
        bm.faces.new((bot_grid[ir][0], top_grid[ir][0], top_grid[ir + 1][0], bot_grid[ir + 1][0]))
        bm.faces.new((top_grid[ir][-1], bot_grid[ir][-1], bot_grid[ir + 1][-1], top_grid[ir + 1][-1]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(bill_mesh)
    bm.free()
    bill_obj.location = Vector((0, -0.003, 0.232))
    sub_b = bill_obj.modifiers.new("Subsurf", 'SUBSURF')
    sub_b.levels = 1
    sub_b.render_levels = 1
    add_box_uv(bill_obj, 5.2)
    set_smooth(bill_obj)
    bill_obj.data.materials.append(cap)
    bill_obj.parent = head

    create_capsule("CapButton", 0.009, 0.004, 12, 4, (0, -0.003, 0.345), mat=cap, parent=head)

    # --- SLEEK WRAPAROUND WAYFARER / SPORT SUNGLASSES (ZERO bevel artifacts, ZERO cap clipping!) ---
    def make_curved_lens_and_frame(sx):
        """Builds a smooth rounded sport-wayfarer lens + wrap rim contoured cleanly to the brow & bridge."""
        outline_2d = []
        n_l = 24
        for i in range(n_l):
            a = (i / n_l) * math.tau
            ca, sa = math.cos(a), math.sin(a)
            su = math.copysign(abs(ca) ** 0.68, ca)
            sv = math.copysign(abs(sa) ** 0.68, sa)
            u = su * 0.0270
            if sv < 0:
                u *= 0.88 + 0.08 * su
            v = sv * 0.0170 + (0.0022 * su if sv > 0 else 0.0)
            outline_2d.append((u, v))

        def project_on_face(u_local, v_local, y_off):
            x = sx * (0.040 + u_local)
            wrap_y = (x * x) * 2.15
            y = -0.118 + wrap_y + y_off
            z = 0.184 + v_local
            return (x, y, z)

        l_mesh = bpy.data.meshes.new(f"Lens_{sx}")
        l_obj = bpy.data.objects.new(f"Lens_{sx}", l_mesh)
        bpy.context.collection.objects.link(l_obj)
        bm = bmesh.new()
        front_v = [bm.verts.new(project_on_face(u, v, -0.0018)) for u, v in outline_2d]
        back_v = [bm.verts.new(project_on_face(u, v, 0.0018)) for u, v in outline_2d]
        cf = bm.verts.new(project_on_face(0, 0, -0.0028))
        cb = bm.verts.new(project_on_face(0, 0, 0.0014))
        for i in range(n_l):
            ni = (i + 1) % n_l
            bm.faces.new((front_v[i], front_v[ni], cf))
            bm.faces.new((back_v[ni], back_v[i], cb))
            bm.faces.new((front_v[i], back_v[i], back_v[ni], front_v[ni]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(l_mesh)
        bm.free()
        set_smooth(l_obj)
        l_obj.data.materials.append(shades_mat)
        l_obj.parent = head

        r_mesh = bpy.data.meshes.new(f"LensRim_{sx}")
        r_obj = bpy.data.objects.new(f"LensRim_{sx}", r_mesh)
        bpy.context.collection.objects.link(r_obj)
        bm = bmesh.new()
        n_tube = 8
        tube_r = 0.0033
        rim_rings = []
        for u, v in outline_2d:
            rad = tube_r * (1.28 if v > 0.008 else 0.95)
            cx, cy, cz = project_on_face(u, v, 0.0)
            mag = max(1e-5, math.hypot(u, v))
            du, dv = (u / mag) * sx, v / mag
            ring = []
            for k in range(n_tube):
                ka = (k / n_tube) * math.tau
                ck, sk = math.cos(ka), math.sin(ka)
                px = cx + du * ck * rad
                py = cy + sk * rad * 1.15
                pz = cz + dv * ck * rad
                ring.append(bm.verts.new((px, py, pz)))
            rim_rings.append(ring)
        for i in range(n_l):
            ni = (i + 1) % n_l
            for k in range(n_tube):
                nk = (k + 1) % n_tube
                bm.faces.new((rim_rings[i][k], rim_rings[ni][k], rim_rings[ni][nk], rim_rings[i][nk]))
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(r_mesh)
        bm.free()
        set_smooth(r_obj)
        r_obj.data.materials.append(frame_mat)
        r_obj.parent = head

        hinge_x = sx * 0.068
        hinge_y = -0.118 + (hinge_x * hinge_x) * 2.15
        temple_pts = [
            (hinge_x, hinge_y, 0.193, 0.0032, 0.0046),
            (sx * 0.084, -0.088, 0.194, 0.0028, 0.0042),
            (sx * 0.091, -0.044, 0.194, 0.0025, 0.0038),
            (sx * 0.092, -0.005, 0.193, 0.0024, 0.0035),
            (sx * 0.089, 0.018, 0.189, 0.0022, 0.0031),
            (sx * 0.084, 0.032, 0.175, 0.0020, 0.0028),
        ]
        t_rings = []
        for tx, ty, tz, rx, rz in temple_pts:
            ring = []
            for k in range(8):
                ka = (k / 8) * math.tau
                ring.append((tx + math.cos(ka) * rx, ty, tz + math.sin(ka) * rz))
            t_rings.append(ring)
        create_loft(f"Temple_{sx}", t_rings, cap_start=True, cap_end=True, subsurf=0,
                    mat=frame_mat, uv_scale=6.0, parent=head)

    make_curved_lens_and_frame(-1)
    make_curved_lens_and_frame(1)

    # Sculpted curved nose bridge seamlessly joining left & right lens rims (clears nose skin cleanly!)
    bridge_rings = []
    for bi in range(7):
        u = (bi / 6.0) * 2.0 - 1.0  # -1..+1
        bx = u * 0.019
        by = -0.1235 + (bx * bx) * 2.4
        bz = 0.1945 + (1.0 - u * u) * 0.003
        ring = []
        for k in range(8):
            ka = (k / 8) * math.tau
            ring.append((bx, by + math.cos(ka) * 0.0034, bz + math.sin(ka) * 0.0038))
        bridge_rings.append(ring)
    create_loft("ShadesBridge", bridge_rings, cap_start=True, cap_end=True, subsurf=0,
                mat=frame_mat, uv_scale=6.0, parent=head)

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
