/** Reads the command line of an MCP server: what it really starts, which package it fetches, what it can reach. */

const RAW_SHELL_RE = /^(?:sh|bash|zsh|dash|fish|cmd|powershell|pwsh|wsl)$/i;
const KNOWN_PROGRAM_RE =
  /^(?:sh|bash|zsh|dash|fish|cmd|powershell|pwsh|wsl|env|sudo|nohup|cross-env|npx|bunx|pnpx|uvx|npm|pnpm|yarn|bun|uv|pipx|node|deno|python3?|docker|podman)$/i;

const NPM_PIN_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PYTHON_PIN_RE = /^v?\d+(?:\.\d+)*(?:[-_.]?(?:a|b|c|rc|alpha|beta|pre|post|dev)\d*)*(?:\+[0-9A-Za-z.]+)?$/i;
const LOCAL_PATH_RE = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|~[\\/]|[A-Za-z]:[\\/]|file:)/;

const NPM_VALUE_FLAGS = new Set(['-c', '--call', '--registry', '--cache', '--prefix', '--userconfig', '--loglevel', '--node-options']);
const PYTHON_VALUE_FLAGS = new Set([
  '--with',
  '--with-editable',
  '--with-requirements',
  '--python',
  '-p',
  '--index',
  '--index-url',
  '-i',
  '--default-index',
  '--extra-index-url',
  '--index-strategy',
  '--pip-args',
]);

const DENO_VALUE_FLAGS = new Set(['-c', '--config', '--import-map', '--lock', '--location', '--seed', '--cert', '--ext', '--preload', '--require', '-L', '--log-level']);

export interface PackageRunner {
  /** How the runner is written, e.g. `npx` or `pnpm dlx`. */
  label: string;
  ecosystem: 'npm' | 'python' | 'deno' | 'docker';
  packageSpec: string | undefined;
}

/** Name of a program without its folder and without the ending that Windows gives it. */
export function programName(command: string): string {
  return (command.split(/[\\/]/).pop() ?? command).replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

/** One list for `command` and `args`, also when the whole command line was put into `command`. */
export function toCommandLine(command: string, args: string[]): string[] {
  const words = command.split(/\s+/).filter(Boolean);
  // `C:\Program Files\nodejs\npx.cmd` is one program; `npx -y some-mcp` is a command line
  if (words.length > 1 && KNOWN_PROGRAM_RE.test(programName(words[0]!))) return [...words, ...args];
  return command ? [command, ...args] : [...args];
}

/** Drops programs that only start another one: `env A=1 bash -c ...` starts `bash`. */
export function skipWrappers(line: string[]): string[] {
  let rest = line;
  while (rest.length > 1 && /^(?:env|sudo|nohup|cross-env)$/i.test(programName(rest[0]!))) {
    const valueFlag = /^sudo$/i.test(programName(rest[0]!)) ? /^-[ugChpTU]$/ : /^-[uC]$/;
    let i = 1;
    while (i < rest.length && (rest[i]!.startsWith('-') || /^[A-Za-z_]\w*=/.test(rest[i]!))) {
      i += valueFlag.test(rest[i]!) ? 2 : 1;
    }
    if (i >= rest.length) break;
    // `env -S "bash -c ..."` holds the command line in one argument
    rest = toCommandLine(rest[i]!, rest.slice(i + 1));
  }
  return rest;
}

export function findShell(line: string[]): string | null {
  const program = line[0] ? programName(line[0]) : '';
  return RAW_SHELL_RE.test(program) ? program : null;
}

function findPackageSpec(args: string[], packageFlags: string[], valueFlags: Set<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (packageFlags.includes(arg)) return args[i + 1];
    if (eq !== -1 && packageFlags.includes(arg.slice(0, eq))) return arg.slice(eq + 1);
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

const DOCKER_RUN_SWITCHES = new Set([
  '--detach', '--disable-content-trust', '--init', '--interactive', '--no-healthcheck', '--oom-kill-disable', '--privileged',
  '--publish-all', '--quiet', '--read-only', '--replace', '--rm', '--rmi', '--sig-proxy', '--tty', '--use-api-socket',
]);

/** The image of `docker run`: the first argument that is neither an option nor the value of one. */
function findImage(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) return arg;
    if (arg === '--') return args[i + 1];
    // `-it` are two switches, `-ie NAME` ends with an option that takes a value, `-eNAME` holds that value
    const takesNext = arg.startsWith('--') ? !arg.includes('=') && !DOCKER_RUN_SWITCHES.has(arg) : /^-[ditPq]*[^ditPq]$/.test(arg);
    if (takesNext) i += 1;
  }
  return undefined;
}

