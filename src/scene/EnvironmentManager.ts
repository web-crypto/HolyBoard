import * as THREE from 'three';
import { Tree } from '@dgreenheck/ez-tree';
import { Water } from 'three/examples/jsm/objects/Water.js';
import {
  BOARD_LENGTH,
  BOARD_WIDTH,
  NORTH_BOARD_Z,
  SOUTH_BOARD_Z,
} from '../game/constants';
import type { ThemeId } from '../game/types';
import type { HolyBoardAssets } from './AssetLoader';

interface SmokeParticle {
  sprite: THREE.Sprite;
  origin: THREE.Vector3;
  age: number;
  maxAge: number;
  driftX: number;
  driftZ: number;
  riseSpeed: number;
  baseScale: number;
  maxScale: number;
  maxOpacity: number;
  rotSpeed: number;
}

interface FlameBill {
  sprite: THREE.Sprite;
  offsetX: number;
  offsetZ: number;
  phase: number;
  speed: number;
  baseW: number;
  baseH: number;
  baseY: number;
}

interface EmberParticle {
  x: number;
  y: number;
  z: number;
  vy: number;
  phase: number;
  radius: number;
  life: number;
  maxLife: number;
}

export interface EnvironmentUpdateCallbacks {
  onNightModeChanged?: (isNight: boolean) => void;
}

const WATER_LEVEL = -0.14;
const BONFIRE_POS = new THREE.Vector3(-0.92, 0, -4.65);

/**
 * Deterministic terrain elevation query for the Cottage Lakeside beach & across-the-lake pine ridge.
 * Guaranteed completely flat (y = 0) across the playable HolyBoard court so physics & boards sit flush.
 */
export function getCottageTerrainHeight(x: number, z: number): number {
  // Across-the-lake distant pine-covered rocky shoreline peninsula (ensures NO pines ever stand in water!)
  const northIsland = z < -14.5 ? Math.min(1, (-14.5 - z) / 8.5) : 0;
  const eastIsland = x > 14.5 ? Math.min(1, (x - 14.5) / 8.5) : 0;
  const farShore = Math.max(northIsland, eastIsland);
  if (farShore > 0) {
    const hill =
      Math.sin(x * 0.16 + 0.5) * 0.7 +
      Math.cos(z * 0.14 - 0.8) * 0.6 +
      Math.sin((x + z) * 0.08) * 0.5;
    return -0.65 + farShore * (2.6 + Math.max(0, hill));
  }

  // Playable sandy beach peninsula sloping gently into the reflective lake on +X > 2.0 and -Z < -5.2
  const rightDrop = x > 2.05 ? Math.min(1, (x - 2.05) / 4.8) : 0;
  const northDrop = z < -5.35 ? Math.min(1, (-5.35 - z) / 4.8) : 0;
  const waterDip = Math.max(rightDrop, northDrop);
  if (waterDip > 0) {
    return -waterDip * waterDip * 1.35;
  }

  // Gentle pine bluff rising behind the cottage on the left (-X < -4.2)
  if (x < -4.2) {
    const t = Math.min(1, (-4.2 - x) / 7.5);
    return t * 0.95 + Math.sin(z * 0.35) * 0.14 * t;
  }
  return 0;
}

export class EnvironmentManager {
  private scene: THREE.Scene;
  private assets: HolyBoardAssets;
  private callbacks: EnvironmentUpdateCallbacks;

  public currentTheme: ThemeId = 'golden';

  // Core lighting
  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private fillLight: THREE.DirectionalLight;
  private bonfireLight: THREE.PointLight;
  private porchLight: THREE.PointLight;
  private stringLights: THREE.PointLight[] = [];

  // World root groups
  private backyardGroup = new THREE.Group();
  private cottageGroup = new THREE.Group();
  private grassUniformTime = { value: 0 };

  // Dynamic visual actors
  private animatedTrees: Tree[] = [];
  private stringBulbMat!: THREE.MeshStandardMaterial;
  private firefliesPoints!: THREE.Points;
  private fireflyBasePositions!: Float32Array;
  private goldenDustPoints!: THREE.Points;
  private nightStarsPoints!: THREE.Points;

  // Smoke & volumetric fire systems (billboard sprites — zero cones/spheres!)
  private bbqSmokeParticles: SmokeParticle[] = [];
  private bonfireSmokeParticles: SmokeParticle[] = [];
  private flameBillboards: FlameBill[] = [];
  private emberPoints!: THREE.Points;
  private emberData: EmberParticle[] = [];
  private emberBedMesh: THREE.Mesh | null = null;

  // Cottage water & canoe
  private lakeWater!: Water;
  private canoeObj!: THREE.Object3D;

  private elapsed = 0;

  constructor(
    scene: THREE.Scene,
    assets: HolyBoardAssets,
    callbacks: EnvironmentUpdateCallbacks = {},
  ) {
    this.scene = scene;
    this.assets = assets;
    this.callbacks = callbacks;

    // --- Core Physically Tuned Lights ---
    this.hemiLight = new THREE.HemisphereLight(0xffdfb0, 0x354d2b, 0.72);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xffbe76, 3.0);
    this.sunLight.position.set(8, 8, -7);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 1;
    this.sunLight.shadow.camera.far = 34;
    const d = 7.4;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.00025;
    this.sunLight.shadow.normalBias = 0.016;
    this.scene.add(this.sunLight);

    this.fillLight = new THREE.DirectionalLight(0x88b4ff, 0.45);
    this.fillLight.position.set(-7, 6, 7);
    this.scene.add(this.fillLight);

    this.bonfireLight = new THREE.PointLight(0xff721c, 0, 22, 1.3);
    this.bonfireLight.position.set(BONFIRE_POS.x, 1.05, BONFIRE_POS.z);
    this.scene.add(this.bonfireLight);

    this.porchLight = new THREE.PointLight(0xffaa44, 0, 12, 1.5);
    this.porchLight.position.set(-3.8, 2.2, -1.6);
    this.scene.add(this.porchLight);

    this.buildBackyardWorld();
    this.buildCottageWorld();

    this.scene.add(this.backyardGroup);
    this.scene.add(this.cottageGroup);

