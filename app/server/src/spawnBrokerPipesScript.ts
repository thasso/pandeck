// The duplex handler exists only in the broker, never in its VM fallback.
export const PIPE_CHUNK_BYTES = 64 * 1024;
export const PIPE_LAUNCH_BYTES = 16 * 1024;
export const PIPE_LAUNCH_MS = 2_000;
export const PIPE_SETTLE_MS = 2_500;
export const PIPE_RUN_LIMIT = 16;

// A fresh runtime starts in / with no ambient environment, preload or target
// source. Read exactly one byte; never read ahead into the target's stdin.
const GATE_FAILURE = 125;
const GATE_SOURCE = String.raw`
try {
  const fs = require('node:fs');
  const fd = Buffer.alloc(1);
  if (fs.readSync(0, fd, 0, 1, null) !== 1 || fd[0] !== 71)
    process.exit(${GATE_FAILURE});
  const { file, args, cwd, home } = JSON.parse(process.env.PANDECK_PIPE_LAUNCH);
  // Node's native execve aborts on a syscall error. Refuse unusable paths
  // before that call; a syscall error can still occur and is a failed run.
  if (!fs.statSync(file).isFile()) process.exit(${GATE_FAILURE});
  fs.accessSync(file, fs.constants.X_OK);
  process.chdir(cwd);
  process.execve(file, [file, ...args], { HOME: home });
} catch (_) {}
process.exit(${GATE_FAILURE});
`;

