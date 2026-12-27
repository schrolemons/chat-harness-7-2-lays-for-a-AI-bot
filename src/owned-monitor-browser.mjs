import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {acquireLease} from '../scripts/web-watch-browser-session.mjs';
import {createProcessOwnership,probeProcess as nativeProbe} from './instance-ownership.mjs';
const fail=(code,message=code)=>Object.assign(Error(message),{code});
const live=child=>child?.pid&&child.exitCode===null&&child.signalCode===null;
const bounded=async(promise,ms)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('MONITOR_STOP_FAILED')),ms);})]);}finally{clearTimeout(timer);}};

// Browser monitoring is optional. Resolve a native executable only on demand.
export function monitorExecutable(env = process.env) {
  const candidates = process.platform === 'win32'
    ? [path.join(env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
       path.join(env.ProgramFiles || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
       path.join(env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe')]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
       '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return candidates.find(file => path.isAbsolute(file) && existsSync(file));
}

/** An owned launch, never a search by port/profile. CDP is obtained only from
 * this child handle's stderr. No process tree killer or browser-discovery path.
 * Connected workers only disconnect; this owner alone may close its browser. */
export function createOwnedMonitorBrowser({root,instanceId,nonce,executablePath,env=process.env,spawnProcess=spawn,probeProcess=nativeProbe,updateProcess,
  connectBrowser=async endpoint=>(await import('puppeteer-core')).default.connect({browserWSEndpoint:endpoint,defaultViewport:null}),timeoutMs=10000}={}){
  if(!path.isAbsolute(root||'')||(executablePath !== undefined && !path.isAbsolute(executablePath || ''))||typeof updateProcess!=='function')throw fail('MONITOR_CONFIG_INVALID');
  let closed=false,uncertain=false,current=null,tail=Promise.resolve(),stopping;
  const entries=[];
  const status=()=>({uncertain,children:entries.map(e=>({kind:'monitor-browser',pid:e.child.pid,registered:!!e.record,running:!!live(e.child)}))});
  async function close(entry){
    if(!live(entry.child))return;
    if(!entry.browser)throw fail('MONITOR_STOP_FAILED','Owned browser has no verified CDP connection; lease retained');
    const exit=new Promise(resolve=>entry.child.once('exit',resolve));
    // This connected Browser came from our child's advertised endpoint, not a
    // configured/shared port. connect() has no launcher/process-tree fallback.
    await bounded(Promise.all([entry.browser.close(),exit]),timeoutMs);
  }
  async function openNow(headless){
    executablePath ??= monitorExecutable(env);
    if (!executablePath) throw fail('MONITOR_BROWSER_MISSING', 'Install Chromium, Chrome or Edge to use browser monitoring');
    if(current){
      if(!live(current.child))throw fail('MONITOR_CHILD_EXITED');
      if(!current.browser)throw fail('OWNERSHIP_UNCERTAIN','Previous browser launch was not verified');
      if(current.headless===headless)return {browserWSEndpoint:current.endpoint};
      await stopEntry(current);current=null;
    }
    const stateDir=path.join(root,'state');
    for(const dir of [root,stateDir]){
      await fs.mkdir(dir,{recursive:true});const stat=await fs.lstat(dir);
      if(!stat.isDirectory()||stat.isSymbolicLink())throw fail('MONITOR_PROFILE_INVALID');
    }
    // Reserve the visible profile for browser-native preferences and sign-in.
    // Headless launches stay disposable and use only the per-site checkpoints.
    const profile=headless?await fs.mkdtemp(path.join(stateDir,'owned-monitor-')):path.join(stateDir,'owned-monitor-login-profile');
    // A compatibility relaunch breaks ownership of the original Edge process.
    const directEdge=path.basename(executablePath).toLowerCase()==='msedge.exe'?['--edge-skip-compat-layer-relaunch']:[];
    const args=[...directEdge,...(headless?['--headless=new','--disable-background-networking']:[]),'--no-proxy-server','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',`--user-data-dir=${profile}`,
      '--no-first-run','--no-default-browser-check','about:blank'];
    let releaseProfile,child;
    try{
      if(!headless){
        releaseProfile=acquireLease(profile+'.lock');
        if(!releaseProfile)throw fail('MONITOR_PROFILE_BUSY','The dedicated login profile is already in use');
        await fs.mkdir(profile,{recursive:true});
        const stat=await fs.lstat(profile);
        if(!stat.isDirectory()||stat.isSymbolicLink())throw fail('MONITOR_PROFILE_INVALID');
      }
      child=spawnProcess(executablePath,args,{cwd:root,env,windowsHide:true,detached:false,stdio:['ignore','ignore','pipe']});
    }catch(error){releaseProfile?.();throw error;}
    if(releaseProfile){
      child.once('exit',releaseProfile);
      child.once('error',()=>{if(!child.pid)releaseProfile();});
    }
    const entry={child,profile,headless,browser:null,endpoint:null,record:null,ownership:null};entries.push(entry);current=entry;
    entry.ownership=createProcessOwnership({instanceId,nonce,probeProcess,terminateProcess:()=>close(entry)});
    let output='';
    const endpoint=new Promise((resolve,reject)=>{
      const onData=chunk=>{output+=chunk.toString();const match=/DevTools listening on (ws:\/\/[^\s]+)/.exec(output);if(match){child.stderr.off('data',onData);try{const url=new URL(match[1]);if(url.hostname!=='127.0.0.1'||!/^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(url.pathname))throw Error();resolve(url.href);}catch{reject(fail('MONITOR_ENDPOINT_INVALID'));}}else if(output.length>65536){child.stderr.off('data',onData);reject(fail('MONITOR_ENDPOINT_INVALID'));}};
      child.stderr?.on('data',onData);child.once('error',reject);child.once('exit',()=>reject(fail('MONITOR_CHILD_EXITED')));
    });endpoint.catch(()=>{});
    await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
    entry.record=await entry.ownership.registerSpawn(child,{commandPath:child.spawnfile});await updateProcess(entry.record);
    entry.endpoint=await bounded(endpoint,timeoutMs);
    entry.browser=await bounded(connectBrowser(entry.endpoint),timeoutMs);
    return {browserWSEndpoint:entry.endpoint};
  }
  async function stopEntry(entry){
    await entry.ownership.stop();
    // Only retire the random directory created by this launch after its
    // process has been verified stopped. Site checkpoints live separately.
    const stateDir=path.join(root,'state');
    if(entry.headless&&path.dirname(entry.profile)===stateDir&&path.basename(entry.profile).startsWith('owned-monitor-')){
      await fs.rm(entry.profile,{recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{});
    }
  }
  function open(headless){
    if(closed)return Promise.reject(fail('MONITOR_CLOSING'));
    if(typeof headless!=='boolean')return Promise.reject(fail('MONITOR_ARGUMENT_INVALID'));
    const operation=tail.then(()=>openNow(headless)).catch(error=>{uncertain=entries.some(e=>live(e.child));if(!uncertain)current=null;throw error;});
    tail=operation.catch(()=>{});return operation;
  }
  function stop(){
    closed=true;
    return stopping??=(async()=>{await tail;for(const entry of [...entries].reverse()){
      if(!entry.record&&live(entry.child))throw fail('OWNERSHIP_UNCERTAIN');
      await stopEntry(entry);
    }uncertain=false;})()
      .catch(error=>{uncertain=true;throw error;}).finally(()=>{stopping=null;});
  }
  return Object.freeze({open,stop,status,closeAdmission(){closed=true;}});
}
