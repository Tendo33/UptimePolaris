// 使用受控 hook 替身验证表单恢复；不模拟浏览器布局。
// Use controlled hook stubs to check form recovery without simulating browser layout.

﻿import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const esbuild = require('../../frontend/node_modules/esbuild');
const source = path => readFileSync(path, 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

{
  const src = source('frontend/src/admin/useAutoSave.tsx');
  const part = src.slice(src.indexOf('export function useAutoSave'), src.indexOf('export function AutoSaveStatus')).replace('export function', 'function');
  const code = esbuild.transformSync(part + '\nreturn useAutoSave;', { loader: 'tsx' }).code;
  let state = [], cursor = 0, effects = [];
  const useRef = initial => { const i = cursor++; return state[i] ??= { current: initial }; };
  const useState = initial => { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], v => { state[i] = typeof v === 'function' ? v(state[i]) : v; }]; };
  const useEffect = fn => { effects.push(fn); cursor++; };
  const useCallback = fn => { cursor++; return fn; };
  const hook = Function('useRef', 'useState', 'useEffect', 'useCallback', code)(useRef,useState,useEffect,useCallback);
  const writes = [];
  let fail = false;
  const write = async patch => { writes.push(patch); if (fail) throw Error('503'); };
  function render() { cursor = 0; effects = []; const out = hook(write); for (const f of effects) f(); return out; }
  let api = render();
  api.schedule({ domains: ['valid.example'] });
  api.cancel('domains');
  await api.flush(); await wait(650);
  assert.deepEqual(writes, [], 'invalid draft must cancel an unsent valid domain');
  api = render(); api.schedule({ domains: ['retry.example'] }); fail = true; await api.flush();
  api = render(); assert.equal(api.state, 'error'); fail = false; api.retry(); await wait(10);
  assert.deepEqual(writes, [{ domains: ['retry.example'] }, { domains: ['retry.example'] }], 'a real 503 remains retryable');
  api = render(); assert.equal(api.state, 'saved');
}

{
  const src = source('frontend/src/admin/notifications/NotificationsPanel.tsx');
  const part = src.slice(src.indexOf('function ChannelForm('));
  const code = esbuild.transformSync(part + '\nreturn ChannelForm;', { loader: 'tsx', jsx: 'transform' }).code;
  let states = [], deps = [], cursor = 0, effects = [];
  const useState = initial => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
  const useRef = initial => { const i = cursor++; return states[i] ??= { current: initial }; };
  const useEffect = (fn, next) => { const i = cursor++; if (!deps[i] || next.some((v,j) => v !== deps[i][j])) { deps[i] = next; effects.push(fn); } };
  const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }) };
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const env = {React,useState,useRef,useEffect,notificationFieldRequired:()=>true,useTranslations:()=>key=>key,useLocale:()=>({locale:'en-US'}),useApiErrorMessage:()=>String,defaultNotificationLanguage:'en-US',resolveNotificationLanguage:()=> 'en-US',isNotificationLanguage:()=>true,messageLanguages:[],NOTIFICATION_META:{telegram:{fields:[],labelKey:'provider',hintKey:'hint'}},scopeIds:()=>[],notificationsApi:{createNotification:()=>pending}};
  env.defaultChannelScope = () => ({ event_kinds: ['monitor_state', 'ai_state', 'agent_resource'], source_types: ['local'] });
  env.NotificationScope = 'NotificationScope';
  env.OutboundProxySelect = 'OutboundProxySelect';
  const writes = [];
  env.notificationsApi.updateNotification = async (id, input) => { writes.push({ id, input }); };
  for (const name of ['Drawer','DrawerBody','DrawerContent','DrawerFooter','DrawerHeader','Input','Select','SelectItem','Switch','Button','ProviderTile','Loader2']) env[name]=name;
  const Form = Function(...Object.keys(env),code)(...Object.values(env));
  let currentSession = 1, open = true;
  const props = {open,session:1,channel:null,isCreate:true,groups:[],initialType:null,onClose:()=>{},onSaved:id=>{ if (id===currentSession) open=false; }};
  const render = () => {cursor=0;effects=[];props.open=open;props.session=currentSession;const tree=Form(props);effects.forEach(fn=>fn());return tree;};
  const find = (node,pred) => !node || typeof node !== 'object' ? undefined : pred(node) ? node : (node.props?.children ?? []).flat(Infinity).map(c=>find(c,pred)).find(Boolean);
  render(); let tree=render(); find(tree,n=>n.type==='Input'&&n.props.label==='notify.name').props.onValueChange('first'); tree=render();
  find(tree,n=>n.type==='Button'&&n.props.children.includes('action.save')).props.onPress();
  open=false; currentSession++; render();
  props.channel={id:'second',name:'second',type:'telegram',config:{},active:1,outbound_proxy:'mail'};props.isCreate=false;open=true;currentSession++;render();tree=render();
  const toggle=find(tree,n=>n.type==='Switch'); assert.equal(toggle.props.isDisabled,false);toggle.props.onValueChange(false);render();resolve({});await wait(0);tree=render();
  assert.equal(open,true,'old save must not close newer form'); assert.equal(find(tree,n=>n.type==='Switch').props.isSelected,false,'new draft remains intact');
  const proxy = find(tree, n => n.type === 'OutboundProxySelect');
  assert.equal(proxy.props.value, 'mail');
  proxy.props.onChange('');
  find(render(), n => n.type === 'Button' && n.props.children.includes('action.save')).props.onPress();
  await wait(0);
  assert.equal(writes[0].id, 'second');
  assert.equal(writes[0].input.outbound_proxy, '', 'returning to the global proxy must clear the override');
  assert.ok(!('outbound_proxy' in writes[0].input.config));
}
console.log('frontend recovery: autosave cancellation/retry and notification session race passed');

