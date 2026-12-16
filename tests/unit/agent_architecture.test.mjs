import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const COMP_DIR = path.join(REPO_ROOT, "overlay/browser/components/brandbrowser");
const AGENT_DIR = path.join(COMP_DIR, "agent");
const CHILD_DIR = path.join(COMP_DIR, "actors/child");

const AGENT_LAYERS = Object.freeze({
  "BrandAgentCommon.sys.mjs": 0,
  "BrandAgentStorageIO.sys.mjs": 1,
  "BrandAgentRegistry.sys.mjs": 2,
  "BrandAgentPolicyEnforcer.sys.mjs": 3,
  "BrandAgentTabController.sys.mjs": 4,
  "BrandAgentNetworkObserver.sys.mjs": 4,
  "BrandAgentDialogsAndAuth.sys.mjs": 4,
  "BrandAgentCookiePersistence.sys.mjs": 4,
  "BrandAgentLeaseController.sys.mjs": 4,
  "BrandAgentHandoffService.sys.mjs": 5,
  "BrandAgentNavigationAndWait.sys.mjs": 5,
  "BrandAgentArtifactsAndMedia.sys.mjs": 5,
  "BrandAgentActivityService.sys.mjs": 5,
  "BrandCredentialService.sys.mjs": 5,
  "BrandAgentSessionService.sys.mjs": 6,
});

const CHILD_LAYERS = Object.freeze({
  "AgentContentPolicy.sys.mjs": 0,
  "AgentDomSemantics.sys.mjs": 0,
  "AgentConsoleObserver.sys.mjs": 1,
  "AgentRefStore.sys.mjs": 1,
  "AgentDomSnapshotAndExtract.sys.mjs": 2,
  "AgentInputSynthesizer.sys.mjs": 2,
  "AgentEvalAndSecrets.sys.mjs": 2,
});

function walkFiles(dir, predicate) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function extractImports(src) {
  const specs = [];
  for (const m of src.matchAll(/\bfrom\s+["']([^"']+)["']/gu)) {
    specs.push(m[1]);
  }
  for (const m of src.matchAll(/defineESModuleGetters\([^,]+,\s*\{([\s\S]*?)\}\s*\)/gu)) {
    for (const u of m[1].matchAll(/["'](resource:\/\/[^"']+)["']/gu)) {
      specs.push(u[1]);
    }
  }
  return specs;
}

