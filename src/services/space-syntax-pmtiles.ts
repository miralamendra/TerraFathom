import maplibregl from 'maplibre-gl';
import * as pmtiles from 'pmtiles';
import { decompressSync, strFromU8 } from 'fflate';
import type { LayerConfig } from '@/core/layers/base-layer';
import { getPalette } from '@/core/colors/palettes';

export type SpaceSyntaxMetric = string;
export type SpaceSyntaxScale = '500m' | '10km';

let pmtilesRegistered = false;
const assetReachabilityCache = new Map<string, Promise<boolean>>();
const pmtilesCandidateCache = new Map<string, Promise<{ url: string; sourceLayer: string } | null>>();
const geojsonCache = new Map<string, Promise<any | null>>();
const sourceLayerBySourceId = new Map<string, string | undefined>();
const selectedFeatureByScale = new Map<SpaceSyntaxScale, number | string>();
const spatialFilterByScale = new Map<SpaceSyntaxScale, any | null>();
const animationFilterByScale = new Map<SpaceSyntaxScale, any | null>();

const SPACE_SYNTAX_PERCENTILE_STOPS: Record<SpaceSyntaxScale, Record<string, number[]>> = {
  '500m': {
    BtA500: [7.33, 40.33, 109.856, 280.634, 1072.33, 6393.6075],
    choice: [7.33, 40.33, 109.856, 280.634, 1072.33, 6393.6075],
    NQPDA500: [0.022, 0.0764, 0.163, 0.2977, 0.5707, 1.0377],
    integration: [0.022, 0.0764, 0.163, 0.2977, 0.5707, 1.0377],
    MAD500: [54.57, 102.974, 149.06, 198.92, 268.73, 372.5415],
  },
  '10km': {
    BtA10000: [2911.058, 15783.832, 37866.628, 171190.534, 1899179.696, 27072596.4],
    choice: [2911.058, 15783.832, 37866.628, 171190.534, 1899179.696, 27072596.4],
    NQPDA10000: [1.52508, 4.88742, 12.07774, 19.25814, 29.59778, 43.80398],
    integration: [1.52508, 4.88742, 12.07774, 19.25814, 29.59778, 43.80398],
    MAD10000: [789.336, 1001.692, 1199.444, 1393.566, 1691.308, 2163.686],
  },
};

const SPACE_SYNTAX_VALUE_RANGES: Record<SpaceSyntaxScale, Record<string, [number, number]>> = {
  '500m': {
    LConn: [0, 18],
    LLen: [1e-11, 8287.0244140625],
    LFrac: [0, 1.00000035763],
    LAC: [0, 3782.01318359375],
    LSin: [0.99999988079, 50.63486862183],
    LBear: [0, 359.99798583984],
    MAD500: [0, 1260.67126464844],
    NQPDA500: [0.00003566089, 2.36314034462],
    BtA500: [0.00001373435, 92478.4921875],
    TPBtA500: [0.00001943488, 149.63203430176],
    TPD500: [0, 2.37501168251],
    Lnk500: [0.99999964237, 896],
    Len500: [2.01153516769, 18594.708984375],
    AngD500: [0, 8092.87548828125],
    Wt500: [0.00641896063, 872],
    MGLA500: [0.67051172256, 2762.341796875],
    MCF500: [0.67051172256, 2461.27416992188],
    DivA500: [1, 4549243830272],
    choice: [0.00001373435, 92478.4921875],
    choice_500m: [0.00001373435, 92478.4921875],
    integration: [0.00003566089, 2.36314034462],
    integration_500m: [0.00003566089, 2.36314034462],
  },
  '10km': {
    LConn: [0, 18],
    LLen: [1e-11, 8287.0244140625],
    LFrac: [0, 1.00000035763],
    LAC: [0, 3782.01318359375],
    LSin: [0.99999988079, 50.63486862183],
    LBear: [0, 359.99798583984],
    MAD10000: [0, 6422.94189453125],
    NQPDA10000: [0.00081231631, 62.9789352417],
    BtA10000: [0.01553821284, 327860768],
    TPBtA10000: [0.00576259382, 6963.97900390625],
    TPD10000: [0, 1.64086937904],
    Lnk10000: [0.99999976158, 58229],
    Len10000: [2.01153516769, 3120993.5],
    AngD10000: [0, 968989.125],
    Wt10000: [0.35930910707, 55475.51953125],
    MGLA10000: [0.67051172256, 15106.0888671875],
    MCF10000: [0.67051172256, 6670.255859375],
    DivA10000: [1, 282553712640],
    choice: [0.01553821284, 327860768],
    choice_10k: [0.01553821284, 327860768],
    integration: [0.00081231631, 62.9789352417],
    integration_10k: [0.00081231631, 62.9789352417],
  },
};