function extractFunction(text, marker) {
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, marker);
  const body = text.indexOf('{', text.indexOf(')', start));
  let depth = 0;
  for (let i = body; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  throw Error(`unclosed ${marker}`);
}
function compile(part, name, env) {
  const code = esbuild.transformSync(part + `\nreturn ${name};`, { loader:'tsx', jsx:'transform' }).code;
  return Function(...Object.keys(env), code)(...Object.values(env));
}
{
  const src=source('frontend/src/admin/monitors/MonitorForm.tsx');
  const part=extractFunction(src,'function normalizeForSubmit(');
  const policy = extractFunction(source('frontend/src/admin/monitors/alert-policy.ts'), 'function pickMonitorAlertOptions(');
  const normalize = compile(policy + '\n' + part, 'normalizeForSubmit', {
    service: undefined, canRouteOutbound: false, addonsDisabled: false, selectedSource: '', backendSource: 'server',
    isProbeMonitorType: () => false, isMiddlewareType: () => false, parseOptions: JSON.parse,
  });
  const tcp={type:'tcp',target:'example:1',options_json:'{"send":"PING"}'};
  const push=normalize({...tcp,type:'push'});
  assert.equal(push.target,'');assert.deepEqual(JSON.parse(push.options_json),{notificationChannelIds:[],notificationEnabled:true});assert.equal(tcp.options_json,'{"send":"PING"}');
  const configured=normalize({...tcp,type:'push',options_json:JSON.stringify({send:'PING',outboundProxy:'branch',alert_fail_threshold:3,notificationEnabled:false,notificationChannelIds:['mail']})});
  assert.deepEqual(JSON.parse(configured.options_json),{notificationChannelIds:['mail'],notificationEnabled:false,alert_fail_threshold:3});
}
{
  const src=source('frontend/src/admin/themes/ThemesPage.tsx');
  const part=extractFunction(src,'async function openPreview(');
  const requests={}; const previewRequest={current:0}; let visible=null,busy=null;
  const themesApi={preview:(id)=>new Promise(resolve=>requests[id]=resolve)};
  const fn=compile(part,'openPreview',{storageReady:true,r2Unavailable:false,checkingStorage:false,previewRequest,themesApi,setPreview:value=>visible=value,setPreviewBusy:value=>busy=value,UnauthorizedError:class extends Error{},login:()=>{},toast:{error:()=>{}},apiErrorMessage:String});
  const a=fn('a','v1','a'), b=fn('b','v1','b');requests.b('B');await b;requests.a('A');await a;assert.equal(visible,'B');assert.equal(busy,null);
  const c=fn('c','v1','c');previewRequest.current++;visible=null;requests.c('C');await c;assert.equal(visible,null);
}
{
  const src=source('frontend/src/admin/notifications/NotificationsPanel.tsx');
  const part=extractFunction(src,'async function test(c:');
  const calls=[];const test=compile(part,'test',{setBusy:id=>calls.push(['busy',id]),notificationsApi:{testNotification:async id=>{calls.push(['POST',id]);return {ok:true}}},toast:{success:()=>{},error:()=>{}},t:k=>k,apiErrorMessage:String,refreshStats:async()=>calls.push(['stats']),setLogRevision:fn=>{fn(0);calls.push(['log'])}});
  await test({id:'a',name:'A'});assert.deepEqual(calls,[['busy','a'],['POST','a'],['stats'],['log'],['busy',null]]);
}
console.log('frontend recovery: Push normalization, preview ordering and read-only refresh passed');

