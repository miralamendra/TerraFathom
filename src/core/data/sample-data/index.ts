import shp from 'shpjs';
import { processDataset } from '../processors/data-processor';
import { useDataStore } from '@/stores/data-store';
import { useLayerStore } from '@/stores/layer-store';
import { useMapStore } from '@/stores/map-store';
import { getMapInstance } from '@/core/map/map-instance';
import { loadSpaceSyntaxPMTilesLayer } from '@/services/space-syntax-pmtiles';
import type { ProcessedDataset, FieldStats } from '@/types/dataset';
import { toast } from 'sonner';

export interface SampleDatasetOption {
  id: string;
  name: string;
  format: 'csv' | 'geojson' | 'shp';
  path: string;
  description: string;
}

const base = import.meta.env.BASE_URL;

export const SAMPLE_DATASETS: SampleDatasetOption[] = [
  {
    id: 'sample-space-syntax-500m',
    name: 'Space Syntax 500m (Local)',
    format: 'geojson',
    path: `${base}data/500.geojson`,
    description: 'Western Province 500m local accessibility network',
  },
  {
    id: 'sample-space-syntax-10km',
    name: 'Space Syntax 10km (Regional)',
    format: 'geojson',
    path: `${base}data/10km.geojson`,
    description: 'Western Province 10km regional corridor network',
  },
  {
    id: 'sample-earthquakes',
    name: 'Earthquakes',
    format: 'csv',
    path: `${base}data/Earthqueks/data.csv`,
    description: 'Global seismic events & magnitudes',
  },
  {
    id: 'sample-pittsburgh-movement',
    name: 'Pittsburgh Transit',
    format: 'csv',
    path: `${base}data/Movement_Pittasburge/data.csv`,
    description: 'Uber travel times & speeds',
  },
  {
    id: 'sample-nyc-taxi',
    name: 'NYC Taxi Trips',
    format: 'csv',
    path: `${base}data/NYC/data.csv`,
    description: 'Yellow cab trip pick & drop-offs',
  },
];

const SPACE_SYNTAX_STATS_500M: Array<[string, number, number]> = [
  ['LConn', 0, 18],
  ['LLen', 1e-11, 8287.0244140625],
  ['LFrac', 0, 1.00000035763],
  ['LAC', 0, 3782.01318359375],
  ['LSin', 0.99999988079, 50.63486862183],
  ['LBear', 0, 359.99798583984],
  ['MAD500', 0, 1260.67126464844],
  ['NQPDA500', 0.00003566089, 2.36314034462],
  ['BtA500', 0.00001373435, 92478.4921875],
  ['TPBtA500', 0.00001943488, 149.63203430176],
  ['TPD500', 0, 2.37501168251],
  ['Lnk500', 0.99999964237, 896],
  ['Len500', 2.01153516769, 18594.708984375],
  ['AngD500', 0, 8092.87548828125],
  ['Wt500', 0.00641896063, 872],
  ['MGLA500', 0.67051172256, 2762.341796875],
  ['MCF500', 0.67051172256, 2461.27416992188],
  ['DivA500', 1, 4549243830272],
];

const SPACE_SYNTAX_STATS_10KM: Array<[string, number, number]> = [
  ['LConn', 0, 18],
  ['LLen', 1e-11, 8287.0244140625],
  ['LFrac', 0, 1.00000035763],
  ['LAC', 0, 3782.01318359375],
  ['LSin', 0.99999988079, 50.63486862183],
  ['LBear', 0, 359.99798583984],
  ['MAD10000', 0, 6422.94189453125],
  ['NQPDA10000', 0.00081231631, 62.9789352417],
  ['BtA10000', 0.01553821284, 327860768],
  ['TPBtA10000', 0.00576259382, 6963.97900390625],
  ['TPD10000', 0, 1.64086937904],
  ['Lnk10000', 0.99999976158, 58229],
  ['Len10000', 2.01153516769, 3120993.5],
  ['AngD10000', 0, 968989.125],
  ['Wt10000', 0.35930910707, 55475.51953125],
  ['MGLA10000', 0.67051172256, 15106.0888671875],
  ['MCF10000', 0.67051172256, 6670.255859375],
  ['DivA10000', 1, 282553712640],
];

