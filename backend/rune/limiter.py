"""
rune.limiter — rate limiting as a FastAPI dependency, counted in Redis.

H-15: slowapi's `@limiter.limit(...)` decorator wraps the route function
before Starlette's dependency-injection/ASGI machinery sees it, which is not
officially supported for `async def` handlers — under concurrent async
requests it can silently under-enforce limits (see slowapi issue tracker).
A dependency backed by an atomic Redis Lua script is correct regardless of
how many requests are in flight concurrently. It used to be fastapi-limiter,
which fails every request since FastAPI 0.141 changed what `app.routes` holds.

Redis is optional in this deployment (mirrors the L2-cache fallback in
cache.py): when it can't be reached, at startup or later, requests are
counted in this process instead.
"""

import logging
import math
import time
from typing import Any

from cachetools import TTLCache
from fastapi import HTTPException, Request
from redis.exceptions import RedisError

from rune.auth import try_get_user_id
from rune.settings import settings

logger = logging.getLogger(__name__)

_WINDOW_S = 60

# Counts one request in its window. Returns 0 when it is within the limit, else how many ms the window has left.
_COUNT_SCRIPT = """
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
if count > tonumber(ARGV[1]) then return redis.call('PTTL', KEYS[1]) end
return 0
"""

_redis: Any = None  # the async client, once Redis has answered at startup

# ponytail: per-process token bucket, not shared across workers/replicas —
# degraded fallback only while Redis is down. Bounded (like the L1 cache in
# cache.py) so a flood of distinct IPs/users can't grow this unbounded.
_local_buckets: TTLCache = TTLCache(maxsize=8192, ttl=_WINDOW_S)


def _client_key(request: Request) -> str:
    """
    M-06: bucketing purely by IP would collapse a corporate NAT's many
    distinct users into one bucket, so one tenant's traffic could burn
    another's limit. Bucket by authenticated user_id when the request
    carries a verified token, and fall back to IP only for routes that
    don't require (or don't have) one.

    The path counts without its repo id: with it, every repo a user opens
    would bring a fresh allowance of AI calls.
    """
    repo_id = request.path_params.get("repo_id")
    path = "/".join(part for part in request.scope["path"].split("/") if part != repo_id)
    user_id = try_get_user_id(request.headers.get("Authorization"))
    client = f"user:{user_id}" if user_id else f"ip:{_client_ip(request)}"
    return f"{client}:{request.method}:{path}"


def _client_ip(request: Request) -> str:
    """M-09: trust only the hop appended by our own reverse proxy chain.

    X-Forwarded-For is `client, proxy1, proxy2, ...` — each proxy appends the
    peer it saw. Everything left of the last `trusted_proxy_hops` entries came
    from the client and is spoofable; take the IP `trusted_proxy_hops` from
    the end instead of the client-controlled first entry.
    """
    forwarded = request.headers.get("X-Forwarded-For")
    if forwarded:
        chain = [ip.strip() for ip in forwarded.split(",") if ip.strip()]
        hops = settings.trusted_proxy_hops
        if chain and 0 < hops <= len(chain):
            return chain[-hops]
        if chain:
            return chain[0]
    return request.client.host if request.client else "unknown"


async def init_limiter() -> None:
    """Connect to Redis. Call once on app startup."""
    global _redis
    try:
        import redis.asyncio as aioredis

        # Short timeouts: every limited request waits for this before it is counted here instead.
        client = aioredis.from_url(settings.redis_url, socket_connect_timeout=2, socket_timeout=2)
        await client.ping()
        _redis = client
        logger.info("Rate limiter connected to Redis")
    except Exception as e:
        logger.warning(f"Redis unavailable — counting requests in this process: {e}")


async def close_limiter() -> None:
    """Release the Redis connection. Call once on app shutdown."""
    global _redis
    if _redis is not None:
        await _redis.aclose()
        _redis = None


def _count_locally(key: str, times: int) -> int:
    """What the Redis script does, for this process only."""
    now = time.monotonic()
    window = [t for t in _local_buckets.get(key, []) if now - t < _WINDOW_S]
    if len(window) >= times:
        return math.ceil((_WINDOW_S - (now - window[0])) * 1000)
    window.append(now)
    _local_buckets[key] = window
    return 0


def per_minute(times: int):
    """Dependency factory: `Depends(per_minute(5))` limits a route to N req/min per client."""

    async def limit(request: Request) -> None:
        key = _client_key(request)
        try:
            if _redis is None:
                wait_ms = _count_locally(key, times)
            else:
                wait_ms = await _redis.eval(_COUNT_SCRIPT, 1, f"codekavi-ratelimit:{key}", times, _WINDOW_S * 1000)
        except RedisError as e:
            logger.warning(f"Rate limiter: Redis didn't answer, counting in this process: {e}")
            wait_ms = _count_locally(key, times)
        if wait_ms > 0:
            raise HTTPException(
                status_code=429,
                detail="Too many requests. Wait a minute, then try again.",
                headers={"Retry-After": str(math.ceil(wait_ms / 1000))},
            )

    return limit
