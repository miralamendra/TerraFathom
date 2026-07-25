import { useState, useEffect, useRef } from 'react';
import { Trash2, ArrowUp, Square, MousePointerClick, X, Info } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useUIStore } from '@/stores/ui-store';
import { useDataStore } from '@/stores/data-store';
import { useMapStore } from '@/stores/map-store';
import { useLayerStore } from '@/stores/layer-store';
import {
  fetchAndParseOSMAmenities,
  fetchAndParseOSMBuildings,
  fetchAndParseOSMRoads
} from '@/core/data/parsers/osm-parser';
import { toast } from 'sonner';
import { cn } from '@/components/ui/utils';
import { loadSampleDataset } from '@/core/data/sample-data';
import { getMapInstance } from '@/core/map/map-instance';
import {
  renderAIHighlightResults,
  clearAIHighlightResults,
  setSpaceSyntaxSpatialFilter,
  updateSpaceSyntaxStyleFromLayerConfig
} from '@/services/space-syntax-pmtiles';
import { processDataset } from '@/core/data/processors/data-processor';
import type { LayerConfig, LayerInstance } from '@/core/layers/base-layer';
import type { FieldStats, ProcessedDataset } from '@/types/dataset';

interface AIChatbotProps {
  fullPanelMode?: boolean;
}

const MISTRAL_API_KEY = import.meta.env.VITE_MISTRAL_API_KEY || import.meta.env.VITE_GEMINI_API_KEY || 'QRmdKRoEZ3jEdxd7ANUuGtkfn88JvDjw';

const MISTRAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_top_segments',
      description: 'Query top street segments ranked by a space-syntax metric (integration, choice, etc.)',
      parameters: {
        type: 'object',
        properties: {
          metric: {
            type: 'string',
            enum: ['integration', 'choice', 'bta500', 'bta10000', 'nqpda500', 'nqpda10000']
          },
          layer: {
            type: 'string',
            enum: ['500m', '10km']
          },
          n: { type: 'integer' },
          order: {
            type: 'string',
            enum: ['asc', 'desc']
          }
        },
        required: ['metric']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'flyToLocation',
      description: 'Animate map camera view to specific latitude, longitude, zoom, and pitch',
      parameters: {
        type: 'object',
        properties: {
          latitude: { type: 'number' },
          longitude: { type: 'number' },
          zoom: { type: 'number' },
          pitch: { type: 'number' }
        },
        required: ['latitude', 'longitude']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'loadSampleDataset',
      description: 'Load sample space syntax or urban network dataset onto map',
      parameters: {
        type: 'object',
        properties: {
          sampleId: {
            type: 'string',
            enum: ['sample-space-syntax-500m', 'sample-space-syntax-10km', 'sample-earthquakes', 'sample-pittsburgh-movement', 'sample-nyc-taxi']
          }
        },
        required: ['sampleId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'toggle3D',
      description: 'Toggle 3D extruded viewport and building perspective tilt',
      parameters: {
        type: 'object',
        properties: {
          enable: { type: 'boolean' },
          pitch: { type: 'number' }
        },
        required: ['enable']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'styleByMetric',
      description: 'Update layer color styling, color palette, or scaling method',
      parameters: {
        type: 'object',
        properties: {
          colorField: { type: 'string' },
          colorPalette: { type: 'string', enum: ['space-syntax', 'turbo', 'viridis', 'magma', 'plasma', 'warmth', 'cool', 'redBlue', 'bold', 'muted', 'curated'] },
          colorScale: { type: 'string', enum: ['quantile', 'quantize', 'linear', 'ordinal'] }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fetchOSMBuildings',
      description: 'Fetch and render 3D building polygons from OpenStreetMap for current map viewport',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'clearSelection',
      description: 'Clear selected segments, highlighted roads, and spatial bounding boxes',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  }
];

// Pending queue for map action execution if early mount occurs before map initialization
const pendingToolActions: Array<() => void> = [];

const flushPendingToolActions = () => {
  const map = getMapInstance();
  if (map && map.isStyleLoaded()) {
    while (pendingToolActions.length > 0) {
      const action = pendingToolActions.shift();
      if (action) action();
    }
  }
};

const normalizePaletteId = (paletteId?: string): string | undefined => {
  if (!paletteId) return undefined;
  const aliases: Record<string, string> = {
    'cool-blue': 'cool',
    'blue-cool': 'cool',
    'red-blue': 'redBlue',
    redblue: 'redBlue',
    'warm-brass': 'warmth',
    warm: 'warmth',
    standard: 'space-syntax',
  };
  return aliases[paletteId] || aliases[paletteId.toLowerCase()] || paletteId;
};

const normalizeMetricFieldId = (fieldId?: string): string | undefined => {
  if (!fieldId) return undefined;
  const lower = fieldId.toLowerCase();
  if (lower === 'bta500' || lower === 'choice_500m') return 'BtA500_norm';
  if (lower === 'bta10000' || lower === 'choice_10k') return 'BtA10000_norm';
  if (lower === 'choice') return 'BtA500_norm';
  if (lower === 'nqpda500' || lower === 'integration_500m') return 'NQPDA500_norm';
  if (lower === 'nqpda10000' || lower === 'integration_10k') return 'NQPDA10000_norm';
  if (lower === 'integration') return 'integration_norm';
  return fieldId;
};

const cleanMessageText = (text: string) => {
  return text
    .replace(/```action[\s\S]*?```/gi, '')
    .replace(/TerraFathom AI\s*[–\-—]?\s*Enterprise Spatial Intelligence Copilot/gi, '')
    .replace(/Powered by Mistral AI/gi, '')
    .replace(/Powered by Mistral/gi, '')
    .trim();
};

const querySpaceSyntaxSegmentsClientSide = async (
  metric: string,
  layer: '500m' | '10km' = '500m',
  n = 5,
  order: 'asc' | 'desc' = 'desc',
  bbox?: { west: number; south: number; east: number; north: number }
): Promise<any[]> => {
  const targetDatasetId = layer === '10km' ? 'sample-space-syntax-10km' : 'sample-space-syntax-500m';
  let dataset = useDataStore.getState().datasets[targetDatasetId];

  if (!dataset || !dataset.records || dataset.records.length === 0) {
    try {
      const sampleModule = await import('@/core/data/sample-data');
      await sampleModule.loadSampleDataset(targetDatasetId);
      dataset = useDataStore.getState().datasets[targetDatasetId];
    } catch {
      // ignore load error
    }
  }

  if (!dataset || !dataset.records || dataset.records.length === 0) {
    const fallback = Object.values(useDataStore.getState().datasets).find(
      (d) => d.id.includes('space-syntax') || d.name.toLowerCase().includes('space syntax')
    );
    if (fallback) dataset = fallback;
  }

  if (!dataset || !dataset.records || dataset.records.length === 0) {
    return [];
  }

  let records = dataset.records;

  if (bbox) {
    records = records.filter((r) => {
      const geom = r.geometry as any;
      if (!geom || !geom.coordinates) return true;
      let coords: [number, number][] = [];
      if (geom.type === 'LineString') coords = geom.coordinates;
      else if (geom.type === 'MultiLineString') coords = geom.coordinates.flat(1);
      
      if (coords.length === 0) return true;
      return coords.some(([lng, lat]) => lng >= bbox.west && lng <= bbox.east && lat >= bbox.south && lat <= bbox.north);
    });
  }

  const metricLower = metric.toLowerCase();
  const isChoiceMetric = metricLower.includes('choice') || metricLower.includes('bta') || metricLower.includes('betweenness');

  const getMetricVal = (r: Record<string, any>): number => {
    if (isChoiceMetric) {
      const val = Number(
        r.choice_500m_norm ?? r.choice_10k_norm ?? r.BtA500 ?? r.BtA10000 ?? r.choice ?? r.BtA500_norm ?? r.BtA10000_norm ?? 0
      );
      return isNaN(val) ? 0 : val;
    }
    const val = Number(
      r.integration_norm ?? r.integration_500m ?? r.integration_10k ?? r.integration ?? r.NQPDA500 ?? r.NQPDA10000 ?? r.NQPDA500_norm ?? 0
    );
    return isNaN(val) ? 0 : val;
  };

  const sorted = [...records].sort((a, b) => {
    const valA = getMetricVal(a);
    const valB = getMetricVal(b);
    return order === 'asc' ? valA - valB : valB - valA;
  });

  return sorted.slice(0, n).map((r) => {
    const segment_id = r.segment_id ?? r.ID ?? r.__id ?? r.id;
    const metric_value = getMetricVal(r);
    return {
      segment_id,
      metric,
      metric_value,
      geometry: r.geometry ? JSON.stringify(r.geometry) : null,
      properties: r,
    };
  });
};

const executeToolCall = async (
  toolName: string,
  args: Record<string, any>,
  activeBounds: [number, number, number, number],
  hasSelectedArea = false
): Promise<{ success: boolean; data?: any; error?: string }> => {
  let map = getMapInstance();

  switch (toolName) {
    case 'get_top_segments': {
      const [west, south, east, north] = activeBounds;
      const targetMetric = args.metric || 'integration';
      const targetLayer = (args.layer || '500m') as '500m' | '10km';
      const targetN = args.n || 5;
      const targetOrder = (args.order || 'desc') as 'asc' | 'desc';
      const bbox = hasSelectedArea ? { west, south, east, north } : undefined;

      let results: any[] = [];

      try {
        const queryRes = await fetch('/api/v1/urban-engine/segments/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            metric: targetMetric,
            layer: targetLayer,
            n: targetN,
            order: targetOrder,
            ...(hasSelectedArea ? { bbox } : {})
          })
        });

        if (queryRes.ok) {
          const queryData = await queryRes.json();
          results = queryData.results || [];
        }
      } catch {
        // Remote API unreachable, fallback to client-side query below
      }

      // If remote query failed or returned 0 results, execute client-side fallback
      if (results.length === 0) {
        results = await querySpaceSyntaxSegmentsClientSide(
          targetMetric,
          targetLayer,
          targetN,
          targetOrder,
          bbox
        );
      }

      if (results.length === 0) {
        toast.warning(`No segments matched metric '${targetMetric}' in layer '${targetLayer}'.`);
        return { success: true, data: { message: 'No matching segments found.', results: [] } };
      }

      const applyHighlight = () => {
        const currentMap = getMapInstance();
        if (currentMap) {
          renderAIHighlightResults(currentMap, results, targetLayer);
        }
      };

      if (map) {
        applyHighlight();
      } else {
        pendingToolActions.push(applyHighlight);
        toast.info('Map initializing... queued highlight visualization');
      }

      toast.success(`Highlighted top ${results.length} segments for ${targetMetric}`);
      return { success: true, data: results };
    }

    case 'flyToLocation': {
      if (!args.latitude || !args.longitude) {
        return { success: false, error: 'Latitude and longitude are required' };
      }
      const applyFly = () => {
        useMapStore.getState().animateViewport({
          latitude: Number(args.latitude),
          longitude: Number(args.longitude),
          zoom: Number(args.zoom || 14),
          pitch: Number(args.pitch ?? useMapStore.getState().pitch)
        }, 1500);
      };

      if (map) {
        applyFly();
      } else {
        pendingToolActions.push(applyFly);
      }
      toast.success(`Navigating map to [${args.latitude.toFixed(4)}, ${args.longitude.toFixed(4)}]`);
      return { success: true, data: { status: 'Camera animated to viewport' } };
    }

    case 'loadSampleDataset': {
      const sampleId = args.sampleId || 'sample-space-syntax-500m';
      try {
        await loadSampleDataset(sampleId, hasSelectedArea ? { bounds: activeBounds } : undefined);
        if (hasSelectedArea && map && sampleId.includes('space-syntax')) {
          setSpaceSyntaxSpatialFilter(map, activeBounds, sampleId.includes('10km') ? '10km' : '500m');
        }
        toast.success(`Loaded dataset: ${sampleId}`);
        return { success: true, data: { status: `Loaded dataset ${sampleId}` } };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Dataset load failed';
        toast.error(`Failed to load dataset: ${errMsg}`);
        return { success: false, error: errMsg };
      }
    }

    case 'toggle3D': {
      const enable = Boolean(args.enable);
      const pitch = Number(args.pitch || 55);
      useMapStore.setState({ is3D: enable });
      useMapStore.getState().animateViewport({
        pitch: enable ? pitch : 0,
        zoom: Math.max(useMapStore.getState().zoom, 14)
      }, 1200);

      useLayerStore.getState().layers.forEach((l) => {
        if (l.type === 'geojson') {
          useLayerStore.getState().updateLayerConfig(l.id, { extruded: enable });
        }
      });
      toast.success(enable ? 'Enabled 3D perspective & extrusion' : 'Switched to 2D flat view');
      return { success: true, data: { is3D: enable } };
    }

    case 'styleByMetric': {
      const config: Record<string, any> = {};
      if (args.colorField) config.colorField = normalizeMetricFieldId(args.colorField);
      if (args.colorPalette) config.colorPalette = normalizePaletteId(args.colorPalette);
      if (args.colorScale) config.colorScale = args.colorScale;

      useLayerStore.getState().layers.forEach((l) => {
        useLayerStore.getState().updateLayerConfig(l.id, config);
      });

      if (map) {
        updateSpaceSyntaxStyleFromLayerConfig(map, config);
      }
      toast.success(`Updated styling: ${Object.keys(config).join(', ')}`);
      return { success: true, data: { updatedConfig: config } };
    }

    case 'fetchOSMBuildings': {
      try {
        const [west, south, east, north] = activeBounds;
        const ds = await fetchAndParseOSMBuildings([south, west, north, east]);
        useDataStore.getState().addDataset(ds);
        useLayerStore.getState().removeLayersForDataset(ds.id);
        useLayerStore.getState().addLayer(ds.id, 'geojson', ds.name, {
          extruded: true,
          geojsonElevationField: 'height',
          elevationScale: 1.0,
          fillColor: [200, 164, 106],
          strokeColor: [43, 43, 43],
          strokeWidth: 1,
          opacity: 0.8,
          blendMode: 'normal'
        });
        useMapStore.setState({ is3D: true });
        useUIStore.getState().setSelectedDatasetId(ds.id);
        useUIStore.getState().setSelectionCoordinates([]);
        useUIStore.getState().setSelectionMode('none');
        useMapStore.getState().animateViewport({ pitch: 55 }, 1200);
        toast.success(`Loaded 3D Buildings for current viewport`);
        return { success: true, data: { name: ds.name, count: ds.rowCount } };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'OSM fetch failed';
        toast.error(`OSM Buildings error: ${errMsg}`);
        return { success: false, error: errMsg };
      }
    }

    case 'clearSelection': {
      useUIStore.getState().setSelectedRowIndex(null);
      useUIStore.getState().setSelectionCoordinates([]);
      useUIStore.getState().setSelectionMode('none');
      if (map) {
        clearAIHighlightResults(map);
      }
      toast.info('Cleared selections and spatial bounds');
      return { success: true, data: { status: 'Cleared' } };
    }

    default:
      return { success: false, error: `Unknown tool '${toolName}'` };
  }
};

const parseRequestedCount = (query: string, fallback = 10): number => {
  const match = query.match(/\b(?:top|first|best|worst|highest|lowest)\s*(\d{1,3})\b/i);
  if (!match) return fallback;
  return Math.max(1, Math.min(100, Number(match[1])));
};

const inferSpaceSyntaxLayer = (query: string): '500m' | '10km' => {
  if (/\b(10\s*k|10km|10000|regional|vehicle|transit|through[-\s]?movement)\b/i.test(query)) {
    return '10km';
  }
  return '500m';
};

const inferSpaceSyntaxMetric = (query: string): string => {
  if (/\b(nqpda|normalized)\b/i.test(query)) {
    return inferSpaceSyntaxLayer(query) === '10km' ? 'nqpda10000' : 'nqpda500';
  }
  if (/\b(choice|betweenness|bta|through[-\s]?movement)\b/i.test(query)) {
    return 'choice';
  }
  if (/\b(integration|integrated|accessibility|reachable|walkability)\b/i.test(query)) {
    return 'integration';
  }
  return 'integration';
};

const inferPaletteConfig = (query: string): Record<string, string> => {
  const config: Record<string, string> = {};
  if (/\b(viridis)\b/i.test(query)) config.colorPalette = 'viridis';
  if (/\b(magma)\b/i.test(query)) config.colorPalette = 'magma';
  if (/\b(plasma)\b/i.test(query)) config.colorPalette = 'plasma';
  if (/\b(turbo)\b/i.test(query)) config.colorPalette = 'turbo';
  if (/\b(blue|cool)\b/i.test(query)) config.colorPalette = 'cool';
  if (/\b(warm|yellow[-\s]?red)\b/i.test(query)) config.colorPalette = 'warmth';
  if (/\b(red[-\s]?blue|diverging)\b/i.test(query)) config.colorPalette = 'redBlue';
  if (/\b(linear)\b/i.test(query)) config.colorScale = 'linear';
  if (/\b(quantize|stepped|bins?)\b/i.test(query)) config.colorScale = 'quantize';
  if (/\b(quantile)\b/i.test(query)) config.colorScale = 'quantile';
  if (/\b(choice|betweenness|bta)\b/i.test(query)) {
    config.colorField = inferSpaceSyntaxLayer(query) === '10km' ? 'BtA10000_norm' : 'BtA500_norm';
    config.colorScale = 'quantile';
  }
  if (/\b(integration|accessibility|walkability)\b/i.test(query)) config.colorField = 'integration_norm';
  if (/\b(nqpda)\b/i.test(query)) config.colorField = inferSpaceSyntaxLayer(query) === '10km' ? 'NQPDA10000_norm' : 'NQPDA500_norm';
  return config;
};

const STYLE_FIELD_ALIASES: Record<string, string[]> = {
  type: ['type', 'building', 'building_type', 'building:use', 'category', 'class'],
  category: ['type', 'category', 'class', 'building'],
  kind: ['type', 'kind', 'category', 'class'],
  height: ['height', 'building:height', 'levels'],
  level: ['levels', 'building:levels', 'height'],
  levels: ['levels', 'building:levels', 'height'],
  choice: ['choice_norm', 'BtA500_norm', 'BtA10000_norm', 'choice', 'BtA500', 'BtA10000'],
  bta: ['BtA500_norm', 'BtA10000_norm', 'choice_norm', 'BtA500', 'BtA10000'],
  integration: ['integration_norm', 'NQPDA500_norm', 'NQPDA10000_norm', 'integration', 'NQPDA500', 'NQPDA10000'],
  accessibility: ['integration_norm', 'NQPDA500_norm', 'NQPDA10000_norm', 'integration', 'NQPDA500', 'NQPDA10000'],
  nqpda: ['NQPDA500_norm', 'NQPDA10000_norm', 'integration_norm', 'NQPDA500', 'NQPDA10000'],
  normalized: ['choice_norm', 'integration_norm', 'BtA500_norm', 'BtA10000_norm', 'NQPDA500_norm', 'NQPDA10000_norm'],
};

const normalizeFieldLookupKey = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, '');

const getRequestedFieldPhrases = (query: string): string[] => {
  const lower = query.toLowerCase();
  const phrases: string[] = [];
  const byMatch = lower.match(/\b(?:by|based on|according to|using|with)\s+(?:their\s+|the\s+|its\s+)?([a-z0-9_:\-\s]{2,48})/i);
  if (byMatch?.[1]) {
    phrases.push(
      byMatch[1]
        .replace(/\b(layer|color|colour|palette|scale|style|buildings?|roads?|segments?)\b/g, '')
        .trim()
    );
  }

  Object.keys(STYLE_FIELD_ALIASES).forEach((alias) => {
    if (new RegExp(`\\b${alias}\\b`, 'i').test(query)) phrases.push(alias);
  });

  return Array.from(new Set(phrases.filter(Boolean)));
};

const resolveFieldFromDataset = (
  query: string,
  dataset: ProcessedDataset
): FieldStats | null => {
  const fields = dataset.fields;
  const lookup = new Map(fields.map((field) => [normalizeFieldLookupKey(field.name), field]));
  const requestedPhrases = getRequestedFieldPhrases(query);

  for (const phrase of requestedPhrases) {
    const direct = lookup.get(normalizeFieldLookupKey(phrase));
    if (direct) return direct;

    const aliasFields = STYLE_FIELD_ALIASES[normalizeFieldLookupKey(phrase)] || [];
    for (const alias of aliasFields) {
      const field = lookup.get(normalizeFieldLookupKey(alias));
      if (field) return field;
    }
  }

  if (/\b(min[-\s]?max|normalized|normalised|0\s*-\s*1|zero\s*to\s*one)\b/i.test(query)) {
    return fields.find((field) => field.name.endsWith('_norm')) ?? null;
  }

  return null;
};

const layerMatchesRequest = (
  layer: LayerInstance,
  dataset: ProcessedDataset,
  query: string
): boolean => {
  const lower = query.toLowerCase();
  const haystack = `${layer.name} ${dataset.name} ${dataset.fields.map((field) => field.name).join(' ')}`.toLowerCase();

  if (/\b(osm|building|buildings|3d\s*buildings?)\b/.test(lower)) {
    return /\b(osm|building|buildings)\b/.test(haystack);
  }
  if (/\b(space syntax|syntax|segment|street|road|500m|10km|bta|choice|integration|nqpda)\b/.test(lower)) {
    return /\b(space syntax|syntax|500m|10km)\b/.test(haystack) || layer.datasetId.includes('space-syntax');
  }

  return Boolean(layer.config.visible);
};

const resolveDatasetAwareStyle = (query: string): {
  layerIds: string[];
  config: Partial<LayerConfig>;
  field: FieldStats;
  layerNames: string[];
} | null => {
  if (!/\b(style|color|colour|palette|symboli[sz]e|visuali[sz]e|paint|shade)\b/i.test(query)) {
    return null;
  }

  const { layers, selectedLayerId } = useLayerStore.getState();
  const datasets = useDataStore.getState().datasets;
  const candidateLayers = layers
    .map((layer) => ({ layer, dataset: datasets[layer.datasetId] }))
    .filter((item): item is { layer: LayerInstance; dataset: ProcessedDataset } => Boolean(item.dataset));

  const requestedLayers = candidateLayers.filter(({ layer, dataset }) => layerMatchesRequest(layer, dataset, query));
  const selectedLayer = candidateLayers.find(({ layer }) => layer.id === selectedLayerId);
  const targets = requestedLayers.length > 0
    ? requestedLayers
    : selectedLayer
      ? [selectedLayer]
      : candidateLayers.filter(({ layer }) => layer.config.visible);

  for (const { layer, dataset } of targets) {
    const field = resolveFieldFromDataset(query, dataset);
    if (!field || field.name === 'geometry') continue;

    const isCategorical = field.type === 'string' || field.type === 'boolean';
    const isSpaceSyntax = layer.datasetId.includes('space-syntax');
    const paletteConfig = inferPaletteConfig(query);
    const config: Partial<LayerConfig> = {
      colorMode: 'mapped',
      colorField: field.name,
      colorScale: isCategorical ? 'ordinal' : (isSpaceSyntax ? 'quantile' : (field.name.endsWith('_norm') ? 'linear' : (paletteConfig.colorScale as LayerConfig['colorScale']) || 'quantile')),
      colorPalette: paletteConfig.colorPalette || (isCategorical ? 'bold' : field.name.endsWith('_norm') ? 'space-syntax' : 'turbo'),
    };

    return {
      layerIds: [layer.id],
      config,
      field,
      layerNames: [layer.name],
    };
  }

  return null;
};

const toOsmBounds = (bounds: [number, number, number, number]): [number, number, number, number] => {
  const [west, south, east, north] = bounds;
  return [south, west, north, east];
};

const getBoundsCenter = (bounds: [number, number, number, number]): [number, number] => {
  const [west, south, east, north] = bounds;
  return [(west + east) / 2, (south + north) / 2];
};

const distanceKm = (from: [number, number], to: [number, number]): number => {
  const [lon1, lat1] = from;
  const [lon2, lat2] = to;
  const r = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const expandBoundsForRoute = (
  from: [number, number],
  to: [number, number],
  padding = 0.006
): [number, number, number, number] => [
  Math.min(from[0], to[0]) - padding,
  Math.min(from[1], to[1]) - padding,
  Math.max(from[0], to[0]) + padding,
  Math.max(from[1], to[1]) + padding,
];

const addDatasetWithLayer = (
  dataset: ProcessedDataset,
  layerName: string,
  config: Partial<LayerConfig>
) => {
  useDataStore.getState().addDataset(dataset);
  useLayerStore.getState().removeLayersForDataset(dataset.id);

  const isPointDataset = dataset.format === 'csv' || (dataset.records.length > 0 && dataset.records.every((r) => {
    const geom = r.geometry as any;
    return geom?.type === 'Point' || geom?.type === 'MultiPoint';
  }));
  const layerType = isPointDataset ? 'scatterplot' : 'geojson';

  useLayerStore.getState().addLayer(dataset.id, layerType, layerName, {
    radius: 14,
    radiusMinPixels: 8,
    strokeWidth: 2,
    strokeColor: [255, 255, 255],
    opacity: 0.95,
    blendMode: 'normal',
    ...config,
  });
  useUIStore.getState().setSelectedDatasetId(dataset.id);
};

const addRouteLine = (
  coordinates: [number, number][],
  name: string
) => {
  const routeGeojson = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates,
      },
      properties: {
        __id: 0,
        name,
        type: 'route_preview',
      },
    }],
  };

  const routeDataset = processDataset(
    name,
    JSON.stringify(routeGeojson),
    'geojson',
    '#00D1FF'
  );
  routeDataset.id = `route-preview-${Date.now()}`;

  addDatasetWithLayer(routeDataset, name, {
    strokeColor: [0, 209, 255],
    strokeWidth: 4,
    opacity: 0.95,
    blendMode: 'normal',
  });
};

