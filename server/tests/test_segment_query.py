"""
Tests for DuckDB segment query service and API endpoint.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from main import app
from services.segment_query import get_segment_query_service


def test_segment_query_service_direct():
    service = get_segment_query_service()
    results = service.get_top_segments(metric="integration", layer="500m", n=3, order="desc")
    assert isinstance(results, list)
    assert len(results) <= 3
    if len(results) > 0:
        item = results[0]
        assert "segment_id" in item
        assert "metric" in item
        assert "metric_value" in item


def test_segment_query_endpoint():
    client = TestClient(app)
    response = client.post(
        "/api/v1/urban-engine/segments/query",
        json={
            "metric": "choice",
            "layer": "500m",
            "n": 5,
            "order": "desc"
        }
    )
    assert response.status_code == 200
    data = response.json()
    assert data["success"] is True
    assert data["metric"] == "choice"
    assert "results" in data
