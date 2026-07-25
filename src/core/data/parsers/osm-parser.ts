import { processDataset } from '../processors/data-processor';
import type { ProcessedDataset } from '@/types/dataset';

interface OSMWay {
  id: number;
  type: 'way';
  tags?: {
    name?: string;
    building?: string;
    height?: string;
    'building:levels'?: string;
    [key: string]: any;
  };
  geometry?: { lat: number; lon: number }[];
}

interface OSMNode {
  id: number;
  type: 'node';
  lat: number;
  lon: number;
  tags?: {
    name?: string;
    amenity?: string;
    [key: string]: any;
  };
}

type OSMElement = OSMNode | OSMWay | {
  id: number;
  type: 'relation';
  tags?: Record<string, any>;
  center?: { lat: number; lon: number };
};

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];

async function readApiError(response: Response): Promise<{ message: string; isStructuredApiError: boolean }> {
  const payload = await response.json().catch(() => null);
  if (payload?.detail) {
    return { message: String(payload.detail), isStructuredApiError: true };
  }
  if (payload?.message) {
    return { message: String(payload.message), isStructuredApiError: true };
  }
  return {
    message: `OSM buildings service returned HTTP ${response.status}`,
    isStructuredApiError: false
  };
}

async function fetchBackendOSMBuildings(
  bounds: [number, number, number, number]
): Promise<ProcessedDataset | null> {
  const [south, west, north, east] = bounds;
  let response: Response;

  try {
    response = await fetch('/api/v1/urban-engine/osm/buildings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bbox: { south, west, north, east }
      })
    });
  } catch {
    return null;
  }

  if (!response.ok) {
    const { message, isStructuredApiError } = await readApiError(response);
    if (response.status === 404 && isStructuredApiError) {
      throw new Error(message);
    }
    return null;
  }

  const payload = await response.json();
  const features = payload?.geojson?.features;
  if (!Array.isArray(features) || features.length === 0) {
    throw new Error('No OSM building footprints found inside the selected area.');
  }

  const datasetName = `OSM 3D Buildings (${features.length} structures)`;
  const processed = processDataset(
    datasetName,
    JSON.stringify(payload.geojson),
    'geojson',
    '#C8A46A'
  );

  processed.id = `osm-buildings-${Date.now()}`;
  return processed;
}

/**
 * Execute Overpass query with mirror failover and timeout handling
 */
async function queryOverpassMirror(query: string): Promise<any> {
  let lastError: Error | null = null;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 18000); // 18s per mirror timeout

      const url = `${endpoint}?data=${encodeURIComponent(query)}`;
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (response.ok) {
        return await response.json();
      }
      lastError = new Error(`Mirror ${endpoint} returned status ${response.status}`);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError || new Error('All Overpass API mirrors failed to respond.');
}