const addRoutePreview = (
  start: [number, number],
  end: [number, number],
  name: string
) => addRouteLine([start, end], name);

const inferKnownDestination = (query: string): { name: string; coords: [number, number] } | null => {
  if (/\b(pettah|petta|fort)\b/i.test(query) && /\b(rail|station|railway)\b/i.test(query)) {
    return {
      name: 'Colombo Fort Railway Station',
      coords: [79.8500, 6.9344],
    };
  }
  return null;
};

const getBoundsAreaKm2 = (bounds: [number, number, number, number]): { areaKm2: number; widthKm: number; heightKm: number } => {
  const [west, south, east, north] = bounds;
  const widthKm = distanceKm([west, (south + north) / 2], [east, (south + north) / 2]);
  const heightKm = distanceKm([(west + east) / 2, south], [(west + east) / 2, north]);
  const areaKm2 = Math.max(0.001, widthKm * heightKm);
  return { areaKm2, widthKm, heightKm };
};

const AMENITY_ALIASES: Array<[RegExp, string]> = [
  [/\b(restaurants?|restuarants?|restuarents?|resturants?|restuerents?|eateries|dining)\b/i, 'restaurant'],
  [/\b(cafes?|coffee shops?|coffe)\b/i, 'cafe'],
  [/\b(banks?)\b/i, 'bank'],
  [/\b(atms?)\b/i, 'atm'],
  [/\b(pharmac(?:y|ies)|drug stores?|pharmacies)\b/i, 'pharmacy'],
  [/\b(hospitals?|hospitallk?|hospitall?|healthcare|medical)\b/i, 'hospital'],
  [/\b(clinics?)\b/i, 'clinic'],
  [/\b(schools?|schooll?|shools?|education|colleges?)\b/i, 'school'],
  [/\b(universit(?:y|ies))\b/i, 'university'],
  [/\b(kindergartens?)\b/i, 'kindergarten'],
  [/\b(fuel|gas stations?|petrol stations?)\b/i, 'fuel'],
  [/\b(parking)\b/i, 'parking'],
  [/\b(police stations?|police)\b/i, 'police'],
  [/\b(fire stations?)\b/i, 'fire_station'],
  [/\b(toilets?|washrooms?|restrooms?)\b/i, 'toilets'],
  [/\b(libraries?)\b/i, 'library'],
  [/\b(cinemas?|movie theatres?|movie theaters?)\b/i, 'cinema'],
  [/\b(bars?|pubs?)\b/i, 'bar'],
  [/\b(fast food|fast-food)\b/i, 'fast_food'],
  [/\b(food courts?)\b/i, 'food_court'],
  [/\b(places? of worship|temples?|churches?|mosques?)\b/i, 'place_of_worship'],
];

const isAnalyticalQuery = (query: string): boolean => {
  return /\b(ratio|proportion|compare|comparison|versus|vs|density|densities|how many|count|details?|summary|overview|info|information|about|describe|stats|what is|tell me|explain)\b/i.test(query);
};

const inferAmenityRequest = (query: string): { amenity: string | null; label: string } | null => {
  if (isAnalyticalQuery(query)) {
    return null;
  }

  if (/\b(amenit(?:y|ies)|facilit(?:y|ies)|pois?|points of interest)\b/i.test(query)) {
    return { amenity: null, label: 'Amenities' };
  }

  for (const [pattern, amenity] of AMENITY_ALIASES) {
    if (pattern.test(query)) {
      const label = amenity.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
      return { amenity, label };
    }
  }

  const allMatch = query.match(/\b(?:all|list|show|load|get|give me|find)\s+(?:the\s+)?([a-z][a-z_\-\s]{2,32}?)(?:\s+in|\s+inside|\s+within|\s+near|\s+around|\s+from|\s*$)/i);
  if (!allMatch?.[1] || !/\b(area|rectangle|box|map|near|inside|within|all|list|show|load|get|find|give me)\b/i.test(query)) {
    return null;
  }

  const raw = allMatch[1]
    .replace(/\b(osm|all|nearby|closest|nearest|this|selected|current)\b/gi, '')
    .trim()
    .toLowerCase();
  if (!raw || raw.length < 3 || /\b(layer|road|roads|route|building|buildings|syntax|segments?|details|summary|info|density|ratio)\b/i.test(raw)) {
    return null;
  }

  const amenity = raw
    .replace(/\s+/g, '_')
    .replace(/ies$/i, 'y')
    .replace(/s$/i, '');
  const label = amenity.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
  return { amenity, label };
};