    this.applyTheme('golden');
  }

  /** Returns exact ground Y at (x, z) for active theme (0 on backyard lawn, real beach height on cottage). */
  public getGroundHeight(x: number, z: number): number {
    return this.currentTheme === 'cottage' ? getCottageTerrainHeight(x, z) : 0;
  }

  private addContactShadow(
    parent: THREE.Object3D,
    x: number,
    y: number,
    z: number,
    w: number,
    d: number,
    opacity = 0.58,
  ): void {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, d),
      new THREE.MeshBasicMaterial({
        map: this.assets.sprites.contactShadow,
        transparent: true,
        opacity,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, y + 0.005, z);
    parent.add(m);
  }

  /** Creates a real branching ez-tree scaled cleanly to targetHeight meters with grounded min.y = 0! */
  private createEzTreeArchetype(
    presetName: string,
    targetHeight: number,
    seed: number,
  ): Tree {
    const tree = new Tree();
    tree.loadPreset(presetName);
    tree.options.seed = seed;
    // Keep mobile geometry nimble while preserving lush realistic branching silhouettes
    if (tree.options.leaves.count > 12) {
      tree.options.leaves.count = Math.min(tree.options.leaves.count, 10);
    }
    tree.generate();

    // Scale to realistic world meters & ground base cleanly at y = 0
    const box = new THREE.Box3().setFromObject(tree);
    const curH = Math.max(0.1, box.max.y - box.min.y);
    const scale = targetHeight / curH;
    tree.scale.setScalar(scale);
    tree.position.y = -box.min.y * scale;

    tree.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
    });
    return tree;
  }

  private cloneTreeArchetype(archetype: Tree, x: number, y: number, z: number, scaleJitter: number, rotY: number): THREE.Group {
    const clone = archetype.clone(true);
    const s = archetype.scale.x * scaleJitter;
    clone.scale.setScalar(s);
    clone.position.set(x, y - 0.06, z);
    clone.rotation.y = rotY;
    return clone;
  }

  // ============================================================================
  // BACKYARD WORLD (Golden Hour / Sunny BBQ / Night Glow)
  // ============================================================================
  private buildBackyardWorld(): void {
    const grassTex = this.assets.textures.grass;
    const plankTex = this.assets.textures.woodPlanks;

    // 1. Real Photoscanned Poly Haven Lush Summer Lawn with Anti-Tiling Macro Variation!
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x72ad58,
      map: grassTex.map,
      normalMap: grassTex.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: grassTex.roughnessMap,
      roughness: 0.94,
      metalness: 0.0,
    });
    groundMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          float patch1 = sin(vWorldPos.x * 0.27) * cos(vWorldPos.z * 0.31) * 0.5 + 0.5;
          float patch2 = sin(vWorldPos.x * 0.63 + vWorldPos.z * 0.49) * 0.5 + 0.5;
          float lawnVar = mix(0.84, 1.14, patch1 * 0.65 + patch2 * 0.35);
          diffuseColor.rgb *= vec3(lawnVar * 0.92, lawnVar * 1.08, lawnVar * 0.88);
          `,
        );
    };

    const groundMesh = new THREE.Mesh(new THREE.CircleGeometry(46, 56), groundMat);
    groundMesh.rotation.x = -Math.PI / 2;
    groundMesh.receiveShadow = true;
    this.backyardGroup.add(groundMesh);

    // 2. Lush Clustered 3-Blade Curved Grass Tufts (5,600 tufts = 16,800 natural leaning blades with root AO!)
    const tuftCount = 5600;
    const tuftGeo = this.createGrassTuftGeometry();
    const tuftMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.8,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    tuftMat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = this.grassUniformTime;
      shader.vertexShader =
        `uniform float uWindTime;\nvarying float vBladeH;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          vBladeH = clamp(position.y / 0.125, 0.0, 1.0);
          #ifdef USE_INSTANCING
            vec4 instWorld = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          #else
            vec4 instWorld = vec4(0.0, 0.0, 0.0, 1.0);
          #endif
          float gust = sin(uWindTime * 1.85 + instWorld.x * 0.68 + instWorld.z * 0.52) * 0.032
                     + sin(uWindTime * 3.4 + instWorld.z * 1.3) * 0.011;
          transformed.x += gust * vBladeH * vBladeH;
          transformed.z += gust * 0.55 * vBladeH * vBladeH;
          `,
        );
      shader.fragmentShader =
        `varying float vBladeH;\n` +
        shader.fragmentShader.replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          // Root-to-tip ambient occlusion so grass melts naturally into the lawn soil!
          float ao = mix(0.42, 1.15, smoothstep(0.0, 0.85, vBladeH));
          diffuseColor.rgb *= ao;
          `,
        );
    };

    const grassInst = new THREE.InstancedMesh(tuftGeo, tuftMat, tuftCount);
    grassInst.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    let seed = 104729;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < tuftCount; i++) {
      const radius = Math.pow(rand(), 0.72) * 11.2;
      const angle = rand() * Math.PI * 2;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;

      const inSouthBoard =
        Math.abs(x) < BOARD_WIDTH * 0.56 && Math.abs(z - SOUTH_BOARD_Z) < BOARD_LENGTH * 0.54;
      const inNorthBoard =
        Math.abs(x) < BOARD_WIDTH * 0.56 && Math.abs(z - NORTH_BOARD_Z) < BOARD_LENGTH * 0.54;

      const underBoard = inSouthBoard || inNorthBoard;
      const scaleY = underBoard ? 0.18 + rand() * 0.08 : 0.42 + rand() * 0.48;
      const scaleXZ = 1.05 + rand() * 0.75;

      dummy.position.set(x, 0, z);
      dummy.rotation.set((rand() - 0.5) * 0.34, rand() * Math.PI * 2, (rand() - 0.5) * 0.34);
      dummy.scale.set(scaleXZ, scaleY, scaleXZ);
      dummy.updateMatrix();
      grassInst.setMatrixAt(i, dummy.matrix);

      color.setHSL(0.25 + (rand() - 0.5) * 0.04, 0.46 + rand() * 0.14, 0.22 + rand() * 0.11);
      grassInst.setColorAt(i, color);
    }
    grassInst.instanceMatrix.needsUpdate = true;
    if (grassInst.instanceColor) grassInst.instanceColor.needsUpdate = true;
    this.backyardGroup.add(grassInst);

    // 3. Weathered Cedar Privacy Fence with Individual Posts, Top Rails & Poly Haven Wood PBR!
    const fenceMat = new THREE.MeshStandardMaterial({
      map: plankTex.map,
      normalMap: plankTex.normalMap,
      normalScale: new THREE.Vector2(1.0, 1.0),
      roughnessMap: plankTex.roughnessMap,
      roughness: 0.88,
    });
    const postMat = new THREE.MeshStandardMaterial({
      color: 0x6b4e38,
      map: plankTex.map,
      roughness: 0.9,
    });
    const fenceSize = 10.6;
    const fenceH = 2.05;

    const addFenceRun = (x1: number, z1: number, x2: number, z2: number) => {
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      const rotY = -Math.atan2(dz, dx);
      const midX = (x1 + x2) / 2;
      const midZ = (z1 + z2) / 2;

      const panel = new THREE.Mesh(new THREE.BoxGeometry(len, fenceH, 0.06), fenceMat);
      panel.position.set(midX, fenceH / 2, midZ);
      panel.rotation.y = rotY;
      panel.castShadow = true;
      panel.receiveShadow = true;
      this.backyardGroup.add(panel);

      // Top cap rail + horizontal stringers
      const cap = new THREE.Mesh(new THREE.BoxGeometry(len, 0.055, 0.12), postMat);
      cap.position.set(midX, fenceH + 0.02, midZ);
      cap.rotation.y = rotY;
      cap.castShadow = true;
      this.backyardGroup.add(cap);

      const steps = Math.max(2, Math.round(len / 2.65));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const px = x1 + dx * t;
        const pz = z1 + dz * t;
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.13, fenceH + 0.12, 0.13), postMat);
        post.position.set(px, (fenceH + 0.12) / 2, pz);
        post.castShadow = true;
        this.backyardGroup.add(post);
      }
    };

    addFenceRun(-fenceSize, -fenceSize, fenceSize, -fenceSize);
    addFenceRun(fenceSize, -fenceSize, fenceSize, fenceSize);
    addFenceRun(fenceSize, fenceSize, -fenceSize, fenceSize);
    addFenceRun(-fenceSize, fenceSize, -fenceSize, -fenceSize);

    // 4. REAL Branching Backyard Trees & Bushes (@dgreenheck/ez-tree — ZERO icosahedrons!)
    const oakA = this.createEzTreeArchetype('Oak Medium', 8.5, 1024);
    const ashA = this.createEzTreeArchetype('Ash Medium', 7.8, 2048);
    const bushA = this.createEzTreeArchetype('Bush 1', 2.2, 3072);
    this.animatedTrees.push(oakA, ashA, bushA);

    const treeSpots: Array<[number, number, number, 'oak' | 'ash' | 'bush', number]> = [
      [-9.5, -12.2, 1.1, 'oak', 0.4],
      [-2.2, -13.0, 1.0, 'ash', 1.7],
      [6.4, -12.6, 1.15, 'oak', 2.8],
      [12.8, -6.5, 1.05, 'ash', 0.9],
      [12.8, 3.8, 1.1, 'oak', 4.1],
      [-12.8, -4.0, 1.1, 'ash', 5.2],
      [-12.4, 5.2, 1.05, 'oak', 1.3],
      [-4.8, 12.8, 1.05, 'oak', 3.4],
      [5.8, 12.6, 1.0, 'ash', 2.1],
      // Cozy backyard corner shrubs inside the fence
      [-8.8, -8.8, 1.0, 'bush', 0.5],
      [8.6, -8.6, 1.15, 'bush', 2.2],
      [-8.8, 8.6, 1.0, 'bush', 3.8],
    ];
    for (const [tx, tz, sc, kind, ry] of treeSpots) {
      const arch = kind === 'oak' ? oakA : kind === 'ash' ? ashA : bushA;
      const tObj = this.cloneTreeArchetype(arch, tx, 0, tz, sc, ry);
      this.backyardGroup.add(tObj);
      this.addContactShadow(this.backyardGroup, tx, 0, tz, kind === 'bush' ? 2.4 : 4.2, kind === 'bush' ? 2.4 : 4.2, 0.42);
    }

    // 5. Overhead Patio String Lights (wooden posts + catenary wires + HDR glowing Edison bulbs!)
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x3b2a1e, map: plankTex.map, roughness: 0.85 });
    const wireMat = new THREE.MeshBasicMaterial({ color: 0x16181c });
    this.stringBulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff3d4,
      emissive: new THREE.Color(0xffaa38),
      emissiveIntensity: 2.2,
      roughness: 0.15,
      toneMapped: false, // drives real AgX selective Bloom halo!
    });

    const poleCoords: Array<[number, number]> = [
      [-5.2, -5.6],
      [5.2, -5.6],
      [5.2, 5.6],
      [-5.2, 5.6],
    ];
    for (const [px, pz] of poleCoords) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.072, 4.1, 10), poleMat);
      pole.position.set(px, 2.05, pz);
      pole.castShadow = true;
      this.backyardGroup.add(pole);
    }

    const spans: Array<[THREE.Vector3, THREE.Vector3]> = [
      [new THREE.Vector3(-5.2, 3.95, -5.6), new THREE.Vector3(5.2, 3.95, -5.6)],
      [new THREE.Vector3(-5.2, 3.95, 5.6), new THREE.Vector3(5.2, 3.95, 5.6)],
      [new THREE.Vector3(-5.2, 3.95, -5.6), new THREE.Vector3(-5.2, 3.95, 5.6)],
      [new THREE.Vector3(5.2, 3.95, -5.6), new THREE.Vector3(5.2, 3.95, 5.6)],
    ];

    const bulbGeo = new THREE.SphereGeometry(0.042, 10, 10);
    for (const [pA, pB] of spans) {
      const mid = pA.clone().lerp(pB, 0.5);
      mid.y -= 0.42;
      const curve = new THREE.QuadraticBezierCurve3(pA, mid, pB);
      const cable = new THREE.Mesh(new THREE.TubeGeometry(curve, 22, 0.007, 6, false), wireMat);
      this.backyardGroup.add(cable);

      const bulbsPerSpan = 9;
      for (let i = 1; i < bulbsPerSpan; i++) {
        const pt = curve.getPoint(i / bulbsPerSpan);
        const bulb = new THREE.Mesh(bulbGeo, this.stringBulbMat);
        bulb.position.set(pt.x, pt.y - 0.055, pt.z);
        this.backyardGroup.add(bulb);
      }
    }

    for (const lz of [-2.4, 2.4]) {
      const ptLight = new THREE.PointLight(0xffb55a, 0, 13, 1.4);
      ptLight.position.set(0, 3.3, lz);
      this.backyardGroup.add(ptLight);
      this.stringLights.push(ptLight);
    }

    // 6. Blender-Sculpted Backyard Hero Props (Picnic Table, Kettle BBQ, Red Cooler + Contact Shadows!)
    const picnic = this.assets.models.picnicTable.clone(true);
    picnic.position.set(4.5, 0, -1.2);
    picnic.rotation.y = 0.14;
    this.backyardGroup.add(picnic);
    this.addContactShadow(this.backyardGroup, 4.5, 0, -1.2, 2.4, 2.4, 0.52);

    const bbq = this.assets.models.kettleBbq.clone(true);
    bbq.position.set(4.1, 0, 2.1);
    bbq.rotation.y = -0.65;
    this.backyardGroup.add(bbq);
    this.addContactShadow(this.backyardGroup, 4.1, 0, 2.1, 0.95, 0.95, 0.55);

    // Realistic wispy semi-transparent BBQ smoke sprites (ZERO white spheres!)
    this.spawnSmokeEmitter(
      this.backyardGroup,
      new THREE.Vector3(4.15, 1.06, 2.1),
      this.bbqSmokeParticles,
      7,
      0.32,
      1.1,
      0.22,
      0.34,
    );

    const cooler = this.assets.models.cooler.clone(true);
    cooler.position.set(-2.9, 0, 0.5);
    cooler.rotation.y = 0.42;
    this.backyardGroup.add(cooler);
    this.addContactShadow(this.backyardGroup, -2.9, 0, 0.5, 0.95, 0.65, 0.52);

    // 7. Soft Round Glowing Night Fireflies & Sunlit Pollen Dust (using soft radial glowOrb sprite!)
    const fireflyCount = 75;
    this.fireflyBasePositions = new Float32Array(fireflyCount * 3);
    const ffPos = new Float32Array(fireflyCount * 3);
    for (let i = 0; i < fireflyCount; i++) {
      const fx = (Math.random() - 0.5) * 14;
      const fy = 0.35 + Math.random() * 2.8;
      const fz = (Math.random() - 0.5) * 14;
      this.fireflyBasePositions[i * 3] = fx;
      this.fireflyBasePositions[i * 3 + 1] = fy;
      this.fireflyBasePositions[i * 3 + 2] = fz;
      ffPos[i * 3] = fx;
      ffPos[i * 3 + 1] = fy;
      ffPos[i * 3 + 2] = fz;
    }
    const ffGeo = new THREE.BufferGeometry();
    ffGeo.setAttribute('position', new THREE.BufferAttribute(ffPos, 3));
    const ffMat = new THREE.PointsMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xd9ff66,
      size: 0.22,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.firefliesPoints = new THREE.Points(ffGeo, ffMat);
    this.backyardGroup.add(this.firefliesPoints);

    const dustGeo = ffGeo.clone();
    const dustMat = new THREE.PointsMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xffe4a8,
      size: 0.085,
      transparent: true,
      opacity: 0.36,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.goldenDustPoints = new THREE.Points(dustGeo, dustMat);
    this.backyardGroup.add(this.goldenDustPoints);

    // Crisp overhead starry night sky dome points (visible in Night Glow above the fence & trees!)
    const starCount = 420;
    const starPos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const theta = Math.random() * Math.PI * 2;
      const phi = 0.18 + Math.random() * (Math.PI * 0.38);
      const r = 68;
      starPos[i * 3] = Math.cos(theta) * Math.cos(phi) * r;
      starPos[i * 3 + 1] = Math.sin(phi) * r;
      starPos[i * 3 + 2] = Math.sin(theta) * Math.cos(phi) * r;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    this.nightStarsPoints = new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({
        map: this.assets.sprites.glowOrb,
        color: 0xe6f2ff,
        size: 0.95,
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        toneMapped: false,
      }),
    );
    this.backyardGroup.add(this.nightStarsPoints);
  }

  /** Builds a realistic 3-blade curved tapered grass tuft (looks 3x lusher per instance!). */
  private createGrassTuftGeometry(): THREE.BufferGeometry {
    const positions: number[] = [];
    const indices: number[] = [];
    const blades = [
      { ox: 0, oz: 0, rot: 0, h: 0.125, bend: 0.022 },
      { ox: 0.016, oz: 0.008, rot: 2.1, h: 0.105, bend: 0.026 },
      { ox: -0.014, oz: 0.01, rot: 4.2, h: 0.115, bend: 0.024 },
    ];

    let vOff = 0;
    for (const b of blades) {
      const c = Math.cos(b.rot);
      const s = Math.sin(b.rot);
      const pushV = (lx: number, ly: number, lz: number) => {
        positions.push(b.ox + lx * c - lz * s, ly, b.oz + lx * s + lz * c);
      };
      pushV(-0.011, 0, 0);
      pushV(0.011, 0, 0);
      pushV(0.006, b.h * 0.55, b.bend * 0.4);
      pushV(-0.006, b.h * 0.55, b.bend * 0.4);
      pushV(0, b.h, b.bend);

      indices.push(vOff, vOff + 1, vOff + 2, vOff, vOff + 2, vOff + 3, vOff + 3, vOff + 2, vOff + 4);
      vOff += 5;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  // ============================================================================
  // COTTAGE LAKESIDE BEACH + PLANAR REFLECTIVE LAKE + ROARING BONFIRE!
  // ============================================================================
  private buildCottageWorld(): void {
    const sandTex = this.assets.textures.sand;
    const plankTex = this.assets.textures.woodPlanks;
    const rockTex = this.assets.textures.rock;

    // 1. Sculpted Beach Peninsula + Distant Pine-Covered Across-The-Lake Shoreline Ridge!
    const beachGeo = new THREE.PlaneGeometry(84, 84, 96, 96);
    beachGeo.rotateX(-Math.PI / 2);
    const pos = beachGeo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      pos.setY(i, getCottageTerrainHeight(x, z));
    }
    beachGeo.computeVertexNormals();

    // Real Poly Haven Beach Sand + Glossy Wet-Sand Wave-Wash Shoreline Shader + Anti-Tiling!
    const sandMat = new THREE.MeshStandardMaterial({
      map: sandTex.map,
      normalMap: sandTex.normalMap,
      normalScale: new THREE.Vector2(0.95, 0.95),
      roughnessMap: sandTex.roughnessMap,
      roughness: 0.92,
      metalness: 0.02,
    });
    sandMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          // Wet dark wave-wash shoreline zone right along lake waterline (-0.14m -> +0.18m)!
          float aboveWater = vWorldPos.y - (${WATER_LEVEL.toFixed(3)});
          float wetBand = 1.0 - smoothstep(-0.04, 0.24, aboveWater);
          // Distant rocky pine island across the lake shifts to dark mossy forest earth
          float farIsland = smoothstep(13.0, 18.0, max(vWorldPos.x, -vWorldPos.z));
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.14, 0.18, 0.13), farIsland * 0.85);
          diffuseColor.rgb *= mix(1.0, 0.52, wetBand);
          // Subtle macro beach variation to avoid tiling
          float duneVar = sin(vWorldPos.x * 0.35 + vWorldPos.z * 0.25) * 0.06;
          diffuseColor.rgb *= (1.0 + duneVar);
          `,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          /* glsl */ `
          #include <roughnessmap_fragment>
          float wetR = 1.0 - smoothstep(-0.02, 0.22, vWorldPos.y - (${WATER_LEVEL.toFixed(3)}));
          roughnessFactor = mix(roughnessFactor, 0.16, wetR);
          `,
        );
    };

    const beachMesh = new THREE.Mesh(beachGeo, sandMat);
    beachMesh.receiveShadow = true;
    this.cottageGroup.add(beachMesh);

    // 2. REAL Planar-Reflective Lake Water (Three.js Water.js!)
    // Genuinely reflects the HDRI sunset sky, timber cottage, pines, dock, red canoe, and roaring bonfire!
    this.lakeWater = new Water(new THREE.PlaneGeometry(78, 78), {
      textureWidth: 512,
      textureHeight: 512,
      waterNormals: this.assets.sprites.waterNormals,
      sunDirection: new THREE.Vector3(0.65, 0.16, -0.74).normalize(),
      sunColor: 0xff9a48,
      waterColor: 0x0c2238,
      distortionScale: 1.65,
      fog: true,
    });
    this.lakeWater.rotation.x = -Math.PI / 2;
    this.lakeWater.position.set(6, WATER_LEVEL, -6);
    this.cottageGroup.add(this.lakeWater);

    // 3. Weathered Plank Cottage Dock + Glowing Dock Lantern (positioned cleanly inside lakeside sightlines!)
    const dockMat = new THREE.MeshStandardMaterial({
      map: plankTex.map,
      normalMap: plankTex.normalMap,
      roughnessMap: plankTex.roughnessMap,
      roughness: 0.86,
    });
    const pilingMat = new THREE.MeshStandardMaterial({
      color: 0x453224,
      map: this.assets.textures.bark.map,
      roughness: 0.94,
    });
    const dockGroup = new THREE.Group();
    dockGroup.position.set(1.95, 0, -3.55);

    // Individual weathered dock planks extending out over the water (+X)
    for (let i = 0; i < 16; i++) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.06, 1.65), dockMat);
      plank.position.set(i * 0.24, 0.18, 0);
      plank.castShadow = true;
      plank.receiveShadow = true;
      dockGroup.add(plank);
    }
    for (const px of [0.35, 1.85, 3.45]) {
      for (const pz of [-0.72, 0.72]) {
        const piling = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.095, 1.4, 10), pilingMat);
        piling.position.set(px, -0.15, pz);
        piling.castShadow = true;
        dockGroup.add(piling);
      }
    }
    // Dock lantern post with real selective-bloom glowing glass!
    const lPost = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 1.25, 10), pilingMat);
    lPost.position.set(3.45, 0.75, 0.72);
    dockGroup.add(lPost);
    const lGlow = new THREE.Mesh(
      new THREE.CylinderGeometry(0.085, 0.075, 0.22, 10),
      new THREE.MeshStandardMaterial({
        color: 0xffe6a6,
        emissive: 0xffa030,
        emissiveIntensity: 3.4,
        toneMapped: false,
      }),
    );
    lGlow.position.set(3.45, 1.44, 0.72);
    dockGroup.add(lGlow);
    this.cottageGroup.add(dockGroup);

    // 4. Blender-Sculpted Classic Red Cottage Canoe bobbing gently right beside the dock in view!
    this.canoeObj = this.assets.models.canoe.clone(true);
    this.canoeObj.position.set(2.95, WATER_LEVEL + 0.02, -1.65);
    this.canoeObj.rotation.y = 0.55;
    this.cottageGroup.add(this.canoeObj);

    // 5. Natural Granite Shoreline Boulders (textured with Poly Haven rock_06!)
    const shoreRockMat = new THREE.MeshStandardMaterial({
      map: rockTex.map,
      normalMap: rockTex.normalMap,
      roughnessMap: rockTex.roughnessMap,
      roughness: 0.9,
    });
    const shoreRocks: Array<[number, number, number]> = [
      [2.55, -0.8, 0.3],
      [2.85, -0.45, 0.19],
      [2.6, 1.9, 0.34],
      [2.95, 2.35, 0.22],
      [1.95, -5.6, 0.36],
      [-0.4, -5.85, 0.32],
    ];
    for (const [rx, rz, rs] of shoreRocks) {
      const ry = getCottageTerrainHeight(rx, rz);
      const rock = new THREE.Mesh(new THREE.IcosahedronGeometry(rs, 2), shoreRockMat);
      rock.scale.set(1.25, 0.62, 1.05);
      rock.position.set(rx, ry + rs * 0.18, rz);
      rock.rotation.set(rx * 0.3, rz, rx * 0.2);
      rock.castShadow = true;
      rock.receiveShadow = true;
      this.cottageGroup.add(rock);
    }

    // 6. BLENDER-SCULPTED ROARING STONE-RING BONFIRE at BONFIRE_POS (clear of Red opponent in FPV!)
    const firepit = this.assets.models.firepit.clone(true);
    firepit.position.copy(BONFIRE_POS);
    firepit.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh && obj.name === 'EmberBed') {
        this.emberBedMesh = obj as THREE.Mesh;
        const m = this.emberBedMesh.material as THREE.MeshStandardMaterial;
        m.toneMapped = false;
      }
    });
    this.cottageGroup.add(firepit);
    this.addContactShadow(this.cottageGroup, BONFIRE_POS.x, 0, BONFIRE_POS.z, 2.2, 2.2, 0.62);

    // Layered Volumetric Camera-Facing Flame Tongue Billboards + Wispy Woodsmoke + Soft Round Sparks!
    this.buildVolumetricBonfireFX(BONFIRE_POS);

    // 7. Blender-Sculpted Curved-Slat Muskoka Chairs + Red Cooler cleanly spaced away from cottage porch!
    const chair1 = this.assets.models.muskokaChair.clone(true);
    chair1.position.set(-2.55, 0, -5.05);
    chair1.rotation.y = 1.28;
    this.tintChairWood(chair1, 0x2e5878);
    this.cottageGroup.add(chair1);
    this.addContactShadow(this.cottageGroup, -2.55, 0, -5.05, 1.25, 1.25, 0.55);

    const chair2 = this.assets.models.muskokaChair.clone(true);
    chair2.position.set(-2.68, 0, -3.55);
    chair2.rotation.y = 2.28;
    this.tintChairWood(chair2, 0x99352a);
    this.cottageGroup.add(chair2);
    this.addContactShadow(this.cottageGroup, -2.68, 0, -3.55, 1.25, 1.25, 0.55);

    const beachCooler = this.assets.models.cooler.clone(true);
    beachCooler.position.set(-2.45, 0, 1.65);
    beachCooler.rotation.y = 0.55;
    this.cottageGroup.add(beachCooler);
    this.addContactShadow(this.cottageGroup, -2.45, 0, 1.65, 0.95, 0.65, 0.5);

    // 8. BLENDER-SCULPTED TIMBER COTTAGE CABIN (cleanly set back on pine bluff — zero stair collision!)
    const cottage = this.assets.models.cottage.clone(true);
    const cotX = -8.4;
    const cotZ = -1.6;
    const cotY = getCottageTerrainHeight(cotX, cotZ);
    cottage.position.set(cotX, cotY - 0.18, cotZ);
    cottage.rotation.y = 0.28;
    cottage.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mat = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial;
        if (mat?.name === 'WindowGlow') {
          mat.toneMapped = false;
          mat.emissiveIntensity = 3.4;
        }
      }
    });
    this.cottageGroup.add(cottage);

    // 9. LUSH DENSE EVERGREEN SHORELINE FOREST (@dgreenheck/ez-tree) + shoreline bushes (ZERO cutoff bare trunks!)
    const pineSm = this.createEzTreeArchetype('Pine Small', 7.2, 4096);
    const pineMd = this.createEzTreeArchetype('Pine Medium', 9.2, 5120);
    const shoreBush = this.createEzTreeArchetype('Bush 2', 3.4, 6144);
    this.animatedTrees.push(pineSm, pineMd, shoreBush);

    const pineSpots: Array<[number, number, number, 'sm' | 'md' | 'bush', number]> = [
      // Left cottage bluff forest
      [-6.8, -6.4, 0.95, 'sm', 0.6],
      [-9.8, -6.8, 1.1, 'md', 1.8],
      [-11.2, 2.2, 1.1, 'md', 2.9],
      [-7.6, 5.4, 1.0, 'sm', 0.4],
      [-4.2, 8.6, 0.95, 'sm', 4.1],
      [-0.5, 9.8, 0.9, 'sm', 2.2],
      // Continuous dense evergreen treeline + undergrowth bushes across the north & east lake shoreline!
      [-13.5, -18.5, 1.15, 'md', 0.5],
      [-9.5, -18.0, 1.05, 'sm', 1.9],
      [-6.0, -18.5, 1.15, 'md', 3.1],
      [-2.8, -17.8, 1.0, 'sm', 0.8],
      [0.4, -18.2, 1.12, 'md', 2.4],
      [3.6, -17.8, 1.02, 'sm', 4.0],
      [6.8, -18.4, 1.15, 'md', 1.3],
      [10.2, -18.0, 1.08, 'sm', 3.5],
      [14.2, -17.5, 1.15, 'md', 2.1],
      // Low dark shoreline undergrowth bushes hiding tree bases smoothly along the far bank!
      [-7.5, -16.8, 1.15, 'bush', 0.4],
      [-3.8, -16.6, 1.25, 'bush', 1.7],
      [-0.4, -16.5, 1.2, 'bush', 2.9],
      [2.8, -16.6, 1.2, 'bush', 0.9],
      [6.2, -16.8, 1.25, 'bush', 4.1],
      [10.0, -16.8, 1.15, 'bush', 2.2],
      // East shore island treeline
      [18.8, -12.5, 1.15, 'md', 4.3],
      [19.2, -6.5, 1.1, 'sm', 1.2],
      [19.0, -0.5, 1.15, 'md', 3.6],
      [18.8, 6.0, 1.1, 'sm', 0.9],
      [18.5, 12.0, 1.15, 'md', 2.5],
    ];
    for (const [px, pz, sc, kind, ry] of pineSpots) {
      const py = getCottageTerrainHeight(px, pz);
      const arch = kind === 'md' ? pineMd : kind === 'sm' ? pineSm : shoreBush;
      // Plant firmly into hillside soil (y - 0.35) so trunks root deeply with zero floating/cut lines!
      const pTree = this.cloneTreeArchetype(arch, px, py - 0.35, pz, sc, ry);
      this.cottageGroup.add(pTree);
    }
  }

  private tintChairWood(chair: THREE.Object3D, hexColor: number): void {
    chair.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        const orig = mesh.material as THREE.MeshStandardMaterial;
        const cloned = orig.clone();
        cloned.color.setHex(hexColor);
        mesh.material = cloned;
      }
    });
  }

  private buildVolumetricBonfireFX(origin: THREE.Vector3): void {
    // 11 Camera-facing organic flickering flame tongue billboards (HDR toneMapped: false -> natural Bloom glow!)
    const flameSpecs: Array<[number, number, number, number, number, number]> = [
      // [ox, oz, baseY, w, h, speed]
      [0.0, 0.0, 0.62, 0.72, 1.25, 4.2],
      [0.14, 0.08, 0.52, 0.54, 0.98, 4.9],
      [-0.15, 0.06, 0.54, 0.56, 1.02, 4.6],
      [0.08, -0.14, 0.5, 0.52, 0.92, 5.2],
      [-0.11, -0.12, 0.48, 0.5, 0.88, 4.8],
      [0.0, 0.04, 0.44, 0.46, 0.78, 5.6],
      [0.2, -0.05, 0.42, 0.42, 0.74, 5.4],
      [-0.2, 0.02, 0.42, 0.42, 0.72, 5.1],
      [0.04, 0.18, 0.4, 0.4, 0.68, 5.8],
      [-0.04, -0.18, 0.4, 0.4, 0.68, 5.5],
      [0.0, 0.0, 0.76, 0.44, 0.92, 6.2],
    ];

    flameSpecs.forEach(([ox, oz, by, bw, bh, sp], idx) => {
      const mat = new THREE.SpriteMaterial({
        map: this.assets.sprites.flameTongue,
        color: idx % 3 === 0 ? 0xffd27a : 0xff7b29,
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.position.set(origin.x + ox, by, origin.z + oz);
      sprite.scale.set(bw, bh, 1);
      this.cottageGroup.add(sprite);
      this.flameBillboards.push({
        sprite,
        offsetX: ox,
        offsetZ: oz,
        phase: idx * 1.37,
        speed: sp,
        baseW: bw,
        baseH: bh,
        baseY: by,
      });
    });

    // Wispy curling campfire woodsmoke drifting above the roaring flames!
    this.spawnSmokeEmitter(
      this.cottageGroup,
      new THREE.Vector3(origin.x, 1.12, origin.z),
      this.bonfireSmokeParticles,
      9,
      0.55,
      2.1,
      0.24,
      0.52,
    );

    // 55 Soft Round Glowing Bonfire Sparks rising & swirling into the evening sky!
    const emberCount = 55;
    const emberPos = new Float32Array(emberCount * 3);
    this.emberData = [];
    for (let i = 0; i < emberCount; i++) {
      const life = Math.random() * 2.5;
      const p: EmberParticle = {
        x: origin.x,
        y: 0.35 + life * 1.2,
        z: origin.z,
        vy: 0.8 + Math.random() * 1.15,
        phase: Math.random() * Math.PI * 2,
        radius: 0.08 + Math.random() * 0.4,
        life,
        maxLife: 1.7 + Math.random() * 1.6,
      };
      this.emberData.push(p);
      emberPos[i * 3] = origin.x;
      emberPos[i * 3 + 1] = p.y;
      emberPos[i * 3 + 2] = origin.z;
    }
    const emberGeo = new THREE.BufferGeometry();
    emberGeo.setAttribute('position', new THREE.BufferAttribute(emberPos, 3));
    const emberMat = new THREE.PointsMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xffa638,
      size: 0.14,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.emberPoints = new THREE.Points(emberGeo, emberMat);
    this.cottageGroup.add(this.emberPoints);
  }

  private spawnSmokeEmitter(
    parent: THREE.Object3D,
    origin: THREE.Vector3,
    targetArr: SmokeParticle[],
    count: number,
    baseScale: number,
    maxScale: number,
    maxOpacity: number,
    riseSpeed: number,
  ): void {
    for (let i = 0; i < count; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.assets.sprites.smokePuff,
        color: 0xdce4ee,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.position.copy(origin);
      parent.add(sprite);
      const maxAge = 2.8 + (i % 3) * 0.7;
      targetArr.push({
        sprite,
        origin: origin.clone(),
        age: (i / count) * maxAge,
        maxAge,
        driftX: 0.14 + (Math.random() - 0.3) * 0.18,
        driftZ: (Math.random() - 0.5) * 0.16,
        riseSpeed: riseSpeed * (0.85 + Math.random() * 0.35),
        baseScale,
        maxScale,
        maxOpacity,
        rotSpeed: (Math.random() - 0.5) * 0.45,
      });
    }
  }

  private updateSmokeList(list: SmokeParticle[], dt: number, visible: boolean, tintHex: number): void {
    for (const p of list) {
      p.sprite.visible = visible;
      if (!visible) continue;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.age = 0;
      }
      const t = p.age / p.maxAge; // 0..1
      const mat = p.sprite.material as THREE.SpriteMaterial;
      mat.color.setHex(tintHex);
      mat.rotation += p.rotSpeed * dt;
      // Smooth fade-in then graceful dissolve
      const fadeIn = Math.min(1, t / 0.22);
      const fadeOut = Math.pow(Math.max(0, 1 - t), 1.4);
      mat.opacity = fadeIn * fadeOut * p.maxOpacity;

      const sc = p.baseScale + (p.maxScale - p.baseScale) * Math.pow(t, 0.78);
      p.sprite.scale.set(sc, sc, 1);
      p.sprite.position.set(
        p.origin.x + p.driftX * p.age + Math.sin(this.elapsed * 1.1 + p.maxAge * 3) * 0.1 * t,
        p.origin.y + p.riseSpeed * p.age,
        p.origin.z + p.driftZ * p.age,
      );
    }
  }

  /**
   * Switches seamlessly between all 4 photorealistic themes with real Poly Haven HDRI skies & IBL!
   */
  public applyTheme(theme: ThemeId): void {
    this.currentTheme = theme;
    const isCottage = theme === 'cottage';
    const isNight = theme === 'night';

    this.backyardGroup.visible = !isCottage;
    this.cottageGroup.visible = isCottage;

    this.firefliesPoints.visible = isNight;
    this.nightStarsPoints.visible = isNight;
    this.goldenDustPoints.visible = theme === 'golden';

    // Apply real photographic Poly Haven HDRI background + physically accurate PMREM IBL!
    this.assets
      .getHdri(theme)
      .then((hdri) => {
        if (this.currentTheme !== theme) return;
        this.scene.background = hdri.background;
        this.scene.environment = hdri.envMap;
      })
      .catch(() => {});

    if (theme === 'golden') {
      this.scene.backgroundIntensity = 0.95;
      this.scene.environmentIntensity = 0.82;
      this.sunLight.color.setHex(0xffb56b);
      this.sunLight.intensity = 2.85;
      this.sunLight.position.set(8.5, 6.2, -9.5);
      this.hemiLight.color.setHex(0xffd6a6);
      this.hemiLight.groundColor.setHex(0x283b1e);
      this.hemiLight.intensity = 0.58;
      this.fillLight.color.setHex(0x7aa4e8);
      this.fillLight.intensity = 0.36;

      this.bonfireLight.intensity = 0;
      this.porchLight.intensity = 0;
      this.stringBulbMat.emissiveIntensity = 1.6;
      this.stringLights.forEach((l) => (l.intensity = 1.0));
      this.scene.fog = new THREE.FogExp2(0xc88e6b, 0.0085);
    } else if (theme === 'sunny') {
      this.scene.backgroundIntensity = 1.18;
      this.scene.environmentIntensity = 0.98;
      this.sunLight.color.setHex(0xfff9ea);
      this.sunLight.intensity = 3.35;
      this.sunLight.position.set(6.5, 14.0, -6.5);
      this.hemiLight.color.setHex(0x88ccff);
      this.hemiLight.groundColor.setHex(0x325b22);
      this.hemiLight.intensity = 0.82;
      this.fillLight.color.setHex(0xd6ecff);
      this.fillLight.intensity = 0.38;

      this.bonfireLight.intensity = 0;
      this.porchLight.intensity = 0;
      this.stringBulbMat.emissiveIntensity = 0.1;
      this.stringLights.forEach((l) => (l.intensity = 0));
      this.scene.fog = new THREE.FogExp2(0x9ed0ff, 0.005);
    } else if (theme === 'night') {
      // Deep moody starlit backyard illuminated by warm overhead string lights & neon LED holes!
      this.scene.backgroundIntensity = 0.28;
      this.scene.environmentIntensity = 0.24;
      this.sunLight.color.setHex(0x6496ff);
      this.sunLight.intensity = 0.45;
      this.sunLight.position.set(-6, 11, -8);
      this.hemiLight.color.setHex(0x1b2e58);
      this.hemiLight.groundColor.setHex(0x0a101a);
      this.hemiLight.intensity = 0.32;
      this.fillLight.color.setHex(0xffb45c);
      this.fillLight.intensity = 0.25;

      this.bonfireLight.intensity = 0;
      this.porchLight.intensity = 0;
      this.stringBulbMat.emissiveIntensity = 4.6;
      this.stringLights.forEach((l) => (l.intensity = 10.5));
      this.scene.fog = new THREE.FogExp2(0x070d1c, 0.016);
    } else if (theme === 'cottage') {
      this.scene.backgroundIntensity = 0.88;
      this.scene.environmentIntensity = 0.72;
      this.sunLight.color.setHex(0xff8e53);
      this.sunLight.intensity = 1.7;
      this.sunLight.position.set(9.5, 4.6, -8.5);
      this.hemiLight.color.setHex(0x826596);
      this.hemiLight.groundColor.setHex(0x34241a);
      this.hemiLight.intensity = 0.56;
      this.fillLight.color.setHex(0x6388c7);
      this.fillLight.intensity = 0.34;

      this.bonfireLight.intensity = 20.0;
      this.porchLight.intensity = 5.5;
      this.stringLights.forEach((l) => (l.intensity = 0));
      this.scene.fog = new THREE.FogExp2(0x3a2c44, 0.0068);
    }

    this.callbacks.onNightModeChanged?.(isNight);
  }

  public update(dt: number): void {
    this.elapsed += dt;
    this.grassUniformTime.value = this.elapsed;

    // Live subtle foliage wind sway on ez-tree branching archetypes
    for (const t of this.animatedTrees) {
      t.update(this.elapsed);
    }

    // Backyard wispy BBQ smoke (only in Sunny BBQ & Golden Hour!)
    this.updateSmokeList(
      this.bbqSmokeParticles,
      dt,
      this.currentTheme === 'sunny' || this.currentTheme === 'golden',
      0xe6edf5,
    );

    // Night fireflies & golden hour sunlit dust
    if (this.firefliesPoints.visible || this.goldenDustPoints.visible) {
      const targetPts = this.firefliesPoints.visible
        ? this.firefliesPoints
        : this.goldenDustPoints;
      const attr = targetPts.geometry.getAttribute('position') as THREE.BufferAttribute;
      const base = this.fireflyBasePositions;
      for (let i = 0; i < attr.count; i++) {
        const ix = i * 3;
        attr.setXYZ(
          i,
          base[ix] + Math.sin(this.elapsed * 0.8 + i * 1.7) * 0.35,
          base[ix + 1] + Math.sin(this.elapsed * 1.2 + i * 2.3) * 0.22,
          base[ix + 2] + Math.cos(this.elapsed * 0.7 + i * 1.3) * 0.35,
        );
      }
      attr.needsUpdate = true;
    }

    // Cottage Lakeside animations: Water.js ripples, canoe bob, volumetric roaring fire, wispy smoke & sparks!
    if (this.currentTheme === 'cottage') {
      const waterUniforms = this.lakeWater.material.uniforms;
      waterUniforms['time'].value += dt * 0.42;

      const flicker =
        1.0 +
        Math.sin(this.elapsed * 11.4) * 0.14 +
        Math.sin(this.elapsed * 19.3 + 1.2) * 0.09 +
        Math.cos(this.elapsed * 6.5) * 0.1;

      this.bonfireLight.intensity = 18.5 * flicker;
      this.bonfireLight.position.x = BONFIRE_POS.x + Math.sin(this.elapsed * 12.5) * 0.05;
      this.bonfireLight.position.y = 1.05 + Math.cos(this.elapsed * 9.2) * 0.05;

      if (this.emberBedMesh) {
        const m = this.emberBedMesh.material as THREE.MeshStandardMaterial;
        m.emissiveIntensity = 3.2 * flicker;
      }

      // Animate layered billboard flame tongues roaring organically!
      for (const f of this.flameBillboards) {
        const t = this.elapsed * f.speed + f.phase;
        const stretch = 0.88 + Math.sin(t) * 0.18 + Math.cos(t * 1.7) * 0.09;
        const swayX = Math.sin(t * 0.75) * 0.065;
        const swayZ = Math.cos(t * 0.68) * 0.06;
        f.sprite.position.set(
          BONFIRE_POS.x + f.offsetX + swayX,
          f.baseY + (stretch - 1.0) * 0.22,
          BONFIRE_POS.z + f.offsetZ + swayZ,
        );
        f.sprite.scale.set(f.baseW * (0.94 + Math.cos(t * 1.3) * 0.1), f.baseH * stretch, 1);
      }

      // Wispy bonfire woodsmoke (warm fire-lit underside tint!)
      this.updateSmokeList(this.bonfireSmokeParticles, dt, true, 0xa89aa4);

      // Gentle lakeside bob for the red cottage canoe
      this.canoeObj.position.y = WATER_LEVEL + 0.02 + Math.sin(this.elapsed * 1.55) * 0.026;
      this.canoeObj.rotation.z = Math.sin(this.elapsed * 1.25) * 0.032;

      // Swirling rising soft round glowing embers!
      const eAttr = this.emberPoints.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < this.emberData.length; i++) {
        const p = this.emberData[i];
        p.life += dt;
        if (p.life >= p.maxLife) {
          p.life = 0;
          p.radius = 0.06 + Math.random() * 0.34;
          p.phase = Math.random() * Math.PI * 2;
        }
        const progress = p.life / p.maxLife;
        const swirlAng = p.phase + this.elapsed * 2.1 + progress * 4.2;
        const r = p.radius * (1.0 + progress * 1.85);
        eAttr.setXYZ(
          i,
          p.x + Math.cos(swirlAng) * r,
          0.35 + p.life * p.vy,
          p.z + Math.sin(swirlAng) * r,
        );
      }
      eAttr.needsUpdate = true;
    } else {
      this.updateSmokeList(this.bonfireSmokeParticles, dt, false, 0xa89aa4);
    }
  }
}
