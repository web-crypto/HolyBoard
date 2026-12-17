import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, '../public/assets');
const HDRI_DIR = path.join(ASSETS_DIR, 'hdris');
const TEX_DIR = path.join(ASSETS_DIR, 'textures');

fs.mkdirSync(HDRI_DIR, { recursive: true });
fs.mkdirSync(TEX_DIR, { recursive: true });

const HEADERS = { 'User-Agent': 'HolyBoard3D-AssetFetcher/1.0' };

async function fetchJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function downloadFile(url, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 2048) {
    console.log(`  [cached] ${path.relative(ASSETS_DIR, dest)}`);
    return;
  }
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  console.log(`  [saved]  ${path.relative(ASSETS_DIR, dest)} (${(buf.length / 1024).toFixed(0)} KB)`);
}

function pickBestAsset(catalog, preferredIds, keywordFallback) {
  for (const id of preferredIds) {
    if (catalog[id]) return id;
  }
  const entries = Object.entries(catalog);
  for (const kw of keywordFallback) {
    const match = entries.find(([id, meta]) => {
      const hay = `${id} ${meta.name || ''} ${(meta.tags || []).join(' ')} ${(meta.categories || []).join(' ')}`.toLowerCase();
      return kw.every((w) => hay.includes(w));
    });
    if (match) return match[0];
  }
  throw new Error(`Could not find asset matching ${preferredIds.join(', ')}`);
}

async function fetchHdri(catalog, outName, preferredIds, fallbackKeywords) {
  const id = pickBestAsset(catalog, preferredIds, fallbackKeywords);
  console.log(`\nHDRI [${outName}] -> Poly Haven '${id}'`);
  const files = await fetchJson(`https://api.polyhaven.com/files/${id}`);
  const hdrInfo = files.hdri?.['2k']?.hdr || files.hdri?.['1k']?.hdr;
  if (!hdrInfo?.url) throw new Error(`No HDR URL found for ${id}`);
  // Prefer 1k for snappy mobile load (~1.4 MB) unless unavailable
  const mobileHdr = files.hdri?.['1k']?.hdr || hdrInfo;
  await downloadFile(mobileHdr.url, path.join(HDRI_DIR, `${outName}.hdr`));
}

async function fetchTextureSet(catalog, outName, preferredIds, fallbackKeywords) {
  const id = pickBestAsset(catalog, preferredIds, fallbackKeywords);
  console.log(`\nTexture [${outName}] -> Poly Haven '${id}'`);
  const files = await fetchJson(`https://api.polyhaven.com/files/${id}`);
  const dir = path.join(TEX_DIR, outName);
  fs.mkdirSync(dir, { recursive: true });

  const pickChannel = (keys) => {
    for (const k of keys) {
      const ch = files[k]?.['1k']?.jpg || files[k]?.['1k']?.png;
      if (ch?.url) return ch.url;
    }
    return null;
  };

  const diffUrl = pickChannel(['Diffuse', 'col', 'albedo']);
  const norUrl = pickChannel(['nor_gl', 'Normal']);
  const roughUrl = pickChannel(['Rough', 'roughness']);
  const armUrl = pickChannel(['arm']);

  if (diffUrl) await downloadFile(diffUrl, path.join(dir, 'diff.jpg'));
  if (norUrl) await downloadFile(norUrl, path.join(dir, 'nor.jpg'));
  if (roughUrl) await downloadFile(roughUrl, path.join(dir, 'rough.jpg'));
  if (armUrl) await downloadFile(armUrl, path.join(dir, 'arm.jpg'));
}

async function main() {
  console.log('Querying Poly Haven CC0 catalog...');
  const [hdris, textures] = await Promise.all([
    fetchJson('https://api.polyhaven.com/assets?t=hdris'),
    fetchJson('https://api.polyhaven.com/assets?t=textures'),
  ]);

  // 4 Real Photographic Pure-Sky / Outdoor HDRIs!
  await fetchHdri(
    hdris,
    'golden',
    ['evening_road_01_puresky', 'kloppenheim_06_puresky', 'kloofendal_48d_partly_cloudy_puresky', 'belfast_sunset_puresky'],
    [['sunset', 'puresky'], ['golden', 'sky'], ['sunset', 'outdoor']],
  );

  await fetchHdri(
    hdris,
    'sunny',
    ['syferfontein_1d_clear_puresky', 'kloofendal_43d_clear_puresky', 'kloofendal_48d_partly_cloudy_puresky'],
    [['clear', 'puresky'], ['sunny', 'puresky'], ['partly', 'cloudy', 'puresky']],
  );

  await fetchHdri(
    hdris,
    'night',
    ['rogland_clear_night', 'kloppenheim_02_puresky', 'dikhololo_night', 'satara_night'],
    [['clear', 'night'], ['night', 'stars'], ['night']],
  );

  await fetchHdri(
    hdris,
    'cottage',
    ['qwantani_dusk_2_puresky', 'belfast_sunset_puresky', 'kiara_1_dawn', 'spruit_sunrise', 'mud_road_puresky'],
    [['dusk', 'puresky'], ['sunset', 'puresky'], ['sunrise']],
  );

  // Real Photoscanned 1K PBR Texture Sets!
  await fetchTextureSet(
    textures,
    'grass',
    ['leafy_grass', 'grass_medium_01', 'short_grass', 'sparse_grass', 'grass_path_2'],
    [['grass', 'lawn'], ['grass']],
  );

  await fetchTextureSet(
    textures,
    'sand',
    ['coast_sand_01', 'coast_sand_02', 'sand_01', 'sandy_gravel_02'],
    [['coast', 'sand'], ['beach', 'sand'], ['sand']],
  );

  await fetchTextureSet(
    textures,
    'wood_planks',
    ['weathered_brown_planks', 'wood_planks_dirt', 'wooden_planks', 'rustic_wood_planks'],
    [['weathered', 'planks'], ['wood', 'planks']],
  );

  await fetchTextureSet(
    textures,
    'plywood',
    ['plywood', 'wood_table_001', 'fine_grained_wood'],
    [['plywood'], ['wood', 'grain']],
  );

  await fetchTextureSet(
    textures,
    'rock',
    ['rock_06', 'rock_08', 'aerial_rocks_02', 'mossy_rock'],
    [['granite', 'rock'], ['rock']],
  );

  await fetchTextureSet(
    textures,
    'bark',
    ['bark_brown_02', 'pine_bark', 'bark_willow', 'tree_bark_01'],
    [['pine', 'bark'], ['bark']],
  );

  await fetchTextureSet(
    textures,
    'shingles',
    ['roof_slates_02', 'roof_07', 'wooden_roof_01', 'clay_roof_tiles'],
    [['roof', 'slate'], ['roof', 'wood'], ['roof']],
  );

  await fetchTextureSet(
    textures,
    'carpet',
    ['fabric_pattern_07', 'velour_velvet', 'denim_fabric', 'blue_fabric'],
    [['carpet'], ['fabric', 'woven'], ['fabric']],
  );

  console.log('\nAll Poly Haven CC0 HDRIs & PBR textures downloaded successfully!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
