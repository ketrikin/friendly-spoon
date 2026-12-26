"""HTTP from Python. The browser only allows sites that permit it (CORS)."""

import requests

reply = requests.get("https://pypi.org/pypi/requests/json", timeout=20)
reply.raise_for_status()
info = reply.json()["info"]

print(info["name"], info["version"])
print(info["summary"])
