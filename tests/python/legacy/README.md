# tests/python/legacy/

Standalone test scripts moved from the repo root. They hardcode
`sys.path` to an external checkout (`/Users/Subho/tmlpd-skill`) and run
live, multi-minute orchestration workflows, so they are not CI-portable:
each file starts with a module-level `pytest.skip` guard that excludes it
wherever that checkout is absent, and they only run on machines that
have it. The maintained pytest suite lives in `tests/python/` (one level
up).
