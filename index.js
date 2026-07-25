#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const readline = require('readline');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Single source of truth for the version reported to MCP clients.
let PKG_VERSION = '0.0.0';
try { PKG_VERSION = require('./package.json').version; } catch {}

// Parse CLI arguments
const argv = process.argv.slice(2);
const hostIdx = argv.indexOf('--host');
const HOST = hostIdx !== -1 ? argv[hostIdx + 1] : null;
if (!HOST) {
  process.stderr.write('Error: --host <hostname> is required\n');
  process.stderr.write('Usage: mcp-ssh-remote --host <hostname>\n');
  process.exit(1);
}

// --- SSH ControlMaster multiplexing ---
// Multiplexing is disabled by default because jump hosts that permit only one
// session per TCP connection cause every follow-up call to fail with
// "Session open refused by peer". Set MCP_SSH_MULTIPLEX=1 to re-enable it for
// hosts where multiplexing actually works.
const NO_MULTIPLEX = process.env.MCP_SSH_MULTIPLEX !== '1';
const CONTROL_DIR = path.join(os.tmpdir(), 'mcp-ssh-remote');
const CONTROL_PATH = path.join(CONTROL_DIR, `ctrl-${HOST}`);
const SSH_TIMEOUT = 60;
const LONG_TIMEOUT = 600; // 10 minutes for long-running commands
const MAX_BUFFER = 50 * 1024 * 1024; // 50MB cap on ssh/rsync stdout+stderr (Node default is only 1MB)

if (!NO_MULTIPLEX) {
  try { fs.mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 }); } catch {}
}

function startControlMaster() {
  if (NO_MULTIPLEX) return;
  // Check if a control socket already exists and is alive
  const check = spawnSync('ssh', ['-O', 'check', '-o', `ControlPath=${CONTROL_PATH}`, HOST],
    { encoding: 'utf8', timeout: 5000 });
  if (check.status === 0) return; // already running

  // Clean up stale socket
  try { fs.unlinkSync(CONTROL_PATH); } catch {}

  // Start a new ControlMaster in the background
  const result = spawnSync('ssh', [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${SSH_TIMEOUT}`,
    '-o', 'ControlMaster=yes',
    '-o', `ControlPath=${CONTROL_PATH}`,
    '-o', 'ControlPersist=3600',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-N', '-f',
    HOST
  ], { encoding: 'utf8', timeout: (SSH_TIMEOUT + 5) * 1000 });

  if (result.status !== 0) {
    process.stderr.write(`Warning: ControlMaster failed: ${result.stderr}\n`);
  }
}

function stopControlMaster() {
  if (NO_MULTIPLEX) return;
  spawnSync('ssh', ['-O', 'exit', '-o', `ControlPath=${CONTROL_PATH}`, HOST],
    { encoding: 'utf8', timeout: 5000 });
}

// Start multiplexed connection on boot
startControlMaster();
process.on('exit', stopControlMaster);
process.on('SIGINT', () => { stopControlMaster(); process.exit(0); });
process.on('SIGTERM', () => { stopControlMaster(); process.exit(0); });

function sshArgs() {
  if (NO_MULTIPLEX) {
    return [
      '-o', 'BatchMode=yes',
      '-o', `ConnectTimeout=${SSH_TIMEOUT}`,
      '-o', 'ControlMaster=no',
      '-o', 'ControlPath=none',
      HOST
    ];
  }
  return [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${SSH_TIMEOUT}`,
    '-o', `ControlPath=${CONTROL_PATH}`,
    '-o', 'ControlMaster=auto',
    HOST
  ];
}

function ensureConnection() {
  if (NO_MULTIPLEX) return;
  const check = spawnSync('ssh', ['-O', 'check', '-o', `ControlPath=${CONTROL_PATH}`, HOST],
    { encoding: 'utf8', timeout: 5000 });
  if (check.status !== 0) {
    process.stderr.write('ControlMaster dead, reconnecting...\n');
    startControlMaster();
  }
}

function rsyncSshOption() {
  const base = `ssh -o BatchMode=yes -o ConnectTimeout=${SSH_TIMEOUT}`;
  return NO_MULTIPLEX
    ? `${base} -o ControlMaster=no -o ControlPath=none`
    : `${base} -o ControlPath=${CONTROL_PATH} -o ControlMaster=auto`;
}

// Single spawnSync wrapper: every ssh call goes through here so they share the
// 50MB maxBuffer (Node's 1MB default truncates large reads/log tails) and the
// optional stdin pipe (used to avoid ARG_MAX limits on writes).
function spawnSsh(wrappedCmd, { input, timeout } = {}) {
  const opts = { encoding: 'utf8', timeout: (timeout + 5) * 1000, maxBuffer: MAX_BUFFER };
  if (input !== undefined) opts.input = input;
  return spawnSync('ssh', [...sshArgs(), wrappedCmd], opts);
}

// Run a remote command in a login shell (sources ~/.bashrc, /etc/profile.d — Slurm,
// conda, etc.), retrying once on ETIMEDOUT in case the ControlMaster dropped mid-flight.
function runSsh(remoteCmd, { input, timeout = SSH_TIMEOUT } = {}) {
  ensureConnection();
  const wrappedCmd = `bash -l -c ${shellQuote(remoteCmd)}`;
  let result = spawnSsh(wrappedCmd, { input, timeout });
  if (result.error?.code === 'ETIMEDOUT') {
    process.stderr.write('SSH timed out, retrying after reconnect...\n');
    startControlMaster();
    result = spawnSsh(wrappedCmd, { input, timeout });
  }
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? -1,
    error: result.error?.message ?? null
  };
}

