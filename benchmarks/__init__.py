"""In-repo benchmark tooling packages.

This package is intentionally a *regular* package (with an ``__init__.py``) so
that it takes precedence over any unrelated ``benchmarks`` distribution that
happens to be installed in site-packages. As a namespace portion it would be
shadowed by a regular package of the same name found elsewhere on ``sys.path``,
which breaks ``import benchmarks.routerarena`` in the RouterArena tests.
"""
