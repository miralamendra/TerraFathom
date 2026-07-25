"""
DuckDB-backed query service for Space Syntax segment analytics.
Operates on segments_500m.parquet and segments_10km.parquet datasets.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

import duckdb

logger = logging.getLogger("urban_engine.segment_query")

# Whitelist allowed metrics to prevent SQL injection
METRIC_MAPPING: Dict[str, str] = {
    "integration": "integration",
    "integration_500m": "integration",
    "integration500": "integration",
    "integration500m": "integration",
    "integration_10k": "integration",
    "integration10k": "integration",
    "integration10000": "integration",
    "integration10000m": "integration",
    "choice": "choice",
    "choice_500m": "choice",
    "choice500": "choice",
    "choice500m": "choice",
    "choice_10k": "choice",
    "choice10k": "choice",
    "choice10000": "choice",
    "choice10000m": "choice",
    "bta500": "BtA500",
    "bt_a500": "BtA500",
    "bta_500": "BtA500",
    "bta500m": "BtA500",
    "bta10000": "BtA10000",
    "bt_a10000": "BtA10000",
    "bta_10000": "BtA10000",
    "bta10k": "BtA10000",
    "btachoice": "BtA10000",
    "nqpda500": "NQPDA500",
    "nqpda_500": "NQPDA500",
    "nqpda500m": "NQPDA500",
    "nqpda10000": "NQPDA10000",
    "nqpda_10000": "NQPDA10000",
    "nqpda10k": "NQPDA10000",
    "mad500": "MAD500",
    "mad_500": "MAD500",
    "mad10000": "MAD10000",
    "mad_10000": "MAD10000",
    "mad10k": "MAD10000",
}

ALLOWED_LAYERS: Dict[str, str] = {
    "500m": "segments_500m",
    "500": "segments_500m",
    "local": "segments_500m",
    "10km": "segments_10km",
    "10k": "segments_10km",
    "10000": "segments_10km",
    "10000m": "segments_10km",
    "regional": "segments_10km",
}


class SegmentQueryService:
    _instance: Optional[SegmentQueryService] = None

    def __init__(self, data_dir: Optional[str] = None):
        if data_dir is None:
            # Default to public/data relative to project root
            data_dir = str(Path(__file__).resolve().parent.parent.parent / "public" / "data")

        self.data_dir = Path(data_dir)
        self.con = duckdb.connect(":memory:")
        self._initialized = False

    def _ensure_initialized(self) -> None:
        if self._initialized:
            return

        try:
            self.con.execute("INSTALL spatial; LOAD spatial;")
        except Exception as e:
            logger.warning(f"Spatial extension loading info: {e}")

        p_500m = self.data_dir / "segments_500m.parquet"
        p_10km = self.data_dir / "segments_10km.parquet"

        if p_500m.exists():
            clean_path = str(p_500m).replace("\\", "/")
            self.con.execute(f"CREATE VIEW IF NOT EXISTS segments_500m AS SELECT * FROM read_parquet('{clean_path}')")
            logger.info(f"Loaded view segments_500m from {p_500m}")
        else:
            logger.warning(f"File not found: {p_500m}")

        if p_10km.exists():
            clean_path = str(p_10km).replace("\\", "/")
            self.con.execute(f"CREATE VIEW IF NOT EXISTS segments_10km AS SELECT * FROM read_parquet('{clean_path}')")
            logger.info(f"Loaded view segments_10km from {p_10km}")
        else:
            logger.warning(f"File not found: {p_10km}")

        self._initialized = True

    def get_top_segments(
        self,
        metric: str,
        layer: str = "500m",
        n: int = 5,
        order: str = "desc",
        bbox: Optional[Dict[str, float]] = None,
    ) -> List[Dict[str, Any]]:
        self._ensure_initialized()

        metric_lower = metric.lower().replace(" ", "").replace("-", "_")
        if metric_lower not in METRIC_MAPPING:
            # Fallback to column name if direct match exists
            column_name = metric
        else:
            column_name = METRIC_MAPPING[metric_lower]

        layer_key = layer.lower().replace(" ", "")
        if layer_key not in ALLOWED_LAYERS:
            raise ValueError(f"Invalid layer '{layer}'. Must be one of {list(ALLOWED_LAYERS.keys())}")

        table_name = ALLOWED_LAYERS[layer_key]
        order_sql = "DESC" if order.lower() == "desc" else "ASC"
        limit_n = max(1, min(100, int(n)))

        # Verify table exists in DuckDB
        tables = [t[0] for t in self.con.execute("SHOW TABLES").fetchall()]
        if table_name not in tables:
            raise ValueError(f"Data layer '{table_name}' is not currently available.")

        # Check available columns
        cols = [c[0] for c in self.con.execute(f"DESCRIBE {table_name}").fetchall()]
        if column_name not in cols:
            # Search case-insensitive
            normalized_metric = metric_lower.replace("_", "")
            col_match = next(
                (c for c in cols if c.lower().replace("_", "") == normalized_metric),
                None,
            )
            if col_match:
                column_name = col_match
            else:
                raise ValueError(f"Metric '{metric}' not found in layer. Available columns: {cols}")

        bbox_where = ""
        if bbox:
            west = float(bbox["west"])
            south = float(bbox["south"])
            east = float(bbox["east"])
            north = float(bbox["north"])
            if east <= west or north <= south:
                raise ValueError("Invalid bbox. Expected west < east and south < north.")
            envelope_wkt = (
                f"POLYGON(({west} {south}, {east} {south}, {east} {north}, "
                f"{west} {north}, {west} {south}))"
            )
            bbox_where = f"""
                AND ST_Intersects(geom, ST_GeomFromText('{envelope_wkt}'))
            """

        query = f"""
            SELECT segment_id, {column_name} AS metric_value, ST_AsGeoJSON(geom) AS geometry
            FROM {table_name}
            WHERE {column_name} IS NOT NULL
            {bbox_where}
            ORDER BY {column_name} {order_sql}
            LIMIT {limit_n}
        """

        try:
            rows = self.con.execute(query).fetchall()
        except Exception:
            # Fallback query if geom column name differs
            query = f"""
                SELECT segment_id, {column_name} AS metric_value
                FROM {table_name}
                WHERE {column_name} IS NOT NULL
                {bbox_where}
                ORDER BY {column_name} {order_sql}
                LIMIT {limit_n}
            """
            rows = self.con.execute(query).fetchall()

        results = []
        for r in rows:
            res = {
                "segment_id": r[0],
                "metric": column_name,
                "metric_value": float(r[1]) if r[1] is not None else 0.0,
            }
            if len(r) > 2 and r[2]:
                res["geometry"] = r[2]
            results.append(res)

        return results


def get_segment_query_service() -> SegmentQueryService:
    if SegmentQueryService._instance is None:
        SegmentQueryService._instance = SegmentQueryService()
    return SegmentQueryService._instance
