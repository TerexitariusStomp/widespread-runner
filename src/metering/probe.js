// probe.js — host capability probe for volunteer registration.
// (LocalChimera's CapabilityProber.js probes remote /.well-known/capabilities
// endpoints — a different job. This is the host-side probe the spec needs.)
//
// Everything here reports honestly: absent hardware/services are null or
// false, never guessed. netMbps has no reliable local probe → null.

import os from 'node:os';
import { execFile } from 'node:child_process';

function which(cmd, args = ['--version'], timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
      resolve(err ? null : (stdout || '').trim().slice(0, 120) || true);
    });
  });
}

async function btfsApiUp(apiUrl = 'http://127.0.0.1:5001') {
  try {
    const res = await fetch(`${apiUrl}/api/v0/id`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function dockerUp() {
  try {
    const { default: Docker } = await import('dockerode');
    const d = new Docker();
    await d.ping();
    return true;
  } catch {
    return !!(await which('docker', ['--version']));
  }
}

/**
 * Probe this host's capabilities.
 * @param {object} opts - { btfsApiUrl }
 * @returns {Promise<object>} capabilities for REGISTER.resources
 */
export async function probeCapabilities(opts = {}) {
  const [gpu, docker, btfsApi] = await Promise.all([
    which('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader']),
    dockerUp(),
    btfsApiUp(opts.btfsApiUrl),
  ]);

  return {
    cpuCores: os.cpus().length,
    ramGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    gpu: gpu ? String(gpu).split('\n')[0] : null,
    docker: !!docker,
    btfsApi,
    netMbps: null, // no reliable local probe — reported honestly
    platform: `${os.platform()}/${os.arch()}`,
  };
}
