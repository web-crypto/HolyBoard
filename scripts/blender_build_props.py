"""
Standalone Headless Blender 4.5 LTS Prop Builder for HolyBoard 3D.
Strictly exports:
  - public/assets/models/muskoka_chair.glb  (authentic sculpted Canadian Muskoka chair)
  - public/assets/models/cottage.glb        (lakeside timber cottage with zero door/window z-fighting)

Usage:
  blender --background --python scripts/blender_build_props.py
  blender --background --python scripts/blender_build_props.py -- --previews <output_dir>
"""
import math
import os
import sys
import bpy
import bmesh
from mathutils import Vector, Euler

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SCRIPT_DIR)
TEX_ROOT = os.path.join(PROJECT_ROOT, "public", "assets", "textures")
SRC_TEX_ROOT = os.path.join(PROJECT_ROOT, "assets_src", "textures")

def resolve_tex(folder_name, filename):
    p = os.path.join(TEX_ROOT, folder_name, filename)
    return p if os.path.exists(p) else os.path.join(SRC_TEX_ROOT, folder_name, filename)
OUT_DIR = os.path.join(PROJECT_ROOT, "public", "assets", "models")
os.makedirs(OUT_DIR, exist_ok=True)


def parse_preview_dir():
    if "--" in sys.argv:
        args = sys.argv[sys.argv.index("--") + 1:]
        for i, a in enumerate(args):
            if a == "--previews" and i + 1 < len(args):
                os.makedirs(args[i + 1], exist_ok=True)
                return args[i + 1]
    return None


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def set_smooth(obj):
    if obj.type != 'MESH':
        return
    for poly in obj.data.polygons:
        poly.use_smooth = True


def add_box_uv(obj, scale=1.0, grain_axis=None):
    """
    Tri-planar / box-projection UVs in bmesh so PBR wood/stone grain maps cleanly.
    `wood_planks` planks run horizontally along U in the image texture, so setting
    `grain_axis` ('X', 'Y', or 'Z') aligns U along that world/local board axis!
    """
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
            if grain_axis == 'Z':
                # Long axis is Z -> map Z onto U so wood grain runs vertically along board
                u = co.z
                v = co.y if ax >= ay else co.x
            elif grain_axis == 'Y':
                # Long axis is Y -> map Y onto U so wood grain runs front-to-back along board
                u = co.y
                v = co.x if az >= ax else co.z
            elif grain_axis == 'X':
                # Long axis is X -> map X onto U so wood grain runs side-to-side along slat/rail
                u = co.x
                v = co.y if az >= ay else co.z
            else:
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


def create_beveled_box(name, size, loc=(0, 0, 0), rot=(0, 0, 0), bevel=0.008, segs=2,
                       mat=None, uv_scale=1.0, parent=None, grain_axis=None):
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segs,
                        affect='EDGES', clamp_overlap=True)
    bm.to_mesh(mesh)
    bm.free()
    obj.location = Vector(loc)
    obj.rotation_euler = Euler(rot, 'XYZ')
    add_box_uv(obj, uv_scale, grain_axis=grain_axis)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    if parent:
        obj.parent = parent
    return obj


def create_cylinder(name, radius_bottom, radius_top, depth, segs=20, loc=(0, 0, 0),
                    rot=(0, 0, 0), mat=None, uv_scale=1.0, parent=None):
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