function ssh(remoteCmd, timeout = SSH_TIMEOUT) {
  return runSsh(remoteCmd, { timeout });
}

// Pipe content via stdin to avoid ARG_MAX limits (inherits the same retry + maxBuffer).
function sshWithStdin(remoteCmd, stdinData, timeout = SSH_TIMEOUT) {
  return runSsh(remoteCmd, { input: stdinData, timeout });
}

// Quote a string as a single shell token; shares safePath's single-quote escaping.
function shellQuote(s) {
  return "'" + safePath(s) + "'";
}

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function safePath(p) {
  return p.replace(/'/g, "'\\''");
}

// Coerce a client-supplied value to a bounded integer. MCP clients may send
// strings for "number" fields and these land in unquoted shell positions
// (head -n, tail -n, du --max-depth), so they must never reach the shell raw.
function safeInt(v, fallback, min = 0, max = 1e9) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

// Quote any client-supplied scalar as a single shell token. Job IDs and
// partitions are declared as strings and would otherwise be interpolated bare.
function q(v) {
  return shellQuote(String(v ?? ''));
}

// Remote scratch directory for run_python artifacts. It must live on shared
// storage: the batch script executes on a compute node, whose /tmp is usually
// node-local tmpfs, so anything written here from the login node would be
// invisible to the job (and its logs invisible to us afterwards).
let REMOTE_TMP = null;
function remoteTmpDir() {
  if (REMOTE_TMP) return REMOTE_TMP;
  if (process.env.MCP_REMOTE_TMP) {
    REMOTE_TMP = process.env.MCP_REMOTE_TMP.replace(/\/+$/, '');
    return REMOTE_TMP;
  }
  const r = ssh('echo "$HOME"', 15);
  const home = (r.stdout || '').trim().split('\n').pop();
  REMOTE_TMP = home && home.startsWith('/') ? `${home}/.mcp-ssh-remote/tmp` : '/tmp';
  return REMOTE_TMP;
}

const TOOLS = [
  {
    name: 'execute_command',
    description: `Run a shell command on ${HOST} and return stdout/stderr`,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        timeout: { type: 'number', description: 'Timeout in seconds (default 60, max 600)' }
      },
      required: ['command']
    }
  },
  {
    name: 'read_file',
    description: `Read the contents of a file on ${HOST}. Supports offset/limit for large files.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the remote file' },
        offset: { type: 'number', description: 'Start reading from this line number (1-based)' },
        limit: { type: 'number', description: 'Maximum number of lines to read' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: `Write text content to a file on ${HOST} (creates parent dirs if needed)`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the remote file' },
        content: { type: 'string', description: 'Content to write' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'edit_file',
    description: `Replace a unique string in a file on ${HOST}. old_string must match exactly once.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the remote file' },
        old_string: { type: 'string', description: 'The exact text to find (must be unique in the file)' },
        new_string: { type: 'string', description: 'The replacement text' }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  {
    name: 'list_directory',
    description: `List files in a directory on ${HOST}`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to directory' }
      },
      required: ['path']
    }
  },
  {
    name: 'grep_files',
    description: `Search file contents on ${HOST} using grep. Returns matching lines with file paths and line numbers.`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern to search for' },
        path: { type: 'string', description: 'Directory or file to search in' },
        include: { type: 'string', description: 'Glob pattern to filter files (e.g. "*.py")' },
        max_results: { type: 'number', description: 'Maximum number of matching lines (default 100)' },
        case_insensitive: { type: 'boolean', description: 'Case insensitive search (default false)' }
      },
      required: ['pattern', 'path']
    }
  },
  {
    name: 'glob_files',
    description: `Find files by glob pattern on ${HOST}`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (e.g. "**/*.py")' },
        path: { type: 'string', description: 'Base directory to search from' }
      },
      required: ['pattern', 'path']
    }
  },
  // --- Slurm tools ---
  {
    name: 'slurm_status',
    description: `Show Slurm job queue for current user on ${HOST}. Lists running and pending jobs.`,
    inputSchema: {
      type: 'object',
      properties: {
        all_users: { type: 'boolean', description: 'Show jobs from all users (default: current user only)' }
      }
    }
  },
  {
    name: 'slurm_submit',
    description: `Submit a Slurm batch job on ${HOST}. Provide either a script path or inline script content.`,
    inputSchema: {
      type: 'object',
      properties: {
        script_path: { type: 'string', description: 'Absolute path to an existing .sh script to submit' },
        script_content: { type: 'string', description: 'Inline bash script content (will be written to a temp file and submitted)' },
        partition: { type: 'string', description: 'Slurm partition (e.g. gpu31, gpu33)' },
        job_name: { type: 'string', description: 'Job name' },
        gpus: { type: 'number', description: 'Number of GPUs to request' },
        nodes: { type: 'number', description: 'Number of nodes' },
        time: { type: 'string', description: 'Time limit (e.g. "24:00:00")' },
        extra_args: { type: 'string', description: 'Additional sbatch arguments (e.g. "--mem=64G --cpus-per-task=8")' }
      }
    }
  },
  {
    name: 'slurm_cancel',
    description: `Cancel a Slurm job on ${HOST}`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Slurm job ID to cancel' }
      },
      required: ['job_id']
    }
  },
  {
    name: 'slurm_job_info',
    description: `Get detailed info about a Slurm job on ${HOST} (running, pending, or recently completed)`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Slurm job ID' }
      },
      required: ['job_id']
    }
  },
  {
    name: 'slurm_log',
    description: `Read the stdout/stderr log of a Slurm job on ${HOST}. Shows the tail by default.`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Slurm job ID' },
        lines: { type: 'number', description: 'Number of lines from the end (default 100)' },
        stderr: { type: 'boolean', description: 'Read stderr log instead of stdout (default false)' }
      },
      required: ['job_id']
    }
  },
  // --- Sync tools ---
  {
    name: 'rsync_to_remote',
    description: `Rsync a local file or directory to ${HOST}. Uses the same SSH connection (bastion-aware).`,
    inputSchema: {
      type: 'object',
      properties: {
        local_path: { type: 'string', description: 'Local file or directory to sync from' },
        remote_path: { type: 'string', description: 'Remote file or directory to sync to' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Patterns to exclude (e.g. ["__pycache__", ".git", "*.pyc", "wandb"])' },
        dry_run: { type: 'boolean', description: 'Preview changes without syncing (default false)' },
        delete: { type: 'boolean', description: 'Delete remote files not present locally (default false)' }
      },
      required: ['local_path', 'remote_path']
    }
  },
  {
    name: 'git_pull_remote',
    description: `Pull latest git changes in a remote directory on ${HOST}`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Remote git repo directory' },
        branch: { type: 'string', description: 'Branch to pull (default: current)' }
      },
      required: ['path']
    }
  },
  {
    name: 'rsync_from_remote',
    description: `Rsync a remote file or directory from ${HOST} to local. Uses the same SSH connection (bastion-aware).`,
    inputSchema: {
      type: 'object',
      properties: {
        remote_path: { type: 'string', description: 'Remote file or directory to sync from (files auto-detected by extension)' },
        local_path: { type: 'string', description: 'Local file or directory to sync to' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Patterns to exclude (e.g. ["__pycache__", ".git", "*.pyc"])' },
        dry_run: { type: 'boolean', description: 'Preview changes without syncing (default false)' },
        delete: { type: 'boolean', description: 'Delete local files not present on remote (default false)' }
      },
      required: ['remote_path', 'local_path']
    }
  },
  {
    name: 'slurm_array_summary',
    description: `Get a concise summary of a Slurm array job on ${HOST}: completed/running/pending/failed counts, failed task IDs, and elapsed times.`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Slurm array job ID (e.g. "12345678")' }
      },
      required: ['job_id']
    }
  },
  {
    name: 'tail_file',
    description: `Read the last N lines of a file on ${HOST}. Useful for monitoring growing log files.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the remote file' },
        lines: { type: 'number', description: 'Number of lines from the end (default 50)' }
      },
      required: ['path']
    }
  },
  {
    name: 'disk_usage',
    description: `Check disk usage of a file or directory on ${HOST}. Returns human-readable sizes.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to file or directory' },
        max_depth: { type: 'number', description: 'Max directory depth to report (default: top-level summary only)' }
      },
      required: ['path']
    }
  },
  {
    name: 'run_python',
    description: `Run a Python script on ${HOST} via a quick Slurm job. Automatically handles conda activation, submits the job, polls until completion, and returns stdout/stderr. Ideal for data analysis tasks that need packages (pandas, scipy, etc.) without SSH timeout issues.`,
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Python code to execute' },
        conda_env: { type: 'string', description: 'Conda environment to activate (default: jc_py311)' },
        conda_sh: { type: 'string', description: 'Path to conda.sh to source (overrides MCP_CONDA_SH env; auto-discovered if omitted)' },
        partition: { type: 'string', description: 'Slurm partition (default: gpu31)' },
        working_dir: { type: 'string', description: 'Working directory for the script (default: home dir)' },
        timeout: { type: 'number', description: 'Max seconds to wait for job completion (default: 300)' },
        mem: { type: 'string', description: 'Memory allocation (default: 8G)' },
        cpus: { type: 'number', description: 'Number of CPUs (default: 2)' },
        time_limit: { type: 'string', description: 'Slurm time limit (default: 0:10:00)' }
      },
      required: ['code']
    }
  },
  {
    name: 'slurm_resubmit_failed',
    description: `Identify failed tasks in a Slurm array job on ${HOST} and resubmit only those tasks. Returns the new job ID.`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Original Slurm array job ID' },
        script_path: { type: 'string', description: 'Path to the original .slurm script to resubmit' },
        extra_args: { type: 'string', description: 'Additional sbatch arguments for the resubmission' }
      },
      required: ['job_id', 'script_path']
    }
  }
];

