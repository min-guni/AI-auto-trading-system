import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,readFileSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { savedKeyReader, tossCredentials } from '../src/adapters/toss.js';
import { loadNewsConfig } from '../src/news/runtime.js';

test('Toss reads the saved pair together, preserves environment precedence and legacy keys', async () => {
  const pair = { client_id:'new-id', client_secret:'new-secret' };
  const read = async account => { assert.equal(account,'credentials-v1'); return JSON.stringify(pair); };
  assert.deepEqual(await tossCredentials({},read),pair);
  assert.deepEqual(await tossCredentials({TOSS_CLIENT_ID:'override'},read),{...pair,client_id:'override'});
  assert.deepEqual(await tossCredentials({TOSS_CLIENT_ID:'env',TOSS_CLIENT_SECRET:'env2'},()=>assert.fail()),{client_id:'env',client_secret:'env2'});
  const legacy = async account => {
    if (account === 'credentials-v1') throw Object.assign(new Error(),{code:44});
    return account;
  };
  assert.deepEqual(await tossCredentials({},legacy),{client_id:'client_id',client_secret:'client_secret'});
  for (const broken of [async ()=>'bad-secret-text',async ()=>{throw new Error('keychain locked');}]) {
    await assert.rejects(tossCredentials({},broken),{message:/npm run settings/});
  }
});

test('saved Toss keys are read once until the keychain settings change',async()=>{
  let revision = 'first', reads = 0;
  const reader = savedKeyReader({revision:async()=>revision,load:async()=>{
    reads++;
    return {client_id:'test',client_secret:revision};
  }});
  const results = await Promise.all(Array.from({length:10},()=>reader.get()));
  assert.equal(reads,1);
  assert.deepEqual(results.map(keys=>keys.client_secret),Array(10).fill('first'));
  assert.equal((await reader.get()).client_secret,'first');
  assert.equal(reads,1);
  revision = 'replacement';
  assert.equal((await reader.get()).client_secret,'replacement');
  assert.equal(reads,2);
  reader.clear();
  await reader.get();
  assert.equal(reads,3);
});

test('clearing the credential cache discards a late keychain read and permits retry',async()=>{
  let release;
  let enter;
  const opened = new Promise(resolve=>{enter=resolve;});
  let reads = 0;
  const reader = savedKeyReader({revision:async()=>'',load:async()=>{
    if (++reads > 1) return {client_id:'test',client_secret:'replacement'};
    enter();
    return new Promise(resolve=>{release=resolve;});
  }});
  const first = reader.get();
  await opened;
  reader.clear();
  release({client_id:'test',client_secret:'removed'});
  await assert.rejects(first,/인증 정보가 변경/);
  assert.equal((await reader.get()).client_secret,'replacement');
});

test('native settings writer and Node config loader agree across restarts and custom profiles', {skip:process.platform !== 'darwin'}, async t=>{
  const dir=mkdtempSync(join(tmpdir(),'news-settings-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const base=join(dir,'base.json'), editable=join(dir,'profile','feeds.json');
  const seed={feeds:[{publisher:'기존',url:'https://one.example/feed',articleHosts:['a.example']}],stocks:{A:['A']}};
  writeFileSync(base,JSON.stringify(seed));
  const code=readFileSync(new URL('../apps/macos/Settings.swift',import.meta.url),'utf8');
  const harness=join(dir,'check.swift');
  writeFileSync(harness,code+`
let file = FeedFile(base: URL(fileURLWithPath: CommandLine.arguments[1]), editable: URL(fileURLWithPath: CommandLine.arguments[2]))
switch CommandLine.arguments[3] {
case "add":
    try file.add(publisher:"새 언론사", address:"https://TWO.example:443/feed#top")
    do { try file.add(publisher:"중복", address:"https://two.example/feed"); fatalError("duplicate accepted") } catch is SettingsError {}
    do { try file.add(publisher:"오류", address:"file:///tmp/feed"); fatalError("invalid URL accepted") } catch is SettingsError {}
case "clear":
    for row in try file.list() { try file.remove(url:row.url) }
default: fatalError()
}
let revision = KeyRevision(directory:URL(fileURLWithPath:CommandLine.arguments[2]).deletingLastPathComponent())
let before = try revision.access()
let after = try revision.access(expected:before) {}
precondition(after != before)
do { _ = try revision.access(expected:before) { fatalError("stale credentials saved") }; fatalError("generation reused") } catch is SettingsError {}
try storeKeys(id:"test-id", secret:"test-secret", update:{ _,_ in errSecItemNotFound }, add:{ item in
    let attrs = item as NSDictionary
    precondition(attrs[kSecAttrAccount] as? String == "credentials-v1")
    let data = attrs[kSecValueData] as! Data
    let pair = try! JSONSerialization.jsonObject(with:data) as! [String:String]
    precondition(pair == ["client_id":"test-id","client_secret":"test-secret"])
    return errSecSuccess
})
try storeKeys(id:"replacement", secret:"replacement", update:{ _,_ in errSecSuccess }, add:{ _ in fatalError("duplicate key item") })
`);
  const binary=join(dir,'check');
  execFileSync('swiftc',['-D','SETTINGS_TEST','-module-cache-path',join(tmpdir(),'news-settings-test-modules'),harness,'-o',binary],{timeout:180000});
  assert.deepEqual(await loadNewsConfig({base,editable}),seed);
  execFileSync(binary,[base,editable,'add']);
  const config=await loadNewsConfig({base,editable});
  assert.deepEqual(config.feeds,[...seed.feeds,{publisher:'새 언론사',url:'https://two.example/feed',articleHosts:['two.example']}]);
  assert.deepEqual(config.stocks,seed.stocks);
  assert.deepEqual(JSON.parse(readFileSync(base)),seed);
  execFileSync(binary,[base,editable,'clear']);
  assert.deepEqual((await loadNewsConfig({base,editable})).feeds,[]);
  execFileSync(binary,[base,base,'add']);
  assert.deepEqual(await loadNewsConfig({base,editable:base}),config);
});
