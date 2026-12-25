import requests
from requests.adapters import HTTPAdapter
p = requests.Request('GET', 'http://user:secret@example.com/x').prepare()
u = HTTPAdapter().request_url(p, {'http': 'http://proxy.example:8080'})
assert 'secret' not in u, u