def create_extruded_profile(name, pts_2d, axis, c_min, c_max, bevel=0.005, segs=2,
                            mat=None, uv_scale=1.6, grain_axis=None):
    """
    Creates a clean watertight beveled wood plank by extruding a 2D polygon along an axis:
      - axis='X': pts_2d are (y, z), extruded from x=c_min to x=c_max
      - axis='Z': pts_2d are (x, y), extruded from z=c_min to z=c_max
      - axis='Y': pts_2d are (x, z), extruded from y=c_min to y=c_max
    """
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bm = bmesh.new()

    def to_3d(p, c):
        if axis == 'X':
            return (c, p[0], p[1])
        if axis == 'Z':
            return (p[0], p[1], c)
        return (p[0], c, p[1])

    v_a = [bm.verts.new(to_3d(p, c_min)) for p in pts_2d]
    v_b = [bm.verts.new(to_3d(p, c_max)) for p in pts_2d]
    n = len(pts_2d)

    bm.faces.new(v_a)
    bm.faces.new(list(reversed(v_b)))
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((v_a[i], v_b[i], v_b[j], v_a[j]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segs,
                        affect='EDGES', clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    add_box_uv(obj, uv_scale, grain_axis=grain_axis)
    set_smooth(obj)
    if mat:
        obj.data.materials.append(mat)
    return obj


def compute_scene_z_bounds():
    depsgraph = bpy.context.evaluated_depsgraph_get()
    min_z = float("inf")
    max_z = float("-inf")
    for obj in bpy.context.scene.objects:
        if obj.type != 'MESH':
            continue
        eval_obj = obj.evaluated_get(depsgraph)
        for corner in eval_obj.bound_box:
            w = eval_obj.matrix_world @ Vector(corner)
            min_z = min(min_z, w.z)
            max_z = max(max_z, w.z)
    return min_z, max_z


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


def render_studio_views(views, out_dir, prefix, bg_col=(0.14, 0.16, 0.20), ground_size=6.0):
    """Renders clean Cycles CPU inspection views AFTER GLB export (never baked into GLB)."""
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.cycles.use_denoising = False
    scene.render.resolution_x = 768
    scene.render.resolution_y = 768
    scene.render.image_settings.file_format = 'PNG'
    scene.view_settings.view_transform = 'AgX'

    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (*bg_col, 1.0)
    bg.inputs["Strength"].default_value = 0.85

    # Studio ground reference plane at z = -0.001 so grounding is visibly verifiable
    ground_mat = make_pbr_mat("StudioFloor", (0.28, 0.30, 0.32, 1.0), roughness=0.88)
    create_beveled_box("StudioFloor", (ground_size, ground_size, 0.02), (0, 0, -0.011),
                       bevel=0.0, mat=ground_mat)

    def add_light(name, ltype, loc, rot, energy, color=(1.0, 0.96, 0.9), size=2.0):
        ld = bpy.data.lights.new(name, type=ltype)
        ld.energy = energy
        ld.color = color
        if ltype == 'AREA':
            ld.size = size
        lo = bpy.data.objects.new(name, ld)
        bpy.context.collection.objects.link(lo)
        lo.location = Vector(loc)
        lo.rotation_euler = Euler(rot, 'XYZ')

    add_light("Key", 'AREA', (3.2, 3.6, 4.2), (0.65, 0.25, 2.3), 380, (1.0, 0.94, 0.84), 3.0)
    add_light("Fill", 'AREA', (-3.8, 2.2, 2.4), (0.85, -0.35, -1.8), 160, (0.78, 0.88, 1.0), 3.5)
    add_light("Rim", 'AREA', (0.0, -4.2, 3.0), (-0.95, 0.0, 0.0), 190, (1.0, 0.92, 0.80), 2.5)

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_data.lens = 45
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    for tag, cam_pos, target_pos, lens in views:
        cam_data.lens = lens
        cam_obj.location = Vector(cam_pos)
        direction = Vector(target_pos) - Vector(cam_pos)
        cam_obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
        out_path = os.path.join(out_dir, f"{prefix}_{tag}.png")
        scene.render.filepath = out_path
        bpy.ops.render.render(write_still=True)
        print(f"  [PNG] {out_path}")


# ==============================================================================
# 1. AUTHENTIC CANADIAN MUSKOKA / ADIRONDACK CHAIR (muskoka_chair.glb)
#    Coordinate frame: +Y = front of chair, -Y = back, Z = 0 = ground.
#    Every joint solved parametrically so zero gaps or inverted slopes exist!
# ==============================================================================
def build_muskoka_chair(preview_dir=None):
    clear_scene()

    # Poly Haven wood_planks PBR (pure white base so Three.js tintChairWood tints cleanly & vividly!)
    wood = make_pbr_mat("ChairWood", (1.0, 1.0, 1.0, 1.0), roughness=0.70,
                        tex_folder="wood_planks", uv_scale=1.15)
    bolt_mat = make_pbr_mat("HardwareBolt", (0.28, 0.29, 0.31, 1.0), roughness=0.38, metallic=0.82)

    # ------------------------------------------------------------------
    # Shared ergonomic seat curve z = seat_top_z(y) for y in [-0.25, +0.34]
    # Rises smoothly from rear low (-0.22, 0.175) up to front (+0.34, 0.370)
    # ------------------------------------------------------------------
    def seat_top_z(y):
        u = max(0.0, min(1.0, (y - (-0.25)) / (0.34 - (-0.25))))
        return 0.162 + 0.206 * u + 0.017 * math.sin(u * math.pi)

    def seat_slope_rad(y):
        eps = 0.005
        dz = seat_top_z(y + eps) - seat_top_z(y - eps)
        return math.atan2(dz, 2.0 * eps)  # POSITIVE -> +Y rises UP!

    # ------------------------------------------------------------------
    # 1. TWO SCULPTED SLOPED SIDE RUNNERS (Rear Legs) grounded flat at Z=0
    # ------------------------------------------------------------------
    runner_pts = [
        (-0.46, 0.000),   # rear heel bottom (dead flat on ground!)
        (-0.31, 0.000),   # front of ground contact footprint
        (-0.14, 0.088),
        (+0.06, 0.180),
        (+0.24, 0.252),
        (+0.338, 0.278),  # front underside resting inside vertical front leg
    ]
    # Top seat-supporting curve sampled backward from front (+0.338) to rear (-0.25)
    for k in range(11):
        yy = 0.338 - (k / 10.0) * (0.338 - (-0.25))
        runner_pts.append((yy, seat_top_z(yy)))
    # Smooth tapered rear leg top edge back down to rounded heel
    runner_pts.extend([
        (-0.32, 0.134),
        (-0.41, 0.094),
        (-0.46, 0.066),
    ])

    runner_x = 0.285
    runner_thick = 0.036
    for side in (-1, 1):
        cx = side * runner_x
        create_extruded_profile(
            f"Runner_{'L' if side < 0 else 'R'}",
            runner_pts,
            axis='X',
            c_min=cx - runner_thick * 0.5,
            c_max=cx + runner_thick * 0.5,
            bevel=0.0045,
            segs=2,
            mat=wood,
            uv_scale=1.2,
            grain_axis='Y',
        )

    # ------------------------------------------------------------------
    # 2. TWO VERTICAL FRONT LEGS bolted flush onto outside of runners
    #    Planted solidly on Z=0.000 up to armrest underside Z=0.556
    # ------------------------------------------------------------------
    front_leg_x_inner = 0.300   # 3 mm solid lap overlap with runner outer face (0.303)
    front_leg_x_outer = 0.340   # 4.0 cm sturdy cedar front leg
    front_leg_h = 0.556
    for side in (-1, 1):
        lx = side * ((front_leg_x_inner + front_leg_x_outer) * 0.5)
        tag = 'L' if side < 0 else 'R'
        create_beveled_box(
            f"FrontLeg_{tag}",
            (front_leg_x_outer - front_leg_x_inner, 0.092, front_leg_h),
            loc=(lx, 0.300, front_leg_h * 0.5),
            bevel=0.006,
            segs=2,
            mat=wood,
            uv_scale=1.2,
            grain_axis='Z',
        )
        # Subtle carriage bolts locking front leg to sloped side runner
        for bz in (0.300, 0.338):
            create_cylinder(
                f"Bolt_{tag}_{bz:.2f}",
                0.009, 0.007, 0.010, segs=12,
                loc=(side * (front_leg_x_outer + 0.002), 0.300, bz),
                rot=(0, side * math.pi * 0.5, 0),
                mat=bolt_mat,
            )

    # ------------------------------------------------------------------
    # 3. FRONT SEAT APRON (structural cross-beam between runners/legs)
    # ------------------------------------------------------------------
    create_beveled_box(
        "FrontSeatApron",
        (0.604, 0.036, 0.080),
        loc=(0.0, 0.324, 0.320),
        bevel=0.005,
        segs=2,
        mat=wood,
        uv_scale=1.2,
        grain_axis='X',
    )

    # ------------------------------------------------------------------
    # 4. SIX ERGONOMIC CURVED SEAT SLATS lying DIRECTLY ON TOP OF runners
    #    Slats 0..4 follow exact runner slope; Slat 5 forms rounded waterfall lip!
    # ------------------------------------------------------------------
    slat_thick = 0.023
    slat_ys = [-0.205, -0.098, 0.009, 0.116, 0.222]
    for idx, yc in enumerate(slat_ys):
        ang = seat_slope_rad(yc)
        zt = seat_top_z(yc)
        # Bottom face embedded 2.5 mm cleanly into runner top -> ZERO gap!
        normal_off = slat_thick * 0.5 - 0.0025
        cy = yc - math.sin(ang) * normal_off
        cz = zt + math.cos(ang) * normal_off
        # Slats behind front legs span outer edge of runners; frontmost nestle cleanly between legs
        slat_w = 0.606 if yc < 0.19 else 0.598
        create_beveled_box(
            f"SeatSlat_{idx}",
            (slat_w, 0.090, slat_thick),
            loc=(0.0, cy, cz),
            rot=(ang, 0.0, 0.0),  # +ang rotates +Y UP to match runner slope!
            bevel=0.005,
            segs=2,
            mat=wood,
            uv_scale=1.2,
            grain_axis='X',
        )

    # Slat 5: Sculpted rounded front waterfall lip capping the runner front & apron
    wf_pts = [
        (0.280, seat_top_z(0.280) - 0.002),
        (0.328, seat_top_z(0.328) - 0.002),
        (0.348, 0.354),
        (0.362, 0.336),
        (0.376, 0.344),
        (0.374, 0.366),
        (0.358, 0.386),
        (0.334, 0.393),
        (0.298, seat_top_z(0.298) + slat_thick - 0.002),
        (0.275, seat_top_z(0.275) + slat_thick - 0.002),
    ]
    create_extruded_profile(
        "SeatSlat_5_Waterfall",
        wf_pts,
        axis='X',
        c_min=-0.299,
        c_max=+0.299,
        bevel=0.0045,
        segs=2,
        mat=wood,
        uv_scale=1.2,
        grain_axis='X',
    )

    # ------------------------------------------------------------------
    # 5. BACKREST FRAME: Parametric 24 deg recline + concave lumbar curve
    #    Shared by Lower Rail, Upper Rail, Rear Side-Posts, and ALL 7 Slats!
    # ------------------------------------------------------------------
    recline = math.radians(24.0)
    y0, z0 = -0.256, 0.168
    up_y, up_z = -math.sin(recline), math.cos(recline)    # UP & BACKWARD along backrest
    fwd_y, fwd_z = math.cos(recline), math.sin(recline)   # FORWARD normal toward sitter

    def curve_fwd(x):
        # Gentle ergonomic lumbar concavity across X (outer edges wrap slightly forward)
        u = min(1.35, abs(x) / 0.285)
        return 0.036 * (u * u)

    def backrest_pt(x, s, n):
        return (
            x,
            y0 + s * up_y + n * fwd_y,
            z0 + s * up_z + n * fwd_z,
        )

    def create_curved_rail(name, x_min, x_max, s_bot, s_top, n_back, n_front, segs_x=16):
        """Builds a solid curved cedar cross-rail following exact curve_fwd(x)."""
        mesh = bpy.data.meshes.new(name)
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()

        rings = []
        for i in range(segs_x + 1):
            fx = x_min + (i / segs_x) * (x_max - x_min)
            cf = curve_fwd(fx)
            r = [
                bm.verts.new(backrest_pt(fx, s_bot, cf + n_back)),
                bm.verts.new(backrest_pt(fx, s_bot, cf + n_front)),
                bm.verts.new(backrest_pt(fx, s_top, cf + n_front)),
                bm.verts.new(backrest_pt(fx, s_top, cf + n_back)),
            ]
            rings.append(r)

        for i in range(segs_x):
            r0, r1 = rings[i], rings[i + 1]
            for j in range(4):
                jn = (j + 1) % 4
                bm.faces.new((r0[j], r1[j], r1[jn], r0[jn]))
        bm.faces.new(list(reversed(rings[0])))
        bm.faces.new(rings[-1])

        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=0.004, segments=2,
                        affect='EDGES', clamp_overlap=True)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(mesh)
        bm.free()
        add_box_uv(obj, 1.2, grain_axis='X')
        set_smooth(obj)
        obj.data.materials.append(wood)
        return obj

    # Lower backrest cross-rail bridging both side runners solidly at seat back
    create_curved_rail("BackRailLower", -0.296, 0.296, s_bot=-0.015, s_top=0.062,
                       n_back=-0.036, n_front=0.002, segs_x=14)

    # Upper curved backrest rail at armrest underside height (z ~ 0.515..0.556)
    # Extends wide (-0.392..+0.392) so BOTH paddle armrests bolt solidly right onto its ends!
    upper_s = (0.554 - z0) / up_z  # ~0.4225 -> top face lands dead-flush under armrests!
    # Build horizontal-top upper rail curving smoothly in (X, Y) so armrest bottoms sit flat on it
    mesh_u = bpy.data.meshes.new("BackRailUpper")
    obj_u = bpy.data.objects.new("BackRailUpper", mesh_u)
    bpy.context.collection.objects.link(obj_u)
    bm_u = bmesh.new()
    segs_u = 20
    rings_u = []
    for i in range(segs_u + 1):
        fx = -0.394 + (i / segs_u) * 0.788
        # Front face matches backrest curve right at upper_s, clamped gracefully on outer wings
        cf = curve_fwd(min(0.32, abs(fx)))
        y_front = y0 + upper_s * up_y + (cf + 0.003) * fwd_y
        y_back = y_front - 0.044
        z_bot_u = 0.510
        z_top_u = 0.558  # embeds 4 mm cleanly into armrest underside (0.554)!
        rings_u.append([
            bm_u.verts.new((fx, y_back, z_bot_u)),
            bm_u.verts.new((fx, y_front, z_bot_u)),
            bm_u.verts.new((fx, y_front, z_top_u)),
            bm_u.verts.new((fx, y_back, z_top_u)),
        ])
    for i in range(segs_u):
        r0, r1 = rings_u[i], rings_u[i + 1]
        for j in range(4):
            jn = (j + 1) % 4
            bm_u.faces.new((r0[j], r1[j], r1[jn], r0[jn]))
    bm_u.faces.new(list(reversed(rings_u[0])))
    bm_u.faces.new(rings_u[-1])
    bmesh.ops.recalc_face_normals(bm_u, faces=bm_u.faces)
    bmesh.ops.bevel(bm_u, geom=list(bm_u.edges), offset=0.004, segments=2,
                    affect='EDGES', clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm_u, faces=bm_u.faces)
    bm_u.to_mesh(mesh_u)
    bm_u.free()
    add_box_uv(obj_u, 1.2, grain_axis='X')
    set_smooth(obj_u)
    obj_u.data.materials.append(wood)

    # Two structural rear backrest upright side-stays linking each side runner up to BackRailUpper!
    for side in (-1, 1):
        tag = 'L' if side < 0 else 'R'
        post_x = side * 0.285
        cf_p = curve_fwd(0.285)
        y_top_front = y0 + upper_s * up_y + cf_p * fwd_y - 0.006
        stay_pts = [
            (-0.375, 0.090),
            (-0.315, 0.115),
            (y_top_front, 0.545),
            (y_top_front - 0.044, 0.545),
        ]
        create_extruded_profile(
            f"BackStay_{tag}",
            stay_pts,
            axis='X',
            c_min=post_x - 0.017,
            c_max=post_x + 0.017,
            bevel=0.004,
            segs=2,
            mat=wood,
            uv_scale=1.2,
            grain_axis='Z',
        )

    # ------------------------------------------------------------------
    # 6. SEVEN FANNED SCALLOPED BACKREST SLATS anchored flush to both rails
    # ------------------------------------------------------------------
    for i in range(7):
        k = i - 3         # -3 .. +3
        u = k / 3.0       # -1 .. +1
        x_bot = k * 0.065
        x_top = k * 0.094
        hw_bot = 0.0275
        hw_top = 0.0390
        slat_len = 0.840 - 0.145 * (u * u)  # classic arched shell crown!
        arch_h = 0.044

        mesh_s = bpy.data.meshes.new(f"BackSlat_{i}")
        obj_s = bpy.data.objects.new(f"BackSlat_{i}", mesh_s)
        bpy.context.collection.objects.link(obj_s)
        bm_s = bmesh.new()

        # Parametric stations along slat height s (dense near scalloped top arch)
        s_stations = [
            0.00, 0.06, 0.18, 0.30, upper_s, 0.54,
            slat_len - arch_h,
            slat_len - arch_h * 0.65,
            slat_len - arch_h * 0.32,
            slat_len - arch_h * 0.10,
            slat_len,
        ]
        n_back = -0.002   # embeds 2 mm into both lower & upper cross-rails -> ZERO gaps!
        n_front = 0.019   # 21 mm thick slat

        rings_s = []
        for s_val in s_stations:
            t = max(0.0, min(1.0, s_val / slat_len))
            cx = x_bot + (x_top - x_bot) * t
            hw = hw_bot + (hw_top - hw_bot) * t
            if s_val > slat_len - arch_h:
                arch_t = min(1.0, (s_val - (slat_len - arch_h)) / arch_h)
                hw *= max(0.24, math.sqrt(max(0.0, 1.0 - arch_t * arch_t)))
            xl = cx - hw
            xr = cx + hw
            cfl = curve_fwd(xl)
            cfr = curve_fwd(xr)
            rings_s.append([
                bm_s.verts.new(backrest_pt(xl, s_val, cfl + n_back)),
                bm_s.verts.new(backrest_pt(xr, s_val, cfr + n_back)),
                bm_s.verts.new(backrest_pt(xr, s_val, cfr + n_front)),
                bm_s.verts.new(backrest_pt(xl, s_val, cfl + n_front)),
            ])

        for si in range(len(rings_s) - 1):
            r0, r1 = rings_s[si], rings_s[si + 1]
            for j in range(4):
                jn = (j + 1) % 4
                bm_s.faces.new((r0[j], r0[jn], r1[jn], r1[j]))
        bm_s.faces.new(rings_s[0])
        bm_s.faces.new(list(reversed(rings_s[-1])))

        bmesh.ops.recalc_face_normals(bm_s, faces=bm_s.faces)
        bmesh.ops.bevel(bm_s, geom=list(bm_s.edges), offset=0.004, segments=2,
                        affect='EDGES', clamp_overlap=True)
        bmesh.ops.recalc_face_normals(bm_s, faces=bm_s.faces)
        bm_s.to_mesh(mesh_s)
        bm_s.free()
        add_box_uv(obj_s, 1.2, grain_axis='Z')
        set_smooth(obj_s)
        obj_s.data.materials.append(wood)

    # ------------------------------------------------------------------
    # 7. TWO WIDE SCULPTED PADDLE ARMRESTS + UNDER-ARM SUPPORT GUSSETS
    #    Rest dead-flat on top of FrontLeg (Z=0.556) AND BackRailUpper (Z=0.558)!
    # ------------------------------------------------------------------
    arm_z_bot = 0.552
    arm_z_top = 0.580
    # Right armrest (+X) sculpted paddle outline in (X, Y)
    arm_right_pts = [
        (0.308, -0.450),  # rear inner corner resting solidly on BackRailUpper
        (0.398, -0.450),  # rear outer corner
        (0.410, -0.180),
        (0.424, +0.160),  # wide drink-resting front paddle outer contour
        (0.422, +0.310),
        (0.402, +0.378),
        (0.362, +0.416),  # rounded front paddle nose
        (0.302, +0.416),
        (0.264, +0.376),
        (0.252, +0.295),  # inner front curve clearing front seat
        (0.268, +0.040),
        (0.294, -0.210),
        (0.306, -0.365),  # clean notch outside outer fanned backrest slat
    ]

    for side in (-1, 1):
        tag = 'L' if side < 0 else 'R'
        pts = [(side * p[0], p[1]) for p in arm_right_pts]
        if side < 0:
            pts = list(reversed(pts))
        create_extruded_profile(
            f"Armrest_{tag}",
            pts,
            axis='Z',
            c_min=arm_z_bot,
            c_max=arm_z_top,
            bevel=0.0055,
            segs=2,
            mat=wood,
            uv_scale=1.2,
            grain_axis='Y',
        )

        # Curved under-arm corbel support gusset bracing outer paddle onto front leg
        gusset_pts = [
            (side * 0.336, 0.412),
            (side * 0.336, 0.556),
            (side * 0.408, 0.556),
            (side * 0.402, 0.515),
            (side * 0.384, 0.472),
            (side * 0.362, 0.436),
        ]
        if side < 0:
            gusset_pts = list(reversed(gusset_pts))
        create_extruded_profile(
            f"ArmGusset_{tag}",
            gusset_pts,
            axis='Y',
            c_min=0.278,
            c_max=0.322,
            bevel=0.004,
            segs=2,
            mat=wood,
            uv_scale=1.2,
            grain_axis='Z',
        )

    # Verify exact ground contact min_z == 0.000
    min_z, max_z = compute_scene_z_bounds()
    print(f"  [CHECK] muskoka_chair bounds: min_z={min_z:.5f}, max_z={max_z:.5f}")
    if abs(min_z) > 1e-4:
        for obj in bpy.context.scene.objects:
            if obj.type == 'MESH' and obj.parent is None:
                obj.location.z -= min_z
        min_z, max_z = compute_scene_z_bounds()
        print(f"  [CHECK] muskoka_chair grounded: min_z={min_z:.5f}, max_z={max_z:.5f}")

    export_glb("muskoka_chair.glb")

    if preview_dir:
        render_studio_views(
            views=[
                ("front34", (1.35, 1.45, 1.05), (0.0, -0.05, 0.42), 45),
                ("side", (1.85, -0.05, 0.48), (0.0, -0.05, 0.42), 50),
                ("rear34", (-1.35, -1.45, 1.05), (0.0, -0.05, 0.44), 45),
            ],
            out_dir=preview_dir,
            prefix="muskoka_chair",
        )


# ==============================================================================
# 2. CANADIAN LAKESIDE TIMBER COTTAGE (cottage.glb)
#    Ported cleanly from blender_build_assets.py with ZERO front-door or window
#    coplanar z-fighting: real perimeter door casing, staggered door leaf / glass
#    / crisp inner muntin bars, and proud window clearance from log walls!
# ==============================================================================
def build_cottage(preview_dir=None):
    clear_scene()

    timber = make_pbr_mat("TimberWalls", (0.82, 0.68, 0.54, 1), roughness=0.84,
                          tex_folder="wood_planks", uv_scale=0.55)
    trim_wood = make_pbr_mat("TrimWood", (0.32, 0.22, 0.14, 1), roughness=0.78,
                             tex_folder="wood_planks", uv_scale=0.9)
    porch_deck = make_pbr_mat("PorchDeck", (0.68, 0.56, 0.44, 1), roughness=0.82,
                              tex_folder="wood_planks", uv_scale=0.7)
    shingles = make_pbr_mat("RoofShingles", (0.65, 0.68, 0.72, 1), roughness=0.85,
                            tex_folder="shingles", uv_scale=0.6)
    stone = make_pbr_mat("ChimneyStone", (0.85, 0.84, 0.82, 1), roughness=0.9,
                         tex_folder="rock", uv_scale=0.8)
    window_trim = make_pbr_mat("WindowTrim", (0.92, 0.90, 0.85, 1), roughness=0.5)
    window_glow = make_pbr_mat("WindowGlow", (1.0, 0.84, 0.48, 1), roughness=0.15,
                               emission=(1.0, 0.68, 0.25, 1), emission_strength=2.8)
    door_mat = make_pbr_mat("CabinDoor", (0.38, 0.16, 0.10, 1), roughness=0.65,
                            tex_folder="wood_planks", uv_scale=1.2)
    door_panel_mat = make_pbr_mat("CabinDoorPanel", (0.30, 0.12, 0.08, 1), roughness=0.72,
                                  tex_folder="wood_planks", uv_scale=1.35)
    brass = make_pbr_mat("Brass", (0.85, 0.68, 0.28, 1), roughness=0.25, metallic=0.9)

    # Stone foundation plinth
    create_beveled_box("Foundation", (5.8, 6.2, 0.48), (0.55, 0, 0.24), bevel=0.03,
                       mat=stone, uv_scale=0.45)

    # Main timber cabin walls (even courses end at x = +1.96, y = ±2.96)
    courses = 10
    wall_h = 2.75
    course_h = wall_h / courses
    for c in range(courses):
        z = 0.48 + (c + 0.5) * course_h
        over = 0.12 if c % 2 == 0 else 0.06
        create_beveled_box(f"LogCourse_{c}", (4.2 + over, 5.8 + over, course_h * 0.96),
                           (-0.2, 0, z), bevel=0.035, segs=2, mat=timber, uv_scale=0.4)

    # Gable triangular end walls (tucked cleanly beneath both RoofRear & RoofFront slopes!)
    for side_y in (-2.86, 2.86):
        mesh = bpy.data.meshes.new(f"Gable_{side_y}")
        obj = bpy.data.objects.new(f"Gable_{side_y}", mesh)
        bpy.context.collection.objects.link(obj)
        bm = bmesh.new()
        v1 = bm.verts.new((-2.22, -0.1, 3.18))
        v2 = bm.verts.new((1.84, -0.1, 3.18))
        v3 = bm.verts.new((-0.2, -0.1, 4.70))
        v4 = bm.verts.new((-2.22, 0.1, 3.18))
        v5 = bm.verts.new((1.84, 0.1, 3.18))
        v6 = bm.verts.new((-0.2, 0.1, 4.70))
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

    # Overhanging shingled pitched roof + ridge cap
    roof_pitch = 0.72
    create_beveled_box("RoofRear", (3.25, 6.75, 0.16), (-1.45, 0, 4.18), (0, -roof_pitch, 0),
                       bevel=0.02, mat=shingles, uv_scale=0.55)
    create_beveled_box("RoofFront", (4.55, 6.75, 0.16), (1.35, 0, 3.88), (0, 0.56, 0),
                       bevel=0.02, mat=shingles, uv_scale=0.55)
    create_beveled_box("RidgeCap", (0.28, 6.82, 0.18), (-0.2, 0, 5.26), bevel=0.03,
                       mat=trim_wood, uv_scale=0.5)

    # Covered front porch deck planks, posts, railings & steps facing +X
    for i in range(11):
        px = 1.98 + i * 0.165
        create_beveled_box(f"PorchPlank_{i}", (0.15, 6.1, 0.055), (px, 0, 0.51),
                           bevel=0.008, mat=porch_deck, uv_scale=0.6)

    for py in (-2.85, -0.95, 0.95, 2.85):
        create_beveled_box(f"PorchPost_{py}", (0.14, 0.14, 2.35), (3.55, py, 1.68),
                           bevel=0.015, mat=trim_wood)

    create_beveled_box("PorchHeader", (0.18, 6.0, 0.2), (3.55, 0, 2.88),
                       bevel=0.015, mat=trim_wood)
    for ry in (-1.9, 1.9):
        create_beveled_box(f"FrontRailTop_{ry}", (0.09, 1.88, 0.07), (3.55, ry, 1.38),
                           bevel=0.01, mat=trim_wood)
        create_beveled_box(f"FrontRailBot_{ry}", (0.07, 1.88, 0.06), (3.55, ry, 0.72),
                           bevel=0.01, mat=trim_wood)
        for b in range(6):
            by = ry - 0.75 + b * 0.3
            create_beveled_box(f"Baluster_{ry}_{b}", (0.045, 0.045, 0.64), (3.55, by, 1.05),
                               bevel=0.005, mat=trim_wood)

    for st in range(3):
        create_beveled_box(f"Step_{st}", (0.34, 1.8, 0.14), (3.82 + st * 0.32, 0, 0.38 - st * 0.14),
                           bevel=0.01, mat=porch_deck)

    # River-stone fireplace chimney
    create_beveled_box("ChimneyBase", (0.95, 1.15, 3.8), (-0.4, -2.95, 1.9), bevel=0.05,
                       mat=stone, uv_scale=0.55)
    create_beveled_box("ChimneyTop", (0.76, 0.92, 2.5), (-0.4, -2.95, 4.75), bevel=0.04,
                       mat=stone, uv_scale=0.55)
    create_beveled_box("ChimneyCap", (0.92, 1.08, 0.1), (-0.4, -2.95, 6.02), bevel=0.02,
                       mat=stone)

    # Multi-pane windows with generous proud clearance from log walls (zero z-fighting!)
    def add_window(wx, wy, wz, rot_z=0.0, w=1.15, h=1.08):
        piv = bpy.data.objects.new(f"Win_{wx}_{wy}", None)
        bpy.context.collection.objects.link(piv)
        piv.location = Vector((wx, wy, wz))
        piv.rotation_euler = Euler((0, 0, rot_z), 'XYZ')
        # Glass front face at local x = +0.025 (4.0 cm proud of log wall at 1.96/2.96!)
        create_beveled_box("Glass", (0.05, w - 0.12, h - 0.12), (0.0, 0, 0),
                           bevel=0.002, mat=window_glow, parent=piv)
        # Outer white trim frame (side jambs butt cleanly between top & bottom — zero corner coplanar overlap!)
        create_beveled_box("FrameT", (0.14, w + 0.10, 0.09), (0.025, 0, h / 2),
                           bevel=0.01, mat=window_trim, parent=piv)
        create_beveled_box("FrameB", (0.18, w + 0.16, 0.09), (0.045, 0, -h / 2),
                           bevel=0.01, mat=window_trim, parent=piv)
        create_beveled_box("FrameL", (0.132, 0.09, h - 0.09), (0.022, -w / 2, 0),
                           bevel=0.01, mat=window_trim, parent=piv)
        create_beveled_box("FrameR", (0.132, 0.09, h - 0.09), (0.022, w / 2, 0),
                           bevel=0.01, mat=window_trim, parent=piv)
        # Proud mullion crossbars staggered 3 mm at center intersection (zero coplanar crossing!)
        create_beveled_box("MulV", (0.068, 0.044, h - 0.09), (0.039, 0, 0),
                           bevel=0.005, mat=window_trim, parent=piv)
        create_beveled_box("MulH", (0.064, w - 0.09, 0.044), (0.036, 0, 0),
                           bevel=0.005, mat=window_trim, parent=piv)

    add_window(1.975, -1.75, 1.85, 0.0, 1.18, 1.12)
    add_window(1.975, 1.75, 1.85, 0.0, 1.18, 1.12)
    add_window(-0.2, 2.975, 1.85, math.pi / 2, 1.25, 1.12)
    add_window(-0.2, 2.975, 3.88, math.pi / 2, 0.85, 0.85)

    # ------------------------------------------------------------------
    # FRONT CABIN DOOR — ZERO COPLANAR Z-FIGHTING!
    # Cleanly layered along +X past log wall (x=1.96):
    #   1. DoorLeaf          x = 1.94 .. 2.00  (center 1.97, thick 0.06)
    #   2. Perimeter Casing  x = 1.94 .. 2.06  (separate jambs/header/sill — NEVER covers DoorLeaf!)
    #   3. Lower Panel Trim  x = 1.995 .. 2.018 (proud relief panel on lower door)
    #   4. DoorGlass         x = 2.005 .. 2.025 (center 2.015, thick 0.02 — 15 mm proud of DoorLeaf!)
    #   5. DoorGlass Sash & Inner Muntins x = 2.015 .. 2.042 (17 mm proud of DoorGlass!)
    #   6. Brass Escutcheon & DoorKnob    x = 2.01 .. 2.09
    # ------------------------------------------------------------------
    # 1. Solid timber door leaf
    create_beveled_box("DoorLeaf", (0.06, 0.98, 2.08), (1.97, 0, 1.59),
                       bevel=0.008, mat=door_mat)

    # 2. Separate perimeter white casing (left/right jambs butt cleanly between threshold & top header!)
    create_beveled_box("DoorFrameL", (0.114, 0.10, 2.04), (1.997, -0.535, 1.605),
                       bevel=0.009, mat=window_trim)
    create_beveled_box("DoorFrameR", (0.114, 0.10, 2.04), (1.997, +0.535, 1.605),
                       bevel=0.009, mat=window_trim)
    create_beveled_box("DoorFrameTop", (0.13, 1.20, 0.11), (2.005, 0.0, 2.68),
                       bevel=0.010, mat=window_trim)
    create_beveled_box("DoorThreshold", (0.16, 1.18, 0.06), (2.02, 0.0, 0.555),
                       bevel=0.008, mat=trim_wood)

    # 3. Lower decorative recessed-style raised wood panel on door leaf
    create_beveled_box("DoorLowerPanel", (0.022, 0.64, 0.72), (2.007, 0, 1.08),
                       bevel=0.006, mat=door_panel_mat)

    # 4. Proud warm glowing upper door glass pane (ZERO coplanar overlap with DoorLeaf!)
    create_beveled_box("DoorGlass", (0.020, 0.56, 0.66), (2.015, 0, 2.06),
                       bevel=0.002, mat=window_glow)

    # 5. Distinct perimeter sash frame + staggered inner muntin crossbars proud of DoorGlass
    create_beveled_box("DoorGlassTrimT", (0.028, 0.624, 0.042), (2.029, 0, 2.40),
                       bevel=0.004, mat=window_trim)
    create_beveled_box("DoorGlassTrimB", (0.028, 0.624, 0.042), (2.029, 0, 1.72),
                       bevel=0.004, mat=window_trim)
    create_beveled_box("DoorGlassTrimL", (0.024, 0.042, 0.64), (2.027, -0.29, 2.06),
                       bevel=0.004, mat=window_trim)
    create_beveled_box("DoorGlassTrimR", (0.024, 0.042, 0.64), (2.027, +0.29, 2.06),
                       bevel=0.004, mat=window_trim)
    # Inner muntins (4-pane cottage door window, staggered 2 mm at cross!)
    create_beveled_box("DoorMuntinV", (0.022, 0.028, 0.64), (2.033, 0, 2.06),
                       bevel=0.003, mat=window_trim)
    create_beveled_box("DoorMuntinH", (0.020, 0.56, 0.028), (2.030, 0, 2.06),
                       bevel=0.003, mat=window_trim)

    # 6. Brass backplate & doorknob well clear of door face
    create_beveled_box("DoorKnobPlate", (0.016, 0.055, 0.14), (2.008, 0.36, 1.48),
                       bevel=0.004, mat=brass)
    create_cylinder("DoorKnobStem", 0.014, 0.014, 0.055, 10, (2.042, 0.36, 1.48),
                    (0, math.pi / 2, 0), mat=brass)
    create_cylinder("DoorKnob", 0.034, 0.032, 0.034, 14, (2.075, 0.36, 1.48),
                    (0, math.pi / 2, 0), mat=brass)

    # Warm porch sconce lantern next to door
    create_beveled_box("PorchLightMount", (0.05, 0.12, 0.18), (1.985, 0.78, 2.28),
                       bevel=0.008, mat=trim_wood)
    create_beveled_box("PorchLight", (0.14, 0.14, 0.24), (2.08, 0.78, 2.28),
                       bevel=0.02, mat=window_glow)

    export_glb("cottage.glb")

    if preview_dir:
        render_studio_views(
            views=[
                ("door_closeup", (5.6, 0.9, 1.95), (2.0, 0.0, 1.70), 50),
                ("front34", (8.8, 5.2, 3.6), (0.8, 0.0, 2.0), 38),
            ],
            out_dir=preview_dir,
            prefix="cottage",
            ground_size=18.0,
        )


def main():
    preview_dir = parse_preview_dir()
    print("=== Building HolyBoard Props (Blender 4.5 LTS) ===")
    build_muskoka_chair(preview_dir=preview_dir)
    build_cottage(preview_dir=preview_dir)
    print("=== Done exporting muskoka_chair.glb & cottage.glb! ===")


if __name__ == "__main__":
    main()
