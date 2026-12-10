---
paths:
  - "aegp/**"
---

# AE MCP Bridge (AEGP plugin)

- **Only the main thread calls AE.** AE APIs run in the idle hook. The network thread may call only `AEGP_CauseIdleRoutinesToBeCalled`, using the suite pointer acquired on the main thread at load.
- **Nothing before the token.** A connection's first line must be a `hello` with the right token. Any other first line closes it, and no line after a refused one is handled. A new request type needs no auth check of its own, because `HandleLine` gates every type. Keep the token out of `status`, replies and logs.
- **Test before installing.** After changing bridge code, run `npm run test-bridge` (fake AEGP suites, ASan/UBSan) before `npm run install-aegp`.
