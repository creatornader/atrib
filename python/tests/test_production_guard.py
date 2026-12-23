"""The guard in conftest.py, which keeps test records out of the public log."""

import socket
import urllib.error
import urllib.request

import pytest


def test_tests_cannot_reach_production() -> None:
    for url in ("https://log.atrib.dev/v1/stats", "https://LOG.atrib.dev./v1/stats"):
        with pytest.raises(urllib.error.URLError, match="test guard"):
            urllib.request.urlopen(url, timeout=1)
        with pytest.raises(urllib.error.URLError, match="test guard"):
            urllib.request.urlopen(urllib.request.Request(url, method="POST"), timeout=1)
    with pytest.raises(urllib.error.URLError, match="test guard"):
        socket.create_connection(("graph.atrib.dev", 443), timeout=1)


def test_other_hosts_still_resolve() -> None:
    assert socket.getaddrinfo("127.0.0.1", 80)