async function queryOverpassFast(query: string, timeoutMs = 6500): Promise<any> {
  const attempts = OVERPASS_ENDPOINTS.map(async (endpoint) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `${endpoint}?data=${encodeURIComponent(query)}`;
      const response = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(`${endpoint} returned ${response.status}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timeoutId);
    }
  });

  try {
    return await Promise.any(attempts);
  } catch {
    return queryOverpassMirror(query);
  }
}

/**
 * Helper to split large bounding boxes into a 2x2 grid of sub-quadrants
 */
function splitBoundingBox(bounds: [number, number, number, number]): [number, number, number, number][] {
  const [south, west, north, east] = bounds;
  const latSpan = north - south;
  const lngSpan = east - west;

  // If boundary is compact (<= 1.5km), no need to split
  if (latSpan <= 0.018 && lngSpan <= 0.018) {
    return [bounds];
  }

  const midLat = south + latSpan / 2;
  const midLng = west + lngSpan / 2;

  return [
    [south, west, midLat, midLng],
    [south, midLng, midLat, east],
    [midLat, west, north, midLng],
    [midLat, midLng, north, east],
  ];
}

/**
 * Queries OSM Overpass API for 3D buildings inside [south, west, north, east] bounds
 * Supports large selection areas via automatic 2x2 sub-quadrant tiling and mirror failover.
 */
export async function fetchAndParseOSMBuildings(
  bounds: [number, number, number, number]
): Promise<ProcessedDataset> {
  const backendDataset = await fetchBackendOSMBuildings(bounds);
  if (backendDataset) return backendDataset;

  const quadrants = splitBoundingBox(bounds);
  const elementsMap = new Map<number, OSMWay>();

  const results = await Promise.allSettled(
    quadrants.map(async ([s, w, n, e]) => {
      const query = `[out:json][timeout:25];way["building"](${s},${w},${n},${e});out geom;`;
      const data = await queryOverpassFast(query, 8500);
      return data.elements || [];
    })
  );

  for (const res of results) {
    if (res.status === 'fulfilled' && Array.isArray(res.value)) {
      for (const el of res.value) {
        if (el.type === 'way' && el.id && !elementsMap.has(el.id)) {
          elementsMap.set(el.id, el);
        }
      }
    }
  }

  const elements = Array.from(elementsMap.values());

  if (elements.length === 0) {
    throw new Error('No 3D building geometries found in this sector. Try selecting another area.');
  }

  // Parse ways to GeoJSON Features
  const features = elements
    .filter((el) => el.geometry && el.geometry.length > 2)
    .map((way, idx) => {
      const coords = way.geometry!.map((pt) => [pt.lon, pt.lat]);
      if (
        coords[0][0] !== coords[coords.length - 1][0] ||
        coords[0][1] !== coords[coords.length - 1][1]
      ) {
        coords.push([coords[0][0], coords[0][1]]);
      }

      let height = 15;
      if (way.tags?.height) {
        const parsedHeight = parseFloat(way.tags.height);
        if (!isNaN(parsedHeight)) height = parsedHeight;
      } else if (way.tags?.['building:levels']) {
        const levels = parseInt(way.tags['building:levels'], 10);
        if (!isNaN(levels)) height = levels * 3;
      }

      return {
        type: 'Feature' as const,
        geometry: {
          type: 'Polygon' as const,
          coordinates: [coords]
        },
        properties: {
          __id: idx,
          name: way.tags?.name || `OSM Building ${way.id}`,
          height,
          type: way.tags?.building || 'yes',
          levels: parseInt(way.tags?.['building:levels'] || '5', 10)
        }
      };
    });

  if (features.length === 0) {
    throw new Error('Failed to parse building geometries in the selected bounds.');
  }

  const geojson = {
    type: 'FeatureCollection' as const,
    features
  };

  const rawContent = JSON.stringify(geojson);
  const datasetName = `OSM 3D Buildings (${features.length} structures)`;

  const processed = processDataset(
    datasetName,
    rawContent,
    'geojson',
    '#C8A46A'
  );

  processed.id = `osm-buildings-${Date.now()}`;
  return processed;
}

/**
 * Queries OSM Overpass API for amenities (hospitals, schools, restaurants, etc.) inside bounds
 */
export async function fetchAndParseOSMAmenities(
  bounds: [number, number, number, number]
): Promise<ProcessedDataset> {
  const quadrants = splitBoundingBox(bounds);
  const elementsMap = new Map<number, OSMNode>();

  const results = await Promise.allSettled(
    quadrants.map(async ([s, w, n, e]) => {
      const query = `[out:json][timeout:25];node["amenity"](${s},${w},${n},${e});out body;`;
      const data = await queryOverpassFast(query, 7000);
      return data.elements || [];
    })
  );

  for (const res of results) {
    if (res.status === 'fulfilled' && Array.isArray(res.value)) {
      for (const el of res.value) {
        if (el.type === 'node' && el.id && !elementsMap.has(el.id)) {
          elementsMap.set(el.id, el);
        }
      }
    }
  }

  const elements = Array.from(elementsMap.values());

  if (elements.length === 0) {
    throw new Error('No amenity points found in this sector.');
  }

  const features = elements.map((node, idx) => ({
    type: 'Feature' as const,
    geometry: {
      type: 'Point' as const,
      coordinates: [node.lon, node.lat]
    },
    properties: {
      __id: idx,
      name: node.tags?.name || `OSM ${node.tags?.amenity || 'Amenity'} ${node.id}`,
      amenity: node.tags?.amenity || 'amenity',
      type: node.tags?.amenity || 'point'
    }
  }));

  const geojson = {
    type: 'FeatureCollection' as const,
    features
  };

  const rawContent = JSON.stringify(geojson);
  const datasetName = `OSM Amenities (${features.length} points)`;

  const processed = processDataset(
    datasetName,
    rawContent,
    'geojson',
    '#27A644'
  );

  processed.id = `osm-amenities-${Date.now()}`;
  return processed;
}

function getElementPoint(element: OSMElement): [number, number] | null {
  if (element.type === 'node' && typeof element.lon === 'number' && typeof element.lat === 'number') {
    return [element.lon, element.lat];
  }

  const center = (element as any).center;
  if (center && typeof center.lon === 'number' && typeof center.lat === 'number') {
    return [center.lon, center.lat];
  }

  const geometry = (element as OSMWay).geometry || [];
  if (geometry.length > 0) {
    const totals = geometry.reduce(
      (acc, point) => [acc[0] + point.lon, acc[1] + point.lat],
      [0, 0]
    );
    return [totals[0] / geometry.length, totals[1] / geometry.length];
  }

  return null;
}

export async function fetchAndParseOSMRestaurants(
  bounds: [number, number, number, number]
): Promise<ProcessedDataset> {
  const [south, west, north, east] = bounds;
  const query = `
    [out:json][timeout:12];
    (
      node["amenity"="restaurant"](${south},${west},${north},${east});
      way["amenity"="restaurant"](${south},${west},${north},${east});
      relation["amenity"="restaurant"](${south},${west},${north},${east});
    );
    out center tags geom;
  `;
  const data = await queryOverpassFast(query);
  const seen = new Set<string>();
  const elements = (data.elements || []) as OSMElement[];

  const features = elements
    .map((element, idx) => {
      const key = `${element.type}-${element.id}`;
      if (seen.has(key)) return null;
      seen.add(key);

      const coords = getElementPoint(element);
      if (!coords) return null;

      const tags = element.tags || {};
      return {
        type: 'Feature' as const,
        geometry: {
          type: 'Point' as const,
          coordinates: coords,
        },
        properties: {
          __id: idx,
          osm_id: element.id,
          osm_type: element.type,
          name: tags.name || `Restaurant ${element.id}`,
          amenity: 'restaurant',
          cuisine: tags.cuisine || '',
          opening_hours: tags.opening_hours || '',
          phone: tags.phone || tags['contact:phone'] || '',
          website: tags.website || tags['contact:website'] || '',
          type: 'restaurant',
        },
      };
    })
    .filter((feature): feature is NonNullable<typeof feature> => Boolean(feature))
    .map((feature, idx) => ({
      ...feature,
      properties: {
        ...feature.properties,
        __id: idx,
      },
    }));

  if (features.length === 0) {
    throw new Error('No OSM restaurants found inside the selected area.');
  }

  const processed = processDataset(
    `OSM Restaurants (${features.length})`,
    JSON.stringify({ type: 'FeatureCollection', features }),
    'geojson',
    '#E85D3F'
  );

  processed.id = `osm-restaurants-${Date.now()}`;
  return processed;
}

/**
 * Queries OSM Overpass API for road centerlines inside bounds.
 */
export async function fetchAndParseOSMRoads(
  bounds: [number, number, number, number]
): Promise<ProcessedDataset> {
  const quadrants = splitBoundingBox(bounds);
  const waysMap = new Map<number, OSMWay>();

  const results = await Promise.allSettled(
    quadrants.map(async ([s, w, n, e]) => {
      const query = `[out:json][timeout:25];way["highway"](${s},${w},${n},${e});out tags geom;`;
      const data = await queryOverpassMirror(query);
      return data.elements || [];
    })
  );

  for (const res of results) {
    if (res.status === 'fulfilled' && Array.isArray(res.value)) {
      for (const el of res.value) {
        if (el.type === 'way' && el.id && !waysMap.has(el.id)) {
          waysMap.set(el.id, el);
        }
      }
    }
  }

  const features = Array.from(waysMap.values())
    .map((way, idx) => {
      const coords = (way.geometry || [])
        .filter((point) => typeof point.lon === 'number' && typeof point.lat === 'number')
        .map((point) => [point.lon, point.lat]);

      if (coords.length < 2) return null;

      return {
        type: 'Feature' as const,
        geometry: {
          type: 'LineString' as const,
          coordinates: coords,
        },
        properties: {
          __id: idx,
          osm_id: way.id,
          name: way.tags?.name || `OSM Road ${way.id}`,
          highway: way.tags?.highway || 'road',
          type: way.tags?.highway || 'road',
        },
      };
    })
    .filter((feature): feature is NonNullable<typeof feature> => Boolean(feature));

  if (features.length === 0) {
    throw new Error('No OSM roads found inside the selected area.');
  }

  const rawContent = JSON.stringify({
    type: 'FeatureCollection',
    features,
  });

  const processed = processDataset(
    `OSM Roads (${features.length} segments)`,
    rawContent,
    'geojson',
    '#4C8BF5'
  );

  processed.id = `osm-roads-${Date.now()}`;
  return processed;
}
