import * as THREE from 'three';
import {
  BOARD_LENGTH,
  BOARD_WIDTH,
  NORTH_BOARD_Z,
  SOUTH_BOARD_Z,
} from '../game/constants';
import type { ThemeId } from '../game/types';
import {
  createBeachSandTextures,
  createCedarPlankTexture,
  createGrassGroundTextures,
} from './textures';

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

/**
 * Manages the 4 switchable 3D worlds:
 *  - 'golden': Golden Hour Backyard
 *  - 'sunny':  Sunny Backyard BBQ
 *  - 'night':  Backyard Night Glow (string lights, fireflies, starry sky, LED holes)
 *  - 'cottage': Cottage Lakeside Beach with animated reflective lake, dock, pines & roaring bonfire!
 */
export class EnvironmentManager {
  private scene: THREE.Scene;
  private renderer: THREE.WebGLRenderer;
  private pmrem: THREE.PMREMGenerator;
  private currentEnvRT: THREE.WebGLRenderTarget | null = null;
  private callbacks: EnvironmentUpdateCallbacks;

  public currentTheme: ThemeId = 'golden';

  // Core lighting
  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private fillLight: THREE.DirectionalLight;
  private bonfireLight: THREE.PointLight;
  private stringLights: THREE.PointLight[] = [];

  // Sky dome
  private skyMesh: THREE.Mesh;
  private skyUniforms: {
    uTopColor: { value: THREE.Color };
    uMidColor: { value: THREE.Color };
    uHorizonColor: { value: THREE.Color };
    uSunDir: { value: THREE.Vector3 };
    uSunColor: { value: THREE.Color };
    uSunIntensity: { value: number };
    uStarAmount: { value: number };
    uTime: { value: number };
  };

  // World root groups
  private backyardGroup = new THREE.Group();
  private cottageGroup = new THREE.Group();
  private backyardGroundMesh!: THREE.Mesh;
  private backyardGrassMesh!: THREE.InstancedMesh;
  private grassUniformTime = { value: 0 };

  // Backyard animated / theme-reactive bits
  private stringBulbMat!: THREE.MeshStandardMaterial;
  private cloudsGroup = new THREE.Group();
  private firefliesPoints!: THREE.Points;
  private fireflyBasePositions!: Float32Array;
  private goldenDustPoints!: THREE.Points;
  private bbqSmokeGroup = new THREE.Group();
  private moonMesh!: THREE.Mesh;

  // Cottage animated bits
  private lakeUniforms!: {
    uTime: { value: number };
    uFirePos: { value: THREE.Vector3 };
    uFireIntensity: { value: number };
  };
  private flameUniforms!: {
    uTime: { value: number };
  };
  private emberBedMat!: THREE.MeshStandardMaterial;
  private emberPoints!: THREE.Points;
  private emberData: EmberParticle[] = [];
  private canoeMesh!: THREE.Group;

  private elapsed = 0;

  constructor(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    callbacks: EnvironmentUpdateCallbacks = {},
  ) {
    this.scene = scene;
    this.renderer = renderer;
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileEquirectangularShader();
    this.callbacks = callbacks;

    // --- Core Lights ---
    this.hemiLight = new THREE.HemisphereLight(0xffdfb0, 0x35532a, 0.9);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xffbe76, 3.0);
    this.sunLight.position.set(8, 9, -5);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 1;
    this.sunLight.shadow.camera.far = 30;
    const d = 6.8;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.025;
    this.scene.add(this.sunLight);

    this.fillLight = new THREE.DirectionalLight(0x88b4ff, 0.55);
    this.fillLight.position.set(-7, 6, 7);
    this.scene.add(this.fillLight);

    this.bonfireLight = new THREE.PointLight(0xff7422, 0, 22, 1.35);
    this.bonfireLight.position.set(-1.35, 1.05, -4.85);
    this.bonfireLight.castShadow = false;
    this.scene.add(this.bonfireLight);

