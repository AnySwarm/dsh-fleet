import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { command, requireSuccess } from './process.ts';

export const frontierRevision = '7e48965c7cef2a567c2669c8e2f10b06386289c9';
export const pumpkinPin = '2026-11-30 ca3ce7ae0da5616464b00ee7962aecac0fc0b38d a1bb9c633f1f700ea42bceb9cd9512f684e9063d3a8ae6c9485526a1dd68016f';
export const frontierTask = 'tasks/binary_fuse_filter/task.star';
export const submissionLimit = 1024 * 1024;
const officialJudgeSeconds = 180;
const grantCallTimeoutSeconds = 181;
export const judgeTimeMs = 190_000;
export const frontierFinalTimeMs = 250_000;

export async function preparePumpkin(source: string, cache: string, signal: AbortSignal) {
  await mkdir(cache, { recursive: true, mode: 0o700 });
  // The pinned launcher extracts with the caller's umask. Only the bootstrap
  // needs 022; prepare and the official evaluation keep the operator's umask.
  requireSuccess(await command('/bin/sh', ['-c', 'umask 022; exec ./pumpkin --version'], {
    cwd: source, env: { ...process.env, XDG_CACHE_HOME: cache }, timeoutMs: 240_000, signal,
  }), 'Initialize pinned Pumpkin tools');
  // Repair a cache populated by an earlier prepare under a restrictive umask.
  const checksum = pumpkinPin.split(' ')[2];
  const binary = await open(join(cache, 'pumpkin', checksum, 'bin', 'sandboxd'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await binary.stat();
    if (!info.isFile()) throw new Error('The pinned Pumpkin sandboxd is not a regular file');
    if ((info.mode & 0o111) !== 0o111) await binary.chmod((info.mode & 0o777) | 0o111);
  } finally { await binary.close(); }
}

export function digest(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function frontierSubmission(patch: Uint8Array): Buffer {
  const bytes = Math.ceil(patch.byteLength / 512) * 512 + 512 * 3;
  if (!patch.byteLength || bytes > submissionLimit) throw new Error('Patch exceeds the FrontierCS-2 submission limit or is empty');
  const archive = Buffer.alloc(bytes);
  archive.write('payload/solution.patch');
  archive.write('0000644\0', 100);
  archive.write('0000000\0', 108);
  archive.write('0000000\0', 116);
  archive.write(patch.byteLength.toString(8).padStart(11, '0') + '\0', 124);
  archive.write('00000000000\0', 136);
  archive.fill(32, 148, 156);
  archive.write('0', 156);
  archive.write('ustar\0' + '00', 257);
  let checksum = 0;
  for (const byte of archive.subarray(0, 512)) checksum += byte;
  archive.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  archive.set(patch, 512);
  return archive;
}

function replaceOnce(source: string, needle: string, replacement: string) {
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + needle.length) >= 0) throw new Error('Unexpected pinned FrontierCS-2 workflow');
  return source.replace(needle, replacement);
}

export const bridgeDockerfile = 'FROM ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852\n';

export function bridgeWorkflow(source: string): string {
  return replaceOnce(source, '    elif AGENT == "reference":', `    elif AGENT == "anyswarm":
        agent_role = {
            "name": "agent",
            "image": image("Dockerfile", context = "//lib/anyswarm-bridge"),
            "user": AGENT_USER,
            "needs": agent,
            "runtime": {"agent": {
                "command": {"argv": ["/bin/sh", "-c", "while :; do sleep 1; done"], "cwd": "/pumpkin"},
                "finalize_grace_seconds": 1,
            }},
        }
    elif AGENT == "reference":`);
}

interface PumpkinReply {
  kind?: string;
  job?: number;
  state?: string;
  returned?: Record<string, unknown>;
  result?: { state?: string };
  message?: string;
  failure?: unknown;
}

interface Submission {
  payload: { digest: string; size: number };
  finalized: boolean;
}