test("agent/ and actors/child/ modules obey strict acyclic layer DAGs", () => {
  const agentFiles = fs.readdirSync(AGENT_DIR).filter(f => f.endsWith(".sys.mjs")).sort();
  assert.deepEqual(
    agentFiles,
    Object.keys(AGENT_LAYERS).sort(),
    "Every agent/*.sys.mjs module must have an assigned DAG layer",
  );
  for (const file of agentFiles) {
    const src = fs.readFileSync(path.join(AGENT_DIR, file), "utf8");
    const myRank = AGENT_LAYERS[file];
    for (const spec of extractImports(src)) {
      assert.ok(
        !spec.includes("BrandAgentManager.sys.mjs"),
        `${file} must not import L5 BrandAgentManager.sys.mjs`,
      );
      const match = /agent\/(BrandAgent[A-Za-z0-9]+\.sys\.mjs)$/u.exec(spec);
      if (match) {
        const dep = match[1];
        const depRank = AGENT_LAYERS[dep];
        assert.notEqual(depRank, undefined, `${file} imports unknown agent module ${dep}`);
        assert.ok(
          depRank < myRank,
          `DAG violation: ${file} (L${myRank}) cannot import ${dep} (L${depRank})`,
        );
      }
    }
  }

  const childFiles = fs.readdirSync(CHILD_DIR).filter(f => f.endsWith(".sys.mjs")).sort();
  assert.deepEqual(
    childFiles,
    Object.keys(CHILD_LAYERS).sort(),
    "Every actors/child/*.sys.mjs module must have an assigned DAG layer",
  );
  for (const file of childFiles) {
    const src = fs.readFileSync(path.join(CHILD_DIR, file), "utf8");
    const myRank = CHILD_LAYERS[file];
    for (const spec of extractImports(src)) {
      assert.ok(
        !spec.includes("BrandAgentChild.sys.mjs"),
        `${file} must not import BrandAgentChild.sys.mjs`,
      );
      const match = /(?:actors\/child\/|\.\/*)(Agent[A-Za-z0-9]+\.sys\.mjs)$/u.exec(spec);
      if (match) {
        const dep = match[1];
        const depRank = CHILD_LAYERS[dep];
        assert.notEqual(depRank, undefined, `${file} imports unknown child module ${dep}`);
        assert.ok(
          depRank < myRank,
          `Child DAG violation: ${file} (C${myRank}) cannot import ${dep} (C${depRank})`,
        );
      }
    }
  }
});

test("facade shells stay concise and every split module is registered in moz.build", () => {
  const managerLines = fs.readFileSync(path.join(COMP_DIR, "BrandAgentManager.sys.mjs"), "utf8").split("\n").length;
  const childLines = fs.readFileSync(path.join(COMP_DIR, "actors/BrandAgentChild.sys.mjs"), "utf8").split("\n").length;
  assert.ok(managerLines <= 600, `BrandAgentManager.sys.mjs grew to ${managerLines} LOC (limit 600)`);
  assert.ok(childLines <= 300, `BrandAgentChild.sys.mjs grew to ${childLines} LOC (limit 300)`);

  const mozBuild = fs.readFileSync(path.join(COMP_DIR, "moz.build"), "utf8");
  for (const file of Object.keys(AGENT_LAYERS)) {
    assert.ok(mozBuild.includes(`"agent/${file}"`), `moz.build missing agent/${file}`);
  }
  for (const file of Object.keys(CHILD_LAYERS)) {
    assert.ok(mozBuild.includes(`"actors/child/${file}"`), `moz.build missing actors/child/${file}`);
  }
});

test("canonical error codes and Firefox 153 / security invariants hold across all Gecko modules", () => {
  const errorsSchema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/v1/errors.json"), "utf8"));
  const validCodes = new Set((errorsSchema.errors ?? []).map(entry => entry.code));

  const jsFiles = walkFiles(COMP_DIR, (full, name) =>
    (name.endsWith(".sys.mjs") || name.endsWith(".mjs")) &&
    !full.includes(`${path.sep}tests${path.sep}`) &&
    !name.endsWith(".test.mjs"),
  );

  for (const file of jsFiles) {
    const rel = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, "utf8");

    // 1. Every agentError("...") / adminError("...") literal must exist in schemas/v1/errors.json.
    for (const m of src.matchAll(/\b(?:agentError|adminError)\(\s*["']([a-z0-9_]+)["']/gu)) {
      assert.ok(validCodes.has(m[1]), `${rel}: undeclared error code "${m[1]}" (not in schemas/v1/errors.json)`);
    }

    // 2. Firefox 153 removed Node.ownerGlobal.
    assert.ok(!/\.ownerGlobal\b/u.test(src), `${rel}: forbidden .ownerGlobal reference (removed in Firefox 153)`);

    // 3. IOUtils.write options.mode must never be a numeric permission mask.
    assert.ok(
      !/IOUtils\.write\([\s\S]{0,220}?\bmode\s*:\s*0o?[0-7]+/u.test(src),
      `${rel}: numeric mode passed to IOUtils.write (mode must be WriteMode string)`,
    );

    // 4. .sys.mjs files using setTimeout/clearTimeout must import Timer.sys.mjs.
    if (file.endsWith(".sys.mjs") && /\b(?:setTimeout|clearTimeout)\s*\(/u.test(src)) {
      assert.ok(
        src.includes("resource://gre/modules/Timer.sys.mjs"),
        `${rel}: calls setTimeout/clearTimeout without importing Timer.sys.mjs`,
      );
    }
  }

  // 5. BrandAgentServer.sys.mjs must never import or invoke Subprocess (#56).
  const serverSrc = fs.readFileSync(path.join(COMP_DIR, "BrandAgentServer.sys.mjs"), "utf8");
  assert.ok(
    !/Subprocess\.sys\.mjs|\bSubprocess\s*\./u.test(serverSrc),
    "BrandAgentServer.sys.mjs must not import or call Subprocess",
  );

  // 6. Zero em-dashes in docs/agent/ and CHANGELOG.md.
  const docFiles = [
    path.join(REPO_ROOT, "CHANGELOG.md"),
    ...walkFiles(path.join(REPO_ROOT, "docs/agent"), (_full, name) => name.endsWith(".md")),
  ];
  for (const doc of docFiles) {
    const text = fs.readFileSync(doc, "utf8");
    assert.ok(!text.includes("\u2014"), `${path.relative(REPO_ROOT, doc)} contains a forbidden em-dash`);
  }
});