    // --- Procedural Atmospheric Sky Dome ---
    this.skyUniforms = {
      uTopColor: { value: new THREE.Color(0x1f4578) },
      uMidColor: { value: new THREE.Color(0xc56b4e) },
      uHorizonColor: { value: new THREE.Color(0xffb56b) },
      uSunDir: { value: new THREE.Vector3(0.55, 0.22, -0.8).normalize() },
      uSunColor: { value: new THREE.Color(0xffe6a3) },
      uSunIntensity: { value: 1.0 },
      uStarAmount: { value: 0.0 },
      uTime: { value: 0 },
    };

    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: this.skyUniforms,
      vertexShader: /* glsl */ `
        varying vec3 vWorldDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uTopColor;
        uniform vec3 uMidColor;
        uniform vec3 uHorizonColor;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform float uSunIntensity;
        uniform float uStarAmount;
        uniform float uTime;
        varying vec3 vWorldDir;

        float hash(vec3 p) {
          p = fract(p * 0.3183099 + 0.1);
          p *= 17.0;
          return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
        }

        void main() {
          vec3 dir = normalize(vWorldDir);
          float h = clamp(dir.y, 0.0, 1.0);

          // 3-stop atmospheric sky gradient
          vec3 col = mix(uHorizonColor, uMidColor, smoothstep(0.0, 0.26, h));
          col = mix(col, uTopColor, smoothstep(0.22, 0.85, h));

          // Glowing sun disc + warm Mie halo
          float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
          float sunHalo = pow(sunDot, 10.0) * 0.42 + pow(sunDot, 90.0) * 0.65;
          float sunDisc = smoothstep(0.9965, 0.999, sunDot) * 2.2;
          col += uSunColor * (sunHalo + sunDisc) * uSunIntensity;

          // Twinkling night / twilight stars
          if (uStarAmount > 0.01 && dir.y > 0.06) {
            vec3 cell = floor(dir * 260.0);
            float n = hash(cell);
            if (n > 0.9955) {
              float twinkle = 0.6 + 0.4 * sin(uTime * 2.6 + n * 180.0);
              float starMask = smoothstep(0.06, 0.32, dir.y) * uStarAmount;
              col += vec3(0.92, 0.96, 1.0) * twinkle * starMask * 1.15;
            }
          }

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    this.skyMesh = new THREE.Mesh(new THREE.SphereGeometry(80, 32, 20), skyMat);
    this.scene.add(this.skyMesh);

    // Build both world families upfront for instant zero-lag theme switching!
    this.buildBackyardWorld();
    this.buildCottageWorld();

    this.scene.add(this.backyardGroup);
    this.scene.add(this.cottageGroup);

    this.applyTheme('golden');
  }

  private buildBackyardWorld(): void {
    const grassTex = createGrassGroundTextures();
    const cedarTex = createCedarPlankTexture();

    // 1. Lush lawn ground plane
    const groundMat = new THREE.MeshStandardMaterial({
      map: grassTex.map,
      normalMap: grassTex.normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap: grassTex.roughnessMap,
      roughness: 0.92,
      metalness: 0.0,
    });
    this.backyardGroundMesh = new THREE.Mesh(new THREE.CircleGeometry(36, 48), groundMat);
    this.backyardGroundMesh.rotation.x = -Math.PI / 2;
    this.backyardGroundMesh.receiveShadow = true;
    this.backyardGroup.add(this.backyardGroundMesh);

    // 2. Instanced 3D wind-swaying grass blades (4,600 blades for rich Twitter-tier depth!)
    const bladeCount = 4600;
    const bladeGeo = new THREE.BufferGeometry();
    // Single tapered triangular grass blade (height ~0.11m)
    const verts = new Float32Array([
      -0.014, 0, 0,
      0.014, 0, 0,
      0.008, 0.06, 0.005,
      -0.008, 0.06, 0.005,
      0.0, 0.115, 0.014,
    ]);
    const indices = [0, 1, 2, 0, 2, 3, 3, 2, 4];
    bladeGeo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    bladeGeo.setIndex(indices);
    bladeGeo.computeVertexNormals();

    const bladeMat = new THREE.MeshStandardMaterial({
      color: 0x4f9330,
      roughness: 0.82,
      metalness: 0.02,
      side: THREE.DoubleSide,
    });

    // Inject lightweight wind-sway vertex shader!
    bladeMat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = this.grassUniformTime;
      shader.vertexShader =
        `uniform float uWindTime;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          float tipFactor = clamp(position.y / 0.115, 0.0, 1.0);
          #ifdef USE_INSTANCING
            vec4 instWorld = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          #else
            vec4 instWorld = vec4(0.0, 0.0, 0.0, 1.0);
          #endif
          float gust = sin(uWindTime * 1.9 + instWorld.x * 0.75 + instWorld.z * 0.55) * 0.028
                     + sin(uWindTime * 3.3 + instWorld.z * 1.4) * 0.01;
          transformed.x += gust * tipFactor * tipFactor;
          transformed.z += gust * 0.6 * tipFactor * tipFactor;
          `,
        );
    };

    this.backyardGrassMesh = new THREE.InstancedMesh(bladeGeo, bladeMat, bladeCount);
    this.backyardGrassMesh.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    let placed = 0;
    let seed = 104729;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    while (placed < bladeCount) {
      // Cluster denser near the playable court, sparser out toward fence
      const radius = Math.pow(rand(), 0.75) * 11.5;
      const angle = rand() * Math.PI * 2;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;

      // Keep tall blades out of the exact solid board footprint so blades don't poke through blue carpet!
      const inSouthBoard =
        Math.abs(x) < BOARD_WIDTH * 0.56 &&
        Math.abs(z - SOUTH_BOARD_Z) < BOARD_LENGTH * 0.54;
      const inNorthBoard =
        Math.abs(x) < BOARD_WIDTH * 0.56 &&
        Math.abs(z - NORTH_BOARD_Z) < BOARD_LENGTH * 0.54;

      const isUnderBoard = inSouthBoard || inNorthBoard;
      const scaleY = isUnderBoard ? 0.25 + rand() * 0.12 : 0.65 + rand() * 0.75;
      const scaleXZ = 0.8 + rand() * 0.6;

      dummy.position.set(x, 0, z);
      dummy.rotation.set((rand() - 0.5) * 0.22, rand() * Math.PI * 2, (rand() - 0.5) * 0.22);
      dummy.scale.set(scaleXZ, scaleY, scaleXZ);
      dummy.updateMatrix();
      this.backyardGrassMesh.setMatrixAt(placed, dummy.matrix);

      // Subtle lush shade variety across the yard
      color.setHSL(0.26 + (rand() - 0.5) * 0.05, 0.52 + rand() * 0.16, 0.3 + rand() * 0.14);
      this.backyardGrassMesh.setColorAt(placed, color);
      placed++;
    }
    this.backyardGrassMesh.instanceMatrix.needsUpdate = true;
    if (this.backyardGrassMesh.instanceColor) {
      this.backyardGrassMesh.instanceColor.needsUpdate = true;
    }
    this.backyardGroup.add(this.backyardGrassMesh);

    // 3. Cedar Privacy Fence enclosing the backyard
    const fenceMat = new THREE.MeshStandardMaterial({
      map: cedarTex.map,
      normalMap: cedarTex.normalMap,
      roughnessMap: cedarTex.roughnessMap,
      roughness: 0.86,
    });
    const postMat = new THREE.MeshStandardMaterial({ color: 0x5c3c24, roughness: 0.88 });
    const fenceSize = 10.5;
    const fenceH = 2.15;

    const addFenceRun = (
      x1: number,
      z1: number,
      x2: number,
      z2: number,
    ) => {
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      const panel = new THREE.Mesh(new THREE.BoxGeometry(len, fenceH, 0.08), fenceMat);
      panel.position.set((x1 + x2) / 2, fenceH / 2, (z1 + z2) / 2);
      panel.rotation.y = -Math.atan2(dz, dx);
      panel.castShadow = true;
      panel.receiveShadow = true;
      this.backyardGroup.add(panel);

      // Fence posts every ~2.6m
      const steps = Math.max(2, Math.round(len / 2.6));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.14, fenceH + 0.14, 0.14), postMat);
        post.position.set(x1 + dx * t, (fenceH + 0.14) / 2, z1 + dz * t);
        post.castShadow = true;
        this.backyardGroup.add(post);
      }
    };

    addFenceRun(-fenceSize, -fenceSize, fenceSize, -fenceSize);
    addFenceRun(fenceSize, -fenceSize, fenceSize, fenceSize);
    addFenceRun(fenceSize, fenceSize, -fenceSize, fenceSize);
    addFenceRun(-fenceSize, fenceSize, -fenceSize, -fenceSize);

    // 4. Stylized Backyard Trees & Shrubs peeking above the fence
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x563926, roughness: 0.92 });
    const leafColors = [0x2f6b29, 0x3b7d31, 0x265c23, 0x4b8a36];
    const treeCoords: Array<[number, number, number]> = [
      [-9.2, -9.2, 1.35],
      [-4.8, -11.4, 1.55],
      [2.5, -11.8, 1.45],
      [9.4, -8.8, 1.3],
      [11.5, -1.5, 1.5],
      [11.2, 6.2, 1.35],
      [-11.4, -2.5, 1.5],
      [-11.2, 5.8, 1.4],
      [-4.2, 11.6, 1.4],
      [5.5, 11.4, 1.45],
    ];

    for (const [tx, tz, sc] of treeCoords) {
      const tree = new THREE.Group();
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.22 * sc, 0.34 * sc, 3.0 * sc, 8),
        trunkMat,
      );
      trunk.position.y = 1.5 * sc;
      trunk.castShadow = true;
      tree.add(trunk);

      for (let c = 0; c < 4; c++) {
        const foliageMat = new THREE.MeshStandardMaterial({
          color: leafColors[(c + Math.abs(Math.round(tx))) % leafColors.length],
          roughness: 0.88,
        });
        const crown = new THREE.Mesh(
          new THREE.IcosahedronGeometry((1.35 - c * 0.16) * sc, 1),
          foliageMat,
        );
        crown.position.set(
          Math.cos(c * 2.1) * 0.55 * sc,
          (3.2 + c * 0.52) * sc,
          Math.sin(c * 2.1) * 0.55 * sc,
        );
        crown.castShadow = true;
        tree.add(crown);
      }
      tree.position.set(tx, 0, tz);
      this.backyardGroup.add(tree);
    }

    // 5. Overhead Patio String Lights (wooden posts + catenary wires + glowing warm bulbs!)
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x3b2a1e, roughness: 0.85 });
    const wireMat = new THREE.MeshBasicMaterial({ color: 0x1b1d22 });
    this.stringBulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff0c4,
      emissive: new THREE.Color(0xffb44c),
      emissiveIntensity: 1.5,
      roughness: 0.2,
    });

    const poleCoords: Array<[number, number]> = [
      [-4.8, -5.2],
      [4.8, -5.2],
      [4.8, 5.2],
      [-4.8, 5.2],
    ];
    for (const [px, pz] of poleCoords) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 3.85, 8), poleMat);
      pole.position.set(px, 1.925, pz);
      pole.castShadow = true;
      this.backyardGroup.add(pole);
    }

    const spans: Array<[THREE.Vector3, THREE.Vector3]> = [
      [new THREE.Vector3(-4.8, 3.7, -5.2), new THREE.Vector3(4.8, 3.7, -5.2)],
      [new THREE.Vector3(-4.8, 3.7, 5.2), new THREE.Vector3(4.8, 3.7, 5.2)],
      [new THREE.Vector3(-4.8, 3.7, -5.2), new THREE.Vector3(-4.8, 3.7, 5.2)],
      [new THREE.Vector3(4.8, 3.7, -5.2), new THREE.Vector3(4.8, 3.7, 5.2)],
    ];

    const bulbGeo = new THREE.SphereGeometry(0.048, 8, 8);
    for (const [pA, pB] of spans) {
      const mid = pA.clone().lerp(pB, 0.5);
      mid.y -= 0.42; // catenary sag
      const curve = new THREE.QuadraticBezierCurve3(pA, mid, pB);
      const cable = new THREE.Mesh(new THREE.TubeGeometry(curve, 20, 0.008, 6, false), wireMat);
      this.backyardGroup.add(cable);

      const bulbsPerSpan = 9;
      for (let i = 1; i < bulbsPerSpan; i++) {
        const pt = curve.getPoint(i / bulbsPerSpan);
        const bulb = new THREE.Mesh(bulbGeo, this.stringBulbMat);
        bulb.position.set(pt.x, pt.y - 0.06, pt.z);
        this.backyardGroup.add(bulb);
      }
    }

    // Two cozy warm point lights under the string lights for Night Glow & Golden Hour ambience
    for (const lz of [-2.4, 2.4]) {
      const ptLight = new THREE.PointLight(0xffb55a, 0, 12, 1.5);
      ptLight.position.set(0, 3.1, lz);
      this.backyardGroup.add(ptLight);
      this.stringLights.push(ptLight);
    }

    // 6. Backyard Hangout Props: Red Drink Cooler, Picnic Table, Charcoal Grill!
    this.buildCooler(-3.1, 0.4, 0.35, this.backyardGroup);
    this.buildPicnicTable(4.6, -1.1, 0.12, this.backyardGroup);
    this.buildBbqGrill(4.4, 2.2, this.backyardGroup);

    // 7. Fluffy Stylized Clouds (visible in Sunny BBQ & Golden Hour)
    const cloudMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.95,
      emissive: 0xffe4c4,
      emissiveIntensity: 0.12,
    });
    const cloudSpots: Array<[number, number, number, number]> = [
      [-14, 15, -24, 1.8],
      [9, 17, -28, 2.2],
      [22, 14, -10, 1.5],
      [-20, 16, 12, 1.7],
      [5, 18, 24, 2.0],
    ];
    for (const [cx, cy, cz, cs] of cloudSpots) {
      const cGroup = new THREE.Group();
      for (let p = 0; p < 4; p++) {
        const puff = new THREE.Mesh(
          new THREE.IcosahedronGeometry((1.4 - Math.abs(p - 1.5) * 0.25) * cs, 1),
          cloudMat,
        );
        puff.position.set((p - 1.5) * 1.15 * cs, (p % 2) * 0.35 * cs, (p % 3 - 1) * 0.35 * cs);
        cGroup.add(puff);
      }
      cGroup.position.set(cx, cy, cz);
      this.cloudsGroup.add(cGroup);
    }
    this.backyardGroup.add(this.cloudsGroup);

    // 8. Night Crescent Moon
    this.moonMesh = new THREE.Mesh(
      new THREE.SphereGeometry(2.2, 20, 20),
      new THREE.MeshBasicMaterial({ color: 0xf4f0d8 }),
    );
    this.moonMesh.position.set(-18, 22, -32);
    this.backyardGroup.add(this.moonMesh);

    // 9. Night Glow Fireflies + Golden Dust Motes
    const fireflyCount = 75;
    this.fireflyBasePositions = new Float32Array(fireflyCount * 3);
    const ffPos = new Float32Array(fireflyCount * 3);
    for (let i = 0; i < fireflyCount; i++) {
      const fx = (Math.random() - 0.5) * 14;
      const fy = 0.4 + Math.random() * 2.8;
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
      color: 0xd9ff66,
      size: 0.14,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.firefliesPoints = new THREE.Points(ffGeo, ffMat);
    this.backyardGroup.add(this.firefliesPoints);

    // Golden hour sunlit dust motes
    const dustGeo = ffGeo.clone();
    const dustMat = new THREE.PointsMaterial({
      color: 0xffdf99,
      size: 0.06,
      transparent: true,
      opacity: 0.45,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.goldenDustPoints = new THREE.Points(dustGeo, dustMat);
    this.backyardGroup.add(this.goldenDustPoints);
  }

  /**
   * Builds the COTTAGE LAKESIDE BEACH + ROARING BONFIRE world!
   */
  private buildCottageWorld(): void {
    const sandTex = createBeachSandTextures();
    const dockWoodTex = createCedarPlankTexture();

    // 1. Gently sculpted lakeside sandy beach peninsula (flat across the HolyBoard court,
    // curving gracefully into the lake on +X and behind the North beach at -Z so lake & bonfire frame in portrait!)
    const beachGeo = new THREE.PlaneGeometry(68, 68, 72, 72);
    beachGeo.rotateX(-Math.PI / 2);
    const pos = beachGeo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      let y = 0;
      const rightDrop = x > 2.0 ? Math.min(1, (x - 2.0) / 5.2) : 0;
      const backLakeDrop = z < -5.8 ? Math.min(1, (-5.8 - z) / 5.5) : 0;
      const waterDip = Math.max(rightDrop, backLakeDrop);
      if (waterDip > 0) {
        y = -waterDip * waterDip * 1.5;
      } else if (x < -4.2) {
        const t = Math.min(1, (-4.2 - x) / 8.0);
        y = t * 1.15 + Math.sin(z * 0.35) * 0.18 * t;
      }
      pos.setY(i, y);
    }
    beachGeo.computeVertexNormals();

    const sandMat = new THREE.MeshStandardMaterial({
      map: sandTex.map,
      normalMap: sandTex.normalMap,
      normalScale: new THREE.Vector2(0.8, 0.8),
      roughnessMap: sandTex.roughnessMap,
      roughness: 0.9,
      metalness: 0.02,
    });
    const beachMesh = new THREE.Mesh(beachGeo, sandMat);
    beachMesh.receiveShadow = true;
    this.cottageGroup.add(beachMesh);

    // 2. Animated Sparkling Reflective Cottage Lake wrapping around right + north bay!
    this.lakeUniforms = {
      uTime: { value: 0 },
      uFirePos: { value: new THREE.Vector3(-1.35, 1.0, -4.85) },
      uFireIntensity: { value: 1.0 },
    };

    const lakeMat = new THREE.ShaderMaterial({
      transparent: true,
      uniforms: this.lakeUniforms,
      vertexShader: /* glsl */ `
        uniform float uTime;
        varying vec3 vWorldPos;
        varying float vWave;
        void main() {
          vec3 p = position;
          float w = sin(p.x * 1.4 + uTime * 1.7) * 0.026
                  + cos(p.z * 1.1 - uTime * 1.35) * 0.022
                  + sin((p.x + p.z) * 2.4 + uTime * 2.3) * 0.011;
          p.y += w;
          vWave = w;
          vec4 wp = modelMatrix * vec4(p, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uFirePos;
        uniform float uFireIntensity;
        varying vec3 vWorldPos;
        varying float vWave;

        void main() {
          vec3 viewDir = normalize(cameraPosition - vWorldPos);
          float r1 = sin(vWorldPos.x * 3.8 + uTime * 2.1) * cos(vWorldPos.z * 3.2 - uTime * 1.6);
          float r2 = sin(vWorldPos.x * 7.5 - uTime * 2.9 + vWorldPos.z * 4.5);
          vec3 normal = normalize(vec3((r1 * 0.09 + r2 * 0.05), 1.0, (r1 * 0.07 - r2 * 0.05)));

          float fresnel = pow(1.0 - max(dot(viewDir, normal), 0.0), 3.0);

          vec3 deepLake = vec3(0.03, 0.11, 0.22);
          vec3 duskSkyReflect = vec3(0.46, 0.27, 0.36);
          vec3 col = mix(deepLake, duskSkyReflect, clamp(fresnel * 1.25 + 0.15, 0.0, 1.0));

          // Golden sunset specular shimmer across the lake
          vec3 sunDir = normalize(vec3(0.55, 0.18, -0.82));
          vec3 halfSun = normalize(sunDir + viewDir);
          float sunSpec = pow(max(dot(normal, halfSun), 0.0), 42.0);
          col += vec3(1.0, 0.65, 0.32) * sunSpec * 1.25;

          // Warm roaring bonfire orange reflection dancing on near-shore ripples!
          vec3 toFire = normalize(uFirePos - vWorldPos);
          vec3 halfFire = normalize(toFire + viewDir);
          float fireSpec = pow(max(dot(normal, halfFire), 0.0), 20.0);
          float fireDistAtten = 1.0 / (1.0 + 0.03 * dot(uFirePos - vWorldPos, uFirePos - vWorldPos));
          col += vec3(1.0, 0.46, 0.12) * fireSpec * fireDistAtten * 2.9 * uFireIntensity;

          // Subtle shoreline lapping foam along east shore (x ~ 2.9) and north cove (z ~ -6.7)
          float shoreWave = sin((vWorldPos.x + vWorldPos.z) * 1.7 + uTime * 1.6) * 0.2;
          float shoreRight = vWorldPos.x - 2.85 + shoreWave;
          float shoreNorth = -6.75 - vWorldPos.z + shoreWave;
          float inWater = max(shoreRight, shoreNorth);
          float foam = smoothstep(0.65, 0.0, abs(inWater)) * 0.52;
          col = mix(col, vec3(0.88, 0.85, 0.82), foam);

          float alpha = smoothstep(-0.25, 0.55, inWater) * 0.93;
          if (alpha < 0.02) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    const lakePlane = new THREE.Mesh(new THREE.PlaneGeometry(92, 92, 72, 72), lakeMat);
    lakePlane.rotation.x = -Math.PI / 2;
    lakePlane.position.set(16, -0.14, -14);
    this.cottageGroup.add(lakePlane);

    // 3. Weathered Wooden Cottage Dock stretching into the lake + Bobbing Red Canoe!
    const dockMat = new THREE.MeshStandardMaterial({
      map: dockWoodTex.map,
      normalMap: dockWoodTex.normalMap,
      roughness: 0.85,
    });
    const dockGroup = new THREE.Group();
    const deck = new THREE.Mesh(new THREE.BoxGeometry(5.8, 0.12, 1.9), dockMat);
    deck.position.set(5.4, 0.24, -4.4);
    deck.castShadow = true;
    deck.receiveShadow = true;
    dockGroup.add(deck);

    // Dock timber pilings
    const pilingMat = new THREE.MeshStandardMaterial({ color: 0x4b3525, roughness: 0.92 });
    for (const px of [3.2, 5.4, 7.6]) {
      for (const pz of [-5.2, -3.6]) {
        const piling = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.1, 1.45, 8), pilingMat);
        piling.position.set(px, 0.05, pz);
        dockGroup.add(piling);
      }
    }
    // Dock lantern post casting a cozy golden glow at the end of the dock
    const lanternPost = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 1.35, 8), pilingMat);
    lanternPost.position.set(7.9, 0.92, -3.6);
    dockGroup.add(lanternPost);
    const lanternGlass = new THREE.Mesh(
      new THREE.CylinderGeometry(0.09, 0.07, 0.22, 8),
      new THREE.MeshStandardMaterial({
        color: 0xffe4a0,
        emissive: 0xffa438,
        emissiveIntensity: 2.6,
      }),
    );
    lanternGlass.position.set(7.9, 1.65, -3.6);
    dockGroup.add(lanternGlass);
    this.cottageGroup.add(dockGroup);

    // Classic Red Cottage Canoe bobbing beside the dock
    this.canoeMesh = new THREE.Group();
    const canoeHullMat = new THREE.MeshStandardMaterial({
      color: 0xc22b23,
      roughness: 0.36,
      metalness: 0.08,
    });
    const hull = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 2.1, 6, 12), canoeHullMat);
    hull.rotation.z = Math.PI / 2;
    hull.scale.set(1, 0.45, 0.9);
    this.canoeMesh.add(hull);
    const interior = new THREE.Mesh(
      new THREE.BoxGeometry(2.0, 0.08, 0.46),
      new THREE.MeshStandardMaterial({ color: 0x8f5b34, roughness: 0.85 }),
    );
    interior.position.y = 0.09;
    this.canoeMesh.add(interior);
    this.canoeMesh.position.set(6.2, -0.05, -2.5);
    this.canoeMesh.rotation.y = 0.25;
    this.cottageGroup.add(this.canoeMesh);

    // 4. Shoreline Rocks & Driftwood
    const rockMat = new THREE.MeshStandardMaterial({ color: 0x73767a, roughness: 0.88 });
    const rockSpecs: Array<[number, number, number]> = [
      [2.85, -1.8, 0.28],
      [3.15, -1.5, 0.18],
      [2.95, 1.6, 0.34],
      [3.25, 2.0, 0.22],
      [2.65, 3.8, 0.4],
      [2.75, -6.2, 0.46],
    ];
    for (const [rx, rz, rs] of rockSpecs) {
      const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(rs, 1), rockMat);
      rock.scale.set(1.25, 0.65, 1.0);
      rock.position.set(rx, rs * 0.22 - 0.06, rz);
      rock.rotation.set(rx, rz, rx * 0.5);
      rock.castShadow = true;
      rock.receiveShadow = true;
      this.cottageGroup.add(rock);
    }

    // 5. THE ROARING STONE-RING BONFIRE (Positioned at [-1.35, 0, -4.85] so it glows right inside portrait FPV!)
    this.buildRoaringBonfire(-1.35, -4.85);

    // 6. Muskoka / Adirondack Cottage Chairs + Red Cooler beside the bonfire!
    this.buildMuskokaChair(-2.85, -5.25, 1.08, 0x265985);
    this.buildMuskokaChair(-2.55, -3.55, 2.25, 0xa8382c);
    this.buildCooler(-2.4, 1.8, 0.5, this.cottageGroup);

    // 7. Cozy Timber Cottage Cabin glowing warmly back in the pines + Tall Evergreen Pine Forest!
    this.buildCottageCabin(-9.8, -4.2);

    const pineCoords: Array<[number, number, number]> = [
      // Cottage shoreline pine bank on the left (-X)
      [-6.2, -5.2, 1.45],
      [-7.8, -1.2, 1.5],
      [-7.4, 4.2, 1.45],
      [-5.4, 8.2, 1.3],
      [-1.4, 9.6, 1.25],
      [1.8, 9.4, 1.15],
      [-11.5, 2.5, 1.65],
      [-10.2, -7.8, 1.6],
      // Distant silhouetted evergreen shoreline across the lake!
      [-12, -26, 2.5],
      [-4, -29, 2.8],
      [5, -28, 2.7],
      [16, -24, 2.9],
      [28, -18, 2.6],
      [31, -10, 3.0],
      [33, 2, 2.7],
      [30, 14, 2.9],
    ];
    for (const [px, pz, ps] of pineCoords) {
      this.buildPineTree(px, pz, ps, this.cottageGroup);
    }
  }

  private buildRoaringBonfire(fx: number, fz: number): void {
    const fireGroup = new THREE.Group();
    fireGroup.position.set(fx, 0, fz);

    // Circle of 14 river stones forming the firepit
    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x5c5854, roughness: 0.92 });
    const stoneCount = 14;
    for (let i = 0; i < stoneCount; i++) {
      const ang = (i / stoneCount) * Math.PI * 2;
      const rad = 0.72 + (i % 2) * 0.05;
      const stone = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.16 + (i % 3) * 0.028, 0),
        stoneMat,
      );
      stone.scale.set(1.2, 0.72, 1.0);
      stone.position.set(Math.cos(ang) * rad, 0.08, Math.sin(ang) * rad);
      stone.rotation.set(i * 0.5, ang, i * 0.3);
      stone.castShadow = true;
      stone.receiveShadow = true;
      fireGroup.add(stone);
    }

    // Glowing hot coal / ember mound
    this.emberBedMat = new THREE.MeshStandardMaterial({
      color: 0x2b0a02,
      emissive: new THREE.Color(0xff3c00),
      emissiveIntensity: 2.8,
      roughness: 0.9,
    });
    const emberBed = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.66, 0.14, 16), this.emberBedMat);
    emberBed.position.y = 0.05;
    fireGroup.add(emberBed);

    // Teepee pyramid of charred split firewood logs
    const logMat = new THREE.MeshStandardMaterial({
      color: 0x2a1c14,
      emissive: 0x551200,
      emissiveIntensity: 0.45,
      roughness: 0.95,
    });
    for (let i = 0; i < 7; i++) {
      const ang = (i / 7) * Math.PI * 2 + 0.2;
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.062, 0.88, 7), logMat);
      log.position.set(Math.cos(ang) * 0.24, 0.28, Math.sin(ang) * 0.24);
      log.rotation.z = Math.cos(ang) * 0.54;
      log.rotation.x = -Math.sin(ang) * 0.54;
      log.castShadow = true;
      fireGroup.add(log);
    }

    // Multi-layered Custom GLSL Roaring 3D Flame Cones!
    this.flameUniforms = {
      uTime: { value: 0 },
    };

    const makeFlameMat = (
      innerCol: number,
      outerCol: number,
      speed: number,
      phaseOffset: number,
      opacity: number,
    ) =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: this.flameUniforms.uTime,
          uInnerColor: { value: new THREE.Color(innerCol) },
          uOuterColor: { value: new THREE.Color(outerCol) },
          uSpeed: { value: speed },
          uPhase: { value: phaseOffset },
          uOpacity: { value: opacity },
        },
        vertexShader: /* glsl */ `
          uniform float uTime;
          uniform float uSpeed;
          uniform float uPhase;
          varying vec2 vUv;
          varying float vHeight;
          void main() {
            vUv = uv;
            vHeight = clamp(uv.y, 0.0, 1.0);
            vec3 p = position;
            float t = uTime * uSpeed + uPhase;
            // Roaring curling flame tongues licking upward!
            float swayX = (sin(t * 2.1 + p.y * 4.8) * 0.14 + sin(t * 4.3 + p.y * 8.5) * 0.06) * vHeight;
            float swayZ = (cos(t * 1.9 + p.y * 4.2) * 0.13 + cos(t * 3.7 + p.y * 7.5) * 0.05) * vHeight;
            float pinch = 1.0 + sin(t * 5.2 - p.y * 6.0) * 0.18 * vHeight;
            p.x = p.x * pinch + swayX;
            p.z = p.z * pinch + swayZ;
            p.y *= 1.0 + sin(t * 3.6 + uPhase) * 0.14;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform float uTime;
          uniform vec3 uInnerColor;
          uniform vec3 uOuterColor;
          uniform float uSpeed;
          uniform float uPhase;
          uniform float uOpacity;
          varying vec2 vUv;
          varying float vHeight;

          void main() {
            float t = uTime * uSpeed + uPhase;
            float tongue = sin(vUv.x * 18.85 + sin(t * 2.5 + vHeight * 4.0) * 1.6) * 0.5 + 0.5;
            float lick = sin(vUv.x * 31.4 - t * 4.5 + vHeight * 7.0) * 0.5 + 0.5;
            float shape = mix(1.0, tongue * 0.65 + lick * 0.35, smoothstep(0.15, 0.85, vHeight));

            float fadeTop = smoothstep(1.0, 0.25, vHeight + (1.0 - shape) * 0.42);
            float fadeBottom = smoothstep(0.0, 0.16, vHeight);
            float alpha = fadeTop * fadeBottom * uOpacity;
            if (alpha < 0.02) discard;

            vec3 col = mix(uInnerColor, uOuterColor, smoothstep(0.1, 0.78, vHeight));
            gl_FragColor = vec4(col * 1.35, alpha);
          }
        `,
      });

    // Outer roaring orange-crimson crown
    const outerFlame = new THREE.Mesh(
      new THREE.ConeGeometry(0.46, 1.38, 18, 14, true),
      makeFlameMat(0xff8c1a, 0xd92506, 2.3, 0.0, 0.78),
    );
    outerFlame.position.y = 0.74;
    fireGroup.add(outerFlame);

    // Mid bright golden-orange roaring flame
    const midFlame = new THREE.Mesh(
      new THREE.ConeGeometry(0.32, 1.12, 16, 12, true),
      makeFlameMat(0xffe166, 0xff5a0c, 2.8, 2.1, 0.86),
    );
    midFlame.position.set(0.05, 0.62, -0.04);
    fireGroup.add(midFlame);

    // Hot white-yellow inner core
    const innerFlame = new THREE.Mesh(
      new THREE.ConeGeometry(0.19, 0.75, 14, 10, true),
      makeFlameMat(0xfffbe0, 0xffb824, 3.4, 4.4, 0.92),
    );
    innerFlame.position.set(-0.04, 0.45, 0.03);
    fireGroup.add(innerFlame);

    // Rising glowing ember sparks particle system (65 sparks!)
    const emberCount = 65;
    const emberPos = new Float32Array(emberCount * 3);
    this.emberData = [];
    for (let i = 0; i < emberCount; i++) {
      const life = Math.random() * 2.4;
      const p: EmberParticle = {
        x: fx,
        y: 0.25 + life * 1.1,
        z: fz,
        vy: 0.75 + Math.random() * 1.1,
        phase: Math.random() * Math.PI * 2,
        radius: 0.08 + Math.random() * 0.42,
        life,
        maxLife: 1.6 + Math.random() * 1.6,
      };
      this.emberData.push(p);
      emberPos[i * 3] = fx;
      emberPos[i * 3 + 1] = p.y;
      emberPos[i * 3 + 2] = fz;
    }

    const emberGeo = new THREE.BufferGeometry();
    emberGeo.setAttribute('position', new THREE.BufferAttribute(emberPos, 3));
    const emberMat = new THREE.PointsMaterial({
      color: 0xffaa33,
      size: 0.09,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.emberPoints = new THREE.Points(emberGeo, emberMat);
    this.cottageGroup.add(this.emberPoints);

    this.cottageGroup.add(fireGroup);
  }

  private buildMuskokaChair(x: number, z: number, rotY: number, colorHex: number): void {
    const chair = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.75 });

    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.06, 0.65), mat);
    seat.position.set(0, 0.34, 0);
    seat.rotation.x = -0.18;
    seat.castShadow = true;
    chair.add(seat);

    const back = new THREE.Mesh(new THREE.BoxGeometry(0.66, 0.78, 0.06), mat);
    back.position.set(0, 0.68, -0.34);
    back.rotation.x = -0.34;
    back.castShadow = true;
    chair.add(back);

    for (const side of [-1, 1]) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.05, 0.78), mat);
      arm.position.set(side * 0.36, 0.54, 0.02);
      arm.castShadow = true;
      chair.add(arm);

      const legF = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.54, 0.07), mat);
      legF.position.set(side * 0.32, 0.27, 0.28);
      chair.add(legF);

      const legB = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.36, 0.07), mat);
      legB.position.set(side * 0.32, 0.18, -0.26);
      chair.add(legB);
    }

    chair.position.set(x, 0, z);
    chair.rotation.y = rotY;
    this.cottageGroup.add(chair);
  }

  private buildCottageCabin(x: number, z: number): void {
    const cabin = new THREE.Group();
    const timberMat = new THREE.MeshStandardMaterial({ color: 0x69452c, roughness: 0.88 });
    const roofMat = new THREE.MeshStandardMaterial({ color: 0x26313a, roughness: 0.82 });
    const glowWinMat = new THREE.MeshStandardMaterial({
      color: 0xffdf90,
      emissive: 0xffa630,
      emissiveIntensity: 2.1,
      roughness: 0.2,
    });

    const body = new THREE.Mesh(new THREE.BoxGeometry(4.6, 2.7, 5.6), timberMat);
    body.position.y = 1.35;
    body.castShadow = true;
    cabin.add(body);

    const roof = new THREE.Mesh(new THREE.ConeGeometry(4.4, 2.1, 4), roofMat);
    roof.position.y = 3.7;
    roof.rotation.y = Math.PI / 4;
    cabin.add(roof);

    // Warm glowing cabin windows facing the beach
    for (const wz of [-1.4, 1.4]) {
      const win = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 0.95), glowWinMat);
      win.position.set(2.32, 1.55, wz);
      win.rotation.y = Math.PI / 2;
      cabin.add(win);
    }

    cabin.position.set(x, 0.55, z);
    cabin.rotation.y = 0.28;
    this.cottageGroup.add(cabin);
  }

  private buildPineTree(x: number, z: number, sc: number, parent: THREE.Group): void {
    const pine = new THREE.Group();
    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.14 * sc, 0.22 * sc, 1.6 * sc, 7),
      new THREE.MeshStandardMaterial({ color: 0x452d1d, roughness: 0.95 }),
    );
    trunk.position.y = 0.8 * sc;
    pine.add(trunk);

    const pineMat = new THREE.MeshStandardMaterial({ color: 0x1a3e28, roughness: 0.9 });
    for (let t = 0; t < 4; t++) {
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry((1.35 - t * 0.26) * sc, (1.65 - t * 0.14) * sc, 8),
        pineMat,
      );
      cone.position.y = (1.65 + t * 0.95) * sc;
      cone.castShadow = true;
      pine.add(cone);
    }
    pine.position.set(x, 0, z);
    parent.add(pine);
  }

  private buildCooler(x: number, z: number, rotY: number, parent: THREE.Group): void {
    const cooler = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.68, 0.44, 0.42),
      new THREE.MeshStandardMaterial({ color: 0xd62d26, roughness: 0.42 }),
    );
    body.position.y = 0.22;
    body.castShadow = true;
    cooler.add(body);

    const lid = new THREE.Mesh(
      new THREE.BoxGeometry(0.71, 0.08, 0.45),
      new THREE.MeshStandardMaterial({ color: 0xf4f6fa, roughness: 0.35 }),
    );
    lid.position.y = 0.46;
    lid.castShadow = true;
    cooler.add(lid);

    cooler.position.set(x, 0, z);
    cooler.rotation.y = rotY;
    parent.add(cooler);
  }

  private buildPicnicTable(x: number, z: number, rotY: number, parent: THREE.Group): void {
    const table = new THREE.Group();
    const wood = new THREE.MeshStandardMaterial({ color: 0x9b6b42, roughness: 0.86 });

    const top = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.07, 1.95), wood);
    top.position.y = 0.74;
    top.castShadow = true;
    table.add(top);

    for (const bx of [-0.82, 0.82]) {
      const bench = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.06, 1.95), wood);
      bench.position.set(bx, 0.44, 0);
      bench.castShadow = true;
      table.add(bench);
    }
    for (const lz of [-0.68, 0.68]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.72, 0.08), wood);
      leg.position.set(0, 0.36, lz);
      table.add(leg);
    }

    table.position.set(x, 0, z);
    table.rotation.y = rotY;
    parent.add(table);
  }

  private buildBbqGrill(x: number, z: number, parent: THREE.Group): void {
    const grill = new THREE.Group();
    const darkMetal = new THREE.MeshStandardMaterial({
      color: 0x1e2229,
      metalness: 0.65,
      roughness: 0.35,
    });
    const chrome = new THREE.MeshStandardMaterial({
      color: 0xd9e0e8,
      metalness: 0.88,
      roughness: 0.2,
    });

    const kettle = new THREE.Mesh(new THREE.SphereGeometry(0.36, 16, 12), darkMetal);
    kettle.position.y = 0.86;
    kettle.castShadow = true;
    grill.add(kettle);

    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.04, 0.05), chrome);
    handle.position.set(0, 1.24, 0);
    grill.add(handle);

    for (let i = 0; i < 3; i++) {
      const ang = (i / 3) * Math.PI * 2;
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.82, 6), chrome);
      leg.position.set(Math.cos(ang) * 0.22, 0.41, Math.sin(ang) * 0.22);
      leg.rotation.z = Math.cos(ang) * 0.16;
      leg.rotation.x = -Math.sin(ang) * 0.16;
      grill.add(leg);
    }

    // Subtle rising BBQ smoke puffs (visible in Sunny BBQ theme)
    this.bbqSmokeGroup = new THREE.Group();
    const smokeMat = new THREE.MeshBasicMaterial({
      color: 0xf4f6fa,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });
    for (let s = 0; s < 5; s++) {
      const puff = new THREE.Mesh(new THREE.SphereGeometry(0.12 + s * 0.04, 8, 8), smokeMat);
      puff.position.set(0, 1.35 + s * 0.35, 0);
      this.bbqSmokeGroup.add(puff);
    }
    grill.add(this.bbqSmokeGroup);

    grill.position.set(x, 0, z);
    parent.add(grill);
  }

  /**
   * Switches seamlessly between all 4 themes with tailored sky, fog, shadows, PMREM IBL & special FX.
   */
  public applyTheme(theme: ThemeId): void {
    this.currentTheme = theme;
    const isCottage = theme === 'cottage';
    const isNight = theme === 'night';

    this.backyardGroup.visible = !isCottage;
    this.cottageGroup.visible = isCottage;

    this.cloudsGroup.visible = theme === 'golden' || theme === 'sunny';
    this.moonMesh.visible = isNight;
    this.firefliesPoints.visible = isNight;
    this.goldenDustPoints.visible = theme === 'golden';
    this.bbqSmokeGroup.visible = theme === 'sunny';

    if (theme === 'golden') {
      this.skyUniforms.uTopColor.value.setHex(0x1f4b82);
      this.skyUniforms.uMidColor.value.setHex(0xc96c50);
      this.skyUniforms.uHorizonColor.value.setHex(0xffbb70);
      this.skyUniforms.uSunDir.value.set(0.55, 0.2, -0.82).normalize();
      this.skyUniforms.uSunColor.value.setHex(0xffe19c);
      this.skyUniforms.uSunIntensity.value = 1.05;
      this.skyUniforms.uStarAmount.value = 0.0;

      this.sunLight.color.setHex(0xffb468);
      this.sunLight.intensity = 3.1;
      this.sunLight.position.set(7.5, 6.2, -9.5);
      this.hemiLight.color.setHex(0xffd6a6);
      this.hemiLight.groundColor.setHex(0x3a512a);
      this.hemiLight.intensity = 0.95;
      this.fillLight.color.setHex(0x88b4ff);
      this.fillLight.intensity = 0.55;

      this.bonfireLight.intensity = 0;
      this.stringBulbMat.emissiveIntensity = 1.4;
      this.stringLights.forEach((l) => (l.intensity = 1.2));
      this.scene.fog = new THREE.FogExp2(0xd89d74, 0.015);
    } else if (theme === 'sunny') {
      this.skyUniforms.uTopColor.value.setHex(0x1970d6);
      this.skyUniforms.uMidColor.value.setHex(0x63b3f5);
      this.skyUniforms.uHorizonColor.value.setHex(0xd4eeff);
      this.skyUniforms.uSunDir.value.set(0.42, 0.65, -0.58).normalize();
      this.skyUniforms.uSunColor.value.setHex(0xfffbe6);
      this.skyUniforms.uSunIntensity.value = 0.85;
      this.skyUniforms.uStarAmount.value = 0.0;

      this.sunLight.color.setHex(0xfff7e2);
      this.sunLight.intensity = 3.4;
      this.sunLight.position.set(6.5, 13.0, -7.0);
      this.hemiLight.color.setHex(0x9bd6ff);
      this.hemiLight.groundColor.setHex(0x42702c);
      this.hemiLight.intensity = 1.2;
      this.fillLight.color.setHex(0xffffff);
      this.fillLight.intensity = 0.5;

      this.bonfireLight.intensity = 0;
      this.stringBulbMat.emissiveIntensity = 0.1;
      this.stringLights.forEach((l) => (l.intensity = 0));
      this.scene.fog = new THREE.FogExp2(0xc4e5ff, 0.01);
    } else if (theme === 'night') {
      this.skyUniforms.uTopColor.value.setHex(0x050b1c);
      this.skyUniforms.uMidColor.value.setHex(0x0e1d3d);
      this.skyUniforms.uHorizonColor.value.setHex(0x1d2b4f);
      this.skyUniforms.uSunDir.value.set(-0.4, 0.5, -0.7).normalize();
      this.skyUniforms.uSunColor.value.setHex(0xa8c8ff);
      this.skyUniforms.uSunIntensity.value = 0.12;
      this.skyUniforms.uStarAmount.value = 1.0;

      this.sunLight.color.setHex(0x7faeff);
      this.sunLight.intensity = 0.9;
      this.sunLight.position.set(-6, 11, -8);
      this.hemiLight.color.setHex(0x3a5a96);
      this.hemiLight.groundColor.setHex(0x141d29);
      this.hemiLight.intensity = 0.72;
      this.fillLight.color.setHex(0xffbe6b);
      this.fillLight.intensity = 0.55;

      this.bonfireLight.intensity = 0;
      this.stringBulbMat.emissiveIntensity = 3.8;
      this.stringLights.forEach((l) => (l.intensity = 7.5));
      this.scene.fog = new THREE.FogExp2(0x0c162d, 0.022);
    } else if (theme === 'cottage') {
      // Magical Lakeside Sunset-Dusk + Roaring Bonfire!
      this.skyUniforms.uTopColor.value.setHex(0x0c1a38);
      this.skyUniforms.uMidColor.value.setHex(0x6e3252);
      this.skyUniforms.uHorizonColor.value.setHex(0xf27a44);
      this.skyUniforms.uSunDir.value.set(0.72, 0.12, -0.68).normalize();
      this.skyUniforms.uSunColor.value.setHex(0xffb866);
      this.skyUniforms.uSunIntensity.value = 0.92;
      this.skyUniforms.uStarAmount.value = 0.65;

      this.sunLight.color.setHex(0xff8e53);
      this.sunLight.intensity = 1.55;
      this.sunLight.position.set(10, 4.8, -8);
      this.hemiLight.color.setHex(0x88649a);
      this.hemiLight.groundColor.setHex(0x3d2a1c);
      this.hemiLight.intensity = 0.8;
      this.fillLight.color.setHex(0x5b8ad6);
      this.fillLight.intensity = 0.48;

      this.bonfireLight.intensity = 14.0;
      this.stringLights.forEach((l) => (l.intensity = 0));
      this.scene.fog = new THREE.FogExp2(0x281e36, 0.015);
    }

    this.callbacks.onNightModeChanged?.(isNight);
    this.rebuildEnvMap();
  }

  /**
   * Generates a real-time PMREM HDR reflection map from our procedural sky dome so
   * painted steel washers and water gleam accurately in every theme!
   */
  private rebuildEnvMap(): void {
    const skyScene = new THREE.Scene();
    const tempSky = new THREE.Mesh(
      new THREE.SphereGeometry(20, 16, 10),
      this.skyMesh.material as THREE.Material,
    );
    skyScene.add(tempSky);

    if (this.currentEnvRT) {
      this.currentEnvRT.dispose();
    }
    this.currentEnvRT = this.pmrem.fromScene(skyScene, 0.04);
    this.scene.environment = this.currentEnvRT.texture;
    tempSky.geometry.dispose();
  }

  /**
   * Per-frame animation of grass wind, clouds, fireflies, lake waves, canoe bob, and roaring bonfire!
   */
  public update(dt: number): void {
    this.elapsed += dt;
    this.skyUniforms.uTime.value = this.elapsed;
    this.grassUniformTime.value = this.elapsed;

    // Gentle cloud drift
    if (this.cloudsGroup.visible) {
      this.cloudsGroup.rotation.y += dt * 0.008;
    }

    // BBQ grill smoke wisps
    if (this.bbqSmokeGroup.visible) {
      this.bbqSmokeGroup.children.forEach((puff, idx) => {
        const cycle = (this.elapsed * 0.45 + idx * 0.2) % 1;
        puff.position.y = 1.25 + cycle * 1.45;
        puff.position.x = Math.sin(this.elapsed * 1.5 + idx) * 0.14 * cycle;
        const sc = 0.6 + cycle * 1.1;
        puff.scale.setScalar(sc);
      });
    }

    // Drifting fireflies / dust motes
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

    // Cottage Lakeside animations: lake ripples, canoe bobbing, roaring bonfire flames, embers & flickering light!
    if (this.currentTheme === 'cottage') {
      this.lakeUniforms.uTime.value = this.elapsed;
      this.flameUniforms.uTime.value = this.elapsed;

      // Multi-frequency organic bonfire flicker
      const flicker =
        1.0 +
        Math.sin(this.elapsed * 11.3) * 0.14 +
        Math.sin(this.elapsed * 19.7 + 1.2) * 0.09 +
        Math.cos(this.elapsed * 6.4) * 0.11;

      this.bonfireLight.intensity = 17.0 * flicker;
      this.bonfireLight.position.x = -1.35 + Math.sin(this.elapsed * 13.0) * 0.05;
      this.bonfireLight.position.y = 1.05 + Math.cos(this.elapsed * 9.5) * 0.06;
      this.emberBedMat.emissiveIntensity = 2.6 * flicker;
      this.lakeUniforms.uFireIntensity.value = flicker;

      // Gentle lakeside bob for the red canoe
      this.canoeMesh.position.y = -0.05 + Math.sin(this.elapsed * 1.65) * 0.032;
      this.canoeMesh.rotation.z = Math.sin(this.elapsed * 1.3) * 0.04;

      // Swirling rising orange bonfire embers!
      const eAttr = this.emberPoints.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < this.emberData.length; i++) {
        const p = this.emberData[i];
        p.life += dt;
        if (p.life >= p.maxLife) {
          p.life = 0;
          p.radius = 0.06 + Math.random() * 0.35;
          p.phase = Math.random() * Math.PI * 2;
        }
        const progress = p.life / p.maxLife;
        const swirlAng = p.phase + this.elapsed * 2.2 + progress * 4.5;
        const r = p.radius * (1.0 + progress * 1.8);
        eAttr.setXYZ(
          i,
          p.x + Math.cos(swirlAng) * r,
          0.25 + p.life * p.vy,
          p.z + Math.sin(swirlAng) * r,
        );
      }
      eAttr.needsUpdate = true;
    }
  }
}
