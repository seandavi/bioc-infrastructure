"""Requests to registry-next from the load check's two jobs. Standard library only."""
import http.client
import json
import time
import urllib.error
import urllib.request

RETRY_SECONDS = 300  # after this no new try starts; a Worker's or a database's bad moment is shorter


def request(url, headers, body=None, timeout=120):
    """The JSON answer to a GET, or to a POST of `body` (bytes). A connection error or a 5xx is tried again,
    with the same body, after waits that double from 2 s to 1 min. Anything else is raised at once."""
    start, wait = time.monotonic(), 2
    while True:
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data=body, headers=headers), timeout=timeout) as r:
                return json.load(r)
        except (OSError, http.client.HTTPException) as e:
            if isinstance(e, urllib.error.HTTPError) and e.code < 500 or time.monotonic() - start + wait > RETRY_SECONDS:
                raise
            print(f"{type(e).__name__} {getattr(e, 'code', '')}: trying again in {wait} s", flush=True)
        time.sleep(wait)
        wait = min(2 * wait, 60)
