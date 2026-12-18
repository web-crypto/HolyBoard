import fs from 'node:fs/promises';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, meshopt, textureCompress } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';

const ROOT = process.cwd();
const TARGETS = [
  {
    rel: 'public/assets/garage/garage_room.glb',
    baseColorMax: 2048,
    baseColorQuality: 85,
    auxMax: 512,
    auxQuality: 84,
  },
  {
    rel: 'public/assets/models/player_character.glb',
    baseColorMax: 512,
    baseColorQuality: 84,
    auxMax: 512,
    auxQuality: 84,
  },
  {
    rel: 'public/assets/models/fpv_hands.glb',
    baseColorMax: 512,
    baseColorQuality: 86,
    auxMax: 512,
    auxQuality: 86,
  },
  {
    rel: 'public/assets/models/cottage.glb',
    baseColorMax: 512,
    baseColorQuality: 82,
    auxMax: 512,
    auxQuality: 82,
  },
  {
    rel: 'public/assets/models/firepit.glb',
    baseColorMax: 512,
    baseColorQuality: 82,
    auxMax: 512,
    auxQuality: 82,
  },
  {
    rel: 'public/assets/models/muskoka_chair.glb',
    baseColorMax: 512,
    baseColorQuality: 82,
    auxMax: 512,
    auxQuality: 82,
  },
  {
    rel: 'public/assets/models/picnic_table.glb',
    baseColorMax: 512,
    baseColorQuality: 82,
    auxMax: 512,
    auxQuality: 82,
  },
  {
    rel: 'public/assets/models/canoe.glb',
    baseColorMax: 512,
    baseColorQuality: 82,
    auxMax: 512,
    auxQuality: 82,
  },
  {
    rel: 'public/assets/models/kettle_bbq.glb',
    baseColorMax: 512,
    baseColorQuality: 84,
    auxMax: 512,
    auxQuality: 84,
  },
  {
    rel: 'public/assets/models/cooler.glb',
    baseColorMax: 512,
    baseColorQuality: 84,
    auxMax: 512,
    auxQuality: 84,
  },
];

await MeshoptEncoder.ready;
await MeshoptDecoder.ready;

const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({
    'meshopt.decoder': MeshoptDecoder,
    'meshopt.encoder': MeshoptEncoder,
  });

let totalBefore = 0;
let totalAfter = 0;

for (const item of TARGETS) {
  const fullPath = path.join(ROOT, item.rel);
  const beforeStat = await fs.stat(fullPath);
  const doc = await io.read(fullPath);

  await doc.transform(
    dedup(),
    // Keep baseColor hero signage/murals crisp while slimming auxiliary normal/roughness/occlusion maps!
    textureCompress({
      encoder: sharp,
      targetFormat: 'webp',
      slots: /^(normalTexture|metallicRoughnessTexture|occlusionTexture)$/,
      quality: item.auxQuality,
      resize: [item.auxMax, item.auxMax],
    }),
    textureCompress({
      encoder: sharp,
      targetFormat: 'webp',
      slots: /^(?!(normalTexture|metallicRoughnessTexture|occlusionTexture)$).*$/,
      quality: item.baseColorQuality,
      resize: [item.baseColorMax, item.baseColorMax],
    }),
    meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  );

  // Sanity-check critical runtime invariants before writing back
  const nodeNames = new Set(doc.getRoot().listNodes().map((n) => n.getName()));
  const meshNames = new Set(doc.getRoot().listMeshes().map((m) => m.getName()));
  const matNames = new Set(doc.getRoot().listMaterials().map((m) => m.getName()));
  const hasAttr = (semantic) =>
    doc
      .getRoot()
      .listMeshes()
      .some((m) => m.listPrimitives().some((p) => p.getAttribute(semantic) !== null));
  const morphCount = doc
    .getRoot()
    .listMeshes()
    .reduce((acc, m) => acc + m.listPrimitives().reduce((a, p) => a + p.listTargets().length, 0), 0);

  if (item.rel.endsWith('garage_room.glb')) {
    if (!hasAttr('TEXCOORD_1')) throw new Error('garage_room.glb lost TEXCOORD_1!');
    if (!matNames.has('PongTableGloss')) throw new Error('garage_room.glb lost PongTableGloss!');
  }
  if (item.rel.endsWith('player_character.glb')) {
    if (!nodeNames.has('LeftEyePivot') || !nodeNames.has('RightEyePivot')) {
      throw new Error('player_character.glb lost eye pivots!');
    }
    if (morphCount < 4) throw new Error(`player_character.glb lost morph targets (${morphCount})!`);
  }
  if (item.rel.endsWith('fpv_hands.glb')) {
    if (!hasAttr('COLOR_0')) throw new Error('fpv_hands.glb lost COLOR_0 crease AO!');
    if (morphCount < 2) throw new Error(`fpv_hands.glb lost morph targets (${morphCount})!`);
  }
  if (item.rel.endsWith('firepit.glb') && !meshNames.has('EmberBed') && !nodeNames.has('EmberBed')) {
    throw new Error('firepit.glb lost EmberBed!');
  }

  await io.write(fullPath, doc);
  const afterStat = await fs.stat(fullPath);

  totalBefore += beforeStat.size;
  totalAfter += afterStat.size;
  const pct = (((beforeStat.size - afterStat.size) / beforeStat.size) * 100).toFixed(1);
  console.log(
    `${item.rel.padEnd(46)} ${(beforeStat.size / 1024).toFixed(1).padStart(7)} KB -> ${(
      afterStat.size / 1024
    )
      .toFixed(1)
      .padStart(7)} KB  (-${pct}%)  [morphs:${morphCount}]`,
  );
}

const totalPct = (((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1);
console.log(
  `\nTOTAL GLBs: ${(totalBefore / (1024 * 1024)).toFixed(2)} MB -> ${(
    totalAfter /
    (1024 * 1024)
  ).toFixed(2)} MB  (-${totalPct}%)`,
);
