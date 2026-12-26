import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newRemotePairing, remoteStatus, restoreRemoteAccess, revokeRemoteDevice, shutdownRemoteAccess, startRemoteAccess, stopRemoteAccess } from "./remote";
import { startStateChangeServer } from "./change-events";

let directory = "";
let dnsRecords = new Map<string, { id: string; type: string; content: string; comment: string }>();
let tunnelCreateCount = 0;
const nativeFetch = globalThis.fetch;

function success(result: unknown) {
  return new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200, headers: { "Content-Type": "application/json" } });
}

beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ants-remote-test-")));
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
  await fs.writeFile(expiryWorker, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o700 });
  process.env.ANTS_NEST_EXPIRY_WORKER = expiryWorker;
  await fs.mkdir(process.env.ANTS_NEST_HOME, { recursive: true });
  await fs.writeFile(path.join(process.env.ANTS_NEST_HOME, "cloudflare.json"), JSON.stringify({
    proxyDomain: "tunnels.example.com", zoneId: "a".repeat(32), accountId: "b".repeat(32), apiToken: "test_api_token_that_is_long_enough",
  }), { mode: 0o600 });
  dnsRecords = new Map();
  tunnelCreateCount = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("http://127.0.0.1:")) return nativeFetch(url, init);
    if (url.includes("dns_records?name=")) {
      const name = new URL(url).searchParams.get("name") || "";
      const record = dnsRecords.get(name);
      return success(record ? [record] : []);
    }
    if (url.endsWith("/cfd_tunnel") && init?.method === "POST") { tunnelCreateCount += 1; return success({ id: `tunnel-uuid-${tunnelCreateCount}`, token: "connector-token" }); }
    if (url.endsWith("/configurations") && init?.method === "PUT") return success({});
    if (url.endsWith("/dns_records") && init?.method === "POST") {
      const payload = JSON.parse(String(init.body)) as { name: string; content: string; comment: string };
      const id = `dns-${payload.name}`;
      dnsRecords.set(payload.name, { id, type: "CNAME", content: payload.content, comment: payload.comment });
      return success({ id });
    }
    if (init?.method === "DELETE") {
      if (url.includes("/dns_records/")) {
        const recordId = url.split("/dns_records/")[1];
        for (const [name, record] of dnsRecords.entries()) {
          if (record.id === recordId) dnsRecords.delete(name);
        }
      }
      return success({});
    }
    throw new Error(`Unexpected request: ${url}`);
  }));
});

afterEach(async () => {
  await stopRemoteAccess();
  delete process.env.ANTS_NEST_HOME;
  delete process.env.CLOUDFLARED_BIN;
  delete process.env.ANTS_NEST_EXPIRY_WORKER;
  vi.unstubAllGlobals();
  await fs.rm(directory, { recursive: true, force: true });
});