const LINE_WIDTH_STOPS: Record<SpaceSyntaxScale, Array<[number, number]>> = {
  '500m': [[8, 0.18], [10, 0.34], [12, 0.72], [14, 1.25], [16, 1.9], [18, 2.6], [22, 3.35]],
  '10km': [[4, 0.24], [7, 0.38], [10, 0.72], [13, 1.18], [16, 1.8], [20, 2.5]],
};

const LINE_OPACITY_STOPS: Record<SpaceSyntaxScale, Array<[number, number]>> = {
  '500m': [[8, 0.18], [10, 0.42], [12, 0.82], [13, 0.96], [16, 1]],
  '10km': [[4, 0.18], [7, 0.38], [10, 0.65], [13, 0.88], [16, 1]],
};

export function prefetchSpaceSyntaxDatasets(): void {
  // No-op: PMTiles tiles are now range-requested on demand per viewport
}

export function registerPMTilesProtocol(): void {
  if (!pmtilesRegistered) {
    try {
      const protocol = new pmtiles.Protocol();
      maplibregl.addProtocol('pmtiles', protocol.tile);
      pmtilesRegistered = true;
    } catch {
      // Protocol already registered
    }
  }
}

function buildAssetUrl(path: string): string {
  const base = import.meta.env.BASE_URL || '/';
  const cleanBase = base.endsWith('/') ? base : `${base}/`;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}${cleanBase}${path.replace(/^\/+/, '')}`;
}

async function assetLooksReachable(url: string): Promise<boolean> {
  if (!assetReachabilityCache.has(url)) {
    assetReachabilityCache.set(url, (async () => {
      try {
        const head = await fetch(url, { method: 'HEAD', cache: 'force-cache' });
        if (head.ok) return true;
        if (head.status !== 405 && head.status !== 403) return false;
      } catch {
        // Some static hosts do not support HEAD; try a one-byte range below.
      }

      try {
        const probe = await fetch(url, {
          headers: { Range: 'bytes=0-0' },
          cache: 'force-cache',
        });
        return probe.ok || probe.status === 206;
      } catch {
        return false;
      }
    })());
  }

  return assetReachabilityCache.get(url)!;
}

async function resolvePMTilesCandidate(paths: string[]): Promise<{ url: string; sourceLayer: string } | null> {
  const key = paths.join('|');
  if (!pmtilesCandidateCache.has(key)) {
    pmtilesCandidateCache.set(key, (async () => {
      for (const path of paths) {
        const url = buildAssetUrl(path);
        if (!(await assetLooksReachable(url))) continue;

        try {
          const archive = new pmtiles.PMTiles(url);
          const tileJson = await archive.getTileJson(url) as {
            vector_layers?: Array<{ id?: string }>;
          };
          const sourceLayer = tileJson.vector_layers?.find((l) => l.id)?.id;
          if (sourceLayer) {
            return { url, sourceLayer };
          }
        } catch (err) {
          console.warn(`[SpaceSyntax] Ignoring invalid PMTiles asset ${path}:`, err);
        }
      }

      return null;
    })());
  }

  return pmtilesCandidateCache.get(key)!;
}

async function fetchJsonMaybeGzip(paths: string[]): Promise<any | null> {
  const key = paths.join('|');
  if (!geojsonCache.has(key)) {
    geojsonCache.set(key, (async () => {
      for (const path of paths) {
        const url = buildAssetUrl(path);
        if (!(await assetLooksReachable(url))) continue;

        try {
          const response = await fetch(url, { cache: 'force-cache' });
          if (!response.ok) continue;

          const isGzipFile = path.toLowerCase().endsWith('.gz');
          const encoding = response.headers.get('content-encoding')?.toLowerCase() || '';

          if (isGzipFile && !encoding.includes('gzip')) {
            if (response.body && typeof DecompressionStream !== 'undefined') {
              const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
              return await new Response(stream).json();
            }

            const compressed = new Uint8Array(await response.arrayBuffer());
            return JSON.parse(strFromU8(decompressSync(compressed)));
          }

          return await response.json();
        } catch (err) {
          console.warn(`[SpaceSyntax] Failed to load GeoJSON fallback ${path}:`, err);
        }
      }

      return null;
    })());
  }

  return geojsonCache.get(key)!;
}

function normalizeValue(value: unknown, min: number, max: number): number | null {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || max <= min) return null;
  return Math.max(0, Math.min(1, (numberValue - min) / (max - min)));
}

function normalizeMetricKey(fieldKey: string, scale: SpaceSyntaxScale): string {
  const key = (fieldKey || 'choice').replace(/_norm$/i, '');
  const lower = key.toLowerCase();

  if (lower === 'choice' || lower === 'choice_500m' || lower === 'choice_10k' || lower.includes('bta')) {
    return scale === '10km' ? 'BtA10000' : 'BtA500';
  }
  if (lower === 'integration' || lower === 'integration_500m' || lower === 'integration_10k' || lower.includes('nqpda')) {
    return scale === '10km' ? 'NQPDA10000' : 'NQPDA500';
  }
  if (lower.includes('mad')) {
    return scale === '10km' ? 'MAD10000' : 'MAD500';
  }

  return key;
}

function normalizedFieldName(fieldKey: string): string {
  return fieldKey.endsWith('_norm') ? fieldKey : `${fieldKey}_norm`;
}

function addNormalizedProperties(geojson: any, scale: SpaceSyntaxScale): any {
  if (!geojson?.features || !Array.isArray(geojson.features)) return geojson;

  const choiceSource = scale === '10km' ? 'BtA10000' : 'BtA500';
  const integrationSource = scale === '10km' ? 'NQPDA10000' : 'NQPDA500';
  const choiceAlias = scale === '10km' ? 'choice_10k' : 'choice_500m';
  const integrationAlias = scale === '10km' ? 'integration_10k' : 'integration_500m';

  geojson.features.forEach((feature: any) => {
    const props = feature.properties ?? {};
    props.choice = props.choice ?? props[choiceSource];
    props.integration = props.integration ?? props[integrationSource];
    props[choiceAlias] = props[choiceAlias] ?? props[choiceSource];
    props[integrationAlias] = props[integrationAlias] ?? props[integrationSource];

    Object.entries(SPACE_SYNTAX_VALUE_RANGES[scale]).forEach(([field, [min, max]]) => {
      if (props[field] !== undefined) {
        props[normalizedFieldName(field)] = normalizeValue(props[field], min, max);
      }
    });

    props.choice_norm = props.choice_norm ?? props[normalizedFieldName(choiceSource)];
    props.integration_norm = props.integration_norm ?? props[normalizedFieldName(integrationSource)];
    feature.properties = props;
  });

  return geojson;
}

function resampleStops(stops: number[], colorCount: number): number[] {
  if (colorCount <= 1) return [stops[0] ?? 0];
  if (stops.length === colorCount) return stops;

  return Array.from({ length: colorCount }, (_, idx) => {
    const sourceIdx = Math.round((idx / (colorCount - 1)) * (stops.length - 1));
    return stops[sourceIdx] ?? stops[stops.length - 1] ?? 0;
  });
}

function getMetricStops(fieldKey: string, scale: SpaceSyntaxScale, colorCount: number): number[] {
  const isNormalized = fieldKey.endsWith('_norm');
  const normalizedKey = normalizeMetricKey(fieldKey, scale);
  const stops = SPACE_SYNTAX_PERCENTILE_STOPS[scale][normalizedKey]
    ?? SPACE_SYNTAX_PERCENTILE_STOPS[scale][fieldKey.replace(/_norm$/i, '')]
    ?? SPACE_SYNTAX_PERCENTILE_STOPS[scale].choice;

  const nextStops = isNormalized
    ? stops.map((stop) => {
      const range = SPACE_SYNTAX_VALUE_RANGES[scale][normalizedKey];
      return range ? normalizeValue(stop, range[0], range[1]) ?? 0 : stop;
    })
    : stops;

  return resampleStops(nextStops, colorCount);
}

function getLinearStops(fieldKey: string, scale: SpaceSyntaxScale, colorCount: number): number[] {
  if (fieldKey.endsWith('_norm')) {
    return Array.from({ length: colorCount }, (_, idx) => (
      colorCount <= 1 ? 0 : idx / (colorCount - 1)
    ));
  }

  const normalizedKey = normalizeMetricKey(fieldKey, scale);
  const range = SPACE_SYNTAX_VALUE_RANGES[scale][normalizedKey]
    ?? SPACE_SYNTAX_VALUE_RANGES[scale][fieldKey];
  if (!range) return getMetricStops(fieldKey, scale, colorCount);

  const [min, max] = range;
  return Array.from({ length: colorCount }, (_, idx) => (
    colorCount <= 1 ? min : min + ((max - min) * idx) / (colorCount - 1)
  ));
}

function toHexColor([r, g, b]: [number, number, number]): string {
  const toHex = (value: number) => value.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function buildZoomExpression(
  stops: Array<[number, number]>,
  multiplier: number,
  minValue = 0
) {
  return [
    'interpolate',
    ['linear'],
    ['zoom'],
    ...stops.flatMap(([zoom, value]) => [zoom, Math.max(minValue, value * multiplier)]),
  ];
}

function buildLineWidthExpression(scale: SpaceSyntaxScale, strokeWidth: number, highlightedWidth: number) {
  const highlightedExpr: any = ['boolean', ['feature-state', 'highlighted'], false];
  const selectedExpr: any = ['boolean', ['feature-state', 'selected'], false];

  return [
    'interpolate',
    ['linear'],
    ['zoom'],
    ...LINE_WIDTH_STOPS[scale].flatMap(([zoom, width]) => [
      zoom,
      ['case', selectedExpr, highlightedWidth * 1.08, highlightedExpr, highlightedWidth, Math.max(0.08, width * strokeWidth)],
    ]),
  ];
}

function buildCasingWidthExpression(scale: SpaceSyntaxScale, strokeWidth: number) {
  return buildZoomExpression(
    LINE_WIDTH_STOPS[scale].map(([zoom, width]) => [zoom, width + 0.55]),
    strokeWidth,
    0.25
  );
}

function buildOpacityExpression(scale: SpaceSyntaxScale, opacity: number) {
  return buildZoomExpression(LINE_OPACITY_STOPS[scale], opacity, 0);
}

export function buildColorRampExpression(
  colorField: string = 'choice',
  palette: string = 'space-syntax',
  colorScale: string = 'quantile',
  scale: SpaceSyntaxScale = '500m'
) {
  const fieldKey = colorField || 'choice';
  const normalizedKey = normalizeMetricKey(fieldKey, scale);
  const isNormalizedField = fieldKey.endsWith('_norm');

  const colors = getPalette(palette).colors.map(toHexColor);
  const stops = colorScale === 'linear'
    ? getLinearStops(fieldKey, scale, colors.length)
    : getMetricStops(fieldKey, scale, colors.length);

  const rawMetricExpr = [
    'coalesce',
    ['get', normalizedKey],
    ['get', fieldKey.replace(/_norm$/i, '')],
    ['get', fieldKey.toLowerCase().replace(/_norm$/i, '')],
    ['get', fieldKey.toUpperCase().replace(/_NORM$/i, '')],
    ['get', 'integration'],
    ['get', 'choice'],
    ['get', 'BtA500'],
    ['get', 'BtA10000'],
    0
  ];

  const range = SPACE_SYNTAX_VALUE_RANGES[scale][normalizedKey]
    ?? SPACE_SYNTAX_VALUE_RANGES[scale][fieldKey.replace(/_norm$/i, '')];
  const normalizedFallbackExpr = isNormalizedField && range
    ? ['interpolate', ['linear'], rawMetricExpr, range[0], 0, range[1], 1]
    : rawMetricExpr;

  const getFieldExpr = isNormalizedField
    ? [
      'coalesce',
      ['get', fieldKey],
      ['get', normalizedFieldName(normalizedKey)],
      normalizedFallbackExpr,
      0
    ]
    : [
      'coalesce',
      ['get', fieldKey],
      ['get', normalizedFieldName(fieldKey)],
      ['get', normalizedKey],
      ['get', normalizedFieldName(normalizedKey)],
      ['get', fieldKey.toLowerCase()],
      ['get', fieldKey.toUpperCase()],
      ['get', 'integration'],
      ['get', 'choice'],
      ['get', 'BtA500'],
      ['get', 'BtA10000'],
      0
    ];

  if (colorScale === 'quantize') {
    return [
      'step',
      getFieldExpr,
      colors[0],
      ...stops.slice(1).flatMap((stop, idx) => [stop, colors[Math.min(idx + 1, colors.length - 1)]])
    ];
  }

  return [
    'interpolate',
    ['linear'],
    getFieldExpr,
    ...stops.flatMap((stop, idx) => [stop, colors[idx]])
  ];
}

export function loadSpaceSyntaxPMTilesLayer(
  map: maplibregl.Map,
  metric: SpaceSyntaxMetric = 'BtA500',
  configOverrides?: Partial<LayerConfig>,
  scale: SpaceSyntaxScale = '500m'
): void {
  if (!map) return;

  registerPMTilesProtocol();

  const applyLayer = async () => {
    const colorField = configOverrides?.colorField || metric;
    const colorPalette = configOverrides?.colorPalette || 'space-syntax';
    const colorScale = configOverrides?.colorScale || 'quantile';
    const colorRamp = buildColorRampExpression(colorField, colorPalette, colorScale, scale);

    const strokeWidth = configOverrides?.strokeWidth ?? 1.0;
    const opacity = configOverrides?.opacity ?? 1.0;
    const lineWidthExpression = buildLineWidthExpression(scale, strokeWidth, scale === '10km' ? 4.8 : 5.6);
    const casingWidthExpression = buildCasingWidthExpression(scale, strokeWidth);
    const opacityExpression = buildOpacityExpression(scale, opacity);

    const addLineLayer = (
      layerId: string,
      sourceId: string,
      sourceLayer: string | undefined,
      minzoom: number,
      maxzoom: number,
    ) => {
      if (map.getLayer(layerId)) return;

      const casingLayerId = `${layerId}-casing`;
      const highlightedExpr: any = ['boolean', ['feature-state', 'highlighted'], false];
      const selectedExpr: any = ['boolean', ['feature-state', 'selected'], false];
      const sortField = normalizeMetricKey(colorField, scale);
      const lineSortKey: any = [
        'coalesce',
        ['get', sortField],
        ['get', colorField],
        ['get', 'choice'],
        0,
      ];

      if (!map.getLayer(casingLayerId)) {
        const casingLayer: maplibregl.LayerSpecification = {
          id: casingLayerId,
          type: 'line',
          source: sourceId,
          minzoom,
          maxzoom,
          layout: {
            'line-cap': 'round',
            'line-join': 'round',
            visibility: 'visible',
            'line-sort-key': lineSortKey,
          },
          paint: {
            'line-width': casingWidthExpression as any,
            'line-color': '#06080d',
            'line-opacity': [
              'interpolate',
              ['linear'],
              ['zoom'],
              ...LINE_OPACITY_STOPS[scale].flatMap(([zoom, value]) => [
                zoom,
                Math.max(0, Math.min(0.18, value * opacity * 0.18)),
              ]),
            ] as any,
          },
        };

        if (sourceLayer) {
          (casingLayer as any)['source-layer'] = sourceLayer;
        }

        map.addLayer(casingLayer);
      }

      const layer: maplibregl.LayerSpecification = {
        id: layerId,
        type: 'line',
        source: sourceId,
        minzoom,
        maxzoom,
        layout: {
          'line-cap': 'round',
          'line-join': 'round',
          visibility: 'visible',
          'line-sort-key': lineSortKey,
        },
        paint: {
          'line-width': lineWidthExpression as any,
          'line-color': [
            'case',
            selectedExpr,
            '#00d1ff',
            highlightedExpr,
            '#ff0055',
            colorRamp as any
          ],
          'line-opacity': opacityExpression as any,
        }
      };

      if (sourceLayer) {
        (layer as any)['source-layer'] = sourceLayer;
      }

      map.addLayer(layer);
    };

    const addSpaceSyntaxSource = async (
      sourceId: string,
      layerId: string,
      pmtilesPaths: string[],
      geojsonPaths: string[],
      minzoom: number,
      maxzoom: number,
    ) => {
      if (!map.getSource(sourceId)) {
        const vectorCandidate = await resolvePMTilesCandidate(pmtilesPaths);

        if (map.getSource(sourceId)) {
          // A concurrent style event finished first.
        } else if (vectorCandidate) {
          map.addSource(sourceId, {
            type: 'vector',
            url: `pmtiles://${vectorCandidate.url}`,
            promoteId: 'segment_id'
          });
          sourceLayerBySourceId.set(sourceId, vectorCandidate.sourceLayer);
          addLineLayer(layerId, sourceId, vectorCandidate.sourceLayer, minzoom, maxzoom);
          return;
        } else {
          const geojson = await fetchJsonMaybeGzip(geojsonPaths);
          if (geojson && !map.getSource(sourceId)) {
            map.addSource(sourceId, {
              type: 'geojson',
              data: addNormalizedProperties(geojson, scale),
              promoteId: 'segment_id'
            } as any);
            sourceLayerBySourceId.set(sourceId, undefined);
            addLineLayer(layerId, sourceId, undefined, minzoom, maxzoom);
            return;
          }
        }
      }

      if (map.getSource(sourceId) && !map.getLayer(layerId)) {
        addLineLayer(layerId, sourceId, sourceLayerBySourceId.get(sourceId), minzoom, maxzoom);
      }
    };

    if (scale === '10km') {
      await addSpaceSyntaxSource(
        'segments-10km-source',
        'segments-10km-layer',
        ['data/segments_10km.pmtiles', 'data/space-syntax-10k.pmtiles'],
        ['data/10km.geojson.gz', 'data/10km.geojson'],
        0,
        24,
      );
    } else {
      await addSpaceSyntaxSource(
        'segments-500m-source',
        'segments-500m-layer',
        ['data/segments_500m.pmtiles', 'data/space-syntax-500.pmtiles'],
        ['data/500.geojson.gz', 'data/500.geojson'],
        0,
        24,
      );
    }
  };

  if (map.isStyleLoaded()) {
    void applyLayer();
  } else {
    map.once('style.load', () => void applyLayer());
  }
}

