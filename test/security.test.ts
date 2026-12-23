import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { createCrewApp } from "../src/agents.ts";
import { auditSources, chunkFile, groundFinding, selectForAudit } from "../src/auditor.ts";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { triageItems } from "../src/crews.ts";
import { exec, execOk, quote } from "../src/exec.ts";
import { RunLog } from "../src/log.ts";
import { advisoryItems } from "../src/scan/advisories.ts";
import { readTrackedFiles } from "../src/scan/files.ts";
import { findSecrets, redactSecrets } from "../src/scan/secrets.ts";
import { findCodeVulnerabilities } from "../src/scan/vulns.ts";
import { buildSecurityReport, scanSecurity } from "../src/security.ts";
import { resolveScanTarget, withoutCredentials } from "../src/target.ts";
import { makeRepo } from "./git-repo.ts";
import { makeItem, tempDir } from "./helpers.ts";

const AT = "2026-12-23T10:00:00.000+05:30";
// Assembled at run time so this file does not itself look like a leak.
const AWS = `AKIA${"ABCDEFGH12345678"}`;
const PEM = (body: string) => `-----BEGIN RSA ${"PRIVATE KEY"}-----\n${body}\n-----END RSA ${"PRIVATE KEY"}-----`;
const rulesIn = (path: string, text: string) => findCodeVulnerabilities([{ path, text }], AT).map((item) => item.rule);

describe("secrets", () => {
  it("finds credentials without ever repeating them", () => {
    const files = [{ path: "a.js", text: `const k = "${AWS}";\nconst password = "hunter2hunter2";\nconst apiKey = "your-key-goes-here";\n` }];
    const items = findSecrets(files, ["a.js", ".env", ".env.example", "app/.env.production"], AT);
    expect(items.map((item) => `${item.rule}:${item.line ?? "-"}:${item.severity}`)).toEqual([
      "committed-env-file:-:high", "committed-env-file:-:high", "aws-access-key:1:high", "hardcoded-credential:2:medium"
    ]);
    expect(JSON.stringify(items)).not.toContain(AWS);
    expect(JSON.stringify(items)).not.toContain("hunter2");
  });

  it("redacts key bodies but keeps line numbers and the code after them", () => {
    const text = `${PEM("MIIEabc\nxyz123")}\nrun(eval);`;
    const safe = redactSecrets(text);
    expect(safe).not.toContain("MIIEabc");
    expect(safe).not.toContain("xyz123");
    expect(safe.split("\n")).toHaveLength(text.split("\n").length);
    expect(redactSecrets(`"-----BEGIN ${"PRIVATE KEY"}-----";\nrun(userInput);`)).toContain("run(userInput);");
  });

  it("keeps two different keys on identical-looking lines", () => {
    const text = `${AWS}\n${AWS.slice(0, -1)}9\n`;
    expect(new Set(findSecrets([{ path: "k.txt", text }], [], AT).map((item) => item.id)).size).toBe(2);
  });
});

describe("code patterns", () => {
  it("flags dangerous code", () => {
    expect(rulesIn("a.js", "eval(input)")).toEqual(["js-eval"]);
    expect(rulesIn("a.ts", "execSync(`ls ${dir}`)")).toEqual(["js-command-injection"]);
    expect(rulesIn("a.js", "db.query(`SELECT * FROM users WHERE id = ${id}`)")).toEqual(["sql-injection"]);
    expect(rulesIn("a.js", "db.query('SELECT * FROM users WHERE id = ' + id)")).toEqual(["sql-injection"]);
    expect(rulesIn("a.py", "cur.execute(f\"SELECT * FROM t WHERE id={x}\")")).toEqual(["sql-injection"]);
    expect(rulesIn("a.js", "  ORDER BY u.${sortBy} ${sortOrder}")).toEqual(["sql-dynamic-order"]);
    expect(rulesIn("a.py", "yaml.load(data)")).toEqual(["py-unsafe-deserialization"]);
    expect(rulesIn("a.js", "https.request({ rejectUnauthorized: false })")).toEqual(["tls-verification-disabled"]);
    expect(rulesIn(".github/workflows/ci.yml", "run: echo ${{ github.event.issue.title }}")).toEqual(["workflow-injection"]);
  });

  it("leaves safe code alone", () => {
    expect(rulesIn("a.js", "// eval(input)\nPATTERN.exec(`${a}`)\ndb.query('SELECT * FROM users WHERE id = ?', [id])\nif (el.innerHTML === x) {}")).toEqual([]);
    expect(rulesIn("a.py", "yaml.load(data, Loader=yaml.SafeLoader)\nmodel.eval()")).toEqual([]);
    expect(rulesIn("notes.md", "eval(input)")).toEqual([]);
  });
});

