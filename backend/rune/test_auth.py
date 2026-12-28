"""Supabase JWT verification, run against real signed tokens.

The route tests replace `verify_supabase_token` with a stub, so nothing else
puts a token through PyJWT. These sign HS256 tokens (the legacy shared secret)
and ES256 tokens (the JWKS path) and check what `_decode_supabase_token`
accepts and rejects, so a PyJWT upgrade that changes either is caught here.
"""

import time
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import HTTPException

from rune import auth

# 64+ bytes: the allowlist test signs with HS512, and PyJWT warns below that length
SECRET = "test-secret-long-enough-for-hs512-keys-which-want-at-least-64-bytes"
AUDIENCE = "authenticated"


@pytest.fixture(autouse=True)
def _supabase_settings(monkeypatch):
    monkeypatch.setattr(auth.settings, "supabase_jwt_secret", SECRET)
    monkeypatch.setattr(auth.settings, "supabase_audience", AUDIENCE)


def _claims(**overrides: Any) -> dict[str, Any]:
    claims: dict[str, Any] = {"sub": "user-123", "aud": AUDIENCE, "exp": int(time.time()) + 300}
    claims.update(overrides)
    return {k: v for k, v in claims.items() if v is not None}


def _hs(claims: dict[str, Any], alg: str = "HS256") -> str:
    return jwt.encode(claims, SECRET, algorithm=alg)


def test_a_valid_hs256_token_gives_its_subject():
    assert auth._decode_supabase_token(_hs(_claims())) == "user-123"


def test_an_algorithm_outside_the_allowlist_is_refused():
    with pytest.raises(jwt.InvalidAlgorithmError):
        auth._decode_supabase_token(_hs(_claims(), alg="HS512"))


def test_an_expired_token_is_refused():
    with pytest.raises(jwt.ExpiredSignatureError):
        auth._decode_supabase_token(_hs(_claims(exp=int(time.time()) - 60)))


def test_a_token_for_another_audience_is_refused():
    with pytest.raises(jwt.InvalidAudienceError):
        auth._decode_supabase_token(_hs(_claims(aud="anon")))


def test_a_token_signed_with_another_secret_is_refused():
    forged = jwt.encode(_claims(), "another-secret-that-is-also-long-enough-to-sign", algorithm="HS256")
    with pytest.raises(jwt.InvalidSignatureError):
        auth._decode_supabase_token(forged)


def test_a_token_without_a_subject_is_refused():
    with pytest.raises(jwt.InvalidTokenError):
        auth._decode_supabase_token(_hs(_claims(sub=None)))


def test_an_es256_token_is_verified_with_the_jwks_key(monkeypatch):
    private_key = ec.generate_private_key(ec.SECP256R1())
    public_jwk = jwt.algorithms.ECAlgorithm.to_jwk(private_key.public_key(), as_dict=True)
    public_jwk.update({"kid": "test-key", "alg": "ES256"})
    signing_key = jwt.PyJWK(public_jwk)

    class StubJWKSClient:
        def get_signing_key_from_jwt(self, token: str) -> jwt.PyJWK:
            return signing_key

    monkeypatch.setattr(auth, "_jwks_client", StubJWKSClient())
    token = jwt.encode(_claims(), private_key, algorithm="ES256", headers={"kid": "test-key"})
    assert auth._decode_supabase_token(token) == "user-123"


def test_the_header_check_turns_an_expired_token_into_a_401():
    with pytest.raises(HTTPException) as exc:
        auth.verify_supabase_token(f"Bearer {_hs(_claims(exp=int(time.time()) - 60))}")
    assert exc.value.status_code == 401
    assert exc.value.detail == "Token has expired."


def test_the_best_effort_lookup_returns_none_for_a_bad_token():
    assert auth.try_get_user_id(f"Bearer {_hs(_claims(aud='anon'))}") is None
    assert auth.try_get_user_id(f"Bearer {_hs(_claims())}") == "user-123"


@pytest.mark.parametrize(
    ("configured", "sent", "allowed"),
    [
        ("s3cret", "Bearer s3cret", True),
        ("s3cret", "Bearer wrong", False),
        ("s3cret", "", False),
        ("", "Bearer ", False),
    ],
)
def test_metrics_need_the_configured_token(monkeypatch, configured, sent, allowed):
    monkeypatch.setattr(auth.settings, "metrics_token", configured)
    if allowed:
        auth.require_metrics_token(sent)
        return
    with pytest.raises(HTTPException) as refused:
        auth.require_metrics_token(sent)
    assert refused.value.status_code == 404
