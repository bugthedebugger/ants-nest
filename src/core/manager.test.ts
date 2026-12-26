import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopNamed, createDesktopQuick, createFileQuick, createNamed, createQuick, createQuickWithHostname, doctor, expireTunnel, listTunnels, stopTunnel, updateCloudflared, updateTunnel } from "./manager";
import { readState, updateState } from "./store";
import { isRunning } from "./cloudflared";

let directory = "";
let dnsCreated = false;

it("updates legacy connectors without deleting shares or extending expiration", async () => {
  const tunnel = await createQuick({ name: "security", description: "Security upgrade regression", origin: "http://localhost:3000", expiresInSeconds: 600 });
  await updateState((state) => { delete state.sessions[0]!.connectorVersion; });
  expect((await doctor()).connectorRestartRequired).toBe(true);
  const requests = vi.mocked(fetch).mock.calls.length;
  await updateCloudflared();
  const restarted = (await listTunnels())[0]!;
  expect(restarted.status).toBe("online");
  expect(restarted.pid).not.toBe(tunnel.pid);
  expect(isRunning(tunnel.pid)).toBe(false);
  expect(restarted.publicUrl).toBe(tunnel.publicUrl);
  expect(restarted.expiresAt).toBe(tunnel.expiresAt);
  expect(restarted.connectorUpgradeRequired).toBe(false);
  expect((await readState()).profiles[0]!.tunnelId).toBe(tunnel.tunnelId);
  expect(vi.mocked(fetch).mock.calls).toHaveLength(requests);
  expect((await doctor()).connectorRestartRequired).toBe(false);
});

it("leaves a running connector online when the replacement binary fails validation", async () => {
  const tunnel = await createQuick({ name: "security-failure", description: "Security upgrade regression", origin: "http://localhost:3000", expiresInSeconds: 600 });
  await updateState((state) => { delete state.sessions[0]!.connectorVersion; });
  await fs.writeFile(process.env.CLOUDFLARED_BIN!, "#!/usr/bin/env node\nconsole.log('cloudflared version 2026.8.2');\n", { mode: 0o700 });
  await expect(updateCloudflared()).rejects.toThrow("security update");
  expect(isRunning(tunnel.pid)).toBe(true);
  expect((await listTunnels())[0]!.pid).toBe(tunnel.pid);
});

function success(result: unknown) {
  return new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200, headers: { "Content-Type": "application/json" } });
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "ants-nest-test-"));
  const binary = path.join(directory, "fake-cloudflared");
  await fs.writeFile(binary, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('cloudflared version 2026.10.3'); process.exit(0); }
console.error('INF Registered tunnel connection');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  process.env.ANTS_NEST_HOME = path.join(directory, "data");
  process.env.CLOUDFLARED_BIN = binary;
  const expiryWorker = path.join(directory, "fake-expiry-worker");
  await fs.writeFile(expiryWorker, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o700 });
  process.env.ANTS_NEST_EXPIRY_WORKER = expiryWorker;
  const fileShareWorker = path.join(directory, "fake-file-share-worker.cjs");
  await fs.writeFile(fileShareWorker, `const fs=require('node:fs');const http=require('node:http');const config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));http.createServer((_request,response)=>response.end('shared')).listen(config.port,'127.0.0.1');`);
  process.env.ANTS_NEST_FILE_SHARE_WORKER = fileShareWorker;
  await fs.mkdir(process.env.ANTS_NEST_HOME, { recursive: true });
  await fs.writeFile(path.join(process.env.ANTS_NEST_HOME, "cloudflare.json"), JSON.stringify({
    proxyDomain: "tunnels.example.com", zoneId: "a".repeat(32), accountId: "b".repeat(32), apiToken: "test_api_token_that_is_long_enough",
  }), { mode: 0o600 });
  dnsCreated = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("dns_records?name=")) return success(dnsCreated ? [{ id: "dns-id", type: "CNAME", content: "tunnel-uuid.cfargotunnel.com", comment: "Managed by Ants Nest" }] : []);
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") return success({ id: "tunnel-uuid", token: "connector-token" });
    if (url.endsWith("/configurations") && init?.method === "PUT") return success({});
    if (url.endsWith("/dns_records") && init?.method === "POST") { dnsCreated = true; return success({ id: "dns-id" }); }
    if (init?.method === "DELETE") { if (url.includes("/dns_records/")) dnsCreated = false; return success({}); }
    throw new Error(`Unexpected request: ${url}`);
  }));
});

