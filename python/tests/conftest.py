"""Keeps every test away from the production atrib services.

A client that a test builds without an endpoint submits to log.atrib.dev, from a
background thread, and a record in the public log cannot be taken out again.
"""

import socket
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlsplit

_real_open = urllib.request.OpenerDirector.open
_real_getaddrinfo = socket.getaddrinfo


def _refuse_production(host: Any) -> None:
    name = host.decode("ascii", "replace") if isinstance(host, bytes) else str(host or "")
    name = name.lower().rstrip(".")
    if name == "atrib.dev" or name.endswith(".atrib.dev"):
        raise urllib.error.URLError(f"atrib test guard: refusing to reach production at {name}")


def _open(self: Any, fullurl: Any, *args: Any, **kwargs: Any) -> Any:
    # Checked here as well, because behind a proxy only the proxy is looked up.
    url = fullurl if isinstance(fullurl, str) else fullurl.full_url
    _refuse_production(urlsplit(url).hostname)
    return _real_open(self, fullurl, *args, **kwargs)


def _getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
    _refuse_production(host)
    return _real_getaddrinfo(host, *args, **kwargs)


# At import, not in a fixture: a submission can outlive the test that caused it.
urllib.request.OpenerDirector.open = _open  # type: ignore[method-assign]
socket.getaddrinfo = _getaddrinfo
