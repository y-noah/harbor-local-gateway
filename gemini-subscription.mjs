import {spawn} from 'node:child_process';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {AppError} from './store.mjs';
import {readGeminiQuotaTerminal} from './gemini-quota-terminal.mjs';

const unavailable = (message = 'Gemini 订阅暂不可用，请核对官方登录') =>
  new AppError(503, message, 'gemini_subscription_unavailable');
const loginRequired = () => new AppError(403,'Google 订阅授权已失效，请在 Harbor 重新登录','gemini_subscription_login_required');
const signInRequired = text => /^(?:Error:\s*)?(?:Please sign in to (?:view available models|use Antigravity|continue)\.|Launch the CLI without arguments to sign in\.)\s*(?:Launch the CLI without arguments to sign in\.)?\s*$/im.test(text)||/^Error:\s*authentication required\. Run ['"]agy['"] to log in, then retry\.\s*$/im.test(text);
const invalid = () => new AppError(502, 'Gemini CLI 返回的数据格式无效', 'platform_protocol');
const modelSlug = /^[a-z0-9][a-z0-9.-]{0,119}$/;
const onWindows = process.platform === 'win32';
const permissions = ['read_file', 'write_file', 'command', 'read_url', 'execute_url', 'mcp']
  .map(action => action + '(*)');
const settings = {
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  useG1Credits: false,
  historySize: 0,
  disableSlashCommands: true,
  permissions: {allow: [], ask: [], deny: permissions}
};
const policy = JSON.stringify(settings);

function matchesToolPolicy(text) {
  let configured;
  try { configured = JSON.parse(text); } catch { return false; }
  if (!configured || !configured.permissions ||
    !Array.isArray(configured.permissions.deny)) return false;
  const normalized = {
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    ...configured,
    permissions: {allow: [], ask: [], ...configured.permissions,
      deny: [...configured.permissions.deny].sort()}
  };
  return isDeepStrictEqual(normalized, {
    ...settings, permissions: {...settings.permissions, deny: [...permissions].sort()}
  });
}

export function geminiAuthorizationUrl(text) {
  const link = /^\s*(https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s]+)[ \t]*\r?\n/m.exec(text)?.[1];
  if (!link) return null;
  const url = new URL(link);
  if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/auth' || url.hash ||
    url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('state') ||
    url.searchParams.get('code_challenge_method') !== 'S256' || !url.searchParams.get('code_challenge')) throw invalid();
  return url.href;
}

export function validGeminiAuthorizationCode(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_./-]{0,2047}$/.test(value);
}

export function parseGeminiSubscriptionModels(text) {
  const rows = text.trim().split(/\r?\n/);
  if (rows.length > 1000) throw invalid();
  const models = new Set();
  for (const row of rows) {
    // The documented table is: model-slug, then a column of display text.
    const fields = /^([a-z0-9][a-z0-9.-]{0,119})(?:\t+| {2,})\S/.exec(row.trim());
    if (fields) models.add(fields[1]);
  }
  if (!models.size) throw unavailable('Gemini 未返回可用模型，请检查订阅登录状态');
  return [...models];
}

export function parseGeminiSubscriptionTurn(text) {
  let result;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (result) throw invalid();
    let item;
    try { item = JSON.parse(line); } catch { throw invalid(); }
    if (item?.event === 'result') result = item.result;
  }
  if (result?.status !== 'SUCCESS' || typeof result.response !== 'string' || !result.response.trim() ||
    typeof result.conversation_id !== 'string' || !/^[a-f0-9-]{36}$/i.test(result.conversation_id)) throw invalid();
  const {input_tokens: input, output_tokens: output, cache_read_tokens: cached = 0, total_tokens: total} = result.usage ?? {};
  const known = [input, output, cached].every(value => Number.isSafeInteger(value) && value >= 0) &&
    cached <= input && Number.isSafeInteger(input + output) && input + output > 0 &&
    (total === undefined || total === input + output);
  return {text: result.response, ...(known ? {input, output, cached, usageKnown: true} :
    {input: 0, output: 0, cached: 0, usageKnown: false})};
}

async function privateDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (!onWindows &&
    (info.uid !== process.getuid() || (info.mode & 0o077)))) throw unavailable('Gemini 账号目录权限无效');
}

async function prepareHome(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) throw unavailable('Gemini 账号目录无效');
  await privateDirectory(home);
  const work = join(home, 'harbor-text');
  const profile = join(home, '.gemini');
  const config = join(profile, 'antigravity-cli');
  for (const path of [work, profile, config]) {
    try { await mkdir(path, {mode: 0o700}); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await privateDirectory(path);
  }
  const file = join(config, 'settings.json');
  try { await writeFile(file, policy, {flag: 'wx', mode: 0o600}); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096 ||
    (!onWindows && (info.uid !== process.getuid() || (info.mode & 0o077))) ||
    !matchesToolPolicy(await readFile(file, 'utf8'))) throw unavailable('Gemini 账号的工具权限配置与 Harbor 不一致');
  return work;
}