export const PIPE_HANDLER_SOURCE = String.raw`(function createPipes(require, send) {
  const { spawn } = require('node:child_process');
  const { isAbsolute } = require('node:path');
  const runs = new Map();
  const chunkBytes = ${PIPE_CHUNK_BYTES};
  const launchMs = ${PIPE_LAUNCH_MS};
  let shuttingDown = false;

  function open(id, spec) {
    const refused = () => send({ pipe: 'done', id, quiet: true, failed: true, code: null, signal: null });
    const path = (s) => typeof s === 'string' && isAbsolute(s) && !s.includes('\0');
    if (runs.size >= ${PIPE_RUN_LIMIT} || typeof process.execve !== 'function' ||
        !spec || !path(spec.file) || !path(spec.cwd) || !path(spec.home) ||
        !Array.isArray(spec.args) || !spec.args.every((s) => typeof s === 'string' && !s.includes('\0')))
      return refused();
    const metadata = JSON.stringify(spec);
    if (Buffer.byteLength(metadata) > ${PIPE_LAUNCH_BYTES}) return refused();
    let child;
    try {
      const bootstrap = typeof Bun === 'undefined' ? [] : ['--no-env-file', '--config=/dev/null'];
      child = spawn(process.execPath, [...bootstrap, '-e', ${JSON.stringify(GATE_SOURCE)}], {
        cwd: '/', env: { PANDECK_PIPE_LAUNCH: metadata, NODE_V8_COVERAGE: undefined },
        detached: true, stdio: 'pipe',
      });
    } catch (_) {
      return refused();
    }
    const { pid, stdin, stdout, stderr } = child;
    if (!Number.isSafeInteger(pid) || pid <= 1) {
      child.on('error', () => {});
      for (const stream of [stdin, stdout, stderr]) {
        if (!stream) continue;
        stream.on('error', () => {});
        stream.destroy();
      }
      return refused();
    }
    const emit = (pipe, fields) => {
      if (!shuttingDown) send({ pipe, id, ...fields });
    };
    let phase = 'waiting';
    let groupGone = false;
    let exited = false;
    let failed = false;
    let discard = false;
    let escalated = false;
    let writing = false;
    let inputEnded = false;
    let code = null;
    let signal = null;
    let termTimer, checkTimer, settleTimer, drainTimer;
    const launchTimer = setTimeout(() => stop(true, true), launchMs);
    const outputs = { stdout: output(stdout, 'stdout'), stderr: output(stderr, 'stderr') };
    runs.set(id, { receive, shutdown: () => stop(true, true) });

    function signalGroup(s) {
      if (groupGone) return;
      try {
        process.kill(-pid, s);
      } catch (error) {
        if (error.code === 'ESRCH') {
          groupGone = true;
          emit('groupGone');
        }
      }
    }

    function finish(quiet) {
      if (phase === 'done') return;
      phase = 'done';
      for (const timer of [launchTimer, termTimer, checkTimer, settleTimer, drainTimer])
        clearTimeout(timer);
      runs.delete(id);
      for (const stream of [stdin, stdout, stderr]) stream?.destroy();
      emit('done', { quiet, failed, code, signal });
    }

    function completeIfQuiet() {
      if (exited && groupGone && outputs.stdout.ended && outputs.stderr.ended) finish(true);
    }

    function checkGroup() {
      if (phase === 'done') return;
      if (exited) signalGroup(0);
      if (exited && groupGone) {
        clearTimeout(settleTimer);
        completeIfQuiet();
      } else {
        checkTimer = setTimeout(checkGroup, 20);
      }
    }

    function escalate() {
      if (escalated || phase === 'done') return;
      escalated = true;
      clearTimeout(termTimer);
      // Probe first when already reaped. Never signal again after ESRCH.
      if (exited) signalGroup(0);
      signalGroup('SIGKILL');
      settleTimer = setTimeout(() => finish(false), 1_000);
      checkGroup();
    }

    function stop(now, fault) {
      if (phase === 'done') return;
      if (!discard) {
        failed = true;
        discard = true;
        if (fault) emit('fault');
        clearTimeout(launchTimer);
        phase = 'stopping';
        stdin?.destroy();
        for (const pipe of Object.values(outputs)) pipe.drain();
        if (!now && !exited) {
          signalGroup('SIGTERM');
          termTimer = setTimeout(escalate, 150);
        }
      }
      if (now || exited) escalate();
      completeIfQuiet();
    }

    function output(stream, which) {
      let credit = false;
      let ended = !stream;
      function pump() {
        if (!credit || ended || discard || !stream.readableLength) return;
        const bytes = stream.read(Math.min(chunkBytes, stream.readableLength));
        if (!bytes) return;
        credit = false;
        emit('data', { which, data: bytes.toString('base64') });
        // An exact-size read can empty an already-ended stream without
        // emitting 'end'. Drive EOF observation without consuming more bytes.
        if (!stream.readableLength) stream.read(0);
      }
      function end(normal) {
        if (ended) return;
        ended = true;
        if (normal && !discard) emit('eof', { which });
        if (!normal && !discard) stop(true, true);
        completeIfQuiet();
      }
      stream?.on('readable', pump);
      stream?.on('error', () => stop(true, true));
      stream?.once('end', () => end(true));
      stream?.once('close', () => end(false));
      return {
        get ended() { return ended; },
        credit() {
          credit = true;
          pump();
        },
        drain() {
          stream?.off('readable', pump);
          stream?.resume();
        },
      };
    }

    child.on('error', () => stop(true, true));
    stdin?.on('error', () => {
      if (!exited || writing) stop(true, true);
    });
    child.once('exit', (status, sig) => {
      if (phase === 'done') return;
      exited = true;
      failed ||= phase === 'waiting' || phase === 'admitting' || status === ${GATE_FAILURE} || sig !== null || writing;
      code = status;
      signal = sig;
      phase = 'stopping';
      clearTimeout(launchTimer);
      emit('exited');
      drainTimer = setTimeout(() => finish(false), 1_000);
      escalate();
      completeIfQuiet();
    });
    if (stdin && stdout && stderr) emit('group', { pid });
    else stop(true, true);

    function receive(m) {
      if (m.pipe === 'stop') return stop(m.force === true, false);
      if (m.pipe === 'credit') {
        if (m.which === 'stdout' || m.which === 'stderr') outputs[m.which].credit();
        return;
      }
      if (m.pipe === 'admit' && phase === 'waiting') {
        phase = 'admitting';
        stdin.write('G', (error) => {
          if (phase !== 'admitting') return;
          if (error) return stop(true, true);
          clearTimeout(launchTimer);
          phase = 'running';
          emit('active');
        });
        return;
      }
      if (phase !== 'running' || inputEnded) return;
      if (m.pipe === 'end' && !writing) {
        inputEnded = true;
        stdin.end();
      } else if (m.pipe === 'input' && !writing && typeof m.data === 'string' &&
                 m.data.length <= Math.ceil(chunkBytes / 3) * 4) {
        const bytes = Buffer.from(m.data, 'base64');
        if (!bytes.length || bytes.length > chunkBytes) return stop(true, true);
        writing = true;
        stdin.write(bytes, (error) => {
          writing = false;
          if (phase !== 'running') return;
          if (error) return stop(true, true);
          emit('written');
        });
      }
    }
  }

  return {
    handle(m) {
      if (shuttingDown) return;
      if (m.pipe === 'open') open(m.id, m.spec);
      else runs.get(m.id)?.receive(m);
    },
    shutdown(exitCode) {
      if (shuttingDown) return;
      shuttingDown = true;
      // Signal every detached group before leaving. A short deadline lets the
      // runtime reap its leaders, without waiting forever for descendants.
      for (const run of runs.values()) run.shutdown();
      if (!runs.size) process.exit(exitCode);
      setTimeout(() => process.exit(exitCode), 1_050);
    },
  };
})`;