function getLayerIdsForScale(scale: SpaceSyntaxScale): string[] {
  const main = scale === '10km' ? 'segments-10km-layer' : 'segments-500m-layer';
  return [`${main}-casing`, main];
}

function getFeatureStateTarget(scale: SpaceSyntaxScale, id: number | string): any {
  const sourceId = scale === '10km' ? 'segments-10km-source' : 'segments-500m-source';
  const sourceLayer = sourceLayerBySourceId.get(sourceId);
  return sourceLayer ? { source: sourceId, sourceLayer, id } : { source: sourceId, id };
}

function applyCombinedFilter(map: maplibregl.Map, scale: SpaceSyntaxScale): void {
  const parts = [spatialFilterByScale.get(scale), animationFilterByScale.get(scale)].filter(Boolean);
  const filter = parts.length > 1 ? ['all', ...parts] : (parts[0] ?? null);

  getLayerIdsForScale(scale).forEach((layerId) => {
    if (map.getLayer(layerId)) {
      try {
        map.setFilter(layerId, filter as any);
      } catch (err) {
        console.warn(`[SpaceSyntax] Unable to apply filter to ${layerId}:`, err);
      }
    }
  });
}

export function setSelectedSpaceSyntaxSegment(
  map: maplibregl.Map,
  scale: SpaceSyntaxScale,
  segmentId: number | string | null
): void {
  if (!map) return;

  const previous = selectedFeatureByScale.get(scale);
  if (previous !== undefined) {
    try {
      map.setFeatureState(getFeatureStateTarget(scale, previous), { selected: false });
    } catch {
      // Selected tile may no longer be loaded.
    }
    selectedFeatureByScale.delete(scale);
  }

  if (segmentId === null || segmentId === undefined) return;

  try {
    map.setFeatureState(getFeatureStateTarget(scale, segmentId), { selected: true });
    selectedFeatureByScale.set(scale, segmentId);
  } catch {
    // Ignore when selected feature is outside loaded tiles.
  }
}

