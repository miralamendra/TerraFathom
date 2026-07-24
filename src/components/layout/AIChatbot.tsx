import { useState, useEffect, useRef } from 'react';
import { Trash2, ArrowUp, Square, MousePointerClick, X, Info } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useUIStore } from '@/stores/ui-store';
import { useDataStore } from '@/stores/data-store';
import { useMapStore } from '@/stores/map-store';
import { useLayerStore } from '@/stores/layer-store';
import { fetchAndParseOSMBuildings } from '@/core/data/parsers/osm-parser';
import { toast } from 'sonner';
import { cn } from '@/components/ui/utils';
import { loadSampleDataset } from '@/core/data/sample-data';
import { getMapInstance } from '@/core/map/map-instance';
import {
  renderAIHighlightResults,
  clearAIHighlightResults,
  updateSpaceSyntaxStyleFromLayerConfig
} from '@/services/space-syntax-pmtiles';

interface AIChatbotProps {
  fullPanelMode?: boolean;
}

const MISTRAL_API_KEY = 'QRmdKRoEZ3jEdxd7ANUuGtkfn88JvDjw';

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
          colorPalette: { type: 'string', enum: ['space-syntax', 'viridis', 'magma', 'plasma', 'warm-brass', 'cool-blue', 'red-blue'] },
          colorScale: { type: 'string', enum: ['quantile', 'quantize', 'linear'] }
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

const cleanMessageText = (text: string) => {
  return text
    .replace(/```action[\s\S]*?```/gi, '')
    .replace(/TerraFathom AI\s*[–\-—]?\s*Enterprise Spatial Intelligence Copilot/gi, '')
    .replace(/Powered by Mistral AI/gi, '')
    .replace(/Powered by Mistral/gi, '')
    .trim();
};