afterEach(async () => {
  const tunnels = await listTunnels().catch(() => []);
  await Promise.all(tunnels.map((tunnel) => stopTunnel(tunnel.id).catch(() => undefined)));
  delete process.env.ANTS_NEST_HOME;
  delete process.env.CLOUDFLARED_BIN;
  delete process.env.ANTS_NEST_EXPIRY_WORKER;
  delete process.env.ANTS_NEST_FILE_SHARE_WORKER;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

describe("tunnel manager", () => {
  it("keeps a retrying connector alive until it registers", async () => {
    await fs.writeFile(process.env.CLOUDFLARED_BIN!, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('cloudflared version 2026.10.3'); process.exit(0); }
console.error('ERR Failed to fetch features, default to disable');
console.error('ERR failed to dial to edge with quic: timeout: no recent network activity');
setTimeout(() => console.error('INF Registered tunnel connection protocol=http2'), 300);
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const tunnel = await createNamed({ name: "Retry connector", description: "Startup fallback regression", origin: "4173" });
    expect(tunnel.status).toBe("online");
    expect(isRunning(tunnel.pid)).toBe(true);
  });

  it("stops a retrying connector when the startup deadline expires", async () => {
    vi.stubEnv("ANTS_NEST_STARTUP_TIMEOUT_MS", "450");
    const pidPath = path.join(directory, "connector.pid");
    await fs.writeFile(process.env.CLOUDFLARED_BIN!, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('cloudflared version 2026.10.3'); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
console.error('ERR failed to dial to edge with quic: timeout: no recent network activity');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    await expect(createNamed({ name: "Deadline connector", description: "Startup deadline regression", origin: "4173" })).rejects.toThrow("Timed out after 450ms");
    expect(isRunning(Number(await fs.readFile(pidPath, "utf8")))).toBe(false);
    const session = (await readState()).sessions[0]!;
    expect(session.status).toBe("failed");
    expect(session.pid).toBeUndefined();
  });

  it("marks a connector that exits before registration failed", async () => {
    await fs.writeFile(process.env.CLOUDFLARED_BIN!, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('cloudflared version 2026.10.3'); process.exit(0); }
console.error('ERR Failed to fetch features, default to disable');
process.exit(1);
`, { mode: 0o700 });
    await expect(createQuick({ name: "Exited connector", description: "Startup exit regression", origin: "4173", expiresInSeconds: 300 })).rejects.toThrow("exited before becoming ready");
    const session = (await readState()).sessions[0]!;
    expect(session.status).toBe("failed");
    expect(session.pid).toBeUndefined();
    expect(session.expiryPid).toBeUndefined();
  });

  it("starts, discovers, persists, and stops a quick tunnel", async () => {
    const started = await createQuick({ name: "Agent preview", description: "Preview the agent workspace", origin: "4173", expiresInSeconds: 300 });
    expect(started.status).toBe("online");
    expect(started.publicUrl).toBe("https://agent-preview-quick.tunnels.example.com");
    expect(started.origin).toBe("http://localhost:4173");
    expect(started.description).toBe("Preview the agent workspace");
    expect(isRunning(started.expiryPid)).toBe(true);
    expect((await listTunnels())[0]?.status).toBe("online");

    const stopped = await stopTunnel(started.id);
    expect(stopped.status).toBe("stopped");
    expect(isRunning(started.expiryPid)).toBe(false);
    expect(await listTunnels()).toEqual([]);
  }, 10_000);

  it("assigns a deadline and only expires the matching tunnel session", async () => {
    const started = await createQuick({ name: "Temporary preview", description: "Short-lived integration preview", origin: "4173", expiresInSeconds: 60 });
    expect(started.expiresAt).toBeTruthy();
    expect(await expireTunnel(started.id, new Date(0).toISOString())).toBe(false);
    expect((await listTunnels())[0]?.status).toBe("online");
    expect(await expireTunnel(started.id, started.expiresAt!)).toBe(true);
    expect(await listTunnels()).toEqual([]);
  }, 10_000);

  it("derives named routes under the reserved share namespace", async () => {
    const started = await createNamed({ name: "Docs Preview", description: "Stable documentation review", origin: "3000" });
    expect(started.publicUrl).toBe("https://docs-preview-share.tunnels.example.com");
    await stopTunnel(started.id);
    expect(await listTunnels()).toEqual([]);
  }, 10_000);

  it("hosts a file itself and returns a protected link by default", async () => {
    const file = path.join(directory, "file.html");
    await fs.writeFile(file, "<h1>Review me</h1>");
    const started = await createFileQuick({ name: "File preview", description: "Private HTML preview", path: file, expiresInSeconds: 300 });
    expect(started.status).toBe("online");
    expect(started.sharedPath).toBe(file);
    expect(started.tokenRequired).toBe(true);
    expect(started.baseUrl).toBe("https://file-preview-quick.tunnels.example.com");
    expect(started.publicUrl).toMatch(/^https:\/\/file-preview-quick\.tunnels\.example\.com\/#token=[A-Za-z0-9_-]{32}$/);
    expect(started.tokenFile).toBeUndefined();
    expect(started.shareConfigFile).toBeUndefined();
    expect(isRunning(started.fileServerPid)).toBe(true);
    await stopTunnel(started.id);
    expect(isRunning(started.fileServerPid)).toBe(false);
  }, 10_000);

  it("lets the desktop choose an unsuffixed first-level hostname", async () => {
    const quick = await createDesktopQuick({ name: "Client review", description: "Desktop-selected quick hostname", origin: "3000", hostname: "review.tunnels.example.com", expiresInSeconds: 300 });
    expect(quick.publicUrl).toBe("https://review.tunnels.example.com");
    await stopTunnel(quick.id);

    const named = await createDesktopNamed({ name: "Documentation", description: "Desktop-selected named hostname", origin: "3000", hostname: "docs" });
    expect(named.publicUrl).toBe("https://docs.tunnels.example.com");
    await stopTunnel(named.id);
  }, 10_000);

  it("keeps desktop choices inside the configured first-level namespace", async () => {
    await expect(createDesktopNamed({ name: "Bad route", description: "Outside the configured zone", origin: "3000", hostname: "outside.example.org" })).rejects.toThrow("must be under tunnels.example.com");
    await expect(createDesktopNamed({ name: "Deep route", description: "Would require deeper TLS coverage", origin: "3000", hostname: "deep.docs.tunnels.example.com" })).rejects.toThrow("first-level hostname");
  });

  it("edits an existing service tunnel origin and metadata in place without changing its URL", async () => {
    const created = await createDesktopNamed({ name: "Hearth", description: "Old LAN IP", origin: "http://192.168.68.63:8787", hostname: "hearth.tunnels.example.com" });
    const updated = await updateTunnel(created.id, {
      name: "Hearth Local",
      description: "Loopback origin",
      origin: "http://127.0.0.1:8787",
    });

    expect(updated.id).toBe(created.id);
    expect(updated.tunnelId).toBe(created.tunnelId);
    expect(updated.pid).toBe(created.pid);
    expect(updated.publicUrl).toBe("https://hearth.tunnels.example.com");
    expect(updated.origin).toBe("http://127.0.0.1:8787");
    expect(updated.name).toBe("Hearth Local");
    expect(updated.description).toBe("Loopback origin");
    expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url).endsWith("/configurations") && init?.method === "PUT" && String(init?.body).includes("http://127.0.0.1:8787"))).toBe(true);
    await stopTunnel(created.id);
  }, 10_000);

  it("edits a file share path and token protection and restarts its local server", async () => {
    const firstFile = path.join(directory, "first.html");
    const secondFile = path.join(directory, "second.html");
    await fs.writeFile(firstFile, "<h1>First</h1>");
    await fs.writeFile(secondFile, "<h1>Second</h1>");

    const created = await createFileQuick({ name: "Doc Share", description: "Initial file", path: firstFile, expiresInSeconds: 300 });
    const initialPid = created.fileServerPid;
    const initialUrl = created.publicUrl;

    const updatedPath = await updateTunnel(created.id, { path: secondFile });
    expect(updatedPath.sharedPath).toBe(await fs.realpath(secondFile));
    expect(updatedPath.fileServerPid).not.toBe(initialPid);
    expect(isRunning(initialPid)).toBe(false);
    expect(isRunning(updatedPath.fileServerPid)).toBe(true);
    expect(updatedPath.publicUrl).toBe(initialUrl);

    const madePublic = await updateTunnel(created.id, { tokenRequired: false });
    expect(madePublic.tokenRequired).toBe(false);
    expect(madePublic.publicUrl).toBe(madePublic.baseUrl);
    await stopTunnel(created.id);
  }, 10_000);

  it("updates and clears expiration on named tunnels while protecting quick and remote tunnels", async () => {
    const named = await createDesktopNamed({ name: "API", description: "Named API", origin: "3000", hostname: "api.tunnels.example.com" });
    const withExpiry = await updateTunnel(named.id, { expiresInSeconds: 600 });
    expect(withExpiry.expiresAt).toBeTruthy();
    expect(isRunning(withExpiry.expiryPid)).toBe(true);

    const cleared = await updateTunnel(named.id, { clearExpiration: true });
    expect(cleared.expiresAt).toBeUndefined();
    expect(cleared.expiresInSeconds).toBeUndefined();
    await stopTunnel(named.id);

    const quick = await createQuick({ name: "Quick", description: "Temp", origin: "3000", expiresInSeconds: 300 });
    await expect(updateTunnel(quick.id, { clearExpiration: true })).rejects.toThrow("Quick shares must have an expiration time");
    await stopTunnel(quick.id);

    const remote = await createQuickWithHostname({ name: "Remote access", description: "Remote", origin: "http://127.0.0.1:41234" }, "remote");
    await expect(updateTunnel(remote.id, { origin: "http://127.0.0.1:41235" })).rejects.toThrow("Remote access tunnel cannot be edited");
    await stopTunnel(remote.id);
  }, 10_000);
});
