import maplibregl from 'maplibre-gl';
import * as pmtiles from 'pmtiles';
import type { LayerConfig } from '@/core/layers/base-layer';

export type SpaceSyntaxMetric = string;

let pmtilesRegistered = false;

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

export function buildColorRampExpression(
  colorField: string = 'choice',
  palette: string = 'space-syntax',
  colorScale: string = 'quantile'
) {
  const fieldKey = colorField || 'choice';

  let colors = ['#0022ff', '#00ccff', '#00ff66', '#ffea00', '#ff6600', '#ff0033'];

  if (palette === 'viridis') {
    colors = ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'];
  } else if (palette === 'magma') {
    colors = ['#000004', '#51127c', '#b73779', '#e16462', '#fcfdbf'];
  } else if (palette === 'plasma') {
    colors = ['#0d0887', '#6a00a8', '#b12a90', '#e16462', '#fca636', '#f0f921'];
  } else if (palette === 'warm-brass' || palette === 'gold') {
    colors = ['#1c1000', '#663300', '#cc7700', '#ffaa00', '#ffee66'];
  } else if (palette === 'cool-blue' || palette === 'blues') {
    colors = ['#001144', '#0044cc', '#0088ff', '#00d4ff', '#ccf5ff'];
  } else if (palette === 'redBlue' || palette === 'red-blue') {
    colors = ['#0033ff', '#00ccff', '#ffaa00', '#ff0033'];
  } else if (palette === 'purples') {
    colors = ['#2a004f', '#6a00b8', '#a100ff', '#d488ff', '#f2e0ff'];
  } else if (palette === 'greens') {
    colors = ['#003815', '#008537', '#00d659', '#66ff99', '#e0ffed'];
  }

  const getFieldExpr = [
    'coalesce',
    ['get', fieldKey],
    ['get', fieldKey.toLowerCase()],
    ['get', fieldKey.toUpperCase()],
    ['get', 'integration'],
    ['get', 'choice'],
    ['get', 'BtA500'],
    ['get', 'BtA10000'],
    0
  ];

  if (colorScale === 'quantize') {
    if (fieldKey.includes('NQPDA') || fieldKey.includes('integration')) {
      return [
        'step',
        getFieldExpr,
        colors[0],
        0.5, colors[1],
        1.2, colors[2],
        1.8, colors[3],
        2.5, colors[4],
        3.2, colors[colors.length - 1]
      ];
    }
    return [
      'step',
      getFieldExpr,
      colors[0],
      100, colors[1],
      500, colors[2],
      1500, colors[3],
      4000, colors[4],
      10000, colors[colors.length - 1]
    ];
  }

  if (colorScale === 'linear') {
    if (fieldKey.includes('NQPDA') || fieldKey.includes('integration')) {
      return [
        'interpolate',
        ['linear'],
        getFieldExpr,
        0.1, colors[0],
        0.7, colors[1],
        1.3, colors[2],
        1.9, colors[3],
        2.5, colors[4],
        3.1, colors[colors.length - 1]
      ];
    }
    return [
      'interpolate',
      ['linear'],
      getFieldExpr,
      10, colors[0],
      200, colors[1],
      800, colors[2],
      2000, colors[3],
      5000, colors[4],
      15000, colors[colors.length - 1]
    ];
  }

  // Default quantile-like interpolation
  return [
    'interpolate',
    ['linear'],
    getFieldExpr,
    0, colors[0],
    100, colors[1],
    500, colors[2],
    1500, colors[3],
    4000, colors[4],
    10000, colors[colors.length - 1]
  ];
}