function runnerEnvironment(home) {
  const env = {HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share')};
  for (const name of ['PATH', 'Path', 'LANG', 'LC_ALL', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export function createGeminiSubscription({binary, spawnForAccount, spawnProcess = spawn} = {}) {
  async function prepare(account) {
    if (typeof binary !== 'string' || !isAbsolute(binary)) throw unavailable('服务端尚未配置官方 Gemini CLI');
    return {home: account.home, cwd: await prepareHome(account.home), binary};
  }

  async function login(account, signal) {
    signal.throwIfAborted();
    const {cwd} = await prepare(account);
    signal.throwIfAborted();
    const start = spawnForAccount?.(account, {signal, kind: 'maintenance'}) ?? spawnProcess;
    const child = start(binary, ['acp', '--login'], {cwd, env: runnerEnvironment(account.home), windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']});
    const next = Promise.withResolvers(), exit = Promise.withResolvers();
    next.promise.catch(() => {});
    exit.promise.catch(() => {});
    const output = {stdout:'', stderr:''};
    let submitted = false, settled = false, published = false, error, killTimer;
    const abort = () => stop(unavailable('Gemini 登录已取消或超时'));
    const readyTimer = setTimeout(() => stop(unavailable('未能取得 Google 授权地址')), 12000);
    readyTimer.unref();
    function stop(cause) {
      if (settled || error) return;
      error = cause;
      next.reject(error);
      child.kill();
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
      killTimer.unref();
    }
    function observe(stream, chunk) {
      if (published || error) return;
      output[stream] += chunk.toString('utf8');
      if (output.stdout.length + output.stderr.length > 16384) return stop(invalid());
      try {
        const url = geminiAuthorizationUrl(output[stream]);
        if (!url) return;
        output.stdout = output.stderr = '';
        published = true;
        clearTimeout(readyTimer);
        next.resolve(url);
      } catch (cause) { stop(cause); }
    }
    child.stdout.on('data', chunk => observe('stdout', chunk));
    child.stderr.on('data', chunk => observe('stderr', chunk));
    child.stdin.on('error', () => stop(unavailable('Gemini 登录进程已退出')));
    child.once('error', () => stop(unavailable('无法启动 Gemini 官方登录')));
    child.once('close', code => {
      settled = true;
      clearTimeout(readyTimer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', abort);
      const reason = error ?? unavailable('Google 未接受授权，请重新登录');
      if (!published) next.reject(reason);
      if (code === 0 && submitted && !error) exit.resolve();
      else exit.reject(reason);
    });
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
    return {
      url: next.promise,
      result: exit.promise,
      submit(code) {
        if (!validGeminiAuthorizationCode(code)) throw new AppError(400, 'Google 授权码格式无效', 'gemini_login_code');
        if (submitted || settled || error || !published) throw new AppError(409, 'Gemini 登录已失效，请重新开始', 'gemini_login_expired');
        submitted = true;
        child.stdin.end(code + '\n');
        return exit.promise;
      }
    };
  }

  async function execute(account, args, input, {signal, output, timeoutMs, spawnReserved}) {
    if (typeof binary !== 'string' || !isAbsolute(binary)) throw unavailable('服务端尚未配置官方 Gemini CLI');
    signal?.throwIfAborted();
    const cwd = await prepareHome(account.home);
    signal?.throwIfAborted();
    const start = spawnReserved ?? spawnForAccount?.(account, {signal, kind: input === undefined ? 'maintenance' : 'model'}) ?? spawnProcess;
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = start(binary, args, {cwd, env: runnerEnvironment(account.home), windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']});
      } catch (error) { reject(error instanceof AppError ? error : unavailable()); return; }
      let bytes = 0, failure, killTimer;
      const chunks = [];
      let diagnostic = '';
      const stop = error => {
        if (failure) return;
        failure = error;
        child.kill();
        killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
        killTimer.unref();
      };
      const abort = () => stop(new AppError(499, 'Gemini 请求已取消', 'request_cancelled'));
      const timer = setTimeout(() => stop(new AppError(504, 'Gemini 请求超时', 'platform_upstream_timeout')), timeoutMs);
      timer.unref();
      const clean = () => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', abort);
        output?.resize('gemini:raw', 0);
      };
      signal?.addEventListener('abort', abort, {once: true});
      child.stdout.on('data', chunk => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) { stop(invalid()); return; }
        try { output?.resize('gemini:raw', bytes); chunks.push(chunk); } catch (error) { stop(error); }
      });
      child.stderr.on('data', chunk => {if(diagnostic.length<4096)diagnostic+=chunk.toString().slice(0,4096-diagnostic.length);});
      child.stdin.on('error', () => {});
      child.once('error', error => { failure ??= error instanceof AppError ? error : unavailable(); });
      child.once('close', code => {
        try {
          if (failure) throw failure;
          if (code !== 0) {
            const prefix=Buffer.concat(chunks,Math.min(bytes,4096)).toString('utf8');
            throw signInRequired(diagnostic)||signInRequired(prefix)?loginRequired():unavailable();
          }
          output?.resize('gemini:text', bytes * 3);
          resolve(Buffer.concat(chunks, bytes).toString('utf8'));
        } catch (error) { reject(error); }
        finally { clean(); }
      });
      child.stdin.end(input);
      if (signal?.aborted) abort();
    });
  }

  return {
    prepare,
    login,
    async quota(account,{setup,signal,clock,background=false}={}) {
      await prepare(account);
      const start=spawnForAccount?.(account,{signal,kind:'maintenance',background})??spawnProcess;
      return readGeminiQuotaTerminal({account,binary,start,environment:runnerEnvironment,settings,setup,signal,clock});
    },
    async models(account, signal) {
      return parseGeminiSubscriptionModels(await execute(account, ['models'], undefined, {signal, timeoutMs: 12000}));
    },
    async run(account, model, messages, {signal, output, spawnProcess:spawnReserved} = {}) {
      if (!modelSlug.test(model)) throw new AppError(400, '请使用 Gemini 账号目录内的模型 ID', 'invalid_platform_model');
      const content = JSON.stringify(messages);
      const prompt = JSON.stringify({event: 'user', message: {content}}) + '\n';
      const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model,
        '--disable-slash-commands', '--sandbox', '--print-timeout', '100s'];
      try {
        return parseGeminiSubscriptionTurn(await execute(account, args, prompt, {signal, output, timeoutMs: 110000, spawnReserved}));
      } finally { output?.resize('gemini:text', 0); }
    }
  };
}