{
  const src=source('frontend/src/admin/notifications/providers.ts').replace(/^import type[^\n]*\n/, '').replaceAll('export const ', 'const ').replaceAll('export function ', 'function ');
  const compiled=esbuild.transformSync(src + '\nreturn {NOTIFICATION_META,notificationFieldRequired};', {loader:'ts'}).code;
  const {NOTIFICATION_META,notificationFieldRequired}=Function(compiled)();
  const missing=(type,config)=>NOTIFICATION_META[type].fields.filter(f=>notificationFieldRequired(type,f.key,config)&&!String(config[f.key]??'').trim()).map(f=>f.key);
  assert.deepEqual(missing('webhook',{url:'https://example.invalid'}),[]);
  assert.deepEqual(missing('webhook',{secret:'secret'}),['url']);
  assert.deepEqual(missing('apprise',{url:'https://example.invalid',urls:'tgram://destination'}),[]);
  assert.deepEqual(missing('apprise',{url:'https://example.invalid',key:'stored'}),[]);
  assert.deepEqual(missing('apprise',{url:'https://example.invalid'}),['urls']);
  assert.deepEqual(missing('telegram',{chat_id:'1'}),['bot_token']);
}
console.log('frontend recovery: optional provider secrets and required fields passed');
await import('./public-servers.test.mjs');
{
  const src=source('frontend/src/admin/notifications/NotificationsPanel.tsx');
  const part=src.slice(src.indexOf('function DeliveryStrip('),src.indexOf('/**\n * Recent delivery attempts'));
  const React={createElement:(type,props,...children)=>({type,props:{...props,children}})};
  const strip=compile(part,'DeliveryStrip',{React,useTranslations:()=>k=>k,StatBand:'Band',StatCell:'Cell',BellRing:'Bell',Send:'Send',CircleCheck:'Check',Timer:'Timer',HourlyBars:'Bars',Meter:'Meter',formatPercent:String,formatMs:x=>x});
  const out=strip({channels:[{active:1},{active:1}],stats:{a:{sent24h:100,failed24h:0,avgLatencyMs:10,hourly:[]},b:{sent24h:1,failed24h:0,avgLatencyMs:1000,hourly:[]}}});
  assert.equal(out.props.children[3].props.value,2000/101);
}
console.log('frontend recovery: weighted notification latency passed');
{
  const src=source('frontend/src/admin/settings/MaintenanceWindowEditor.tsx');
  const part=src.slice(src.indexOf('export function MaintenanceWindowEditor')).replace('export function','function');
  let states=[],deps=[],cursor=0,effects=[];
  const useState=initial=>{const i=cursor++;if(!(i in states))states[i]=initial;return [states[i],v=>{states[i]=typeof v==='function'?v(states[i]):v}];};
  const useRef=initial=>{const i=cursor++;return states[i]??={current:initial};};
  const useEffect=(fn,next)=>{const i=cursor++;if(!deps[i]||next.some((v,j)=>v!==deps[i][j])){deps[i]=next;effects.push(fn);}};
  const React={createElement:(type,props,...children)=>({type,props:{...props,children}})};
  const env={useState,useRef,useEffect,React,useTranslations:()=>k=>k,useMotionList:()=>null,crypto:{randomUUID:()=> 'row'},parseWindow:w=>w.startsAt&&w.endsAt&&w.startsAt<w.endsAt,Select:'Select',Button:'Button',Input:'Input',SelectItem:'Item',Clock:'Clock',Plus:'Plus',Trash2:'Trash',once:()=>({kind:'once',startsAt:'2026-01-01T01:00:00.000Z',endsAt:'2026-01-01T02:00:00.000Z'})};
  const Editor=compile(part,'MaintenanceWindowEditor',env);
  let windows=[{kind:'once',startsAt:'2026-01-01T01:00:00.000Z',endsAt:'2026-01-01T02:00:00.000Z'}],valid=0,invalid=0;
  const render=()=>{cursor=0;effects=[];const tree=Editor({windows,onChange:v=>{windows=v;valid++},onInvalid:()=>invalid++});effects.forEach(fn=>fn());return tree;};
  const find=(n,p)=>!n||typeof n!=='object'?undefined:p(n)?n:(n.props?.children??[]).flat(Infinity).map(c=>find(c,p)).find(Boolean);
  let tree=render();find(tree,n=>n.type==='Input'&&n.props.label==='endTime').props.onValueChange('2026-01-01T03:00');tree=render();
  find(tree,n=>n.type==='Input'&&n.props.label==='endTime').props.onValueChange('');tree=render();
  assert.equal(valid,1);assert.equal(invalid,1);assert.equal(find(tree,n=>n.type==='Input'&&n.props.label==='endTime').props.value,'');
  find(tree,n=>n.type==='Input'&&n.props.label==='endTime').props.onValueChange('2026-01-01T04:00');tree=render();assert.equal(valid,2);assert.equal(windows[0].endsAt,'2026-01-01T04:00:00.000Z');
}
console.log('frontend recovery: maintenance invalid draft and valid recovery passed');