export function setSpaceSyntaxSpatialFilter(
  map: maplibregl.Map,
  bounds: [number, number, number, number] | null,
  scale?: SpaceSyntaxScale
): void {
  if (!map) return;
  const scales: SpaceSyntaxScale[] = scale ? [scale] : ['500m', '10km'];

  scales.forEach((targetScale) => {
    if (!bounds) {
      spatialFilterByScale.set(targetScale, null);
    } else {
      const [west, south, east, north] = bounds;
      spatialFilterByScale.set(targetScale, [
        'within',
        {
          type: 'Polygon',
          coordinates: [[
            [west, south],
            [east, south],
            [east, north],
            [west, north],
            [west, south],
          ]],
        },
      ]);
    }
    applyCombinedFilter(map, targetScale);
  });
}

export function setSpaceSyntaxAnimationFilter(
  map: maplibregl.Map,
  field: string | null,
  currentTime: number,
  windowSize: number,
  scale?: SpaceSyntaxScale
): void {
  if (!map) return;
  const scales: SpaceSyntaxScale[] = scale ? [scale] : ['500m', '10km'];

  scales.forEach((targetScale) => {
    if (!field) {
      animationFilterByScale.set(targetScale, null);
    } else {
      const valueExpr: any = ['to-number', ['get', field]];
      animationFilterByScale.set(targetScale, windowSize > 0
        ? ['all', ['>=', valueExpr, currentTime - windowSize], ['<=', valueExpr, currentTime]]
        : ['<=', valueExpr, currentTime]
      );
    }
    applyCombinedFilter(map, targetScale);
  });
}