function buildSpaceSyntaxFields(is500: boolean, rowCount: number): FieldStats[] {
  const rawStats = is500 ? SPACE_SYNTAX_STATS_500M : SPACE_SYNTAX_STATS_10KM;
  const segmentMax = is500 ? 243297 : 243296;
  const choiceField = is500 ? 'BtA500' : 'BtA10000';
  const integrationField = is500 ? 'NQPDA500' : 'NQPDA10000';
  const choiceAlias = is500 ? 'choice_500m' : 'choice_10k';
  const integrationAlias = is500 ? 'integration_500m' : 'integration_10k';
  const ranges = new Map<string, [number, number]>(
    rawStats.map(([name, min, max]) => [name, [min, max]])
  );
  const rawFieldStats: FieldStats[] = rawStats.flatMap(([name, min, max]) => [
    { name, type: 'real', min, max, uniqueValues: [], count: rowCount },
    { name: `${name}_norm`, type: 'real', min: 0, max: 1, uniqueValues: [], count: rowCount },
  ]);

  const aliasFields: FieldStats[] = [
    { name: 'choice', type: 'real', min: ranges.get(choiceField)?.[0] ?? 0, max: ranges.get(choiceField)?.[1] ?? 1, uniqueValues: [], count: rowCount },
    { name: 'choice_norm', type: 'real', min: 0, max: 1, uniqueValues: [], count: rowCount },
    { name: choiceAlias, type: 'real', min: ranges.get(choiceField)?.[0] ?? 0, max: ranges.get(choiceField)?.[1] ?? 1, uniqueValues: [], count: rowCount },
    { name: `${choiceAlias}_norm`, type: 'real', min: 0, max: 1, uniqueValues: [], count: rowCount },
    { name: 'integration', type: 'real', min: ranges.get(integrationField)?.[0] ?? 0, max: ranges.get(integrationField)?.[1] ?? 1, uniqueValues: [], count: rowCount },
    { name: 'integration_norm', type: 'real', min: 0, max: 1, uniqueValues: [], count: rowCount },
    { name: integrationAlias, type: 'real', min: ranges.get(integrationField)?.[0] ?? 0, max: ranges.get(integrationField)?.[1] ?? 1, uniqueValues: [], count: rowCount },
    { name: `${integrationAlias}_norm`, type: 'real', min: 0, max: 1, uniqueValues: [], count: rowCount },
  ];

  return [
    { name: 'segment_id', type: 'integer', min: 0, max: segmentMax, uniqueValues: [], count: rowCount },
    ...aliasFields,
    ...rawFieldStats,
  ];
}

function normalizeSpaceSyntaxValue(value: unknown, min: number, max: number): number | null {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || max <= min) return null;
  return Math.max(0, Math.min(1, (numberValue - min) / (max - min)));
}

function normalizeSpaceSyntaxRecord(record: Record<string, any>, is500: boolean): Record<string, any> {
  const next = { ...record };
  const rawStats = is500 ? SPACE_SYNTAX_STATS_500M : SPACE_SYNTAX_STATS_10KM;
  const choiceField = is500 ? 'BtA500' : 'BtA10000';
  const integrationField = is500 ? 'NQPDA500' : 'NQPDA10000';
  const choiceAlias = is500 ? 'choice_500m' : 'choice_10k';
  const integrationAlias = is500 ? 'integration_500m' : 'integration_10k';

  for (const [name, min, max] of rawStats) {
    if (next[name] !== undefined && next[name] !== null) {
      next[`${name}_norm`] = normalizeSpaceSyntaxValue(next[name], min, max);
    }
  }

  next.choice = next.choice ?? next[choiceField];
  next.choice_norm = next.choice_norm ?? next[`${choiceField}_norm`];
  next[choiceAlias] = next[choiceAlias] ?? next[choiceField];
  next[`${choiceAlias}_norm`] = next[`${choiceAlias}_norm`] ?? next[`${choiceField}_norm`];

  next.integration = next.integration ?? next[integrationField];
  next.integration_norm = next.integration_norm ?? next[`${integrationField}_norm`];
  next[integrationAlias] = next[integrationAlias] ?? next[integrationField];
  next[`${integrationAlias}_norm`] = next[`${integrationAlias}_norm`] ?? next[`${integrationField}_norm`];

  return next;
}

