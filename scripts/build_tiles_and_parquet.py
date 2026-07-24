"""
Build PMTiles (vector tiles for MapLibre) and GeoParquet (spatial database for DuckDB query layer)
derived from Space Syntax 500m and 10km datasets.
"""

import os
import sys
import subprocess
import duckdb

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA_DIR = os.path.join(ROOT_DIR, "public", "data")

INPUT_500M = os.path.join(DATA_DIR, "500.geojson")
INPUT_10KM = os.path.join(DATA_DIR, "10km.geojson")

OUT_500M_PARQUET = os.path.join(DATA_DIR, "segments_500m.parquet")
OUT_10KM_PARQUET = os.path.join(DATA_DIR, "segments_10km.parquet")

OUT_500M_PMTILES = os.path.join(DATA_DIR, "segments_500m.pmtiles")
OUT_10KM_PMTILES = os.path.join(DATA_DIR, "segments_10km.pmtiles")


def build_geoparquet():
    print("--- Building GeoParquet via DuckDB Spatial ---")
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")

    if os.path.exists(INPUT_500M):
        print(f"Converting {INPUT_500M} -> {OUT_500M_PARQUET}...")
        con.execute(f"COPY (SELECT * FROM ST_Read('{INPUT_500M.replace('\\', '/')}')) TO '{OUT_500M_PARQUET.replace('\\', '/')}' (FORMAT PARQUET)")
        print(f"Created {OUT_500M_PARQUET} ({os.path.getsize(OUT_500M_PARQUET) / 1024 / 1024:.2f} MB)")

    if os.path.exists(INPUT_10KM):
        print(f"Converting {INPUT_10KM} -> {OUT_10KM_PARQUET}...")
        con.execute(f"COPY (SELECT * FROM ST_Read('{INPUT_10KM.replace('\\', '/')}')) TO '{OUT_10KM_PARQUET.replace('\\', '/')}' (FORMAT PARQUET)")
        print(f"Created {OUT_10KM_PARQUET} ({os.path.getsize(OUT_10KM_PARQUET) / 1024 / 1024:.2f} MB)")


def build_pmtiles():
    print("--- Building PMTiles Vector Tiles ---")
    # Check if tippecanoe is installed
    has_tippecanoe = subprocess.call(["where", "tippecanoe"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0

    if has_tippecanoe:
        print("Using tippecanoe...")
        cmd_500 = [
            "tippecanoe", "-o", OUT_500M_PMTILES,
            "-Z6", "-z16", "-l", "segments",
            "-y", "segment_id", "-y", "integration", "-y", "choice", "-y", "BtA500",
            "--drop-densest-as-needed", "--extend-zooms-if-still-dropping",
            "--force", INPUT_500M
        ]
        subprocess.check_call(cmd_500)

        cmd_10k = [
            "tippecanoe", "-o", OUT_10KM_PMTILES,
            "-Z4", "-z13", "-l", "segments",
            "-y", "segment_id", "-y", "integration", "-y", "choice", "-y", "BtA10000",
            "--drop-densest-as-needed", "--force", INPUT_10KM
        ]
        subprocess.check_call(cmd_10k)
    else:
        print("tippecanoe not found in PATH. Using Node.js PMTiles generator...")
        builder_script = os.path.join(ROOT_DIR, "scripts", "build_pmtiles_node.js")
        subprocess.check_call(["node", builder_script])


if __name__ == "__main__":
    build_geoparquet()
    build_pmtiles()
    print("Preprocessing completed successfully!")
