"""Copy JSON evidence while excluding opaque thought and credential surfaces.

This is field/block filtering, not a detector for secrets in authored free text.
Never mutate the provider payload; keep reasoning_effort configuration values.
"""
from __future__ import annotations
import re
from typing import Any

_DROP = object()
_PRIVATE_KEYS = {
    'thinking', 'redactedthinking', 'reasoning', 'reasoningcontent',
    'reasoningdetails', 'analysis', 'signature', 'sig', 'thoughtsignature',
    'thinkingsignature', 'encryptedcontent', 'encryptedreasoning',
    'authorization', 'proxyauthorization', 'headers', 'apikey', 'accesstoken',
    'refreshtoken', 'credential', 'credentials', 'password', 'secret',
}

def _name(value: str) -> str:
    return re.sub(r'[^a-z0-9]', '', value.lower())

def public_evidence(value: Any) -> Any:
    """Return a sanitized JSON copy; wholly private root events become None."""
    def visit(item):
        if isinstance(item, dict):
            kind = _name(str(item.get('type', '')))
            if kind.startswith('response'):
                kind = kind[len('response'):]
            # Pi emits thinking_start/delta/end; provider APIs also use content
            # blocks named analysis, reasoning_summary*, or signature. Drop the
            # entire block so generic delta/text fields cannot retain its body.
            if _name(str(item.get('channel', ''))) in {'analysis', 'reasoning'} or any(kind.startswith(prefix) for prefix in
                   ('thinking', 'redactedthinking', 'reasoning', 'analysis',
                    'signature', 'thoughtsignature', 'encryptedreasoning')):
                return _DROP
            out = {}
            for key, child in item.items():
                if _name(key) in _PRIVATE_KEYS:
                    continue
                cleaned = visit(child)
                if cleaned is not _DROP:
                    out[key] = cleaned
            return out
        if isinstance(item, list):
            return [cleaned for child in item if (cleaned := visit(child)) is not _DROP]
        return item
    cleaned = visit(value)
    return None if cleaned is _DROP else cleaned
