from fastapi import Request

from rune.cache import AnalysisCache


def get_cache(request: Request) -> AnalysisCache:
    """Retrieve the AnalysisCache instance from application state."""
    return request.app.state.cache