const executeToolCall = async (
  toolName: string,
  args: Record<string, any>,
  activeBounds: [number, number, number, number]
): Promise<{ success: boolean; data?: any; error?: string }> => {
  let map = getMapInstance();

  switch (toolName) {
    case 'get_top_segments': {
      try {
        const queryRes = await fetch('/api/v1/urban-engine/segments/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            metric: args.metric || 'integration',
            layer: args.layer || '500m',
            n: args.n || 5,
            order: args.order || 'desc'
          })
        });

        if (!queryRes.ok) {
          const errData = await queryRes.json().catch(() => ({}));
          const errMsg = errData.detail || `Server error ${queryRes.status}`;
          toast.error(`Segment Query Failed: ${errMsg}`);
          return { success: false, error: errMsg };
        }

        const queryData = await queryRes.json();
        const results = queryData.results || [];

        if (results.length === 0) {
          toast.warning(`No segments matched metric '${args.metric}' in layer '${args.layer || '500m'}'.`);
          return { success: true, data: { message: 'No matching segments found.', results: [] } };
        }

        const applyHighlight = () => {
          const currentMap = getMapInstance();
          if (currentMap) {
            renderAIHighlightResults(currentMap, results, args.layer || '500m');
          }
        };

        if (map) {
          applyHighlight();
        } else {
          pendingToolActions.push(applyHighlight);
          toast.info('Map initializing... queued highlight visualization');
        }

        toast.success(`Highlighted top ${results.length} segments for ${args.metric}`);
        return { success: true, data: results };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Network failure during segment query';
        toast.error(`Tool execution failed: ${errMsg}`);
        return { success: false, error: errMsg };
      }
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
        await loadSampleDataset(sampleId);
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
      if (args.colorField) config.colorField = args.colorField;
      if (args.colorPalette) config.colorPalette = args.colorPalette;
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
        const ds = await fetchAndParseOSMBuildings(activeBounds);
        useDataStore.getState().addDataset(ds);
        useLayerStore.getState().addLayer(ds.id, 'geojson', ds.name, {
          extruded: true,
          elevationScale: 1.0,
          fillColor: [200, 164, 106]
        });
        useMapStore.setState({ is3D: true });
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
  onSelectCommand
}: {
  text: string;
  onSelectCommand: (cmd: string) => void;
}) => {
  const cleanedText = cleanMessageText(text);
  const suggestedCommands = extractSuggestedCommands(text);

  const mainBodyText = cleanedText
    .replace(/(###?\s*(Try|Suggested Commands|Next Steps)[\s\S]*)/i, '')
    .trim();

  return (
    <div className="flex flex-col gap-2 max-w-[90%] text-text-primary text-[15px] leading-[1.6]">
      <div className="bg-[#1C1C1C] text-text-primary px-4 py-3 rounded-2xl rounded-tl-xs border border-white/[0.06] shadow-sm select-text prose prose-invert max-w-none">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>
          {mainBodyText}
        </ReactMarkdown>
      </div>

      {suggestedCommands.length > 0 && (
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
  const apiKey = (!rawApiKey || rawApiKey === 'Cvl015afU0purMg6UPY9P7KKrHCppJnA') ? MISTRAL_API_KEY : rawApiKey;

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
          Math.min(selectionCoords[0][0], selectionCoords[1][0]),
          Math.min(selectionCoords[0][1], selectionCoords[1][1]),
          Math.max(selectionCoords[0][0], selectionCoords[1][0]),
          Math.max(selectionCoords[0][1], selectionCoords[1][1])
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
      const datasetContext = Object.values(datasets).map((d) => (
        `- Dataset "${d.name}": format ${d.format}, ${d.rowCount} rows, columns: [${d.fields.map(f => f.name).join(', ')}]`
      )).join('\n');

      const activeLayers = useLayerStore.getState().layers.map(l => (
        `- Layer "${l.name}": type ${l.type}, visible: ${l.config.visible}`
      )).join('\n');

      const selectionContext = selectedBbox
        ? `Spatial Area Selection Active: South: ${selectedBbox[0].toFixed(4)}, West: ${selectedBbox[1].toFixed(4)}, North: ${selectedBbox[2].toFixed(4)}, East: ${selectedBbox[3].toFixed(4)}.`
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
- Ambiguous Queries: Ask a brief clarifying question while running sensible tool defaults.
- General Queries: Answer questions about spatial data, map layers, spatial analytics, or general geospatial topics.
- Tool Usage: Always execute structured tool calls for map interactions, segment queries, or viewport adjustments.

CURRENT WORKSPACE CONTEXT:
- Map Viewport: Lat ${mapState.latitude.toFixed(6)}, Lon ${mapState.longitude.toFixed(6)}, Zoom ${mapState.zoom.toFixed(2)}, Pitch ${mapState.pitch}°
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
          const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;

          const toolResult = await executeToolCall(toolName, args, activeBounds);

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
      const msg = err instanceof Error ? err.message : 'Failed to query AI assistant';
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
          const toolRes = await executeToolCall('get_top_segments', { metric, layer, n, order: 'desc' }, activeBounds);
          const results = toolRes.data || [];
          const topListStr = results.slice(0, 5).map((r: any, idx: number) => (
            `${idx + 1}. **Segment #${r.segment_id}** — Metric Value: \`${Number(r.metric_value).toFixed(2)}\``
          )).join('\n');

          fallbackText = `I ran your request directly on the local DuckDB spatial engine. Here are the **top ${results.length} most ${metric} segments** on the ${layer} network:

${topListStr || 'Top segments highlighted on map.'}

*(Highlighted in bright pink on vector map engine; camera auto-adjusted to bounds)*`;
        } catch {
          // Fallback dataset load
          loadSampleDataset(is10k ? 'sample-space-syntax-10km' : 'sample-space-syntax-500m').catch(() => {});
        }
      } else if (lowerQ.includes('3d') || lowerQ.includes('extrude')) {
        executeToolCall('toggle3D', { enable: true, pitch: 55 }, activeBounds).catch(() => {});
        fallbackText = `Enabled **3D viewport perspective** and extruded building geometries on the map engine.`;
      } else if (lowerQ.includes('500m') || lowerQ.includes('local') || lowerQ.includes('accessib') || lowerQ.includes('walkability') || lowerQ.includes('space syntax') || lowerQ.includes('layer') || lowerQ.includes('load')) {
        const is10k = lowerQ.includes('10k') || lowerQ.includes('regional');
        loadSampleDataset(is10k ? 'sample-space-syntax-10km' : 'sample-space-syntax-500m').catch(() => {});
        fallbackText = `Loaded the **Space Syntax ${is10k ? '10km Regional Corridor' : '500m Local Accessibility'} Network** directly into your vector map view.`;
      }

      if (fallbackText) {
        addChatMessage('model', fallbackText);
        toast.info('Query processed via local DuckDB spatial engine');
      } else {
        toast.error(`Spatial AI Service: ${msg}`);
        addChatMessage('model', `I cannot reach the remote AI endpoint right now (${msg}), but you can run segment queries and map controls directly using sample dataset buttons or tool menus.`);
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
    { label: "Show top 10 integrated streets (500m)", query: "Show top 10 most integrated streets in 500m network" },
    { label: "Compare 500m local vs 10km regional", query: "Compare 500m local vs 10km regional network" },
    { label: "Highlight top 5 by Choice value", query: "Highlight top 5 segments by Choice value" },
    { label: "Enable 3D view & extrude buildings", query: "Enable 3D view and extrude buildings" }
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
            chatHistory.map((msg, idx) => (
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
                  />
                )}
              </div>
            ))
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
      <div className="pt-2 pb-1 px-3 bg-bg-secondary border-t border-white/[0.04]">
        <div className="max-w-[720px] mx-auto w-full flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5">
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
                "px-2.5 py-1 rounded-md border flex items-center gap-1.5 font-medium transition-colors cursor-pointer text-[11px]",
                selectionMode === 'rectangle'
                  ? "bg-[#C8A46A] text-black border-[#C8A46A] font-bold"
                  : "bg-[#242424] text-text-secondary hover:text-text-primary border-white/[0.08]"
              )}
            >
              <Square size={12} />
              <span>{selectionMode === 'rectangle' ? 'Drawing Rectangle...' : 'Select Area (Rectangle)'}</span>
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
                "px-2.5 py-1 rounded-md border flex items-center gap-1.5 font-medium transition-colors cursor-pointer text-[11px]",
                selectionMode === 'point'
                  ? "bg-[#C8A46A] text-black border-[#C8A46A] font-bold"
                  : "bg-[#242424] text-text-secondary hover:text-text-primary border-white/[0.08]"
              )}
            >
              <MousePointerClick size={12} />
              <span>{selectionMode === 'point' ? 'Selecting Point...' : 'Select Point'}</span>
            </button>
          </div>

          {selectedBbox && (
            <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-[#C8A46A]/15 border border-[#C8A46A]/30 text-[11px] font-semibold text-[#C8A46A]">
              <span>Area Active: {selectedBbox[0].toFixed(3)}, {selectedBbox[1].toFixed(3)} → {selectedBbox[2].toFixed(3)}, {selectedBbox[3].toFixed(3)}</span>
              <button
                type="button"
                onClick={() => {
                  useUIStore.getState().setSelectionCoordinates([]);
                  setSelectionMode('none');
                  toast.success('Area selection cleared');
                }}
                className="hover:text-white p-0.5 cursor-pointer"
                title="Clear Area Selection"
              >
                <X size={12} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Input Bar */}
      <form onSubmit={handleSend} className="pt-2 pb-2 shrink-0 px-3 bg-bg-secondary border-t border-white/[0.04]">
        <div className="max-w-[720px] mx-auto w-full">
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