{
  const src = source('frontend/src/admin/layout/ConsoleStatus.tsx');
  assert.doesNotMatch(src, /<MotionConfig/, 'the status island inherits the shared motion preference');
}
console.log('frontend recovery: status island full-motion default passed');

{
  const src = source('frontend/src/admin/agents/useAgentUpdateCheck.ts');
  const part = src.slice(src.indexOf('export function useAgentUpdateCheck')).replace('export function', 'function');
  const states = [], effects = [], messages = [];
  let cursor = 0, resolve, reject, refreshes = 0;
  const refreshFailure = new Error('fleet refresh failed');
  const checkFailure = new Error('release unavailable');
  const useState = initial => {
    const i = cursor++;
    if (!(i in states)) states[i] = initial;
    return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
  };
  const useRef = initial => { const i = cursor++; return states[i] ??= { current: initial }; };
  const useEffect = fn => { const i = cursor++; if (!(i in states)) { states[i] = true; effects.push(fn); } };
  const hook = compile(part, 'useAgentUpdateCheck', {
    useState, useRef, useEffect,
    useTranslations: () => (key, values) => values ? `${key}:${values.version}` : key,
    useApiErrorMessage: () => error => error.message,
    toast: { success: text => messages.push(['success', text]), error: text => messages.push(['error', text]) },
    agentsApi: { checkUpdate: () => new Promise((yes, no) => { resolve = yes; reject = no; }) },
  });
  const onUpdated = async () => { refreshes++; throw refreshFailure; };
  const render = () => { cursor = 0; const out = hook(onUpdated); effects.splice(0).forEach(fn => fn()); return out; };
  let api = render();
  let pending = api.check();
  assert.equal(render().checking, true);
  resolve({ latestVersion: '0.2.1' });
  await pending;
  api = render();
  assert.deepEqual(api.result, { latestVersion: '0.2.1' });
  assert.equal(api.error, null, 'fleet refresh failures must not become update check failures');
  assert.equal(api.checking, false);
  assert.deepEqual(messages, [['success', 'versionChecked:0.2.1'], ['error', refreshFailure.message]]);
  pending = api.check();
  assert.equal(render().result, null);
  reject(checkFailure);
  await pending;
  api = render();
  assert.equal(api.error, checkFailure);
  assert.equal(api.result, null);
  assert.equal(refreshes, 1, 'failed checks must not refresh the fleet');
  pending = api.check();
  assert.equal(render().error, null, 'retry clears the previous check failure');
  resolve({ latestVersion: '0.2.1' });
  await pending;
  api = render();
  assert.equal(api.error, null);
  assert.deepEqual(api.result, { latestVersion: '0.2.1' });
}
console.log('frontend recovery: backend Agent update checks are independent of fleet refresh failures');
