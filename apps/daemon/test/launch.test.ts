import assert from "node:assert/strict";
import test from "node:test";
import { argumentValue, resolveDaemonWorkspace } from "../src/launch.js";

test("daemon workspace resolution matches repository-level pnpm launches", () => {
  assert.equal(argumentValue(["--port", "0"], "--port"), "0");
  assert.equal(argumentValue([], "--port"), undefined);

  assert.equal(
    resolveDaemonWorkspace(["--workspace", "/explicit"], {
      SADDLEPOINT_WORKSPACE: "/configured",
      INIT_CWD: "/repository",
    }, "/package"),
    "/explicit",
  );
  assert.equal(
    resolveDaemonWorkspace([], {
      SADDLEPOINT_WORKSPACE: "/configured",
      INIT_CWD: "/repository",
    }, "/package"),
    "/configured",
  );
  assert.equal(
    resolveDaemonWorkspace([], { INIT_CWD: "/repository" }, "/package"),
    "/repository",
  );
  assert.equal(resolveDaemonWorkspace([], {}, "/package"), "/package");
});