interface Outcome {
  state?: string;
  agents?: { role: string; submission: Submission | null }[];
  verdict?: { kind: string; result?: { values: { name: string; value: unknown }[] } };
  usage?: unknown;
  driver?: unknown;
}

export type JudgeImages = { train_judge: string; final_judge: string };

export async function judgeImages(record: string): Promise<JudgeImages> {
  const ir = JSON.parse(await readFile(join(record, 'ir.json'), 'utf8'));
  function image(name: string): string {
    const roles = ir.roles?.filter((role: { name: string }) => role.name === name);
    const id = roles?.[0]?.image;
    if (roles?.length !== 1 || typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)) {
      throw new Error(`Cannot establish pinned Pumpkin image for ${name}`);
    }
    return id;
  }
  return { train_judge: image('train_judge'), final_judge: image('final_judge') };
}

const runId = /^\d{8}-\d{6}-[a-f0-9]{8}$/;

export interface FrontierPaths {
  source: string;
  config: string;
  dockerContext: string;
  cache: string;
}

export class FrontierRun {
  id?: string;
  container?: string;
  imageId?: string;
  judges?: JudgeImages;
  grants?: { trainCalls: number; trainCumulativeSeconds: number; judgeSeconds: number; callTimeoutSeconds: number; maxBytes: number };
  cleanupEvidence: { status: 'complete' | 'pending'; runIds: string[]; pendingContainers: string[] } =
    { status: 'pending', runIds: [], pendingContainers: [] };
  private closed = false;

  readonly paths: FrontierPaths;
  readonly runs: string;

  constructor(paths: FrontierPaths, runs: string) {
    this.paths = paths;
    this.runs = runs;
  }

  private pumpkin(args: string[], timeoutMs: number, signal?: AbortSignal) {
    return command('./pumpkin', args, { cwd: this.paths.source, env: { ...process.env, XDG_CACHE_HOME: this.paths.cache }, timeoutMs, signal });
  }

  private docker(args: string[], timeoutMs: number, signal?: AbortSignal, input?: Uint8Array) {
    return command('docker', ['--context', this.paths.dockerContext, ...args], { timeoutMs, signal, input });
  }

  get record() { return this.id ? join(this.runs, this.id) : undefined; }

  async start(seconds: number, signal: AbortSignal, timeoutMs = 360_000, maxEvaluations = 1): Promise<void> {
    await mkdir(this.runs, { recursive: true, mode: 0o700 });
    const start = await this.pumpkin(['run', frontierTask, '--arg', 'agent=anyswarm', '--arg', `deadline_seconds=${seconds}`,
      '--config', this.paths.config, '--runs', this.runs], timeoutMs, signal);
    const id = requireSuccess(start, 'Start official Pumpkin workflow').split(/\s+/)[0];
    if (!runId.test(id)) throw new Error('Pumpkin returned an invalid run ID');
    this.id = id;
    const started = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    while (!this.container) {
      const result = await this.docker(['container', 'ls', '--no-trunc', '--filter', `label=pumpkin.run=${id}`,
        '--filter', 'label=pumpkin.role=agent', '--format', '{{.ID}}'], 5_000, started);
      const ids = requireSuccess(result, 'Find the official agent role').split(/\s+/).filter(Boolean);
      if (ids.length > 1 || (ids.length && !/^[a-f0-9]{64}$/.test(ids[0]))) throw new Error('Ambiguous Pumpkin agent container');
      this.container = ids[0];
      if (!this.container) await delay(250, undefined, { signal: started });
    }
    this.imageId = requireSuccess(await this.docker(['inspect', '--format', '{{.Image}}', this.container], 5_000, started), 'Inspect bridge image');
    const record = this.record!;
    this.judges = await judgeImages(record);
    const ir = JSON.parse(await readFile(join(record, 'ir.json'), 'utf8'));
    const role = ir.roles?.find((role: { name: string }) => role.name === 'agent');
    const grantTrain = role?.runtime?.agent?.grants?.find((grant: { name: string }) => grant.name === 'train');
    const grantFinal = role?.runtime?.agent?.grants?.find((grant: { name: string }) => grant.name === 'final');
    if (grantTrain?.job?.target !== 'train_judge' || !(grantTrain.job.calls >= maxEvaluations) ||
        grantTrain.job.cumulative_seconds !== 12_000 || grantTrain.job.call_timeout_seconds !== grantCallTimeoutSeconds ||
        grantTrain.job.payload_max_bytes !== submissionLimit || grantFinal?.now?.payload_max_bytes !== submissionLimit ||
        grantFinal.now.body?.arguments?.finalize?.type !== 'bool' || ir.final?.target !== undefined && ir.final.target !== 'final_judge') {
      throw new Error('The Pumpkin role does not authorize the requested train budget or the pinned judge limits');
    }
    this.grants = { trainCalls: grantTrain.job.calls, trainCumulativeSeconds: grantTrain.job.cumulative_seconds,
      judgeSeconds: officialJudgeSeconds, callTimeoutSeconds: grantTrain.job.call_timeout_seconds, maxBytes: grantTrain.job.payload_max_bytes };
    const grants = await this.docker(['exec', this.container, '/bin/sh', '-eu', '-c',
      'test -w /pumpkin; exec /.pumpkin/bin/sandboxctl ops'], 5_000, started);
    const ops = JSON.parse(requireSuccess(grants, 'Check official Pumpkin grants and submission scratch space'));
    if (ops.kind !== 'ops') throw new Error('The Pumpkin role has no official grants');
  }

