<img src="docs/banner.svg" alt="TerraFathom: understand space, reveal patterns" width="100%">

<p align="center">
  <a href="https://miralamendra.github.io/TerraFathom/"><b>Launch TerraFathom →</b></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB" alt="React 19">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/deck.gl-9-c9a45c?style=flat-square" alt="deck.gl 9">
  <img src="https://img.shields.io/badge/MapLibre_GL-5-396CB2?style=flat-square&logo=maplibre&logoColor=white" alt="MapLibre GL">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-c9a45c?style=flat-square" alt="MIT license"></a>
</p>

Desktop GIS is powerful but slow to start, and most web map viewers only *show* data. TerraFathom sits in between. You open a link, drop in a file, and start styling, filtering and analysing in 2D or 3D straight away, with the rendering done on the GPU.

<p align="center">
  <img src="docs/screenshot.png" alt="TerraFathom landing page with a 3D model of Colombo's buildings" width="100%">
</p>

## What you can do

| Capability | Details |
|---|---|
| **Load data** | CSV, GeoJSON and OpenStreetMap extracts, reprojected on the fly with proj4. |
| **Visualise** | Scatterplot, heatmap, arc, hexagon and GeoJSON layers through deck.gl, on a MapLibre base map. |
| **Go 3D** | OpenStreetMap buildings extruded in 3D, with an urban analysis engine (Three.js). |
| **Space syntax** | Street segments coloured by network metric, with adjustable scale and threshold. |
| **Style by data** | Colour scales from d3-scale-chromatic, opacity, blending modes and per-layer visual channels. |
| **Filter live** | Filters update the layers as you change them. |
| **Stay on the keyboard** | Command palette with Ctrl/Cmd + K. |

Sample datasets are built in, so you can try it with no files of your own: 54,936 California earthquakes, a New York City dataset, Pittsburgh movement data and a Western Province space syntax network.

## Architecture

```mermaid
flowchart LR
    F[Files · samples · OSM] --> P[Parsers<br/>CSV · GeoJSON · OSM]
    P --> S[(Zustand stores<br/>data · layers · filters · map)]
    S --> L[Layer registry<br/>scatter · heatmap · arc · hexagon · geojson]
    L --> D[deck.gl]
    D --> M[MapLibre GL base map]
    S --> U[React UI<br/>panels · inspector · command palette]
```

```
src/
├── core/         data parsers, layer definitions, colour scales, map setup, spatial tools
├── stores/       Zustand state: data, layers, filters, map, UI, urban engine
├── components/   map, layers, datasets, filters, urban engine, command palette, UI kit
└── services/
```

## Built with

<p>
  <img src="https://skillicons.dev/icons?i=react,ts,vite,tailwind,threejs,py" alt="React, TypeScript, Vite, Tailwind, Three.js, Python">
</p>

deck.gl · MapLibre GL · PMTiles · Turf.js · proj4 · Zustand · PapaParse · d3-scale · Framer Motion

## Run it locally

```bash
npm install
npm run dev
```

`npm run build` makes the production build. It deploys to GitHub Pages.

---

<sub>Built by <a href="https://github.com/miralamendra">Miral Amendra</a>, Urban Informatics & Planning, University of Moratuwa · MIT licensed · Map data © OpenStreetMap contributors</sub>