export function clearAIHighlightResults(map: maplibregl.Map): void {
  if (!map) return;
  const layerId = 'ai-highlight-results-layer';
  const sourceId = 'ai-highlight-results-source';

  if (map.getLayer(layerId)) {
    map.removeLayer(layerId);
  }
  if (map.getSource(sourceId)) {
    map.removeSource(sourceId);
  }
}

export function renderAIHighlightResults(
  map: maplibregl.Map,
  results: any[],
  _layerType: '500m' | '10km' = '500m'
): void {
  if (!map) return;

  clearAIHighlightResults(map);

  if (!results || results.length === 0) return;

  let minLon = 180, minLat = 90, maxLon = -180, maxLat = -90;
  const features: any[] = [];

  for (const item of results) {
    if (!item.geometry) continue;
    try {
      const geom = typeof item.geometry === 'string' ? JSON.parse(item.geometry) : item.geometry;
      features.push({
        type: 'Feature',
        properties: {
          segment_id: item.segment_id,
          metric_value: item.metric_value,
          metric: item.metric
        },
        geometry: geom
      });

      const coords = geom.type === 'LineString' ? geom.coordinates : (geom.coordinates ? geom.coordinates.flat(2) : []);
      for (let i = 0; i < coords.length; i += 2) {
        const lon = coords[i];
        const lat = coords[i + 1];
        if (typeof lon === 'number' && typeof lat === 'number' && !isNaN(lon) && !isNaN(lat)) {
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
      }
    } catch {
      // Ignore unparseable geometry
    }
  }

  if (features.length > 0) {
    const geojson: any = {
      type: 'FeatureCollection',
      features
    };

    const sourceId = 'ai-highlight-results-source';
    const layerId = 'ai-highlight-results-layer';

    map.addSource(sourceId, {
      type: 'geojson',
      data: geojson
    });

    map.addLayer({
      id: layerId,
      type: 'line',
      source: sourceId,
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
        visibility: 'visible'
      },
      paint: {
        'line-color': '#ff0055',
        'line-width': 6.0,
        'line-opacity': 0.95
      }
    });

    // Auto fit camera bounds to the AI query result set
    if (minLon <= maxLon && minLat <= maxLat) {
      if (minLon === maxLon && minLat === maxLat) {
        map.flyTo({ center: [minLon, minLat], zoom: 15, duration: 1500 });
      } else {
        map.fitBounds(
          [[minLon, minLat], [maxLon, maxLat]],
          { padding: 80, maxZoom: 16, duration: 1500 }
        );
      }
    }
  }
}

