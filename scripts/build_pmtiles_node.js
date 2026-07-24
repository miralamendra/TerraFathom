import fs from 'fs';
import path from 'path';
import geojsonvt from 'geojson-vt';
import vtpbf from 'vt-pbf';
import * as pmtiles from 'pmtiles';

function writeVarint(value) {
  const buf = [];
  while (value >= 0x80) {
    buf.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  buf.push(value & 0x7f);
  return Buffer.from(buf);
}

function serializeDirectory(entries) {
  const buffers = [];
  buffers.push(writeVarint(entries.length));
  
  let lastTileId = 0;
  for (const entry of entries) {
    buffers.push(writeVarint(entry.tileId - lastTileId));
    lastTileId = entry.tileId;
  }
  
  for (const entry of entries) {
    buffers.push(writeVarint(entry.runLength));
  }
  
  for (const entry of entries) {
    buffers.push(writeVarint(entry.length));
  }
  
  for (let i = 0; i < entries.length; i++) {
    if (i === 0) {
      buffers.push(writeVarint(entries[i].offset));
    } else {
      const diff = entries[i].offset - (entries[i - 1].offset + entries[i - 1].length);
      buffers.push(writeVarint(diff + 1));
    }
  }
  
  return Buffer.concat(buffers);
}

async function buildPMTilesForDataset(geojsonPath, outPath, layerName, minZoom = 6, maxZoom = 15) {
  console.log(`\n======================================================`);
  console.log(`Processing GeoJSON -> PMTiles: ${path.basename(geojsonPath)} -> ${path.basename(outPath)}`);
  
  if (!fs.existsSync(geojsonPath)) {
    console.error('Missing input GeoJSON at:', geojsonPath);
    return;
  }

  const fileStats = fs.statSync(geojsonPath);
  console.log(`File Size: ${(fileStats.size / 1024 / 1024).toFixed(2)} MB`);

  const rawData = JSON.parse(fs.readFileSync(geojsonPath, 'utf8'));
  const featureCount = rawData.features ? rawData.features.length : 0;
  console.log(`Loaded ${featureCount.toLocaleString()} features. Slicing vector tiles...`);

  // Clean and trim properties to minimize tile size
  for (const f of rawData.features) {
    if (f.geometry && f.geometry.coordinates) {
      // Round coordinates to 6 decimal places (~11cm precision)
      const roundCoord = (c) => Math.round(c * 1e6) / 1e6;
      if (f.geometry.type === 'LineString') {
        f.geometry.coordinates = f.geometry.coordinates.map(pt => [roundCoord(pt[0]), roundCoord(pt[1])]);
      } else if (f.geometry.type === 'MultiLineString') {
        f.geometry.coordinates = f.geometry.coordinates.map(line => line.map(pt => [roundCoord(pt[0]), roundCoord(pt[1])]));
      }
    }
  }

  const tileIndex = geojsonvt(rawData, {
    maxZoom: maxZoom,
    indexMaxZoom: maxZoom - 1,
    indexMaxPoints: 0,
    tolerance: 0.5,
    extent: 4096,
    buffer: 64,
  });

  let minLon = 79.5, maxLon = 80.5, minLat = 6.3, maxLat = 7.4;

  function lngToTileX(lng, zoom) {
    return Math.floor(((lng + 180) / 360) * Math.pow(2, zoom));
  }

  function latToTileY(lat, zoom) {
    const rad = (lat * Math.PI) / 180;
    return Math.floor(
      ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, zoom)
    );
  }

  const tileEntries = [];
  const tileBuffers = [];
  let currentOffset = 0;

  for (let z = minZoom; z <= maxZoom; z++) {
    const minX = Math.max(0, lngToTileX(minLon, z) - 1);
    const maxX = Math.min(Math.pow(2, z) - 1, lngToTileX(maxLon, z) + 1);
    const minY = Math.max(0, latToTileY(maxLat, z) - 1);
    const maxY = Math.min(Math.pow(2, z) - 1, latToTileY(minLat, z) + 1);

    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        const tile = tileIndex.getTile(z, x, y);
        if (tile && tile.features && tile.features.length > 0) {
          const pbfOptions = {};
          pbfOptions[layerName] = tile;
          const pbfBuffer = vtpbf.fromGeojsonVt(pbfOptions, { version: 2 });
          const buf = Buffer.from(pbfBuffer);

          const tileId = pmtiles.zxyToTileId(z, x, y);
          tileEntries.push({
            tileId,
            offset: currentOffset,
            length: buf.length,
            runLength: 1,
          });

          tileBuffers.push(buf);
          currentOffset += buf.length;
        }
      }
    }
  }

  tileEntries.sort((a, b) => a.tileId - b.tileId);
  const rootDirectoryBytes = serializeDirectory(tileEntries);

  const header = {
    specVersion: 3,
    rootDirectoryOffset: 127,
    rootDirectoryLength: rootDirectoryBytes.length,
    jsonMetadataOffset: 127 + rootDirectoryBytes.length,
    jsonMetadataLength: 0,
    leafDirectoryOffset: 0,
    leafDirectoryLength: 0,
    tileDataOffset: 127 + rootDirectoryBytes.length,
    tileDataLength: currentOffset,
    addressedTilesCount: tileEntries.length,
    tileEntriesCount: tileEntries.length,
    tileContentsCount: tileEntries.length,
    clustered: true,
    internalCompression: pmtiles.Compression.None,
    tileCompression: pmtiles.Compression.None,
    tileType: pmtiles.TileType.Mvt,
    minZoom: minZoom,
    maxZoom: maxZoom,
    minLon: minLon,
    minLat: minLat,
    maxLon: maxLon,
    maxLat: maxLat,
    centerZoom: Math.floor((minZoom + maxZoom) / 2),
    centerLon: (minLon + maxLon) / 2,
    centerLat: (minLat + maxLat) / 2,
  };

  const metadataJson = JSON.stringify({
    vector_layers: [
      {
        id: layerName,
        fields: {
          segment_id: "Number",
          integration: "Number",
          choice: "Number",
          BtA500: "Number",
          BtA10000: "Number"
        }
      }
    ]
  });

  header.jsonMetadataLength = Buffer.byteLength(metadataJson, 'utf8');
  header.tileDataOffset = 127 + rootDirectoryBytes.length + header.jsonMetadataLength;

  const headerBuffer = Buffer.alloc(127);
  headerBuffer.write("PMTILES", 0, 7, "ascii");
  headerBuffer.writeUInt8(header.specVersion, 7);
  headerBuffer.writeBigUInt64LE(BigInt(header.rootDirectoryOffset), 8);
  headerBuffer.writeBigUInt64LE(BigInt(header.rootDirectoryLength), 16);
  headerBuffer.writeBigUInt64LE(BigInt(header.jsonMetadataOffset), 24);
  headerBuffer.writeBigUInt64LE(BigInt(header.jsonMetadataLength), 32);
  headerBuffer.writeBigUInt64LE(BigInt(header.leafDirectoryOffset), 40);
  headerBuffer.writeBigUInt64LE(BigInt(header.leafDirectoryLength), 48);
  headerBuffer.writeBigUInt64LE(BigInt(header.tileDataOffset), 56);
  headerBuffer.writeBigUInt64LE(BigInt(header.tileDataLength), 64);
  headerBuffer.writeBigUInt64LE(BigInt(header.addressedTilesCount), 72);
  headerBuffer.writeBigUInt64LE(BigInt(header.tileEntriesCount), 80);
  headerBuffer.writeBigUInt64LE(BigInt(header.tileContentsCount), 88);
  headerBuffer.writeUInt8(header.clustered ? 1 : 0, 96);
  headerBuffer.writeUInt8(header.internalCompression, 97);
  headerBuffer.writeUInt8(header.tileCompression, 98);
  headerBuffer.writeUInt8(header.tileType, 99);
  headerBuffer.writeUInt8(header.minZoom, 100);
  headerBuffer.writeUInt8(header.maxZoom, 101);
  headerBuffer.writeInt32LE(Math.round(header.minLon * 10000000), 102);
  headerBuffer.writeInt32LE(Math.round(header.minLat * 10000000), 106);
  headerBuffer.writeInt32LE(Math.round(header.maxLon * 10000000), 110);
  headerBuffer.writeInt32LE(Math.round(header.maxLat * 10000000), 114);
  headerBuffer.writeUInt8(header.centerZoom, 118);
  headerBuffer.writeInt32LE(Math.round(header.centerLon * 10000000), 119);
  headerBuffer.writeInt32LE(Math.round(header.centerLat * 10000000), 123);

  const outDir = path.dirname(outPath);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const fd = fs.openSync(outPath, 'w');
  fs.writeSync(fd, headerBuffer, 0, headerBuffer.length);
  fs.writeSync(fd, rootDirectoryBytes, 0, rootDirectoryBytes.length);
  fs.writeSync(fd, Buffer.from(metadataJson, 'utf8'));

  for (const buf of tileBuffers) {
    fs.writeSync(fd, buf, 0, buf.length);
  }
  fs.closeSync(fd);

  const outStats = fs.statSync(outPath);
  console.log(`Successfully generated ${path.basename(outPath)}!`);
  console.log(`PMTiles Size: ${(outStats.size / 1024 / 1024).toFixed(2)} MB (${tileEntries.length} vector tiles)`);
}

async function run() {
  const dataDir = path.resolve('public/data');
  await buildPMTilesForDataset(
    path.join(dataDir, '500.geojson'),
    path.join(dataDir, 'segments_500m.pmtiles'),
    'segments',
    6, 15
  );
  await buildPMTilesForDataset(
    path.join(dataDir, '10km.geojson'),
    path.join(dataDir, 'segments_10km.pmtiles'),
    'segments',
    4, 13
  );
}

run().catch(console.error);
