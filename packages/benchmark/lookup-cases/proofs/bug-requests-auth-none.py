from requests.adapters import HTTPAdapter
h = HTTPAdapter().proxy_headers('http://proxy.example:8080')
assert h == {}
