import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  nativeModelRpc,
  parseClaudeModelMetadata,
  readNativeClaudeModels,
  readNativeCodexModels,
} from '../src/supervisor/nativeModelDiscovery.js';

const cli = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync(process.env.BAYMAX_RPC_PID, String(process.pid));
const kind = process.argv[1].endsWith('claude') ? 'claude' : 'codex';
const mode = process.env.BAYMAX_RPC_MODE;
const row = model => ({ model, displayName:model, hidden:false, supportedReasoningEfforts:[{reasoningEffort:'high'}], upgrade:model==='old'?'new':null });
readline.createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line);
 fs.appendFileSync(process.env.BAYMAX_RPC_MESSAGES, line+'\\n');
 if(mode==='hang')return;
 if(mode==='malformed'){process.stdout.write('not json\\n');return;}
 if(mode==='overflow'){process.stdout.write('x'.repeat(4*1024*1024+1));return;}
 if(kind==='claude'){
  process.stdout.write(JSON.stringify({type:'control_response',response:{request_id:request.request_id,subtype:'success',response:{models:[{value:'opus',resolvedModel:'claude-opus-5-5',displayName:'Opus',supportedEffortLevels:['high']}],account:{email:'private@example.test'}}}})+'\\n'); return;
 }
 if(request.method==='initialize'){process.stdout.write(JSON.stringify({id:request.id,result:{}})+'\\n');return;}
 if(request.method!=='model/list')return;
 const second=Boolean(request.params.cursor);
 if(second&&mode==='partial'){process.stdout.write(JSON.stringify({id:request.id,error:{message:'private failure'}})+'\\n');return;}
 const data=[row(second?(mode==='duplicate'?'old':'new'):'old')];
 const nextCursor=mode==='loop'?'again':second?null:'next';
 fs.writeFileSync(process.env.BAYMAX_RPC_CACHE, JSON.stringify({fetched_at:new Date().toISOString(),auth:'never read'}));
 process.stdout.write(JSON.stringify({id:request.id,result:{data,nextCursor}})+'\\n');
});
`;
describe('bounded metadata-only native discovery', () => {
  let directory: string;
  let cache: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-rpc-'));
    cache = path.join(directory, 'cache');
    for (const binary of ['claude', 'codex'])
      fs.writeFileSync(path.join(directory, binary), cli, { mode: 0o755 });
    vi.stubEnv('PATH', `${directory}:${process.env.PATH}`);
    vi.stubEnv('BAYMAX_RPC_PID', path.join(directory, 'pid'));
    vi.stubEnv('BAYMAX_RPC_MESSAGES', path.join(directory, 'messages'));
    vi.stubEnv('BAYMAX_RPC_CACHE', cache);
    vi.stubEnv('BAYMAX_RPC_MODE', 'okay');
  });
  afterEach(() => {
    if (fs.existsSync(path.join(directory, 'pid')))
      expect(() =>
        process.kill(Number(fs.readFileSync(path.join(directory, 'pid'), 'utf8')), 0),
      ).toThrow();
    fs.rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  it('initializes native Claude with isolated subscription auth and expands alias/exact IDs', async () => {
    const listing = await readNativeClaudeModels({
      homeDir: directory,
      dataDir: directory,
      authRunner: async () => ({
        loggedIn: true,
        authMethod: 'claude.ai',
        apiProvider: 'firstParty',
        subscriptionType: 'max',
        email: 'fixture@example.test',
        orgId: 'fixture',
      }),
    });
    expect(listing.models.map((row) => row.model)).toEqual(['opus', 'claude-opus-5-5']);
    expect(listing.models[0]?.efforts).toEqual(['high']);
    expect(JSON.stringify(listing)).not.toContain('private@example.test');
    const messages = fs
      .readFileSync(path.join(directory, 'messages'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(messages).toHaveLength(1);
    expect(messages[0].request).toEqual({ subtype: 'initialize' });
  });
  it('paginates Codex including hidden history with no inference messages', async () => {
    const listing = await readNativeCodexModels(cache);
    expect(listing.models.map((row) => row.model)).toEqual(['old', 'new']);
    expect(listing.models[0]?.capabilities?.upgradeTarget).toBe('new');
    expect(listing.upstreamFetchedAt).toBeTruthy();
    const messages = fs
      .readFileSync(path.join(directory, 'messages'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(messages.map((row) => row.method)).toEqual([
      'initialize',
      'initialized',
      'model/list',
      'model/list',
    ]);
    expect(messages.slice(2).every((row) => row.params.includeHidden)).toBe(true);
    expect(messages[3].params.cursor).toBe('next');
  });
  it.each(['partial', 'loop', 'duplicate'])(
    'rejects %s listings as a whole and cleans up the process',
    async (mode) => {
      vi.stubEnv('BAYMAX_RPC_MODE', mode);
      await expect(readNativeCodexModels(cache)).rejects.toThrow();
    },
  );
  it.each(['hang', 'malformed', 'overflow'])('bounds and cleans up %s transports', async (mode) => {
    vi.stubEnv('BAYMAX_RPC_MODE', mode);
    const started = Date.now();
    await expect(
      nativeModelRpc(
        'codex',
        ['app-server'],
        {},
        (request) => request({ method: 'initialize' }),
        undefined,
        500,
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });
  it('rejects malformed Claude model metadata rather than returning a partial list', () => {
    expect(() =>
      parseClaudeModelMetadata(
        {
          models: [
            { value: 'opus', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['high'] },
            { value: 'bad value' },
          ],
        },
        { revision: 'r', accountFingerprint: 'a' },
      ),
    ).toThrow();
  });
});