export async function loadSampleDataset(
  sampleId: string,
  options?: { bounds?: [number, number, number, number] | null }
): Promise<void> {
  const sample = SAMPLE_DATASETS.find((s) => s.id === sampleId);
  if (!sample) {
    throw new Error(`Sample dataset ${sampleId} not found`);
  }

  const toastId = toast.loading(`Loading ${sample.name}…`);

  try {
    // High-performance vector path for bundled Space Syntax networks.
    if (sampleId.includes('space-syntax')) {
      const is500 = sampleId.includes('500m');
      const metric = is500 ? 'BtA500_norm' : 'BtA10000_norm';
      
      const tryLoadLayer = (attempts = 0) => {
        const map = getMapInstance();
        if (map) {
          loadSpaceSyntaxPMTilesLayer(map, metric, { colorScale: 'quantile' }, is500 ? '500m' : '10km');
        } else if (attempts < 10) {
          setTimeout(() => tryLoadLayer(attempts + 1), 150);
        }
      };

      tryLoadLayer();

      const rowCount = is500 ? 243298 : 243297;

      const scientificFields = buildSpaceSyntaxFields(is500, rowCount);

      // Instant lightweight sample record fetch (< 100KB) for Data Table & Statistics
      let sampleRecords: Record<string, any>[] = [];
      try {
        const sampleFile = is500 ? 'space-syntax-sample-500m.json' : 'space-syntax-sample-10km.json';
        const sampleUrl = `${base}data/${sampleFile}`;
        const resp = await fetch(sampleUrl);
        if (resp.ok) {
          sampleRecords = await resp.json();
          sampleRecords = sampleRecords.map((record) => normalizeSpaceSyntaxRecord(record, is500));
        }
      } catch {
        // Fallback to empty array if offline
      }

      const processed: ProcessedDataset = {
        id: sample.id,
        name: sample.name,
        color: is500 ? '#C8A46A' : '#6E5FB9',
        format: 'geojson',
        fields: scientificFields,
        records: sampleRecords,
        bounds: options?.bounds ?? [79.8175, 6.3245, 80.3564, 7.3302],
        rowCount,
        isPMTiles: true,
      };

      useDataStore.getState().addDataset(processed);

      // Register layer in useLayerStore so Right Panel controls (colors, fields, palettes) are fully connected
      useLayerStore.getState().addLayer(processed.id, 'geojson', sample.name, {
        strokeWidth: 1.0,
        opacity: 1.0,
        colorMode: 'mapped',
        colorField: metric,
        colorPalette: 'space-syntax',
        colorScale: 'quantile'
      });

      if (options?.bounds) {
        const [west, south, east, north] = options.bounds;
        useMapStore.getState().animateViewport({
          latitude: (south + north) / 2,
          longitude: (west + east) / 2,
          zoom: is500 ? 14 : 12.5,
        }, 1500);
      } else {
        useMapStore.getState().animateViewport({
          latitude: 6.9271,
          longitude: 79.8658,
          zoom: is500 ? 13.5 : 11.5,
        }, 1500);
      }

      toast.success(`Loaded ${sample.name}`, { id: toastId });
      return;
    }

    // Standard CSV / GeoJSON / Shapefile parsing path
    let textContent = '';
    let targetFormat: 'csv' | 'geojson' = 'csv';

    if (sample.format === 'csv') {
      const resp = await fetch(sample.path);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      textContent = await resp.text();
      targetFormat = 'csv';
    } else if (sample.format === 'geojson') {
      const resp = await fetch(sample.path);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      textContent = await resp.text();
      targetFormat = 'geojson';
    } else if (sample.format === 'shp') {
      const resp = await fetch(sample.path);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const arrayBuf = await resp.arrayBuffer();
      const parsedGeojson = await shp(arrayBuf);
      textContent = JSON.stringify(parsedGeojson);
      targetFormat = 'geojson';
    }

    const processed = processDataset(
      sample.name,
      textContent,
      targetFormat,
      '#C8A46A'
    );

    useDataStore.getState().addDataset(processed);

    const layerType = targetFormat === 'csv' ? 'scatterplot' : 'geojson';
    useLayerStore.getState().addLayer(processed.id, layerType, sample.name, {
      strokeWidth: 2,
      opacity: 0.85,
    });

    if (processed.bounds) {
      const [minLng, minLat, maxLng, maxLat] = processed.bounds;
      useMapStore.getState().animateViewport({
        latitude: (minLat + maxLat) / 2,
        longitude: (minLng + maxLng) / 2,
        zoom: 12,
      }, 1500);
    }

    toast.success(`Successfully loaded ${sample.name}`, { id: toastId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error(`Failed to load ${sample.name}: ${msg}`, { id: toastId });
    throw err;
  }
}