describe("remote access server", () => {
  it("exchanges a single-use pairing code for an individually revocable device token", async () => {
    const state = await startRemoteAccess();
    expect(state.enabled).toBe(true);
    expect(state.publicUrl).toBe("https://antsnest.tunnels.example.com");
    expect(state.pairingUrl).toContain("#pair=");

    const unauthorized = await fetch(`${state.localUrl}/api/tunnels`);
    expect(unauthorized.status).toBe(401);

    const pairingToken = new URLSearchParams(new URL(state.pairingUrl!).hash.slice(1)).get("pair");
    let stateChanges = 0;
    const stopStateEvents = await startStateChangeServer(() => { stateChanges += 1; });
    const paired = await fetch(`${state.localUrl}/api/auth/pair`, {
      method: "POST",
      headers: { Authorization: `Pairing ${pairingToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Test phone" }),
    });
    expect(paired.status).toBe(201);
    const credentials = await paired.json() as { token: string; device: { id: string } };
    expect(stateChanges).toBe(1);
    expect(remoteStatus().devices.map((device) => device.id)).toEqual([credentials.device.id]);

    const reused = await fetch(`${state.localUrl}/api/auth/pair`, { method: "POST", headers: { Authorization: `Pairing ${pairingToken}` } });
    expect(reused.status).toBe(401);

    const authorized = await fetch(`${state.localUrl}/api/tunnels`, { headers: { Authorization: `Bearer ${credentials.token}` } });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toEqual([]);

    const createdViaRemote = await fetch(`${state.localUrl}/api/tunnels/quick`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Remote Service", description: "Initial", hostname: "svc.tunnels.example.com",
        origin: "3000", expiresInSeconds: 900,
      }),
    });
    expect(createdViaRemote.status).toBe(201);
    const remoteTunnel = await createdViaRemote.json() as { id: string };

    const editedViaRemote = await fetch(`${state.localUrl}/api/tunnels/${encodeURIComponent(remoteTunnel.id)}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ origin: "http://127.0.0.1:8787", description: "Updated target" }),
    });
    expect(editedViaRemote.status).toBe(200);
    expect(await editedViaRemote.json()).toMatchObject({ id: remoteTunnel.id, origin: "http://127.0.0.1:8787", description: "Updated target" });

    const stoppedViaRemote = await fetch(`${state.localUrl}/api/tunnels/${encodeURIComponent(remoteTunnel.id)}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(stoppedViaRemote.status).toBe(200);

    const browsed = await fetch(`${state.localUrl}/api/files?path=${encodeURIComponent(directory)}`, { headers: { Authorization: `Bearer ${credentials.token}` } });
    expect(browsed.status).toBe(200);
    expect(await browsed.json()).toMatchObject({
      path: directory,
      entries: expect.arrayContaining([expect.objectContaining({ name: "fake-cloudflared", kind: "file" })]),
    });

    const missingFileShare = await fetch(`${state.localUrl}/api/tunnels/quick-file`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Remote file", description: "Created from the paired dashboard", hostname: "files.tunnels.example.com",
        path: path.join(directory, "missing.html"), tokenRequired: true, expiresInSeconds: 900,
      }),
    });
    expect(missingFileShare.status).toBe(400);
    expect(await missingFileShare.json()).toMatchObject({ error: expect.stringContaining("File or folder does not exist") });

    const secondPairing = newRemotePairing();
    const secondPairingToken = new URLSearchParams(new URL(secondPairing.pairingUrl!).hash.slice(1)).get("pair");
    const pairedSecond = await fetch(`${state.localUrl}/api/auth/pair`, {
      method: "POST",
      headers: { Authorization: `Pairing ${secondPairingToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second phone" }),
    });
    expect(pairedSecond.status).toBe(201);
    const secondCredentials = await pairedSecond.json() as { token: string; device: { id: string } };
    expect(secondCredentials.token).not.toBe(credentials.token);
    expect(remoteStatus().devices).toHaveLength(2);

    const pendingPairing = newRemotePairing();
    const pendingToken = new URLSearchParams(new URL(pendingPairing.pairingUrl!).hash.slice(1)).get("pair");
    const afterRevoke = await revokeRemoteDevice(credentials.device.id);
    expect(afterRevoke.devices.map((device) => device.id)).toEqual([secondCredentials.device.id]);
    const revoked = await fetch(`${state.localUrl}/api/tunnels`, { headers: { Authorization: `Bearer ${credentials.token}` } });
    expect(revoked.status).toBe(401);
    const secondStillAuthorized = await fetch(`${state.localUrl}/api/tunnels`, { headers: { Authorization: `Bearer ${secondCredentials.token}` } });
    expect(secondStillAuthorized.status).toBe(200);
    const invalidatedPairing = await fetch(`${state.localUrl}/api/auth/pair`, { method: "POST", headers: { Authorization: `Pairing ${pendingToken}` } });
    expect(invalidatedPairing.status).toBe(401);
    expect(newRemotePairing().pairingUrl).not.toBe(pendingPairing.pairingUrl);

    const createsBeforeRestore = tunnelCreateCount;
    await shutdownRemoteAccess();
    const restored = await restoreRemoteAccess();
    expect(restored.enabled).toBe(true);
    expect(tunnelCreateCount).toBe(createsBeforeRestore);
    expect(restored.pairingUrl).toBeUndefined();
    expect(restored.devices.map((device) => device.id)).toEqual([secondCredentials.device.id]);
    const authorizedAfterRestart = await fetch(`${restored.localUrl}/api/tunnels`, { headers: { Authorization: `Bearer ${secondCredentials.token}` } });
    expect(authorizedAfterRestart.status).toBe(200);

    const page = await fetch(restored.localUrl!).then((response) => response.text());
    expect(page).toContain("Tunnels from anywhere");
    expect(page).toContain("grid-template-columns:repeat(2,minmax(0,1fr))");
    expect(page).toContain("history.scrollRestoration='manual'");
    expect(page).toContain("window.open(b.dataset.open,'_blank','noopener,noreferrer')");
    expect(page).toContain('const proxyDomain="tunnels.example.com"');
    expect(page).toContain('data-source="files"');
    expect(page).toContain('id="token-required" type="checkbox" checked');
    expect(page).toContain('id="browse-path"');
    expect(page).toContain("api('/files?path='+encodeURIComponent(value))");
    expect(page).toContain("<small class=\"public-host\">https://'+esc(host)");
    expect(page).toContain("endpoint=files?'/tunnels/quick-file':'/tunnels/quick'");
    expect(page).toContain("subdomain.value.trim().toLowerCase()+'.'+proxyDomain");
    expect(page).not.toContain(pairingToken);
    await stopStateEvents();
  }, 10_000);
});
