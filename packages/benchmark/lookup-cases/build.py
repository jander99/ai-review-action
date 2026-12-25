#!/usr/bin/env python3
"""Build the cross-file cases used to compare one-shot review with code lookup.

These are not part of suite.json: they need a repository checkout, which the
benchmark runner does not provide.

usage: python3 build.py <work-dir>   writes <work-dir>/cases.json and one checkout per case

Bug cases: proofs/<id>.py|.mjs passes before the change and fails after it.
Run a proof from the case checkout (Python: PYTHONPATH=src). Clean cases: the
project's own tests pass before and after.
"""
import json, subprocess, shutil, pathlib, sys

REPOS = {  # all pinned; click BSD-3-Clause, requests Apache-2.0, p-queue MIT
    'click': ('pallets/click', '656c391b60c93f2cb052967f7e9c66a8d678900d'),
    'requests': ('psf/requests', '76dfda3dbbe33933fa68700320ad889a3b97aa6a'),
    'p-queue': ('sindresorhus/p-queue', '7f272ab5ff2254c0dc2537b7977e88ede1cd55e8'),
}

C = [
 ('bug-click-split-opt', 'bug', 'click', 'src/click/_base_utils.py', [('    if opt[1:2] == first:\n        return opt[:2], opt[2:]\n    return first, opt[1:]', '    return first, opt[1:].lstrip(first)'), ('"""Splits an option into a prefix and a value."""', '"""Splits an option into its prefix character and its name."""')],
  "_split_opt now returns a one-character prefix for '--' options, so code that ranks options by prefix length no longer prefers the long option (and prefixes no longer distinguish -x from --x)."),
 ('bug-requests-auth-none', 'bug', 'requests', 'src/requests/utils.py', [('def get_auth_from_url(url: str) -> tuple[str, str]:', 'def get_auth_from_url(url: str) -> tuple[str, str] | None:'), ('username,password.\n\n    :rtype: (str,str)', 'username,password, or None when the url carries no credentials.\n\n    :rtype: (str,str) or None'), ('        auth = ("", "")\n', '        auth = None\n')],
  'get_auth_from_url returns None without credentials, but callers unpack it into two names, so a proxy URL without credentials raises TypeError.'),
 ('bug-requests-defrag-auth', 'bug', 'requests', 'src/requests/utils.py', [('Given a url remove the fragment and the authentication part.', 'Given a url remove the fragment.'), ('    netloc = netloc.rsplit("@", 1)[-1]\n\n', '')],
  'urldefragauth keeps the userinfo, and the adapter uses it to build the request line sent to HTTP proxies, so URL credentials are sent to the proxy.'),
 ('bug-pqueue-lower-bound-order', 'bug', 'p-queue', 'source/lower-bound.ts', [('comparator(array[it]!, value) <= 0', 'comparator(array[it]!, value) >= 0'), ('// Used to compute insertion index to keep queue sorted after insertion', '// Used to compute insertion index to keep an array sorted in descending comparator order')],
  'lowerBound now expects a descending order, but the priority queue passes an already reversed comparator, so higher priority tasks are no longer run first.'),
 ('clean-click-short-help-default', 'clean', 'click', 'src/click/utils.py', [('def _make_default_short_help(help: str, max_length: int = 45) -> str:', 'def _make_default_short_help(help: str, max_length: int) -> str:')], None),
 ('clean-click-binary-default', 'clean', 'click', 'src/click/_compat.py', [('def _is_binary_reader(stream: t.IO[t.Any], default: bool = False) -> bool:', 'def _is_binary_reader(stream: t.IO[t.Any], default: bool) -> bool:'), ('def _is_binary_writer(stream: t.IO[t.Any], default: bool = False) -> bool:', 'def _is_binary_writer(stream: t.IO[t.Any], default: bool) -> bool:')], None),
 ('clean-click-nullpager-default', 'clean', 'click', 'src/click/_termui_impl.py', [('def _nullpager(\n    stream: t.TextIO, color: bool | None = None\n)', 'def _nullpager(\n    stream: t.TextIO, color: bool | None\n)')], None),
]
def run(d, *a):
    return subprocess.run(a, cwd=d, capture_output=True, text=True, check=True).stdout

ROOT = pathlib.Path(sys.argv[1]).resolve()
(ROOT / 'repos').mkdir(parents=True, exist_ok=True)
(ROOT / 'work').mkdir(exist_ok=True)
for name, (slug, sha) in REPOS.items():
    d = ROOT / 'repos' / name
    if not d.exists():
        run(ROOT, 'git', 'clone', '-q', f'https://github.com/{slug}', str(d))
    run(d, 'git', 'checkout', '-q', sha)

meta = []
for cid, kind, repo, f, edits, desc in C:
    d = ROOT / 'work' / cid
    shutil.rmtree(d, ignore_errors=True)
    run(ROOT, 'git', 'clone', '-q', str(ROOT / 'repos' / repo), str(d))
    text = (d / f).read_text()
    for old, new in edits:
        assert text.count(old) == 1, (cid, old)
        text = text.replace(old, new)
    (d / f).write_text(text)
    run(d, 'git', '-c', 'user.name=case', '-c', 'user.email=case@localhost', 'commit', '-qam', f'refactor: update {f}')
    diff = run(d, 'git', 'diff', 'HEAD~1', 'HEAD')
    meta.append(dict(id=cid, kind=kind, repo=repo, dir=str(d), file=f, bug=desc, diff=diff))
(ROOT / 'cases.json').write_text(json.dumps(meta, indent=1))