export function highlightSegmentsOnMap(
  map: maplibregl.Map,
  segmentIds: (number | string)[],
  layerType: '500m' | '10km' = '500m'
): void {
  if (!map) return;

  const sourceId = layerType === '10km' ? 'segments-10km-source' : 'segments-500m-source';
  const sourceLayer = sourceLayerBySourceId.get(sourceId);

  segmentIds.forEach((id) => {
    try {
      const target: any = sourceLayer
        ? { source: sourceId, sourceLayer, id }
        : { source: sourceId, id };

      map.setFeatureState(
        target,
        { highlighted: true }
      );
    } catch {
      // Ignore if feature not loaded in current tile
    }
  });
}

export function updateSpaceSyntaxStyleFromLayerConfig(
  map: maplibregl.Map,
  config: Partial<LayerConfig>,
  scale?: SpaceSyntaxScale
): void {
  if (!map) return;

  const layers = scale === '500m'
    ? ['segments-500m-layer']
    : scale === '10km'
      ? ['segments-10km-layer']
      : ['segments-500m-layer', 'segments-10km-layer'];

  layers.forEach((layerId) => {
    if (!map.getLayer(layerId)) return;

    const layerScale: SpaceSyntaxScale = layerId.includes('10km') ? '10km' : '500m';
    const casingLayerId = `${layerId}-casing`;

    if (config.visible !== undefined) {
      map.setLayoutProperty(layerId, 'visibility', config.visible ? 'visible' : 'none');
      if (map.getLayer(casingLayerId)) {
        map.setLayoutProperty(casingLayerId, 'visibility', config.visible ? 'visible' : 'none');
      }
    }

    if (config.opacity !== undefined) {
      map.setPaintProperty(layerId, 'line-opacity', buildOpacityExpression(layerScale, config.opacity) as any);
      if (map.getLayer(casingLayerId)) {
        map.setPaintProperty(casingLayerId, 'line-opacity', [
          'interpolate',
          ['linear'],
          ['zoom'],
          ...LINE_OPACITY_STOPS[layerScale].flatMap(([zoom, value]) => [
            zoom,
            Math.max(0, Math.min(0.18, value * config.opacity! * 0.18)),
          ]),
        ] as any);
      }
    }

    if (config.strokeWidth !== undefined) {
      map.setPaintProperty(
        layerId,
        'line-width',
        buildLineWidthExpression(layerScale, config.strokeWidth, layerScale === '10km' ? 4.8 : 5.6) as any
      );
      if (map.getLayer(casingLayerId)) {
        map.setPaintProperty(casingLayerId, 'line-width', buildCasingWidthExpression(layerScale, config.strokeWidth) as any);
      }
    }

    if (config.colorField || config.colorPalette || config.colorScale) {
      const ramp = buildColorRampExpression(
        config.colorField || 'choice',
        config.colorPalette || 'space-syntax',
        config.colorScale || 'quantile',
        layerScale
      );
      map.setPaintProperty(layerId, 'line-color', [
        'case',
        ['boolean', ['feature-state', 'selected'], false],
        '#00d1ff',
        ['boolean', ['feature-state', 'highlighted'], false],
        '#ff0055',
        ramp as any
      ]);
    }
  });
}

export function unloadSpaceSyntaxPMTilesLayer(map: maplibregl.Map, scale?: SpaceSyntaxScale): void {
  if (!map) return;

  const layers = scale === '500m'
    ? ['segments-500m-layer', 'segments-500m-layer-casing']
    : scale === '10km'
      ? ['segments-10km-layer', 'segments-10km-layer-casing']
      : ['segments-500m-layer', 'segments-500m-layer-casing', 'segments-10km-layer', 'segments-10km-layer-casing'];
  const sources = scale === '500m'
    ? ['segments-500m-source']
    : scale === '10km'
      ? ['segments-10km-source']
      : ['segments-500m-source', 'segments-10km-source'];

  layers.forEach(l => {
    if (map.getLayer(l)) map.removeLayer(l);
  });

  sources.forEach(s => {
    if (map.getSource(s)) map.removeSource(s);
  });
}