const buildShortestRoadPath = (
  roads: ProcessedDataset,
  start: [number, number],
  end: [number, number]
): { coordinates: [number, number][]; distanceKm: number } | null => {
  type Edge = { to: string; distance: number };
  const graph = new Map<string, Edge[]>();
  const coordsByKey = new Map<string, [number, number]>();
  const keyForCoord = (coord: [number, number]) => `${coord[0].toFixed(5)},${coord[1].toFixed(5)}`;

  const addNode = (coord: [number, number]) => {
    const key = keyForCoord(coord);
    coordsByKey.set(key, coord);
    if (!graph.has(key)) graph.set(key, []);
    return key;
  };

  for (const record of roads.records) {
    const geom = record.geometry as any;
    if (!geom || geom.type !== 'LineString' || !Array.isArray(geom.coordinates)) continue;

    const coords = geom.coordinates as [number, number][];
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1];
      const b = coords[i];
      if (!Array.isArray(a) || !Array.isArray(b)) continue;

      const aKey = addNode(a);
      const bKey = addNode(b);
      const edgeDistance = distanceKm(a, b);
      graph.get(aKey)!.push({ to: bKey, distance: edgeDistance });
      graph.get(bKey)!.push({ to: aKey, distance: edgeDistance });
    }
  }

  if (graph.size === 0) return null;

  const nearestNode = (coord: [number, number]) => {
    let bestKey = '';
    let bestDistance = Infinity;
    coordsByKey.forEach((candidate, key) => {
      const d = distanceKm(coord, candidate);
      if (d < bestDistance) {
        bestDistance = d;
        bestKey = key;
      }
    });
    return bestKey;
  };

  const startKey = nearestNode(start);
  const endKey = nearestNode(end);
  if (!startKey || !endKey) return null;

  const distances = new Map<string, number>([[startKey, 0]]);
  const previous = new Map<string, string>();
  const visited = new Set<string>();

  while (visited.size < graph.size) {
    let current = '';
    let currentDistance = Infinity;
    distances.forEach((value, key) => {
      if (!visited.has(key) && value < currentDistance) {
        current = key;
        currentDistance = value;
      }
    });

    if (!current || current === endKey) break;
    visited.add(current);

    for (const edge of graph.get(current) || []) {
      const nextDistance = currentDistance + edge.distance;
      if (nextDistance < (distances.get(edge.to) ?? Infinity)) {
        distances.set(edge.to, nextDistance);
        previous.set(edge.to, current);
      }
    }
  }

  if (!distances.has(endKey)) return null;

  const pathKeys: string[] = [];
  let cursor = endKey;
  while (cursor) {
    pathKeys.push(cursor);
    if (cursor === startKey) break;
    const next = previous.get(cursor);
    if (!next) return null;
    cursor = next;
  }

  const snappedPath = pathKeys
    .reverse()
    .map((key) => coordsByKey.get(key))
    .filter((coord): coord is [number, number] => Boolean(coord));

  return {
    coordinates: [start, ...snappedPath, end],
    distanceKm: distances.get(endKey)! + distanceKm(start, coordsByKey.get(startKey)!) + distanceKm(end, coordsByKey.get(endKey)!),
  };
};

const fetchFastRoute = async (
  start: [number, number],
  end: [number, number]
): Promise<{ coordinates: [number, number][]; distanceKm: number; durationMin: number; profile: string }> => {
  const profiles = ['foot', 'driving'];
  let lastError = 'Directions service did not return a route';

  for (const profile of profiles) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 4500);

    try {
      const url = `https://router.project-osrm.org/route/v1/${profile}/${start[0]},${start[1]};${end[0]},${end[1]}?overview=full&geometries=geojson&alternatives=false&steps=false`;
      const response = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
      });

      if (!response.ok) {
        lastError = `${profile} routing returned HTTP ${response.status}`;
        continue;
      }

      const data = await response.json();
      const route = data?.routes?.[0];
      const coordinates = route?.geometry?.coordinates;
      if (!Array.isArray(coordinates) || coordinates.length < 2) {
        lastError = `${profile} routing returned an empty path`;
        continue;
      }

      return {
        coordinates,
        distanceKm: Number(route.distance || 0) / 1000,
        durationMin: Number(route.duration || 0) / 60,
        profile,
      };
    } catch (err) {
      lastError = err instanceof Error && err.name === 'AbortError'
        ? `${profile} routing timed out`
        : err instanceof Error
          ? err.message
          : `${profile} routing failed`;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  throw new Error(lastError);
};