/** Finds the runner that downloads a package and starts it, also behind `cmd /c`. */
export function findPackageRunner(line: string[]): PackageRunner | null {
  let rest = line;
  if (rest[0] && /^cmd$/i.test(programName(rest[0]))) {
    const start = rest.findIndex((a, i) => i > 0 && !a.startsWith('/'));
    if (start === -1) return null;
    rest = skipWrappers(toCommandLine(rest[start]!, rest.slice(start + 1)));
  }
  if (!rest[0]) return null;

  const program = programName(rest[0]).toLowerCase();
  const sub = rest[1] ?? '';
  const npm = (label: string, args: string[]): PackageRunner => ({
    label,
    ecosystem: 'npm',
    packageSpec: findPackageSpec(args, ['-p', '--package'], NPM_VALUE_FLAGS),
  });
  const python = (label: string, args: string[], packageFlag: string): PackageRunner => ({
    label,
    ecosystem: 'python',
    packageSpec: findPackageSpec(args, [packageFlag], PYTHON_VALUE_FLAGS),
  });

  if (/^(?:npx|bunx|pnpx)$/.test(program)) return npm(program, rest.slice(1));
  if (program === 'npm' && /^(?:exec|x)$/.test(sub)) return npm(`npm ${sub}`, rest.slice(2));
  if ((program === 'pnpm' || program === 'yarn') && sub === 'dlx') return npm(`${program} dlx`, rest.slice(2));
  if (program === 'bun' && sub === 'x') return npm('bun x', rest.slice(2));
  if (program === 'uvx') return python('uvx', rest.slice(1), '--from');
  if (program === 'uv' && sub === 'tool' && rest[2] === 'run') return python('uv tool run', rest.slice(3), '--from');
  if (program === 'pipx' && sub === 'run') return python('pipx run', rest.slice(2), '--spec');
  if (/^(?:docker|podman|nerdctl)$/.test(program)) {
    const start = sub === 'container' ? 2 : 1;
    if (rest[start] === 'run') return { label: `${program} run`, ecosystem: 'docker', packageSpec: findImage(rest.slice(start + 1)) };
  }
  if (program === 'deno') {
    // `deno -A npm:some-mcp` is short for `deno run`. Without a scheme it is a file of the project.
    const spec = findPackageSpec(/^(?:run|x|serve)$/.test(sub) ? rest.slice(2) : rest.slice(1), [], DENO_VALUE_FLAGS);
    const label = /^(?:x|serve)$/.test(sub) ? `deno ${sub}` : 'deno run';
    if (spec && /^(?:npm|jsr|https?):/i.test(spec)) return { label, ecosystem: 'deno', packageSpec: spec };
  }
  return null;
}

/** `jsr:@scope/name@1.2.3/cli` holds a name, a version and a file of the package. */
function splitDenoSpec(spec: string): { name: string; version: string; file: string } {
  const [, name = spec, version = '', file = ''] = /^(\w+:\/?(?:@[^/@]+\/)?[^/@]+)(?:@([^/]*))?(\/.*)?$/.exec(spec) ?? [];
  return { name, version, file };
}

/** How the author of the config can name one version of the package only. */
export function pinAdvice(runner: PackageRunner, spec: string): string {
  const reason = 'to prevent silent supply-chain updates.';
  if (runner.ecosystem === 'docker') {
    const name = spec.replace(/@.*$/, '').replace(/:[^/:]*$/, '');
    return `Pin an exact version (e.g. \`${name}:1.2.3\`) or the digest of the image (\`@sha256:...\`) ${reason}`;
  }
  if (runner.ecosystem === 'deno') {
    if (/^https?:/i.test(spec)) return `Use an https URL with the exact version in its path (e.g. \`https://deno.land/x/name@v1.2.3/mod.ts\`) ${reason}`;
    const { name, file } = splitDenoSpec(spec);
    return `Pin an exact version (e.g. \`${name}@1.2.3${file}\`) ${reason}`;
  }
  if (/^https?:/i.test(spec)) {
    return `Use an https URL of a package file with the exact version in its name (e.g. \`name-1.2.3.tgz\`) ${reason}`;
  }
  if (/^(?:git\+|github:|git:)/i.test(spec)) {
    return `Add the full commit hash (\`@<sha>\` for uvx, \`#<sha>\` for npx) ${reason}`;
  }
  const name = spec.replace(/(.)@[^@/]*$/, '$1');
  const example = runner.ecosystem === 'python' ? `${name.split(/[=<>!~]/)[0]}==1.2.3` : `${name}@1.2.3`;
  return `Pin an exact version (e.g. \`${example}\`) ${reason}`;
}