export function loadSpaceSyntaxPMTilesLayer(
  map: maplibregl.Map,
  metric: SpaceSyntaxMetric = 'BtA500',
  configOverrides?: Partial<LayerConfig>
): void {
  if (!map) return;

  registerPMTilesProtocol();

  const applyLayer = () => {
    const base = import.meta.env.BASE_URL || '/';
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const cleanBase = base.endsWith('/') ? base : `${base}/`;

    const source500mId = 'segments-500m-source';
    const layer500mId = 'segments-500m-layer';

    const source10kmId = 'segments-10km-source';
    const layer10kmId = 'segments-10km-layer';

    const colorField = configOverrides?.colorField || metric;
    const colorPalette = configOverrides?.colorPalette || 'space-syntax';
    const colorScale = configOverrides?.colorScale || 'quantile';
    const colorRamp = buildColorRampExpression(colorField, colorPalette, colorScale);

    const strokeWidth = configOverrides?.strokeWidth ?? 1.0;
    const opacity = configOverrides?.opacity ?? 1.0;

    // 1. Add 10km regional layer (visible maxzoom: 12)
    if (!map.getSource(source10kmId)) {
      map.addSource(source10kmId, {
        type: 'vector',
        url: `pmtiles://${origin}${cleanBase}data/segments_10km.pmtiles`,
        promoteId: 'segment_id'
      });
    }

    if (!map.getLayer(layer10kmId)) {
      map.addLayer({
        id: layer10kmId,
        type: 'line',
        source: source10kmId,
        'source-layer': 'segments',
        minzoom: 0,
        maxzoom: 13,
        layout: {
          'line-cap': 'butt',
          'line-join': 'miter',
          visibility: 'visible',
        },
        paint: {
          'line-width': [
            'case',
            ['boolean', ['feature-state', 'highlighted'], false],
            6.0,
            ['interpolate', ['linear'], ['zoom'], 4, 0.5, 12, 2.0]
          ],
          'line-color': [
            'case',
            ['boolean', ['feature-state', 'highlighted'], false],
            '#ff0055',
            colorRamp as any
          ],
          'line-opacity': opacity,
        }
      });
    }

    // 2. Add 500m local layer (visible minzoom: 10)
    if (!map.getSource(source500mId)) {
      map.addSource(source500mId, {
        type: 'vector',
        url: `pmtiles://${origin}${cleanBase}data/segments_500m.pmtiles`,
        promoteId: 'segment_id'
      });
    }

    if (!map.getLayer(layer500mId)) {
      map.addLayer({
        id: layer500mId,
        type: 'line',
        source: source500mId,
        'source-layer': 'segments',
        minzoom: 10,
        maxzoom: 24,
        layout: {
          'line-cap': 'butt',
          'line-join': 'miter',
          visibility: 'visible',
        },
        paint: {
          'line-width': [
            'case',
            ['boolean', ['feature-state', 'highlighted'], false],
            7.0,
            ['interpolate', ['linear'], ['zoom'], 12, Math.max(1.0, strokeWidth), 16, Math.max(3.0, strokeWidth * 3.0)]
          ],
          'line-color': [
            'case',
            ['boolean', ['feature-state', 'highlighted'], false],
            '#ff0055',
            colorRamp as any
          ],
          'line-opacity': opacity,
        }
      });
    }
  };

  if (map.isStyleLoaded()) {
    applyLayer();
  } else {
    map.once('style.load', applyLayer);
  }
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
  const sourceLayer = 'segments';

  segmentIds.forEach((id) => {
    try {
      map.setFeatureState(
        { source: sourceId, sourceLayer, id },
        { highlighted: true }
      );
    } catch {
      // Ignore if feature not loaded in current tile
    }
  });
}

export function updateSpaceSyntaxStyleFromLayerConfig(
  map: maplibregl.Map,
  config: Partial<LayerConfig>
): void {
  if (!map) return;

  const layers = ['segments-500m-layer', 'segments-10km-layer'];

  layers.forEach((layerId) => {
    if (!map.getLayer(layerId)) return;

    if (config.visible !== undefined) {
      map.setLayoutProperty(layerId, 'visibility', config.visible ? 'visible' : 'none');
    }

    if (config.opacity !== undefined) {
      map.setPaintProperty(layerId, 'line-opacity', config.opacity);
    }

    if (config.colorField || config.colorPalette || config.colorScale) {
      const ramp = buildColorRampExpression(
        config.colorField || 'choice',
        config.colorPalette || 'space-syntax',
        config.colorScale || 'quantile'
      );
      map.setPaintProperty(layerId, 'line-color', [
        'case',
        ['boolean', ['feature-state', 'highlighted'], false],
        '#ff0055',
        ramp as any
      ]);
    }
  });
}

export function unloadSpaceSyntaxPMTilesLayer(map: maplibregl.Map): void {
  if (!map) return;

  const layers = ['segments-500m-layer', 'segments-10km-layer'];
  const sources = ['segments-500m-source', 'segments-10km-source'];

  layers.forEach(l => {
    if (map.getLayer(l)) map.removeLayer(l);
  });

  sources.forEach(s => {
    if (map.getSource(s)) map.removeSource(s);
  });
}