  private async call(name: 'train' | 'final', bytes: Uint8Array, signal: AbortSignal): Promise<PumpkinReply> {
    if (!this.container || this.closed) throw new Error('Pumpkin submission role is unavailable');
    const result = await this.docker(['exec', '-i', this.container, '/bin/sh', '-eu', '-c',
      'umask 077; file="/pumpkin/$1.tar"; shift; trap \'rm -f -- "$file"\' EXIT; cat > "$file"; name="$1"; shift; /.pumpkin/bin/sandboxctl call "$name" "$file" "$@"',
      'anyswarm-submit', randomUUID(), name, ...(name === 'final' ? ['--arg', 'finalize=true'] : [])], 15_000, signal, bytes);
    if (!result.stdout.trim()) {
      throw new Error(`Official ${name} admission is unknown: ${result.stderr.trim().slice(-320) || `exit ${result.code}`}`);
    }
    return JSON.parse(result.stdout) as PumpkinReply;
  }

  async train(bytes: Uint8Array, signal: AbortSignal, onAdmission: (job: number) => void) {
    const reply = await this.call('train', bytes, signal);
    if (reply.kind === 'refused') throw new Error(reply.message ?? 'Official train refused the candidate');
    if (reply.kind !== 'call' || !Number.isSafeInteger(reply.job)) throw new Error('Official train admission is unknown');
    const job = reply.job!;
    onAdmission(job);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(judgeTimeMs)]);
    while (true) {
      const reply = await this.docker(['exec', this.container!, '/.pumpkin/bin/sandboxctl', 'status', String(job)], 5_000, deadline);
      const state = JSON.parse(reply.stdout) as PumpkinReply;
      if (state.kind !== 'status' || state.job !== job) throw new Error('Official train status is unknown');
      if (state.state === 'completed' && state.returned) {
        const payload = { digest: `sha256:${digest(bytes)}`, size: bytes.byteLength };
        // A score can be available while Pumpkin is still releasing the job's
        // sandbox. The next admission is safe only after the recorded teardown.
        while (true) {
          const log = await readFile(join(this.record!, 'log.jsonl'), { encoding: 'utf8', signal: deadline });
          const lines = log.split('\n');
          lines.pop(); // The last line may still be in flight.
          const entries = lines.map(line => JSON.parse(line));
          const action = entries.flatMap(entry => entry.actions ?? [])
            .find(entry => entry.kind === 'start_call' && entry.grant === 'train' && entry.job === job);
          if (action?.payload?.digest !== payload.digest || action.payload.size !== payload.size) {
            throw new Error('Official train result does not match the submitted payload');
          }
          if (entries.some(({ event }) => event?.kind === 'call_torn_down' && event.job === job)) {
            return { job, returned: state.returned, payload };
          }
          await delay(250, undefined, { signal: deadline });
        }
      }
      if (state.state === 'errored') throw new Error(`Official train job ${job} failed`);
      if (state.state !== 'queued' && state.state !== 'running') throw new Error(`Official train job ${job} has an unknown status`);
      await delay(750, undefined, { signal: deadline });
    }
  }

  async finish(bytes: Uint8Array, signal: AbortSignal) {
    const sha256 = digest(bytes);
    const reply = await this.call('final', bytes, signal).catch(() => undefined);
    if (reply?.kind === 'refused') throw new Error(reply.message ?? 'Official final refused the candidate');
    // A missing acknowledgement may still have stored and locked the payload. Verify
    // the authoritative outcome against the immutable payload before crediting it.
    const { outcome, record } = await this.outcome(signal);
    const submission = outcome.agents?.find(agent => agent.role === 'agent')?.submission;
    if (outcome.state !== 'finished' || outcome.verdict?.kind !== 'returned' ||
        submission?.payload?.digest !== `sha256:${sha256}` || submission.payload.size !== bytes.byteLength || !submission.finalized) {
      throw new Error('Official final result could not be associated with the selected candidate');
    }
    return { record, submission, verdict: outcome.verdict, usage: outcome.usage ?? null, driver: outcome.driver ?? null };
  }

  async outcome(signal: AbortSignal) {
    const record = this.record;
    if (!record) throw new Error('There is no official Pumpkin run');
    await this.pumpkin(['wait', '--runs', this.runs, '--outcome', this.id!], frontierFinalTimeMs, signal);
    const outcome = JSON.parse(await readFile(join(record, 'outcome.json'), 'utf8')) as Outcome;
    this.closed = outcome.state === 'finished';
    return { outcome, record };
  }

  async close(): Promise<'complete' | 'pending'> {
    this.cleanupEvidence = { status: 'pending', runIds: [], pendingContainers: [] };
    try {
      const ids = this.id ? [this.id] : (await readdir(this.runs, { withFileTypes: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      })).filter(entry => entry.isDirectory() && runId.test(entry.name)).map(entry => entry.name);
      this.cleanupEvidence.runIds = ids;
      let confirmed = true;
      for (const id of ids) {
        const finished = this.closed || await readFile(join(this.runs, id, 'outcome.json'), 'utf8')
          .then(raw => JSON.parse(raw).state === 'finished').catch(() => false);
        const cancelled = finished || (await this.pumpkin(['cancel', '--runs', this.runs, id], 20_000).catch(() => undefined))?.code === 0;
        const remaining = await this.docker(['container', 'ls', '-a', '--no-trunc', '--filter', `label=pumpkin.run=${id}`, '--format', '{{.ID}}'], 5_000)
          .catch(() => undefined);
        if (!cancelled || remaining?.code !== 0) confirmed = false;
        if (remaining?.code === 0) this.cleanupEvidence.pendingContainers.push(...remaining.stdout.trim().split('\n').filter(Boolean));
      }
      if (confirmed && !this.cleanupEvidence.pendingContainers.length) this.cleanupEvidence.status = 'complete';
      return this.cleanupEvidence.status;
    } catch { return 'pending'; }
  }
}

export async function installBridge(source: string) {
  const file = join(source, 'lib', 'fcs.star');
  const original = await readFile(file, 'utf8');
  const role = join(source, 'lib', 'anyswarm-bridge');
  await mkdir(role, { recursive: true, mode: 0o700 });
  await writeFile(join(role, 'Dockerfile'), bridgeDockerfile);
  await writeFile(file, bridgeWorkflow(original));
}