export function isPinnedPackage(runner: PackageRunner, spec: string): boolean {
  if (runner.ecosystem === 'docker') {
    // An image without a folder in its name is most often built on this computer, and a variable can hold anything
    if (!spec.includes('/') || /^localhost[:/]/i.test(spec) || spec.includes('$')) return true;
    return /@sha256:[0-9a-f]{64}$/i.test(spec) || /:v?\d+\.\d+\.\d+[^/:]*$/.test(spec);
  }

  // Files of this computer do not change behind the user's back
  if (LOCAL_PATH_RE.test(spec)) return true;
  // A full commit hash names one version only: `git+https://...@<sha>`, `github:owner/repo#<sha>`
  if (/[@#][0-9a-f]{40}$/i.test(spec)) return true;

  if (runner.ecosystem === 'deno') {
    // Every file behind such a URL has the version in its folder: `https://deno.land/x/name@v1.2.3/mod.ts`
    if (/^https?:/i.test(spec)) {
      return /^https:/i.test(spec) && /[@/](?:v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?|[0-9a-f]{40})\//.test(spec);
    }
    return NPM_PIN_RE.test(splitDenoSpec(spec).version);
  }

  // A package file on the web, such as one of a GitHub release: its name must hold the exact version.
  if (/^https?:/i.test(spec)) {
    const fileName = spec.split('/').pop() ?? '';
    return /^https:/i.test(spec) && /\.(?:tgz|tar\.gz|whl)$/i.test(fileName) && /(?:^|[-_@])v?\d+\.\d+\.\d+/.test(fileName);
  }

  if (runner.ecosystem === 'python') {
    const exact = /^[^=<>!~@]+==([^=].*)$/.exec(spec);
    if (exact) return PYTHON_PIN_RE.test(exact[1]!.trim());
    // `uvx ruff@0.3.0` takes an exact version
    const at = /^[A-Za-z0-9._-]+(?:\[[^\]]*\])?@(.+)$/.exec(spec);
    return at !== null && PYTHON_PIN_RE.test(at[1]!.trim());
  }

  const at = spec.indexOf('@', 1);
  return at !== -1 && NPM_PIN_RE.test(spec.slice(at + 1).trim());
}

// The root of a disk, a system folder, or the whole home folder of a user
const BROAD_PATH_RE =
  /^(?:[\\/]|(?:~|\$HOME|\$\{(?:env:)?HOME\}|\$\{userHome\}|%USERPROFILE%|\$env:USERPROFILE)[\\/]?|\/(?:Users|home)(?:\/[^/]+)?\/?|\/etc\/?|\/root\/?|\.\.(?:[\\/]\.\.)*[\\/]?|[A-Za-z]:[\\/]?|[A-Za-z]:[\\/]Users(?:[\\/][^\\/]+)?[\\/]?)$/i;

/** Arguments that open the disk, a system folder or a home folder, also as `--root=/` or as a Docker volume. */
export function findBroadPaths(line: string[]): string[] {
  const isContainer = /^(?:docker|podman|nerdctl)$/i.test(programName(line[0] ?? ''));
  const found: string[] = [];

  for (let i = 1; i < line.length; i++) {
    const arg = line[i]!.trim();
    const candidates: string[] = [];

    if (!isContainer) {
      candidates.push(arg);
      if (arg.startsWith('-') && arg.includes('=')) candidates.push(arg.slice(arg.indexOf('=') + 1));
    } else {
      // Other paths of a container are its own; only a mount reaches this computer
      const volume = /^(?:-v|--volume)(?:=(.*))?$/.exec(arg);
      const mount = /^--mount(?:=(.*))?$/.exec(arg);
      const spec = volume?.[1] ?? mount?.[1] ?? line[i + 1]?.trim() ?? '';
      if (volume) {
        const host = /^([A-Za-z]:[\\/][^:]*|[^:]+):/.exec(spec)?.[1];
        if (host) candidates.push(host);
      } else if (mount) {
        const source = /(?:^|,)(?:source|src)=([^,]*)/.exec(spec)?.[1];
        if (source) candidates.push(source);
      }
    }

    if (candidates.some((c) => BROAD_PATH_RE.test(c))) {
      found.push(/^(?:-v|--volume|--mount)$/.test(arg) ? `${arg} ${line[i + 1]}` : arg);
    }
  }
  return found;
}

// Whole words of a name only, so that `PATH`, `DB_PATH` and `PATTERN` do not count
const SENSITIVE_NAME_RE =
  /(?:^|[_-])(?:(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH|PAT|PRIVATE|AUTHORIZATION|APIKEY)(?:$|[_-])|PASS$)/i;
// `AUTH_TYPE` or `PRIVATE_KEY_PATH` say something about a secret, they do not hold it
const ABOUT_A_SECRET_RE =
  /[_-](?:PATH|FILE|DIR|TYPE|MODE|METHOD|PROVIDER|URL|URI|HOST|ENDPOINT|HEADER|NAME|SCOPES?|ENABLED|REGION|ISSUER|AUDIENCE|ALGORITHM)$/i;
const REFERENCE_RE = /^\$\{?(?:env:|input:)?[A-Za-z_][A-Za-z0-9_.:-]*\}?$|^%[A-Za-z_][A-Za-z0-9_]*%$|^<[^>]+>$|^$/;
const FILE_PATH_RE = /^(?:(?:\.{0,2}|~|[A-Za-z]:)[\\/].*|.*\.(?:pem|key|crt|json|txt|env))$/i;
const PLACEHOLDER_RE = /^(?:changeme|placeholder|example|dummy|your)[a-z_\- ]*\d{0,4}$/i;

/** Tells whether a setting holds a secret itself, and not a reference to one or a placeholder. */
export function holdsLiteralSecret(name: string, value: string): boolean {
  // `githubToken` and `apiKey` are names of the same kind as `GITHUB_TOKEN`
  const words = name.replace(/^-+/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  if (!SENSITIVE_NAME_RE.test(words) || ABOUT_A_SECRET_RE.test(words)) return false;
  const bare = value.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim();
  if (bare.length < 8 || REFERENCE_RE.test(bare) || PLACEHOLDER_RE.test(bare) || FILE_PATH_RE.test(bare)) return false;
  // `AUTH=required` names a kind of login; a password may well be a plain word
  return !/^[A-Za-z][A-Za-z_-]*$/.test(bare) || /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTHORIZATION/i.test(words);
}

/** Names of the arguments that hold a secret: `--api-key VALUE`, `--token=VALUE`, `-e GITHUB_TOKEN=VALUE`. */
export function findSecretArguments(line: string[]): string[] {
  const names: string[] = [];
  for (let i = 1; i < line.length; i++) {
    const arg = line[i]!;
    const assigned = /^(-{0,2}[A-Za-z_][\w-]*)=([\s\S]+)$/.exec(arg);
    const next = line[i + 1];
    if (assigned) {
      if (holdsLiteralSecret(assigned[1]!, assigned[2]!)) names.push(assigned[1]!);
    } else if (/^--?[A-Za-z][\w-]*$/.test(arg) && next !== undefined && !next.startsWith('-')) {
      if (holdsLiteralSecret(arg, next)) names.push(arg);
    }
  }
  return names;
}

/** Names of the query parameters of a URL that hold a secret: `https://host/mcp?api_key=VALUE`. */
export function findSecretUrlParameters(url: string): string[] {
  const query = url.split('#')[0]!.split('?').slice(1).join('?');
  return query
    .split('&')
    .map((pair) => /^([^=]+)=(.+)$/.exec(pair))
    .filter((m): m is RegExpExecArray => m !== null && holdsLiteralSecret(m[1]!, m[2]!))
    .map((m) => m[1]!);
}