describe("npm advisories", () => {
  it("reports packages with their own advisory and maps severity", () => {
    const via = [{ title: "Prototype pollution", url: "https://github.com/advisories/GHSA-x" }];
    const items = advisoryItems(JSON.stringify({ vulnerabilities: {
      lodash: { name: "lodash", severity: "critical", range: "<4.17.12", via, fixAvailable: { name: "lodash", version: "4.17.21", isSemVerMajor: false } },
      parent: { name: "parent", severity: "critical", via: ["lodash"], fixAvailable: true }
    } }), "package-lock.json", AT);
    expect(items).toMatchObject([{ kind: "vulnerable-dep", rule: "lodash", severity: "high", fixable: false }]);
    expect(items[0].detail).toContain("upgrade lodash to 4.17.21");
  });

  it("treats a failed audit as a failure, not as clean", () => {
    expect(() => advisoryItems(JSON.stringify({ error: { summary: "registry down" } }), "package-lock.json", AT)).toThrow(/registry down/);
  });
});

const FINDING = { file: "src/api.js", line: 9, quote: "return db.get(req.params.id);", title: "Missing ownership check", cwe: "CWE-639", severity: "high" as const, explanation: "Any user can read any record.", fix: "Check the owner." };
const API = { path: "src/api.js", text: "function show(req) {\n  return db.get(req.params.id);\n}\n" };

describe("auditor", () => {
  it("takes the line from the file and drops findings that quote code that is not there", () => {
    const files = new Map([[API.path, API]]);
    expect(groundFinding(FINDING, files, AT)).toMatchObject({ line: 2, foundBy: "model", fixable: false });
    expect(groundFinding({ ...FINDING, quote: "return db.all();" }, files, AT)).toBeUndefined();
    expect(groundFinding({ ...FINDING, file: "nope.js" }, files, AT)).toBeUndefined();
  });

  it("splits long files without losing lines and puts flagged files first", () => {
    const text = Array.from({ length: 100 }, (_, index) => `line${index + 1}`).join("\n");
    const chunks = chunkFile({ path: "a.js", text }, 200);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.body).join("").trim().split("\n")).toHaveLength(100);
    const files = ["src/zebra.js", "src/login.js", "src/bad.js", "test/x.test.js"].map((path) => ({ path, text: "x" }));
    expect(selectForAudit(files, [makeItem({ file: "src/bad.js" })]).map((file) => file.path)).toEqual(["src/bad.js", "src/login.js", "src/zebra.js"]);
  });

  it("redacts what the model sees, and reports failed and capped files as not reviewed", async () => {
    let prompt = "";
    const model = functionModel({ id: "test:audit", respond: (request) => {
      prompt = JSON.stringify(request.messages);
      return JSON.stringify({ findings: [FINDING, { ...FINDING, quote: "made up line" }] });
    } });
    const files = [{ ...API, text: `${API.text}const k = "${AWS}";\n` }, { path: "src/other.js", text: "x();" }];
    const options = { files, known: [], maxFiles: 1, at: AT, log: new RunLog(tempDir(), "+05:30") };
    const result = await auditSources({ ...options, app: createCrewApp(model) });
    expect(prompt).toContain("2|   return db.get");
    expect(prompt).not.toContain(AWS);
    expect(result).toMatchObject({ reviewed: ["src/api.js"], notReviewed: ["src/other.js"] });
    expect(result.items).toHaveLength(1);

    const broken = createCrewApp(functionModel({ id: "test:down", respond: () => { throw new Error("bad request"); } }));
    expect(await auditSources({ ...options, maxFiles: 9, app: broken })).toMatchObject({ items: [], reviewed: [], notReviewed: ["src/api.js", "src/other.js"] });
  });
});