const runLocalSpatialCommand = async (
  promptText: string,
  activeBounds: [number, number, number, number],
  hasSelectedArea = false
): Promise<string | null> => {
  const query = promptText.trim();
  const lowerQ = query.toLowerCase();

  if (/\b(clear|reset|remove)\b/.test(lowerQ) && /\b(selection|highlight|selected|result)\b/.test(lowerQ)) {
    await executeToolCall('clearSelection', {}, activeBounds);
    return 'Cleared current selections, highlighted segments, and spatial query overlays.';
  }

  if (/\b(shortest|shotest|short|route|roat|path|directions?)\b/.test(lowerQ)) {
    if (!hasSelectedArea) {
      return 'I need an active rectangle first, so I can start the route from that selected area instead of an older map context.';
    }

    const destination = inferKnownDestination(query);
    if (!destination) {
      return 'I can route from the active rectangle, but I need a destination I can locate. Try “shortest route to Colombo Fort Railway Station” or another named place.';
    }

    const start = getBoundsCenter(activeBounds);

    try {
      const fastRoute = await fetchFastRoute(start, destination.coords);
      addRouteLine(fastRoute.coordinates, `Shortest Route to ${destination.name}`);
      useMapStore.getState().animateViewport({
        latitude: (start[1] + destination.coords[1]) / 2,
        longitude: (start[0] + destination.coords[0]) / 2,
        zoom: 14,
        pitch: 0,
      }, 1200);

      return `I used the active rectangle center as the start point and found a fast ${fastRoute.profile} route to **${destination.name}**. The route is about **${fastRoute.distanceKm.toFixed(2)} km** and **${Math.max(1, Math.round(fastRoute.durationMin))} min**, and it is drawn on the map.`;
    } catch {
      // Fall back to a local road graph only when the fast directions service is unavailable.
    }

    const routeBounds = expandBoundsForRoute(start, destination.coords, 0.003);
    try {
      const roads = await fetchAndParseOSMRoads(toOsmBounds(routeBounds));
      const path = buildShortestRoadPath(roads, start, destination.coords);

      if (path) {
        addRouteLine(path.coordinates, `Shortest Route to ${destination.name}`);
        useMapStore.getState().animateViewport({
          latitude: (start[1] + destination.coords[1]) / 2,
          longitude: (start[0] + destination.coords[0]) / 2,
          zoom: 14,
          pitch: 0,
        }, 1200);

        return `The fast directions service was unavailable, so I used a local OSM road graph from the route area. The route to **${destination.name}** is about **${path.distanceKm.toFixed(2)} km** and is drawn on the map.`;
      }

      addRoutePreview(start, destination.coords, `Direct Route Preview to ${destination.name}`);
      return `I found OSM roads for the route area, but they did not form a connected path from the rectangle center to **${destination.name}**. I drew a direct fallback preview instead.`;
    } catch (err) {
      const directDistance = distanceKm(start, destination.coords);
      addRoutePreview(start, destination.coords, `Direct Route Preview to ${destination.name}`);
      const msg = err instanceof Error ? err.message : 'OSM road lookup failed';
      return `I could not build a road-network route from OSM for this request (${msg}). I drew a direct fallback preview to **${destination.name}**, about **${directDistance.toFixed(2)} km** from the rectangle center.`;
    }
  }

  // 1. Spatial Area Details & Summary Handler
  if (/\b(details?|summary|overview|info|information|about|describe|stats|loaded)\b/.test(lowerQ) &&
      /\b(area|selected|rectangle|box|context|region|zone|loaded|this)\b/.test(lowerQ)) {
    const datasets = useDataStore.getState().datasets;
    const datasetList = Object.values(datasets);
    const { areaKm2, widthKm, heightKm } = getBoundsAreaKm2(activeBounds);
    const center = getBoundsCenter(activeBounds);

    if (datasetList.length === 0) {
      return `### Active Area Spatial Overview\n\n` +
        `- **Location Center**: \`${center[1].toFixed(4)}° N, ${center[0].toFixed(4)}° E\`\n` +
        `- **Selected Extent**: \`${widthKm.toFixed(2)} km × ${heightKm.toFixed(2)} km\` (**${areaKm2.toFixed(2)} km²**)\n\n` +
        `No data layers are loaded in memory yet. Draw a rectangle or ask me to load hospitals, schools, restaurants, roads, or 3D buildings for this area.`;
    }

    const rowsSummary = datasetList.map((ds) => {
      const density = (ds.rowCount / areaKm2).toFixed(2);
      return `| **${ds.name}** | \`${ds.format.toUpperCase()}\` | **${ds.rowCount.toLocaleString()}** | **${density} / km²** |`;
    }).join('\n');

    const totalFeatures = datasetList.reduce((sum, ds) => sum + ds.rowCount, 0);

    return `### Active Area Spatial Intelligence Summary\n\n` +
      `- **Location Center**: \`${center[1].toFixed(4)}° N, ${center[0].toFixed(4)}° E\`\n` +
      `- **Selected Sector Size**: \`${widthKm.toFixed(2)} km × ${heightKm.toFixed(2)} km\` (**${areaKm2.toFixed(2)} km²**)\n` +
      `- **Total Features Loaded**: **${totalFeatures.toLocaleString()}** across **${datasetList.length} layer(s)**\n\n` +
      `#### Active Layer Breakdown\n` +
      `| Layer Name | Format | Feature Count | Density |\n` +
      `| :--- | :--- | :--- | :--- |\n` +
      `${rowsSummary}\n\n` +
      `*All layers are currently rendered on the vector map canvas with interactive hover popping.*`;
  }

  // 2. Spatial Ratio & Analytical Comparison Handler
  if (/\b(ratio|proportion|compare|comparison|versus|vs)\b/.test(lowerQ) ||
      (/\b(hospital|hospitals|hospitallk)\b/.test(lowerQ) && /\b(school|schools|schooll)\b/.test(lowerQ))) {
    const datasets = useDataStore.getState().datasets;
    const { areaKm2 } = getBoundsAreaKm2(activeBounds);

    let hospitalDs = Object.values(datasets).find((d) => /\b(hospital|healthcare)\b/i.test(d.name));
    let schoolDs = Object.values(datasets).find((d) => /\b(school)\b/i.test(d.name));

    if (!hospitalDs) {
      try {
        const fetched = await fetchAndParseOSMAmenities(toOsmBounds(activeBounds), 'hospital');
        if (fetched.rowCount > 0) {
          addDatasetWithLayer(fetched, 'OSM Hospitals', {
            radius: 16,
            radiusMinPixels: 9,
            fillColor: [239, 68, 68],
            strokeColor: [255, 255, 255],
            strokeWidth: 2.5,
          });
          hospitalDs = fetched;
        }
      } catch {
        // ignore
      }
    }

    if (!schoolDs) {
      try {
        const fetched = await fetchAndParseOSMAmenities(toOsmBounds(activeBounds), 'school');
        if (fetched.rowCount > 0) {
          addDatasetWithLayer(fetched, 'OSM Schools', {
            radius: 14,
            radiusMinPixels: 8,
            fillColor: [59, 130, 246],
            strokeColor: [255, 255, 255],
            strokeWidth: 2,
          });
          schoolDs = fetched;
        }
      } catch {
        // ignore
      }
    }

    const hospitalCount = hospitalDs?.rowCount || 0;
    const schoolCount = schoolDs?.rowCount || 0;

    if (hospitalCount === 0 && schoolCount === 0) {
      return 'I checked the active area, but could not find loaded hospital or school layers. Ask me to load hospitals or schools first!';
    }

    const ratioHospToSchool = schoolCount > 0 ? (hospitalCount / schoolCount).toFixed(2) : 'N/A';
    const ratioSchoolToHosp = hospitalCount > 0 ? (schoolCount / hospitalCount).toFixed(2) : 'N/A';

    const hospitalDensity = (hospitalCount / areaKm2).toFixed(2);
    const schoolDensity = (schoolCount / areaKm2).toFixed(2);

    return `### Spatial Ratio & Analytical Comparison\n\n` +
      `**Active Analysis Area**: **${areaKm2.toFixed(2)} km²**\n\n` +
      `| Category | Total Features | Spatial Density |\n` +
      `| :--- | :--- | :--- |\n` +
      `| **Hospitals / Healthcare** | **${hospitalCount}** | **${hospitalDensity} / km²** |\n` +
      `| **Schools / Education** | **${schoolCount}** | **${schoolDensity} / km²** |\n\n` +
      `#### Analytical Ratios\n` +
      `- **Hospital-to-School Ratio**: **${hospitalCount} : ${schoolCount}** (or **${ratioHospToSchool} hospitals for every 1 school**)\n` +
      `- **School-to-Hospital Ratio**: **1 : ${ratioSchoolToHosp}** (or **${ratioSchoolToHosp} schools for every 1 hospital**)\n\n` +
      `*Both datasets are actively rendered on your vector map canvas.*`;
  }

  // 3. Density Analysis Handler
  if (/\b(density|densities|concentration)\b/.test(lowerQ) && !inferAmenityRequest(query)) {
    const datasets = useDataStore.getState().datasets;
    const datasetList = Object.values(datasets);
    const { areaKm2 } = getBoundsAreaKm2(activeBounds);

    if (datasetList.length === 0) {
      return `The active selected area covers **${areaKm2.toFixed(2)} km²**, but no point datasets are loaded yet. Ask me to load hospitals, restaurants, or schools first to calculate density!`;
    }

    const densityRows = datasetList.map((ds) => {
      const density = (ds.rowCount / areaKm2).toFixed(2);
      return `| **${ds.name}** | **${ds.rowCount.toLocaleString()}** | **${density} / km²** |`;
    }).join('\n');

    return `### Spatial Density Analysis\n\n` +
      `**Active Sector Area**: **${areaKm2.toFixed(2)} km²**\n\n` +
      `| Dataset / Layer | Total Features | Calculated Density |\n` +
      `| :--- | :--- | :--- |\n` +
      `${densityRows}\n\n` +
      `*Density is calculated as total feature count divided by the active sector area in square kilometers.*`;
  }

  if (/\b(nearest|closest|nearby)\b/.test(lowerQ) && /\b(hospital|hospitals|clinic|healthcare)\b/.test(lowerQ)) {
    if (!hasSelectedArea) {
      return 'I do not see an active rectangle selection, so I need the analysis area first. Draw a rectangle or say “use current viewport” so I do not mix this up with an older place like Dehiwala.';
    }

    try {
      const amenities = await fetchAndParseOSMAmenities(toOsmBounds(activeBounds));
      const hospitalRecords = amenities.records.filter((record) => {
        const amenity = String(record.amenity || record.type || '').toLowerCase();
        return /\b(hospital|clinic|doctors)\b/.test(amenity);
      });

      if (hospitalRecords.length === 0) {
        return 'I checked the active rectangle and did not find OSM hospital or clinic points inside it.';
      }

      const center = getBoundsCenter(activeBounds);
      const ranked = hospitalRecords
        .map((record) => {
          const geom = record.geometry as any;
          const coords = geom?.type === 'Point' ? geom.coordinates as [number, number] : null;
          return coords
            ? { record, coords, distance: distanceKm(center, coords) }
            : null;
        })
        .filter((item): item is { record: Record<string, any>; coords: [number, number]; distance: number } => Boolean(item))
        .sort((a, b) => a.distance - b.distance);

      if (ranked.length === 0) {
        return 'I found healthcare amenities, but they did not include usable point coordinates.';
      }

      const nearest = ranked[0];
      amenities.records = hospitalRecords.map((record, idx) => ({ ...record, __id: idx }));
      amenities.name = `Nearest Hospitals (${hospitalRecords.length})`;
      amenities.rowCount = hospitalRecords.length;
      addDatasetWithLayer(amenities, 'Nearest Hospitals', {
        radius: 16,
        radiusMinPixels: 9,
        fillColor: [239, 68, 68], // Medical Red (#EF4444)
        strokeColor: [255, 255, 255],
        strokeWidth: 2.5,
        opacity: 0.95,
        blendMode: 'normal',
      });
      addRoutePreview(center, nearest.coords, `Route Preview to ${nearest.record.name || 'Nearest Hospital'}`);

      return `Using the active rectangle, the nearest healthcare point is **${nearest.record.name || 'Unnamed healthcare facility'}** (${nearest.record.amenity || 'healthcare'}), about **${nearest.distance.toFixed(2)} km** from the rectangle center. I marked the facility and drew a shortest straight-line route preview from the box center.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OSM amenity lookup failed';
      return `I used the active rectangle for the hospital lookup, but OSM did not return usable hospital data: ${msg}`;
    }
  }

  const amenityRequest = inferAmenityRequest(query);
  if (amenityRequest) {
    if (!hasSelectedArea && /\b(this|selected|rectangle|box|area|inside|within)\b/.test(lowerQ)) {
      return `I do not see an active rectangle selection. Draw the rectangle first, then I will fetch ${amenityRequest.label.toLowerCase()} only inside that area.`;
    }

    try {
      const ds = await fetchAndParseOSMAmenities(toOsmBounds(activeBounds), amenityRequest.amenity);
      const isSpecific = Boolean(amenityRequest.amenity);
      
      const amenityKey = (amenityRequest.amenity || '').toLowerCase();
      let fillColor: [number, number, number] = [16, 185, 129]; // Emerald
      if (['restaurant', 'fast_food', 'food_court'].includes(amenityKey)) {
        fillColor = [249, 115, 22]; // Tangerine/Coral (#F97316)
      } else if (['hospital', 'clinic', 'doctors', 'pharmacy'].includes(amenityKey)) {
        fillColor = [239, 68, 68]; // Crimson Red (#EF4444)
      } else if (['cafe', 'bar', 'pub'].includes(amenityKey)) {
        fillColor = [217, 119, 6]; // Coffee Amber (#D97706)
      } else if (['school', 'university', 'college', 'library'].includes(amenityKey)) {
        fillColor = [59, 130, 246]; // Royal Blue (#3B82F6)
      } else if (['bank', 'atm'].includes(amenityKey)) {
        fillColor = [16, 185, 129]; // Emerald Green
      }

      addDatasetWithLayer(ds, `OSM ${amenityRequest.label}`, {
        radius: isSpecific ? 14 : 12,
        radiusMinPixels: 8,
        fillColor,
        strokeColor: [255, 255, 255],
        strokeWidth: 2,
        opacity: 0.95,
        blendMode: 'normal',
        ...(isSpecific ? {} : {
          colorMode: 'mapped',
          colorField: 'amenity',
          colorPalette: 'bold',
          colorScale: 'ordinal',
        }),
      });

      const { areaKm2 } = getBoundsAreaKm2(activeBounds);
      const densityVal = (ds.rowCount / areaKm2).toFixed(2);
      const wantsDensity = /\b(density|densities|concentration|calculate|calcuate)\b/i.test(lowerQ);

      const densityText = wantsDensity
        ? `\n\n**Spatial Density Analytics**:\n- **Total Count**: **${ds.rowCount.toLocaleString()} ${amenityRequest.label.toLowerCase()}**\n- **Active Sector Area**: **${areaKm2.toFixed(2)} km²**\n- **Calculated Density**: **${densityVal} ${amenityRequest.label.toLowerCase()} / km²**`
        : '';

      const preview = ds.records.slice(0, 20).map((record, idx) => {
        const details = [
          record.amenity,
          record.cuisine,
          record.opening_hours,
        ].filter(Boolean).join(' - ');
        return `${idx + 1}. **${record.name || 'Unnamed POI'}**${details ? ` - ${details}` : ''}`;
      }).join('\n');

      return `Fetched **${ds.rowCount.toLocaleString()} OSM ${amenityRequest.label.toLowerCase()}** from Overpass ${hasSelectedArea ? 'inside the active rectangle' : 'in the current viewport'} and loaded them as a map layer.${densityText}\n\n${preview}${ds.rowCount > 20 ? '\n\nShowing first 20 in chat; full list is in the data table.' : ''}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Overpass amenity lookup failed';
      return `I queried Overpass for ${amenityRequest.label.toLowerCase()} in the active area, but no layer could be loaded: ${msg}`;
    }
  }

  if (/\b(road|roads|street|streets|road layer)\b/.test(lowerQ) &&
      /\b(load|show|fetch|add|get|inside|selected|rectangle|box)\b/.test(lowerQ)) {
    if (!hasSelectedArea && /\b(selected|rectangle|box|inside)\b/.test(lowerQ)) {
      return 'I do not see an active rectangle selection. Draw the rectangle first, then I will load roads only inside that box.';
    }

    try {
      const ds = await fetchAndParseOSMRoads(toOsmBounds(activeBounds));
      addDatasetWithLayer(ds, 'OSM Roads', {
        strokeColor: [76, 139, 245],
        strokeWidth: 2,
        opacity: 0.85,
        blendMode: 'normal',
      });
      return `Loaded **${ds.rowCount.toLocaleString()} OSM road segments** ${hasSelectedArea ? 'inside the active rectangle' : 'in the current viewport'}.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OSM roads fetch failed';
      return `I queried OSM roads for the active area, but no road layer could be loaded: ${msg}`;
    }
  }

  if (/\b(osm|building|buildings|3d\s*buildings?|building layer)\b/.test(lowerQ) &&
      /\b(load|show|fetch|add|open|get|request|import|create|area|selected|rectangle)\b/.test(lowerQ)) {
    if (!hasSelectedArea) {
      return 'Select a rectangle on the map first, then ask me to load OSM buildings for the selected area.';
    }

    const toolRes = await executeToolCall('fetchOSMBuildings', {}, activeBounds);
    if (!toolRes.success) {
      return `I tried to load OSM buildings for the active selected area, but the query failed: ${toolRes.error}.`;
    }
    return 'Loaded OSM building footprints for the active selected area and added them as an extruded 3D building layer.';
  }

  if (/\b(3d|three[-\s]?d|extrude|buildings?)\b/.test(lowerQ) && /\b(enable|turn on|show|extrude|tilt)\b/.test(lowerQ)) {
    await executeToolCall('toggle3D', { enable: true, pitch: 55 }, activeBounds);
    return 'Enabled 3D map perspective and extrusion for compatible layers.';
  }

  if (/\b(2d|flat)\b/.test(lowerQ) && /\b(disable|turn off|show|switch)\b/.test(lowerQ)) {
    await executeToolCall('toggle3D', { enable: false }, activeBounds);
    return 'Switched the map back to a flat 2D view.';
  }

  if (/\b(load|show|display|open)\b/.test(lowerQ) && /\b(space syntax|syntax layer|500m|10km|regional|local)\b/.test(lowerQ)) {
    const layer = inferSpaceSyntaxLayer(query);
    await executeToolCall('loadSampleDataset', {
      sampleId: layer === '10km' ? 'sample-space-syntax-10km' : 'sample-space-syntax-500m'
    }, activeBounds, hasSelectedArea);
    const map = getMapInstance();
    if (map) {
      setSpaceSyntaxSpatialFilter(map, hasSelectedArea ? activeBounds : null, layer);
    }
    return `Loaded the Space Syntax ${layer === '10km' ? '10km regional' : '500m local'} layer ${hasSelectedArea ? 'filtered to the active rectangle' : 'for the full available extent'} and connected it to the layer controls.`;
  }

  if (/\b(style|color|colour|palette|scale|symbolize|symbolise|visuali[sz]e|paint|shade)\b/.test(lowerQ)) {
    const datasetAwareStyle = resolveDatasetAwareStyle(query);
    if (datasetAwareStyle) {
      datasetAwareStyle.layerIds.forEach((layerId) => {
        useLayerStore.getState().updateLayerConfig(layerId, datasetAwareStyle.config);
      });

      return `Updated **${datasetAwareStyle.layerNames.join(', ')}** to color by **${datasetAwareStyle.field.name}** using ${datasetAwareStyle.config.colorScale === 'ordinal' ? 'categorical' : datasetAwareStyle.config.colorScale} styling.`;
    }

    const config = inferPaletteConfig(query);
    if (Object.keys(config).length > 0) {
      await executeToolCall('styleByMetric', config, activeBounds, hasSelectedArea);
      return `Updated the active layer styling with ${Object.entries(config).map(([k, v]) => `${k}: ${v}`).join(', ')}.`;
    }
  }

  if (/\b(top|highest|lowest|rank|ranking|highlight|most|least)\b/.test(lowerQ) &&
      /\b(segment|street|road|integration|integrated|choice|betweenness|accessibility|nqpda)\b/.test(lowerQ)) {
    const layer = inferSpaceSyntaxLayer(query);
    const metric = inferSpaceSyntaxMetric(query);
    const n = parseRequestedCount(query);
    const order = /\b(lowest|least|bottom|asc)\b/.test(lowerQ) ? 'asc' : 'desc';
    const toolRes = await executeToolCall('get_top_segments', { metric, layer, n, order }, activeBounds, hasSelectedArea);

    if (!toolRes.success) {
      return `I understood this as a **${layer} ${metric} segment ranking**${hasSelectedArea ? ' inside the active rectangle' : ''}. The local segment service did not return results for it yet: ${toolRes.error}.`;
    }

    const results = Array.isArray(toolRes.data) ? toolRes.data : [];
    if (results.length === 0) {
      return `No ${layer} segments were returned for metric ${metric}.`;
    }

    const topListStr = results.slice(0, 8).map((r: any, idx: number) => (
      `${idx + 1}. **Segment #${r.segment_id}** - ${r.metric}: \`${Number(r.metric_value).toFixed(3)}\``
    )).join('\n');

    return `I treated “most pedestrian-friendly” as high **Integration/accessibility** plus supporting **Choice/betweenness** context. Ran a deterministic local query for **${metric}** on the **${layer}** network${hasSelectedArea ? ' inside the active rectangle' : ''} and highlighted the results.\n\n${topListStr}`;
  }

  if (/\b(colombo)\b/.test(lowerQ) && /\b(go|fly|zoom|center|navigate)\b/.test(lowerQ)) {
    await executeToolCall('flyToLocation', { latitude: 6.9271, longitude: 79.8612, zoom: 13.5, pitch: 0 }, activeBounds);
    return 'Centered the map on Colombo, Sri Lanka.';
  }

  return null;
};