function handleToolCall(name, args) {
  // --- execute_command ---
  if (name === 'execute_command') {
    const timeout = Math.min(args.timeout || SSH_TIMEOUT, LONG_TIMEOUT);
    const r = ssh(args.command, timeout);
    if (r.error)
      return { content: [{ type: 'text', text: `ERROR: ${r.error}\nstderr: ${r.stderr}` }], isError: true };
    const body = r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : '');
    // Surface the remote exit code so a non-zero exit isn't mistaken for success.
    const text = r.status !== 0 ? `[exit ${r.status}]\n${body}` : body;
    return { content: [{ type: 'text', text: text || '(no output)' }], isError: r.status !== 0 };
  }

  // --- read_file ---
  if (name === 'read_file') {
    const sp = safePath(args.path);
    const offset = args.offset != null ? safeInt(args.offset, 1, 1) : null;
    const limit = args.limit != null ? safeInt(args.limit, 2000, 1) : null;
    let cmd;
    if (offset && limit) {
      cmd = `sed -n '${offset},${offset + limit - 1}p' '${sp}' | cat -n`;
    } else if (offset) {
      cmd = `tail -n +${offset} '${sp}' | cat -n`;
    } else if (limit) {
      cmd = `head -n ${limit} '${sp}' | cat -n`;
    } else {
      cmd = `cat -n '${sp}'`;
    }
    const r = ssh(cmd, 60);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error reading file: ${r.stderr || r.error}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout }] };
  }

  // --- write_file ---
  if (name === 'write_file') {
    const sp = safePath(args.path);
    const dir = safePath(path.posix.dirname(args.path));
    // Pipe via stdin to handle large files and special characters
    const r = sshWithStdin(`mkdir -p '${dir}' && cat > '${sp}'`, args.content, 120);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error writing file: ${r.stderr || r.error}` }], isError: true };
    return { content: [{ type: 'text', text: `Written to ${args.path}` }] };
  }

  // --- edit_file ---
  if (name === 'edit_file') {
    // The path travels in the stdin payload rather than being interpolated into
    // the program text: a double-quoted `python3 -c "..."` still lets the remote
    // shell expand $, backticks and backslashes, which silently rewrites any
    // path containing them. Count and replace happen in one pass so the
    // uniqueness check can't race a concurrent write.
    const payload = JSON.stringify({ path: args.path, old: args.old_string, new: args.new_string });
    const program = [
      'import sys, json',
      'd = json.load(sys.stdin)',
      'p = d["path"]',
      'with open(p, "r", encoding="utf-8", errors="surrogateescape") as f: content = f.read()',
      'n = content.count(d["old"])',
      'if n != 1:',
      '    print("COUNT:%d" % n)',
      '    sys.exit(0)',
      'with open(p, "w", encoding="utf-8", errors="surrogateescape") as f: f.write(content.replace(d["old"], d["new"], 1))',
      'print("OK")'
    ].join('\n');
    const editR = sshWithStdin(`python3 -c ${shellQuote(program)}`, payload, 30);

    if (editR.error || editR.status !== 0)
      return { content: [{ type: 'text', text: `Error editing file: ${editR.stderr || editR.error}` }], isError: true };

    const out = editR.stdout.trim();
    const countMatch = out.match(/^COUNT:(\d+)$/m);
    if (countMatch) {
      const count = parseInt(countMatch[1], 10);
      if (count === 0)
        return { content: [{ type: 'text', text: `Error: old_string not found in ${args.path}` }], isError: true };
      return { content: [{ type: 'text', text: `Error: old_string found ${count} times in ${args.path} (must be unique)` }], isError: true };
    }
    if (!/^OK$/m.test(out))
      return { content: [{ type: 'text', text: `Error editing file: unexpected output: ${out || editR.stderr}` }], isError: true };
    return { content: [{ type: 'text', text: `Edited ${args.path}` }] };
  }

  // --- list_directory ---
  if (name === 'list_directory') {
    const sp = safePath(args.path);
    const r = ssh(`ls -la '${sp}'`);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error listing directory: ${r.stderr || r.error}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout }] };
  }

  // --- grep_files ---
  if (name === 'grep_files') {
    const sp = safePath(args.path);
    const maxResults = safeInt(args.max_results, 100, 1, 10000);
    const flags = ['-rn', '--color=never'];
    if (args.case_insensitive) flags.push('-i');
    if (args.include) flags.push(`--include='${safePath(args.include)}'`);
    // Report grep's own status, not head's. A plain pipeline always exits with
    // head's status (~always 0), which hid real failures like a missing path
    // behind "No matches found". 141 = grep killed by SIGPIPE once head had
    // taken its quota, which means the output was simply truncated.
    const r = ssh(
      `grep ${flags.join(' ')} '${safePath(args.pattern)}' '${sp}' | head -n ${maxResults}; exit \${PIPESTATUS[0]}`,
      60);
    if (r.error)
      return { content: [{ type: 'text', text: `Error: ${r.error}` }], isError: true };
    if (r.status === 1)
      return { content: [{ type: 'text', text: 'No matches found.' }] };
    if (r.status !== 0 && r.status !== 141)
      return { content: [{ type: 'text', text: `Error: ${r.stderr || r.stdout || `grep exited ${r.status}`}` }], isError: true };
    const truncated = r.status === 141 ? `\n[truncated at ${maxResults} matches]` : '';
    return { content: [{ type: 'text', text: (r.stdout || 'No matches found.') + truncated }] };
  }

  // --- glob_files ---
  if (name === 'glob_files') {
    const sp = safePath(args.path);
    const pattern = safePath(args.pattern);
    const r = ssh(`find '${sp}' -path '${pattern}' -type f 2>/dev/null | head -n 200`, 60);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error: ${r.stderr || r.error}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout || 'No files found.' }] };
  }

  // --- slurm_status ---
  if (name === 'slurm_status') {
    const userFlag = args.all_users ? '' : '-u $USER';
    const r = ssh(`squeue ${userFlag} -o "%.10i %.12P %.30j %.8u %.2t %.12M %.6D %R" 2>&1`, 30);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error: ${r.error || r.stdout || r.stderr}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout + (r.stderr ? `\n${r.stderr}` : '') }] };
  }

  // --- slurm_submit ---
  if (name === 'slurm_submit') {
    let scriptPath = args.script_path;

    // If inline content provided, write it to a temp file
    if (!scriptPath && args.script_content) {
      const tmpPath = `/tmp/mcp_sbatch_${Date.now()}.sh`;
      const writeR = sshWithStdin(`cat > '${tmpPath}' && chmod +x '${tmpPath}'`, args.script_content, 15);
      if (writeR.error || writeR.status !== 0)
        return { content: [{ type: 'text', text: `Error writing script: ${writeR.stderr || writeR.error}` }], isError: true };
      scriptPath = tmpPath;
    }

    if (!scriptPath)
      return { content: [{ type: 'text', text: 'Error: provide either script_path or script_content' }], isError: true };

    const sbatchArgs = [];
    if (args.partition) sbatchArgs.push(`-p ${q(args.partition)}`);
    if (args.job_name) sbatchArgs.push(`-J ${q(args.job_name)}`);
    if (args.gpus) sbatchArgs.push(`--gres=gpu:${safeInt(args.gpus, 1, 1, 64)}`);
    if (args.nodes) sbatchArgs.push(`-N ${safeInt(args.nodes, 1, 1, 1024)}`);
    if (args.time) sbatchArgs.push(`-t ${q(args.time)}`);
    // extra_args stays raw on purpose: callers use it to pass arbitrary sbatch flags.
    if (args.extra_args) sbatchArgs.push(args.extra_args);

    const r = ssh(`sbatch ${sbatchArgs.join(' ')} '${safePath(scriptPath)}' 2>&1`, 30);
    // Treat as success only if sbatch actually accepted the job.
    if (r.error || r.status !== 0 || !/Submitted batch job \d+/.test(r.stdout))
      return { content: [{ type: 'text', text: `sbatch failed: ${r.error || r.stdout || r.stderr || '(no output)'}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout + (r.stderr ? `\n${r.stderr}` : '') }] };
  }

  // --- slurm_cancel ---
  if (name === 'slurm_cancel') {
    const r = ssh(`scancel ${q(args.job_id)} 2>&1`, 15);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error cancelling job ${args.job_id}: ${r.error || r.stdout || r.stderr}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout || `Cancelled job ${args.job_id}` }] };
  }

  // --- slurm_job_info ---
  if (name === 'slurm_job_info') {
    const r = ssh(`scontrol show job ${q(args.job_id)} 2>&1`, 15);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error: ${r.error || r.stdout || r.stderr}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout + (r.stderr ? `\n${r.stderr}` : '') }] };
  }

  // --- slurm_log ---
  if (name === 'slurm_log') {
    const lines = safeInt(args.lines, 100, 1, 100000);
    // First find the log file path from job info
    const infoR = ssh(`scontrol show job ${q(args.job_id)} 2>&1`, 15);
    if (infoR.error)
      return { content: [{ type: 'text', text: `Error: ${infoR.error}` }], isError: true };

    const field = args.stderr ? 'StdErr' : 'StdOut';
    const match = infoR.stdout.match(new RegExp(`${field}=(.+?)(?:\\s|$)`));
    if (!match)
      return { content: [{ type: 'text', text: `Could not find ${field} path for job ${args.job_id}. Job info:\n${infoR.stdout}` }] };

    const logPath = match[1].trim();
    const r = ssh(`tail -n ${lines} '${safePath(logPath)}' 2>&1`, 60);
    if (r.error)
      return { content: [{ type: 'text', text: `Error reading log: ${r.error}` }], isError: true };
    return { content: [{ type: 'text', text: `=== ${field}: ${logPath} (last ${lines} lines) ===\n${r.stdout}` }] };
  }

  // --- rsync_to_remote ---
  if (name === 'rsync_to_remote') {
    // Detect if local_path is a file (don't append '/' for files)
    let localIsFile = false;
    try { localIsFile = fs.statSync(args.local_path).isFile(); } catch {}
    const localPath = localIsFile ? args.local_path : (args.local_path.endsWith('/') ? args.local_path : args.local_path + '/');
    // For file-to-file sync, remote_path is the destination file path (no trailing slash)
    const remoteDest = `${HOST}:${args.remote_path}`;

    const rsyncArgs = [
      '-avz',
      '-e', rsyncSshOption()
    ];

    if (args.dry_run) rsyncArgs.push('--dry-run');
    if (args.delete) rsyncArgs.push('--delete');
    if (args.exclude) {
      for (const pattern of args.exclude) {
        rsyncArgs.push('--exclude', pattern);
      }
    }
    rsyncArgs.push(localPath, remoteDest);

    const result = spawnSync('rsync', rsyncArgs, {
      encoding: 'utf8',
      timeout: LONG_TIMEOUT * 1000,
      maxBuffer: 50 * 1024 * 1024
    });

    if (result.error)
      return { content: [{ type: 'text', text: `Error: ${result.error.message}` }], isError: true };
    if (result.status !== 0)
      return { content: [{ type: 'text', text: `rsync failed (exit ${result.status}):\n${result.stderr}` }], isError: true };

    const prefix = args.dry_run ? '[DRY RUN] ' : '';
    return { content: [{ type: 'text', text: `${prefix}Synced ${args.local_path} → ${HOST}:${args.remote_path}\n${result.stdout}` }] };
  }

  // --- git_pull_remote ---
  if (name === 'git_pull_remote') {
    const sp = safePath(args.path);
    const branch = args.branch ? ` origin ${args.branch}` : '';
    const r = ssh(`cd '${sp}' && git pull${branch} 2>&1`, 60);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `git pull failed: ${r.error || r.stdout || r.stderr}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout + (r.stderr ? `\n${r.stderr}` : '') }] };
  }

  // --- rsync_from_remote ---
  if (name === 'rsync_from_remote') {
    // Detect if remote_path looks like a file (no trailing slash, has an extension)
    // For directory sync, append '/'; for file sync, keep path as-is
    const remoteIsFile = !args.remote_path.endsWith('/') && /\.[^/]+$/.test(args.remote_path);
    const remoteSrc = remoteIsFile ? `${HOST}:${args.remote_path}` : `${HOST}:${args.remote_path.endsWith('/') ? args.remote_path : args.remote_path + '/'}`;
    const localDest = remoteIsFile ? args.local_path : (args.local_path.endsWith('/') ? args.local_path : args.local_path + '/');

    const rsyncArgs = [
      '-avz',
      '-e', rsyncSshOption()
    ];

    if (args.dry_run) rsyncArgs.push('--dry-run');
    if (args.delete) rsyncArgs.push('--delete');
    if (args.exclude) {
      for (const pattern of args.exclude) {
        rsyncArgs.push('--exclude', pattern);
      }
    }
    rsyncArgs.push(remoteSrc, localDest);

    const result = spawnSync('rsync', rsyncArgs, {
      encoding: 'utf8',
      timeout: LONG_TIMEOUT * 1000,
      maxBuffer: 50 * 1024 * 1024
    });

    if (result.error)
      return { content: [{ type: 'text', text: `Error: ${result.error.message}` }], isError: true };
    if (result.status !== 0)
      return { content: [{ type: 'text', text: `rsync failed (exit ${result.status}):\n${result.stderr}` }], isError: true };

    const prefix = args.dry_run ? '[DRY RUN] ' : '';
    return { content: [{ type: 'text', text: `${prefix}Synced ${HOST}:${args.remote_path} → ${args.local_path}\n${result.stdout}` }] };
  }

  // --- slurm_array_summary ---
  if (name === 'slurm_array_summary') {
    const jobId = args.job_id;
    // Get per-task status via sacct (works for running and completed jobs)
    const r = ssh(`sacct -j ${q(jobId)} --format=JobID%30,State%20,ExitCode%10,Elapsed%12,NodeList%15 --noheader --parsable2 2>&1`, 30);
    if (r.error)
      return { content: [{ type: 'text', text: `Error: ${r.error}` }], isError: true };

    const lines = r.stdout.trim().split('\n').filter(l => l.trim());
    // Parse only array task lines (e.g. "12345_1") — skip .batch/.extern sub-steps
    const tasks = [];
    for (const line of lines) {
      const parts = line.split('|');
      if (parts.length < 5) continue;
      const id = parts[0].trim();
      // Match "JOBID_TASKID" but not "JOBID_TASKID.batch" or "JOBID_TASKID.extern"
      if (!id.includes('_') || id.includes('.')) continue;
      const taskMatch = id.match(/_(\d+)$/);
      if (!taskMatch) continue;
      tasks.push({
        taskId: parseInt(taskMatch[1], 10),
        state: parts[1].trim(),
        exitCode: parts[2].trim(),
        elapsed: parts[3].trim(),
        node: parts[4].trim()
      });
    }

    if (tasks.length === 0) {
      // Fallback: maybe it's still pending as a batch, check squeue
      const sq = ssh(`squeue -j ${q(jobId)} -o "%.10i %.2t %.12M %R" --noheader 2>&1`, 15);
      return { content: [{ type: 'text', text: `No completed/running task data from sacct.\nsqueue:\n${sq.stdout || '(no output)'}` }] };
    }

    // Tally states
    const counts = {};
    const failed = [];
    for (const t of tasks) {
      const s = t.state.replace(/\s+/g, '');
      counts[s] = (counts[s] || 0) + 1;
      if (s === 'FAILED' || s === 'TIMEOUT' || s === 'OUT_OF_MEMORY' || s === 'CANCELLED')
        failed.push(t);
    }

    // Elapsed time range
    const elapsedVals = tasks.filter(t => t.elapsed && t.elapsed !== '').map(t => t.elapsed);

    let summary = `Array job ${jobId}: ${tasks.length} tasks\n`;
    summary += `\nStatus breakdown:\n`;
    for (const [state, count] of Object.entries(counts).sort()) {
      summary += `  ${state}: ${count}\n`;
    }

    if (elapsedVals.length > 0) {
      elapsedVals.sort();
      summary += `\nElapsed: ${elapsedVals[0]} — ${elapsedVals[elapsedVals.length - 1]}\n`;
    }

    if (failed.length > 0) {
      summary += `\nFailed/problematic tasks:\n`;
      for (const t of failed) {
        summary += `  task ${t.taskId}: ${t.state} (exit ${t.exitCode}) elapsed ${t.elapsed} node ${t.node}\n`;
      }
      summary += `\nFailed task IDs: ${failed.map(t => t.taskId).join(',')}\n`;
    }

    return { content: [{ type: 'text', text: summary }] };
  }

  // --- tail_file ---
  if (name === 'tail_file') {
    const sp = safePath(args.path);
    const lines = safeInt(args.lines, 50, 1, 100000);
    const r = ssh(`tail -n ${lines} '${sp}' 2>&1`, 60);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error reading file: ${r.stderr || r.error}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout }] };
  }

  // --- disk_usage ---
  if (name === 'disk_usage') {
    const sp = safePath(args.path);
    let cmd;
    if (args.max_depth != null) {
      cmd = `du -h --max-depth=${safeInt(args.max_depth, 1, 0, 20)} '${sp}' 2>&1`;
    } else {
      cmd = `du -sh '${sp}' 2>&1`;
    }
    const r = ssh(cmd, 60);
    if (r.error || r.status !== 0)
      return { content: [{ type: 'text', text: `Error: ${r.stderr || r.error}` }], isError: true };
    return { content: [{ type: 'text', text: r.stdout }] };
  }

  // --- run_python ---
  if (name === 'run_python') {
    const condaEnv = args.conda_env || 'jc_py311';
    const partition = args.partition || 'gpu31';
    const workDir = args.working_dir || '';
    const maxWait = Math.min(safeInt(args.timeout, 300, 1), 600);
    const mem = args.mem || '8G';
    const cpus = safeInt(args.cpus, 2, 1, 256);
    const timeLimit = args.time_limit || '0:10:00';

    // Artifacts must sit on shared storage, not /tmp: the batch script runs on a
    // compute node whose /tmp is typically node-local tmpfs, so a script staged
    // here would be missing there and its logs would be unreadable from here.
    const tmpDir = remoteTmpDir();
    const ts = Date.now();
    const pyPath = `${tmpDir}/mcp_py_${ts}.py`;
    const outPath = `${tmpDir}/mcp_py_${ts}.out`;
    const errPath = `${tmpDir}/mcp_py_${ts}.err`;

    // Write Python code to temp file
    const writeR = sshWithStdin(`mkdir -p '${safePath(tmpDir)}' && cat > '${safePath(pyPath)}'`, args.code, 15);
    if (writeR.error || writeR.status !== 0)
      return { content: [{ type: 'text', text: `Error writing script: ${writeR.stderr || writeR.error}` }], isError: true };

    // Build and write the Slurm wrapper script.
    // Conda bootstrap: explicit arg > env var > auto-discovery via `command -v conda`.
    // Falls back to failing fast inside the job if none can be found.
    const cdLine = workDir ? `cd '${safePath(workDir)}'` : '';
    const condaSh = args.conda_sh || process.env.MCP_CONDA_SH || '';
    const condaInit = condaSh
      ? `source '${safePath(condaSh)}'`
      : `if command -v conda >/dev/null 2>&1; then
  source "$(conda info --base)/etc/profile.d/conda.sh"
else
  echo "run_python: could not locate conda; set conda_sh arg or MCP_CONDA_SH env" >&2
  exit 127
fi`;
    const slurmScript = `#!/bin/bash
#SBATCH --job-name=mcp_py
#SBATCH --output=${outPath}
#SBATCH --error=${errPath}
#SBATCH --nodes=1 --ntasks=1 --cpus-per-task=${cpus} --mem=${mem}
#SBATCH --time=${timeLimit}
#SBATCH -p ${partition}
${cdLine}
${condaInit}
conda activate ${condaEnv}
python3 '${safePath(pyPath)}'
`;
    const scriptPath = `${tmpDir}/mcp_py_${ts}.sh`;
    const writeS = sshWithStdin(`cat > '${safePath(scriptPath)}' && chmod +x '${safePath(scriptPath)}'`, slurmScript, 15);
    if (writeS.error || writeS.status !== 0)
      return { content: [{ type: 'text', text: `Error writing Slurm script: ${writeS.stderr || writeS.error}` }], isError: true };

    // Submit
    const subR = ssh(`sbatch '${safePath(scriptPath)}' 2>&1`, 30);
    if (subR.error || !subR.stdout.includes('Submitted'))
      return { content: [{ type: 'text', text: `Submission failed: ${subR.stdout || ''} ${subR.stderr || subR.error || ''}` }], isError: true };

    const jobId = subR.stdout.match(/Submitted batch job (\d+)/)?.[1];
    if (!jobId)
      return { content: [{ type: 'text', text: `Could not parse job ID: ${subR.stdout}` }], isError: true };

    // Poll until completion
    const TERMINAL_STATES = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT', 'OUT_OF_MEMORY', 'NODE_FAIL'];
    const startTime = Date.now();
    let state = 'PENDING';
    let reachedTerminal = false;

    while (Date.now() - startTime < maxWait * 1000) {
      const stateR = ssh(`sacct -j ${q(jobId)} --format=State%20 --noheader --parsable2 2>&1 | head -1`, 15);
      if (stateR.stdout) {
        state = stateR.stdout.trim();
        // sacct renders some states with a suffix (e.g. "CANCELLED by 1000"); match the base word.
        if (TERMINAL_STATES.includes(state.split(' ')[0])) { reachedTerminal = true; break; }
      }
      // Sleep via shell to avoid Node blocking issues
      spawnSync('sleep', ['3'], { timeout: 5000 });
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);

    // If the wait budget expired while the job is still pending/running, leave
    // all temp artifacts in place so Slurm can finish consuming them and the
    // user can inspect logs later. Return a live job handle.
    if (!reachedTerminal) {
      const header = `Job ${jobId} ${state || 'RUNNING'} (timeout after ${elapsed}s, still active)`;
      const hint = `Artifacts preserved on ${HOST}:\n  script: ${scriptPath}\n  stdout: ${outPath}\n  stderr: ${errPath}\n  code:   ${pyPath}\nUse slurm_status / slurm_log / slurm_cancel to follow up.`;
      // A job that outran the wait budget but is still running has NOT failed — this is
      // an informational live-job handle, not an error.
      return { content: [{ type: 'text', text: `${header}\n\n${hint}` }] };
    }

    // Terminal state reached — safe to read and clean up.
    const outR = ssh(`cat '${safePath(outPath)}' 2>/dev/null`, 30);
    const errR = ssh(`cat '${safePath(errPath)}' 2>/dev/null`, 30);
    ssh(`rm -f '${safePath(pyPath)}' '${safePath(scriptPath)}' '${safePath(outPath)}' '${safePath(errPath)}' 2>/dev/null`, 10);

    const stdout = outR.stdout || '(no output)';
    const stderr = errR.stdout || '';
    const header = `Job ${jobId} ${state} (${elapsed}s)`;

    if (state !== 'COMPLETED') {
      return { content: [{ type: 'text', text: `${header}\n\nstdout:\n${stdout}\n\nstderr:\n${stderr}` }], isError: true };
    }

    return { content: [{ type: 'text', text: stderr ? `${header}\n${stdout}\n[stderr]\n${stderr}` : `${header}\n${stdout}` }] };
  }

  // --- slurm_resubmit_failed ---
  if (name === 'slurm_resubmit_failed') {
    const jobId = args.job_id;
    // Get failed task IDs via sacct
    const r = ssh(`sacct -j ${q(jobId)} --format=JobID%30,State%20 --noheader --parsable2 2>&1`, 30);
    if (r.error)
      return { content: [{ type: 'text', text: `Error: ${r.error}` }], isError: true };

    const lines = r.stdout.trim().split('\n').filter(l => l.trim());
    const failedIds = [];
    for (const line of lines) {
      const parts = line.split('|');
      if (parts.length < 2) continue;
      const id = parts[0].trim();
      const state = parts[1].trim().replace(/\s+/g, '');
      if (!id.includes('_') || id.includes('.')) continue;
      const taskMatch = id.match(/_(\d+)$/);
      if (!taskMatch) continue;
      if (state === 'FAILED' || state === 'TIMEOUT' || state === 'OUT_OF_MEMORY' || state === 'CANCELLED')
        failedIds.push(parseInt(taskMatch[1], 10));
    }

    if (failedIds.length === 0)
      return { content: [{ type: 'text', text: `No failed tasks found in job ${jobId}. Nothing to resubmit.` }] };

    const arraySpec = failedIds.sort((a, b) => a - b).join(',');
    const sp = safePath(args.script_path);
    const extra = args.extra_args ? ` ${args.extra_args}` : '';
    const submitR = ssh(`sbatch --array=${arraySpec}${extra} '${sp}' 2>&1`, 30);
    if (submitR.error)
      return { content: [{ type: 'text', text: `Error submitting: ${submitR.error}` }], isError: true };

    return { content: [{ type: 'text', text: `Resubmitting ${failedIds.length} failed tasks: ${arraySpec}\n${submitR.stdout}` }] };
  }

  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

function dispatch(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return respond(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mcp-ssh-remote', version: PKG_VERSION }
    });
  }

  if (method === 'notifications/initialized') return;

  if (method === 'tools/list') {
    return respond(id, { tools: TOOLS });
  }

  if (method === 'tools/call') {
    try {
      return respond(id, handleToolCall(params.name, params.arguments ?? {}));
    } catch (e) {
      return respondError(id, -32603, e.message);
    }
  }

  respondError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); }
  catch { return respondError(null, -32700, 'Parse error'); }
  dispatch(msg);
});
rl.on('close', () => process.exit(0));