describe("scan of a repository", () => {
  it("never lets triage play down or auto-fix a security finding", async () => {
    const model = functionModel({ id: "test:scout", respond: () => JSON.stringify({ items: [{ id: "s", severity: "low", fixable: true, note: "" }] }) });
    expect(await triageItems(createCrewApp(model), [makeItem({ id: "s", kind: "security", severity: "high", fixable: true })])).toMatchObject([{ severity: "high", fixable: false }]);
  });

  it("does not follow symlinks out of the repo", async () => {
    const outside = join(tempDir(), "private.txt");
    writeFileSync(outside, "private data");
    const repo = await makeRepo({ "a.js": "ok();" });
    try {
      symlinkSync(outside, join(repo, "link.txt"));
    } catch {
      return; // Windows without the symlink privilege
    }
    await execOk("git add -A", repo);
    const { paths, files } = await readTrackedFiles(repo);
    expect(paths).toContain("link.txt");
    expect(files.map((file) => file.path)).toEqual(["a.js"]);
  });

  it("scans without running the repo's code and says what it did not check", async () => {
    const boom = "node -e \"require('fs').writeFileSync('ran.txt','1')\"";
    const repo = await makeRepo({
      "package.json": JSON.stringify({ name: "x", scripts: { test: boom, preinstall: boom, postinstall: boom } }),
      "go.mod": "module x",
      "src/a.js": "eval(input); // <img src=x>\n"
    });
    const config = loadConfig({}, tempDir());
    const { label } = await resolveScanTarget(config, repo);
    const ctx = createContext(config, repo, { log: new RunLog(config.logsDir, config.tzOffset) });
    const scan = await scanSecurity(ctx, { useModel: false });
    expect(scan.items.map((item) => item.rule)).toEqual(["js-eval"]);
    expect(scan.gaps.join("\n")).toMatch(/go\.mod[\s\S]*no package-lock\.json[\s\S]*No model reviewed/);
    expect(existsSync(join(repo, "ran.txt"))).toBe(false);
    const report = buildSecurityReport({ scan, repoLabel: label, commit: "abc", generatedAt: AT });
    expect(report).toContain("### Dynamic code execution in src/a.js:1");
    expect(report).toContain("## Not checked");
  });

  it("rejects things that are not repositories and hides URL credentials", async () => {
    const config = loadConfig({}, tempDir());
    await expect(resolveScanTarget(config, tempDir())).rejects.toThrow(/not a git repository/);
    await expect(resolveScanTarget(config, "missing")).rejects.toThrow(/not a folder/);
    expect(withoutCredentials("https://me:tok@github.com/a/b")).toBe("https://github.com/a/b");
  });

  it("works from the command line", async () => {
    const root = tempDir();
    const repo = await makeRepo({ "a.py": "eval(x)\n" });
    const cli = join(import.meta.dirname, "..", "src", "cli.ts");
    const result = await exec(`node ${quote(cli)} scan ${quote(repo)} --static`, root);
    expect(result.stdout).toContain("1 finding(s), 1 high");
    expect(readFileSync(join(root, "SECURITY_REPORT.md"), "utf8")).toContain("a.py:1");
    expect((await exec(`node ${quote(cli)} scan ${quote(repo)} --nope`, root)).code).toBe(1);
  });
});