const extractSuggestedCommands = (text: string): string[] => {
  const commands: string[] = [];
  const lines = text.split('\n');
  let inTrySection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(###?\s*)?(Try|Suggested Commands|Next Steps|Try out|Example Queries):?/i.test(trimmed)) {
      inTrySection = true;
      continue;
    }

    if (inTrySection && (/^[-*]\s+/.test(trimmed) || /^`.*`$/.test(trimmed))) {
      const cleaned = trimmed
        .replace(/^[-*]\s+/, '')
        .replace(/^`|`$/g, '')
        .trim();
      if (cleaned) commands.push(cleaned);
    }
  }

  return commands.slice(0, 3);
};

const AssistantMessage = ({
  text,
  onSelectCommand,
  animate = false
}: {
  text: string;
  onSelectCommand: (cmd: string) => void;
  animate?: boolean;
}) => {
  const cleanedText = cleanMessageText(text);
  const suggestedCommands = extractSuggestedCommands(text);

  const mainBodyText = cleanedText
    .replace(/(###?\s*(Try|Suggested Commands|Next Steps)[\s\S]*)/i, '')
    .trim();
  const [visibleText, setVisibleText] = useState(animate ? '' : mainBodyText);

  useEffect(() => {
    if (!animate) {
      setVisibleText(mainBodyText);
      return;
    }

    let cancelled = false;
    let visibleChars = 0;
    const chunkSize = Math.max(2, Math.ceil(mainBodyText.length / 120));

    const tick = () => {
      if (cancelled) return;
      visibleChars = Math.min(mainBodyText.length, visibleChars + chunkSize);
      setVisibleText(mainBodyText.slice(0, visibleChars));
      if (visibleChars < mainBodyText.length) {
        window.setTimeout(tick, 12);
      }
    };

    setVisibleText('');
    window.setTimeout(tick, 35);
    return () => {
      cancelled = true;
    };
  }, [animate, mainBodyText]);

  const isTyping = animate && visibleText.length < mainBodyText.length;
  const markdownComponents: Components = {
    p: ({ children }) => <p className="mb-3 last:mb-0 leading-relaxed">{children}</p>,
    ul: ({ children }) => <ul className="my-3 list-disc space-y-1 pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="my-3 list-decimal space-y-1 pl-5">{children}</ol>,
    li: ({ children }) => <li className="pl-1">{children}</li>,
    h1: ({ children }) => <h3 className="mb-2 mt-1 text-base font-bold text-text-primary">{children}</h3>,
    h2: ({ children }) => <h3 className="mb-2 mt-1 text-[15px] font-bold text-text-primary">{children}</h3>,
    h3: ({ children }) => <h3 className="mb-2 mt-1 text-sm font-bold text-text-primary">{children}</h3>,
    strong: ({ children }) => <strong className="font-semibold text-[#F4EFE5]">{children}</strong>,
    code: ({ children, className }) => (
      <code className={cn('rounded bg-white/[0.08] px-1 py-0.5 text-[0.92em] text-[#F2D28A]', className)}>
        {children}
      </code>
    ),
    pre: ({ children }) => (
      <pre className="my-3 overflow-x-auto rounded-lg border border-white/[0.08] bg-black/35 p-3 text-xs leading-relaxed">
        {children}
      </pre>
    ),
    table: ({ children }) => (
      <div className="my-3 overflow-x-auto rounded-lg border border-white/[0.08]">
        <table className="min-w-full border-collapse text-xs">{children}</table>
      </div>
    ),
    th: ({ children }) => <th className="border-b border-white/[0.08] bg-white/[0.04] px-2 py-1.5 text-left font-semibold">{children}</th>,
    td: ({ children }) => <td className="border-b border-white/[0.05] px-2 py-1.5 align-top">{children}</td>,
  };

  return (
    <div className="flex flex-col gap-2 max-w-[92%] text-text-primary text-[14px] leading-[1.65]">
      <div className="bg-[#181818] text-text-primary px-4 py-3 rounded-2xl rounded-tl-[4px] border border-white/[0.07] shadow-sm select-text">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {visibleText || (animate ? ' ' : mainBodyText)}
        </ReactMarkdown>
        {isTyping && (
          <span className="ml-1 inline-block h-4 w-1.5 animate-pulse rounded-full bg-[#C8A46A] align-text-bottom" />
        )}
      </div>

      {suggestedCommands.length > 0 && !isTyping && (
        <div className="mt-1 flex flex-col gap-1.5 pl-1">
          <span className="text-[10px] font-bold text-text-tertiary uppercase tracking-wider">
            Suggested Actions
          </span>
          <div className="flex flex-wrap gap-1.5">
            {suggestedCommands.map((cmd, i) => (
              <button
                key={i}
                type="button"
                onClick={() => onSelectCommand(cmd)}
                className="text-xs bg-[#242424] hover:bg-[#2F2F2F] text-text-primary hover:text-text-primary px-2.5 py-1 rounded-lg border border-white/[0.08] transition-colors cursor-pointer text-left font-medium"
              >
                {cmd}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export function AIChatbot({ fullPanelMode: _fullPanelMode = false }: AIChatbotProps) {
  const [inputMsg, setInputMsg] = useState('');
  const [showOnboarding, setShowOnboarding] = useState(() => {
    return localStorage.getItem('terrafathom_onboarding_dismissed') !== 'true';
  });

  const chatHistory = useUIStore((state) => state.chatHistory);
  const isChatLoading = useUIStore((state) => state.isChatLoading);
  const model = useUIStore((state) => state.selectedChatModel) || 'mistral-medium-latest';
  const rawApiKey = useUIStore((state) => state.geminiApiKey);
  const apiKey = rawApiKey || MISTRAL_API_KEY;

  const setChatLoading = (loading: boolean) => useUIStore.getState().setChatLoading(loading);
  const setModel = (m: string) => useUIStore.getState().setSelectedChatModel(m);
  const addChatMessage = (role: 'user' | 'model', text: string) => useUIStore.getState().addChatMessage(role, text);

  const clearChatHistory = () => useUIStore.getState().clearChatHistory();

  const mapState = useMapStore();
  const datasets = useDataStore((state) => state.datasets);
  const selectionMode = useUIStore((state) => state.selectionMode);
  const selectionCoords = useUIStore((state) => state.selectionCoordinates);
  const setSelectionMode = (mode: 'none' | 'rectangle' | 'point' | 'freehand') =>
    useUIStore.getState().setSelectionMode(mode);

  const selectedBbox: [number, number, number, number] | null =
    selectionCoords.length >= 2
      ? [
          Math.min(...selectionCoords.map((coord) => coord[0])),
          Math.min(...selectionCoords.map((coord) => coord[1])),
          Math.max(...selectionCoords.map((coord) => coord[0])),
          Math.max(...selectionCoords.map((coord) => coord[1])),
        ]
      : null;

  const activeBounds: [number, number, number, number] = selectedBbox
    ? selectedBbox
    : [
        mapState.longitude - 0.05,
        mapState.latitude - 0.05,
        mapState.longitude + 0.05,
        mapState.latitude + 0.05
      ];

  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [chatHistory, isChatLoading]);

  // Flush pending tool actions if map finishes initializing after tool call
  useEffect(() => {
    const interval = setInterval(() => {
      flushPendingToolActions();
    }, 300);
    return () => clearInterval(interval);
  }, []);

  const dismissOnboarding = () => {
    setShowOnboarding(false);
    localStorage.setItem('terrafathom_onboarding_dismissed', 'true');
  };

  const handleSendQuery = async (promptText: string) => {
    if (!promptText.trim() || isChatLoading) return;

    addChatMessage('user', promptText);
    setInputMsg('');
    setChatLoading(true);

    try {
      const localResponse = await runLocalSpatialCommand(promptText, activeBounds, Boolean(selectedBbox));
      if (localResponse) {
        addChatMessage('model', localResponse);
        return;
      }

      if (!apiKey) {
        addChatMessage(
          'model',
          'I can run map controls and deterministic spatial-analysis tools locally, but open-ended AI responses need a configured Mistral API key. Set `VITE_MISTRAL_API_KEY` for deployment or provide a key in the app settings.'
        );
        return;
      }

      const datasetContext = Object.values(datasets).map((d) => (
        `- Dataset "${d.name}": format ${d.format}, ${d.rowCount} rows, columns: [${d.fields.map(f => f.name).join(', ')}]`
      )).join('\n');

      const activeLayers = useLayerStore.getState().layers.map(l => (
        `- Layer "${l.name}": type ${l.type}, visible: ${l.config.visible}`
      )).join('\n');

      const selectionContext = selectedBbox
        ? `Spatial Area Selection Active: West: ${selectedBbox[0].toFixed(4)}, South: ${selectedBbox[1].toFixed(4)}, East: ${selectedBbox[2].toFixed(4)}, North: ${selectedBbox[3].toFixed(4)}.`
        : `Spatial Area Selection: None active (Map Center: Lat ${mapState.latitude.toFixed(4)}, Lon ${mapState.longitude.toFixed(4)}).`;

      const systemPrompt = `You are TerraFathom AI, an enterprise-grade spatial intelligence copilot for geospatial analytics, map visualization, spatial data processing, and urban network analysis.

YOUR CAPABILITIES & DATASETS:
1. General Geospatial Analytics & Map Controls:
   - Load, visualize, filter, and style multi-format spatial datasets (GeoJSON, CSV, GeoParquet, Shapefile, KML, PMTiles, Earth Engine).
   - 3D building extrusion, Deck.gl heatmaps, scatterplots, hexagonal binning, color palette styling, and camera viewport controls (fly-to, 3D tilt, pitch).
   - Fetch 3D OpenStreetMap building footprints for any active map area.
2. Space Syntax & Urban Network Analysis (Colombo & Western Province):
   - 500m Space Syntax Layer (Local Walking Radius & Pedestrian Accessibility, 243k segments).
   - 10km Space Syntax Layer (Regional Vehicles & Transit Corridors).
   - Key Space Syntax Metrics: Integration (topological accessibility), Choice (angular betweenness), BtA500/10000, NQPDA500/10000.

GUIDELINES FOR RESPONDING & AMBIGUITY:
- Active Rectangle Rule: If Spatial Area Selection Active is present, every spatial answer must refer to that rectangle unless the user explicitly asks for another place.
- Ambiguous Area Rule: If chat history mentions one place but the current map has a selected rectangle, ask one brief clarification instead of assuming the old place.
- Metric Reasoning: For pedestrian-friendly street segments, explain that Integration/NQPDA measures accessibility and Choice/BtA measures through-movement, then rank using the requested metric or Integration as the default.
- Data Honesty: Never invent hospital names, distances, road names, or rankings that are not in current tool results or active datasets.
- Error Handling: Do not lead with raw server/HTTP errors. State what was attempted, what area/metric was used, and the next actionable step.
- Ambiguous Queries: Ask a brief clarifying question while running sensible local defaults only when the target area and dataset are clear.
- General Queries: Answer questions about spatial data, map layers, spatial analytics, or general geospatial topics.
- Tool Usage: Always execute structured tool calls for map interactions, segment queries, or viewport adjustments.

CURRENT WORKSPACE CONTEXT:
- Map Viewport: Lat ${mapState.latitude.toFixed(6)}, Lon ${mapState.longitude.toFixed(6)}, Zoom ${mapState.zoom.toFixed(2)}, Pitch ${mapState.pitch} degrees
- 3D Projection: ${mapState.is3D ? 'Enabled' : 'Disabled'}
${selectionContext}
Active Datasets: ${datasetContext || 'None'}
Active Map Layers: ${activeLayers || 'None'}`;

      const messages = [
        { role: 'system', content: systemPrompt },
        ...chatHistory.map((h) => ({
          role: h.role === 'model' ? 'assistant' : 'user',
          content: h.parts[0].text
        })),
        { role: 'user', content: promptText }
      ];

      const mistralModel = model.includes('mistral') || model.includes('mixtral') || model.includes('pixtral')
        ? model
        : 'mistral-medium-latest';

      const response = await fetch('https://api.mistral.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: mistralModel,
          messages,
          tools: MISTRAL_TOOLS,
          tool_choice: 'auto',
          temperature: 0.3,
          max_tokens: 1600
        })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData?.message || errorData?.error?.message || `HTTP ${response.status} Error`);
      }

      const responseData = await response.json();
      const choice = responseData?.choices?.[0];
      let modelResponseText = choice?.message?.content || '';

      // Handle Structured Tool Calls
      if (choice?.message?.tool_calls?.length) {
        for (const toolCall of choice.message.tool_calls) {
          const toolName = toolCall.function?.name;
          const rawArgs = toolCall.function?.arguments || {};
          let args: Record<string, any> = {};
          try {
            args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
          } catch {
            args = {};
          }

          const toolResult = await executeToolCall(toolName, args, activeBounds, Boolean(selectedBbox));

          const toolMessages = [
            ...messages,
            choice.message,
            {
              role: 'tool',
              name: toolName,
              tool_call_id: toolCall.id,
              content: JSON.stringify(toolResult.success ? toolResult.data : { error: toolResult.error })
            }
          ];

          const followUpRes = await fetch('https://api.mistral.ai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model: mistralModel,
              messages: toolMessages,
              temperature: 0.3,
              max_tokens: 1600
            })
          });

          if (followUpRes.ok) {
            const followUpData = await followUpRes.json();
            modelResponseText = followUpData?.choices?.[0]?.message?.content || modelResponseText;
          }
        }
      }

      if (!modelResponseText) {
        if (choice?.message?.tool_calls?.length) {
          const toolNames = choice.message.tool_calls.map((t: any) => t.function?.name).filter(Boolean).join(', ');
          modelResponseText = `Executed spatial tool action (\`${toolNames || 'map_action'}\`) and updated your map view.`;
        } else {
          modelResponseText = `Processed spatial request and updated workspace state.`;
        }
      }

      addChatMessage('model', modelResponseText);
    } catch (err) {
      const lowerQ = promptText.toLowerCase();
      let fallbackText = '';

      // Local spatial engine tool fallbacks when remote AI service returns 401 or offline
      if (lowerQ.includes('top') || lowerQ.includes('integrated') || lowerQ.includes('choice') || lowerQ.includes('segment')) {
        const is10k = lowerQ.includes('10k') || lowerQ.includes('regional');
        const isChoice = lowerQ.includes('choice') || lowerQ.includes('bta');
        const metric = isChoice ? (is10k ? 'bta10000' : 'choice') : (is10k ? 'integration_10k' : 'integration');
        const layer = is10k ? '10km' : '500m';

        // Extract count if user specified (e.g. top 10, top 5)
        const matchNum = lowerQ.match(/top\s*(\d+)/i);
        const n = matchNum ? parseInt(matchNum[1], 10) : 10;

        try {
          const toolRes = await executeToolCall('get_top_segments', { metric, layer, n, order: 'desc' }, activeBounds, Boolean(selectedBbox));
          const results = toolRes.data || [];
          const topListStr = results.slice(0, 5).map((r: any, idx: number) => (
            `${idx + 1}. **Segment #${r.segment_id}** — Metric Value: \`${Number(r.metric_value).toFixed(2)}\``
          )).join('\n');

          fallbackText = `I ran your request directly on the local DuckDB spatial engine. Here are the **top ${results.length} most ${metric} segments** on the ${layer} network:

${topListStr || 'Top segments highlighted on map.'}

*(Highlighted in bright pink on vector map engine; camera auto-adjusted to bounds)*`;
        } catch {
          // Fallback dataset load
          loadSampleDataset(
            is10k ? 'sample-space-syntax-10km' : 'sample-space-syntax-500m',
            selectedBbox ? { bounds: activeBounds } : undefined
          ).catch(() => {});
        }
      } else if (lowerQ.includes('3d') || lowerQ.includes('extrude')) {
        executeToolCall('toggle3D', { enable: true, pitch: 55 }, activeBounds, Boolean(selectedBbox)).catch(() => {});
        fallbackText = `Enabled **3D viewport perspective** and extruded building geometries on the map engine.`;
      } else if (lowerQ.includes('500m') || lowerQ.includes('local') || lowerQ.includes('accessib') || lowerQ.includes('walkability') || lowerQ.includes('space syntax') || lowerQ.includes('layer') || lowerQ.includes('load')) {
        const is10k = lowerQ.includes('10k') || lowerQ.includes('regional');
        loadSampleDataset(
          is10k ? 'sample-space-syntax-10km' : 'sample-space-syntax-500m',
          selectedBbox ? { bounds: activeBounds } : undefined
        ).catch(() => {});
        fallbackText = `Loaded the **Space Syntax ${is10k ? '10km Regional Corridor' : '500m Local Accessibility'} Network**${selectedBbox ? ' filtered to the active rectangle' : ''} directly into your vector map view.`;
      }

      if (fallbackText) {
        addChatMessage('model', fallbackText);
        toast.info('Query processed via local DuckDB spatial engine');
      } else {
        toast.error('Spatial AI service could not complete that request');
        addChatMessage('model', `I could not complete that open-ended AI request through the remote model. The local map tools are still available: draw or keep the active rectangle, then ask for a specific layer, metric ranking, amenities, buildings, roads, or nearest hospitals.`);
      }
    } finally {
      setChatLoading(false);
    }
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    handleSendQuery(inputMsg);
  };

  const activeMistralModel = model.includes('mistral') || model.includes('mixtral') || model.includes('pixtral')
    ? model
    : 'mistral-medium-latest';

  const onboardingPrompts = [
    { label: "Load 500m Syntax", query: "Load 500m space syntax layer" },
    { label: "Load 10km Syntax", query: "Load 10km space syntax layer" },
    { label: "Style By Choice", query: "Style space syntax by choice with quantile scale" },
    { label: "Load Buildings", query: "Load OSM buildings for selected area" }
  ];

  return (
    <div className="flex-1 h-full min-h-0 flex flex-col select-text font-sans">
      {/* Header Bar */}
      <div className="px-3 py-3 flex items-center justify-between shrink-0 border-b border-white/[0.06] mb-2 max-w-[720px] mx-auto w-full">
        <div className="flex flex-col">
          <h2 className="text-xl font-extrabold text-text-primary tracking-tight font-sans">
            TerraFathom AI
          </h2>
          <span className="text-[11px] font-medium text-text-tertiary">
            Spatial Intelligence Copilot
          </span>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={activeMistralModel}
            onChange={(e) => setModel(e.target.value)}
            className="bg-[#242424] text-xs font-bold text-text-primary px-3 py-1.5 rounded-lg outline-none cursor-pointer border border-white/[0.1] hover:border-white/[0.2] transition-colors"
          >
            <option value="mistral-small-latest" className="bg-[#1C1C1C] text-[#ECE8E1] font-semibold py-1">Mistral Small</option>
            <option value="mistral-medium-latest" className="bg-[#1C1C1C] text-[#ECE8E1] font-semibold py-1">Mistral Medium (Recommended)</option>
            <option value="mistral-large-latest" className="bg-[#1C1C1C] text-[#ECE8E1] font-semibold py-1">Mistral Large 2</option>
            <option value="open-mixtral-8x7b" className="bg-[#1C1C1C] text-[#ECE8E1] font-semibold py-1">Mixtral 8x7B</option>
            <option value="pixtral-12b-2409" className="bg-[#1C1C1C] text-[#ECE8E1] font-semibold py-1">Pixtral 12B</option>
          </select>

          <button
            type="button"
            onClick={() => {
              clearChatHistory();
              toast.success('Chat conversation cleared');
            }}
            title="Clear Chat"
            className="p-2 text-text-tertiary hover:text-text-primary rounded-lg hover:bg-bg-tertiary/40 transition-colors cursor-pointer"
          >
            <Trash2 size={16} />
          </button>
        </div>
      </div>

      {/* Dismissible Onboarding Banner */}
      {showOnboarding && (
        <div className="px-3 mb-2 max-w-[720px] mx-auto w-full">
          <div className="bg-[#242424] border border-[#C8A46A]/30 text-text-primary p-3 rounded-xl flex items-start justify-between gap-3 text-xs shadow-md">
            <div className="flex items-start gap-2">
              <Info size={16} className="text-[#C8A46A] shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                <span className="font-bold text-[#C8A46A] block mb-0.5">Welcome to TerraFathom AI</span>
                Ask questions about your spatial datasets, map styling, 3D views, or street accessibility metrics. Spatial queries update the map live in real time.
              </div>
            </div>
            <button
              type="button"
              onClick={dismissOnboarding}
              className="text-text-tertiary hover:text-text-primary p-1 cursor-pointer"
              title="Dismiss banner"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* Conversation Window */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-4 space-y-6 flex flex-col scrollbar-thin">
        <div className="max-w-[720px] mx-auto w-full space-y-6 flex flex-col flex-1">
          {chatHistory.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center p-6 my-auto text-text-tertiary">
              <h3 className="text-base font-bold text-text-primary mb-1.5 tracking-tight font-sans">How can I help you analyze spatial data today?</h3>
              <p className="text-xs text-text-tertiary max-w-[340px] leading-relaxed mb-6">
                Ask spatial queries, filter datasets, style map layers, or control the map viewport live.
              </p>

              {/* Onboarding Suggested Prompts Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-[540px]">
                {onboardingPrompts.map((p, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => handleSendQuery(p.query)}
                    className="text-left bg-[#1E1E1E] hover:bg-[#282828] text-text-primary px-3.5 py-2.5 rounded-xl border border-white/[0.08] hover:border-[#C8A46A]/40 transition-all cursor-pointer text-xs font-medium"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            chatHistory.map((msg, idx) => {
              const isLatestAssistantMessage = msg.role === 'model' && idx === chatHistory.length - 1 && !isChatLoading;

              return (
                <div
                  key={idx}
                  className={`flex flex-col gap-1.5 ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  <div className="flex items-center gap-1.5 px-1">
                    <span className="text-[10px] uppercase font-bold tracking-wider text-text-tertiary select-none">
                      {msg.role === 'user' ? 'You' : 'TerraFathom AI'}
                    </span>
                  </div>

                  {msg.role === 'user' ? (
                    <div className="bg-[#2A2A2A] text-text-primary px-4 py-2.5 rounded-2xl rounded-tr-xs text-[15px] font-medium leading-[1.6] max-w-[85%] shadow-sm border border-white/[0.04] select-text">
                      {msg.parts[0].text}
                    </div>
                  ) : (
                    <AssistantMessage
                      text={msg.parts[0].text}
                      onSelectCommand={(cmd) => handleSendQuery(cmd)}
                      animate={isLatestAssistantMessage}
                    />
                  )}
                </div>
              );
            })
          )}

          {isChatLoading && (
            <div className="flex items-center gap-2 py-1.5 px-1">
              <div className="flex items-center gap-2 bg-[#1A1A1A] border border-[#C8A46A]/25 px-3 py-1 rounded-full shadow-lg backdrop-blur-md">
                <div className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#C8A46A] opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-[#C8A46A]"></span>
                </div>
                <span className="text-[11px] font-semibold text-[#C8A46A] tracking-wide">Executing spatial tool call...</span>
              </div>
            </div>
          )}
          <div ref={chatEndRef} />
        </div>
      </div>

      {/* Area Selection Toolbar Bar */}
      <div className="pt-1.5 pb-1 px-3 bg-bg-secondary border-t border-white/[0.04]">
        <div className="max-w-[720px] mx-auto w-full flex items-center gap-1.5 text-[10px]">
            <button
              type="button"
              onClick={() => {
                const nextMode = selectionMode === 'rectangle' ? 'none' : 'rectangle';
                setSelectionMode(nextMode);
                if (nextMode === 'rectangle') {
                  toast.info('Drag a rectangle area on the map to select spatial region');
                }
              }}
              className={cn(
                "h-6 px-2 rounded-[5px] border flex items-center gap-1 font-medium transition-colors cursor-pointer text-[10px] leading-none whitespace-nowrap",
                selectionMode === 'rectangle'
                  ? "bg-[#C8A46A] text-black border-[#C8A46A] font-bold"
                  : "bg-[#242424] text-text-secondary hover:text-text-primary border-white/[0.08]"
              )}
            >
              <Square size={10} />
              <span>{selectionMode === 'rectangle' ? 'Drawing' : 'Select Area'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const nextMode = selectionMode === 'point' ? 'none' : 'point';
                setSelectionMode(nextMode);
                if (nextMode === 'point') {
                  toast.info('Click a point on the map to select 500m radius zone');
                }
              }}
              className={cn(
                "h-6 px-2 rounded-[5px] border flex items-center gap-1 font-medium transition-colors cursor-pointer text-[10px] leading-none whitespace-nowrap",
                selectionMode === 'point'
                  ? "bg-[#C8A46A] text-black border-[#C8A46A] font-bold"
                  : "bg-[#242424] text-text-secondary hover:text-text-primary border-white/[0.08]"
              )}
            >
              <MousePointerClick size={10} />
              <span>{selectionMode === 'point' ? 'Selecting' : 'Point'}</span>
            </button>
        </div>
      </div>

      {/* Input Bar */}
      <form onSubmit={handleSend} className="pt-2 pb-2 shrink-0 px-3 bg-bg-secondary border-t border-white/[0.04]">
        <div className="max-w-[720px] mx-auto w-full">
          {selectedBbox && (
            <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold text-[#C8A46A]">
              <span className="rounded-[5px] border border-[#C8A46A]/35 bg-[#C8A46A]/10 px-2 py-0.5">
                Rectangle area active
              </span>
              <span className="text-text-tertiary font-mono">
                W {selectedBbox[0].toFixed(4)} S {selectedBbox[1].toFixed(4)} E {selectedBbox[2].toFixed(4)} N {selectedBbox[3].toFixed(4)}
              </span>
            </div>
          )}
          <div className="flex items-center gap-2 bg-[#202020] px-4 py-3 rounded-2xl border border-white/[0.08] focus-within:border-[#C8A46A]/60 transition-colors shadow-lg">
            <input
              type="text"
              value={inputMsg}
              disabled={isChatLoading}
              onChange={(e) => setInputMsg(e.target.value)}
              placeholder="Ask about street integration, choice metrics, compare networks, or camera controls..."
              className="flex-1 bg-transparent text-[15px] text-[#ECE8E1] placeholder:text-text-tertiary/60 outline-none font-sans"
            />
            <button
              type="submit"
              disabled={isChatLoading || !inputMsg.trim()}
              className={cn(
                "w-8 h-8 rounded-full flex items-center justify-center transition-all duration-200 shrink-0",
                inputMsg.trim() && !isChatLoading
                  ? "bg-[#C8A46A] hover:bg-[#D4B27B] text-black shadow-md shadow-[#C8A46A]/20 cursor-pointer active:scale-95 hover:scale-105"
                  : "bg-white/[0.08] text-white/20 cursor-not-allowed"
              )}
            >
              <ArrowUp size={16} strokeWidth={2.5} />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

export default AIChatbot;
